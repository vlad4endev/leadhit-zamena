"""Сервис 2 — Брошенная корзина (ТЗ раздел 3).

Событийный, near-real-time. session-ping (heartbeat «жив + корзина непуста», без истории
просмотров) → детект ухода с grace-period → gate-проверки → отправка.
Высший приоритет среди трёх сервисов; кап 1 письмо / 3 суток.
"""
from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

from app import activity_log, app_settings, db, onec, postsale, svc_config
from app.config import settings
from app.mailer import get_mailer
from app.templates import DEFAULT_BLOCKS, render_blocks, render_email

router = APIRouter(tags=["cart"])

CANCELLED_STATUSES = {"cancelled", "canceled", "returned", "refunded"}

_STATIC = os.path.join(os.path.dirname(__file__), "static")
_TRIGGER_JS = os.path.join(_STATIC, "trigger.js")
_TRACK_JS = os.path.join(_STATIC, "track.js")
_DEMO_HTML = os.path.join(_STATIC, "demo.html")
_WHEEL_JS = os.path.join(_STATIC, "wheel.js")
_WHEEL_HTML = os.path.join(_STATIC, "wheel.html")

# Простая проверка email на границе доверия: не строгий RFC, а «есть чему слать письмо».
# Настоящая верификация — доставка письма; тут отсекаем явный мусор (без @, без домена).
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def valid_email(email: Optional[str]) -> bool:
    return bool(email) and _EMAIL_RE.match(email.strip()) is not None and len(email) <= 254


async def _note_hit(path: str) -> None:
    """Отметить загрузку скрипта витриной (агрегат за день, без ПД) — источник для
    индикатора связи в админке. Ошибку БД глотаем: отдача скрипта важнее статистики.

    Занижает реальные показы: скрипты кэшируются браузером на час, а страницы за
    статикой могут кэшироваться прокси. Для «тег жив / тега нет» этого достаточно.

    ponytail: один UPDATE горячей строки на запрос. При десятках rps за статикой — считать
    в памяти процесса и сбрасывать в БД раз в минуту.
    """
    try:
        await db.pool().execute(
            """INSERT INTO script_hits(day, path, hits, last_at)
               VALUES(current_date, $1, 1, now())
               ON CONFLICT (day, path) DO UPDATE
                 SET hits = script_hits.hits + 1, last_at = now()""",
            path,
        )
    except Exception:      # noqa: BLE001 — БД недоступна: сайт всё равно должен получить тег
        pass


@router.get("/trigger.js")
async def trigger_js() -> FileResponse:
    """Триггер-сниппет для встраивания на groster.me (session-ping корзины)."""
    await _note_hit("/trigger.js")
    return FileResponse(
        _TRIGGER_JS,
        media_type="application/javascript; charset=utf-8",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.get("/track.js")
async def track_js() -> FileResponse:
    """Универсальный загрузчик-трекер (аналог track.leadhit.io): один тег с clid грузит
    trigger.js/wheel.js и включает авто-захват email из форм. См. docs/site_integration.md."""
    await _note_hit("/track.js")
    return FileResponse(
        _TRACK_JS,
        media_type="application/javascript; charset=utf-8",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.get("/demo")
async def demo_page() -> FileResponse:
    """Dev/reference: эталон разводки cart()/identify() (docs/site_integration.md)."""
    return FileResponse(_DEMO_HTML, headers={"Cache-Control": "no-cache"})


@router.get("/wheel.js")
async def wheel_js() -> FileResponse:
    """Виджет «Колесо фортуны» для встраивания на groster.me."""
    await _note_hit("/wheel.js")
    return FileResponse(
        _WHEEL_JS,
        media_type="application/javascript; charset=utf-8",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.get("/wheel")
async def wheel_page() -> FileResponse:
    """Готовая страница-лендинг колеса (email-gate → скидка)."""
    return FileResponse(_WHEEL_HTML, headers={"Cache-Control": "no-cache"})


@router.get("/wheel-banner")
async def wheel_banner() -> FileResponse:
    """Готовый баннер-блок для встраивания на сайт (клик → попап колеса)."""
    return FileResponse(os.path.join(_STATIC, "wheel-banner.html"),
                        headers={"Cache-Control": "no-cache"})


_WHEEL_ASSETS = {
    "close-button.svg": "image/svg+xml",
    "win_2.png": "image/png",
    "mob_wheel.png": "image/png",
    "mob_dacha.jpg": "image/jpeg",
    "wheel2.jpg": "image/jpeg",
}


@router.get("/img/wheel/{name}")
async def wheel_asset(name: str) -> FileResponse:
    """Картинки оформления колеса. Имя из белого списка — путь наружу не собираем.

    Путь под /img/: этот префикс nginx уже пропускает, отдельный location не нужен."""
    media = _WHEEL_ASSETS.get(name)
    if not media:
        raise HTTPException(status_code=404, detail="not_found")
    return FileResponse(
        os.path.join(_STATIC, "wheel-assets", name),
        media_type=media,
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/wheel-config")
async def wheel_config() -> JSONResponse:
    """Публичный конфиг виджета (призы + тексты). Виджет тянет его при открытии,
    поэтому правки из админки видны без передеплоя фронта."""
    async with db.pool().acquire() as con:
        cfg = await app_settings.wheel_config(con)
    # no-store: выключили галку — витрина не должна ещё час крутить колесо из кэша.
    return JSONResponse(cfg, headers={"Cache-Control": "no-store"})


async def _wheel_enabled(con) -> bool:
    cfg = await app_settings.wheel_config(con)
    return cfg.get("enabled") is not False


class WheelLead(BaseModel):
    email: str
    consent: bool = False          # галочка «согласен на обработку ПД / письма» (152-ФЗ)
    session_id: Optional[str] = None


@router.post("/wheel-lead")
async def wheel_lead(lead: WheelLead) -> dict:
    """Захват лида ДО выдачи скидки: валидный email + явное согласие → подписчик.

    Гейт «1 прокрут на пользователя»: помечаем wheel_spun_at атомарно. Повтор того же
    email → 409 (клиент блокирует колесо). Бонус-сектор «Ещё разок» повторный POST не шлёт,
    так что сервер честно считает одну попытку на email вне зависимости от бонус-прокрутов.
    """
    if not lead.consent:
        raise HTTPException(status_code=422, detail="consent_required")
    email = lead.email.strip()
    if not valid_email(email):
        raise HTTPException(status_code=422, detail="invalid_email")
    uid = anon_user_id(email)
    async with db.pool().acquire() as con:
        if not await _wheel_enabled(con):
            raise HTTPException(status_code=403, detail="wheel_disabled")
        # Одна инструкция: ставит метку И определяет «уже крутил» (пустой RETURNING → 409).
        # WHERE ... IS NULL не даёт перезаписать метку у повторного захода — гонки нет.
        row = await con.fetchrow(
            """INSERT INTO subscribers(user_id, email, consent_at, wheel_spun_at)
               VALUES($1, $2, now(), now())
               ON CONFLICT (user_id) DO UPDATE SET
                 email = COALESCE(EXCLUDED.email, subscribers.email),
                 consent_at = COALESCE(subscribers.consent_at, EXCLUDED.consent_at),
                 wheel_spun_at = now()
               WHERE subscribers.wheel_spun_at IS NULL
               RETURNING wheel_spun_at""",
            uid, email,
        )
    if row is None:  # конфликт с уже крутившим email
        raise HTTPException(status_code=409, detail="already_spun")
    return {"ok": True}


class WheelPrize(BaseModel):
    email: str
    code: str
    label: Optional[str] = None


def _wheel_prize_html(code: str, label: Optional[str], site: Optional[str] = None) -> str:
    """Простое брендированное письмо с промокодом. Без каталога — только код и CTA.

    site — адрес МАГАЗИНА (деф. SHOP_URL из админки/.env), не домен сервиса рассылок.
    Параметром, а не только из настроек, чтобы self-check ловил регресс на public_base_url.
    """
    site = (site or app_settings.shop_url()).rstrip("/")
    title = label or "Ваш приз"
    return f"""\
<div style="font-family:Montserrat,Arial,sans-serif;max-width:520px;margin:0 auto;color:#3a1152">
  <div style="background:linear-gradient(135deg,#bc39e5,#6a12a0);border-radius:20px;padding:28px;text-align:center;color:#fff">
    <div style="font-size:22px;font-weight:800">🎉 {title}</div>
    <p style="margin:10px 0 18px;opacity:.92">Ваш персональный промокод на заказ в Гростер:</p>
    <div style="display:inline-block;background:#fff;color:#3a1152;font:800 22px/1 monospace;
                letter-spacing:2px;padding:14px 22px;border-radius:12px;border:2px dashed #fecc00">{code}</div>
    <p style="margin:18px 0 0"><a href="{site}" style="color:#fecc00;font-weight:700">Перейти в магазин →</a></p>
  </div>
  <p style="font-size:12px;color:#888;text-align:center;margin-top:14px">
    Письмо отправлено, потому что вы согласились на рассылку при участии в розыгрыше.</p>
</div>"""


@router.post("/wheel-prize")
async def wheel_prize(p: WheelPrize) -> dict:
    """Отправка выигранного промокода на email, указанный при прокруте.

    Код уже показан на экране (клиент выбирает сектор), так что письмо — копия для
    удобства, а не новая тайна. Шлём только тем, кто реально крутил (wheel_spun_at),
    и один раз (wheel_prize_code как идемпотентный «слот» — не спамим на ретраях/гонке).
    """
    email = p.email.strip()
    if not valid_email(email):
        raise HTTPException(status_code=422, detail="invalid_email")
    code = (p.code or "").strip()
    if not code:
        raise HTTPException(status_code=422, detail="no_code")
    uid = anon_user_id(email)
    async with db.pool().acquire() as con:
        if not await _wheel_enabled(con):
            raise HTTPException(status_code=403, detail="wheel_disabled")
        sub = await con.fetchrow(
            "SELECT wheel_spun_at, wheel_prize_code FROM subscribers WHERE user_id = $1", uid)
        if sub is None or sub["wheel_spun_at"] is None:
            raise HTTPException(status_code=409, detail="not_spun")  # приз без прокрута не шлём
        if sub["wheel_prize_code"]:
            return {"ok": True, "already_sent": True}                # идемпотентно
        # Атомарно занимаем слот отправки: гонка/ретрай не дадут второго письма.
        claimed = await con.fetchval(
            """UPDATE subscribers SET wheel_prize_code = $2
               WHERE user_id = $1 AND wheel_prize_code IS NULL
               RETURNING TRUE""",
            uid, code)
        if not claimed:
            return {"ok": True, "already_sent": True}
    ok = await get_mailer().send(
        email, "Ваш промокод от Гростер 🎡", _wheel_prize_html(code, p.label),
        settings.mail_from, settings.mail_from_name, meta={"kind": "wheel_prize", "code": code})
    if not ok:
        # Письмо не ушло — освобождаем слот, чтобы клиент мог повторить.
        async with db.pool().acquire() as con:
            await con.execute("UPDATE subscribers SET wheel_prize_code = NULL WHERE user_id = $1", uid)
        raise HTTPException(status_code=502, detail="mail_failed")
    return {"ok": True}


class CartItem(BaseModel):
    """Позиция корзины из пинга. Обязателен только product_id — цену/фото/название письмо
    берёт из каталога (`products`), так что требовать их от витрины незачем.
    category_id/price принимаем «на вырост» (подбор по категории корзины), но не требуем."""
    product_id: str
    category_id: Optional[str] = None
    price: Optional[float] = None
    qty: int = 1


class Ping(BaseModel):
    session_id: str
    user_id: Optional[str] = None
    email: Optional[str] = None
    cart_items: list[CartItem]
    cart_hash: Optional[str] = None
    consent: Optional[bool] = None  # явное согласие с оформления (152-ФЗ) → завести подписчика


def anon_user_id(email: str) -> str:
    """Синтетический PK для анонима, согласившегося одним email (без user_id магазина).
    Детерминирован и регистронезависим → повторное согласие идемпотентно (ON CONFLICT)."""
    return "anon:" + email.strip().lower()


@router.post("/cart-ping")
async def cart_ping(ping: Ping) -> dict:
    """Heartbeat от фронтенда. Возврат в пределах grace → сессия снова active (ложный уход)."""
    items = json.dumps([i.model_dump() for i in ping.cart_items])
    async with db.pool().acquire() as con:
        # Витрина шлёт user_id сразу после логина, а подписчик появляется только после
        # галочки. FK cart_sessions.user_id → subscribers иначе роняет весь ping.
        # Строка без consent_at писем не открывает (152-ФЗ).
        if ping.user_id:
            await con.execute(
                """INSERT INTO subscribers(user_id, email)
                   VALUES($1, $2)
                   ON CONFLICT (user_id) DO UPDATE SET
                     email = COALESCE(subscribers.email, EXCLUDED.email)""",
                ping.user_id, ping.email,
            )
        await con.execute(
            """INSERT INTO cart_sessions(session_id, user_id, email, cart_items, cart_hash,
                                         state, last_ping_at)
               VALUES($1, $2, $3, $4::jsonb, $5, 'active', now())
               ON CONFLICT (session_id) DO UPDATE SET
                 user_id = COALESCE(EXCLUDED.user_id, cart_sessions.user_id),
                 email = COALESCE(EXCLUDED.email, cart_sessions.email),
                 cart_items = EXCLUDED.cart_items,
                 cart_hash = EXCLUDED.cart_hash,
                 last_ping_at = now(),
                 state = 'active',            -- вернулся → сброс возможного 'departed'
                 departed_at = NULL""",
            ping.session_id, ping.user_id, ping.email, items, ping.cart_hash,
        )
        # Явное согласие с оформления → заводим/обновляем подписчика (152-ФЗ).
        # Консервативно: первую дату согласия храним, is_unsubscribed НЕ трогаем
        # (иначе heartbeat «воскресил» бы отписавшегося).
        if ping.email and ping.consent:
            # ponytail: anon:email как PK — если тот же email позже придёт с реальным
            # user_id из фида, будет 2 строки (слияние личностей — отдельная задача).
            uid = ping.user_id or anon_user_id(ping.email)
            await con.execute(
                """INSERT INTO subscribers(user_id, email, consent_at)
                   VALUES($1, $2, now())
                   ON CONFLICT (user_id) DO UPDATE SET
                     email = COALESCE(EXCLUDED.email, subscribers.email),
                     consent_at = COALESCE(subscribers.consent_at, EXCLUDED.consent_at)""",
                uid, ping.email,
            )
        # Обратная связь витрине: какие product_id мы не нашли в каталоге. Такое письмо
        # уйдёт без товарного блока (см. gate unknown_products), поэтому лучше, чтобы
        # интегратор увидел опечатку сразу в devtools, а не через неделю по нулям в KPI.
        unknown: list[str] = []
        if ping.cart_items:
            ids = list({i.product_id for i in ping.cart_items})
            rows = await con.fetch(
                "SELECT product_id FROM products WHERE product_id = ANY($1::text[])", ids)
            known = {r["product_id"] for r in rows}
            unknown = [pid for pid in ids if pid not in known]
    return {"ok": True, "unknown": unknown}


class OrderLine(BaseModel):
    """Позиция купленного заказа. В отличие от корзины price/qty здесь значимы: из них
    считается выручка, привязанная к письму (analytics.run_attribution)."""
    product_id: str
    price: float = 0
    qty: int = 1


class OrderPost(BaseModel):
    """Транзакция со страницы «спасибо за заказ» (ТЗ 2 «код заказа»)."""
    order_id: str
    session_id: Optional[str] = None
    user_id: Optional[str] = None
    email: Optional[str] = None
    total: Optional[float] = None   # сумма по версии CMS — только для сверки, не храним
    items: list[OrderLine] = []


@router.post("/order")
async def order_post(o: OrderPost) -> dict:
    """Покупка совершена: снимаем сессии покупателя с «брошенной корзины», кладём заказ
    для атрибуции/KPI и ставим задачу Постпродажи.

    Зовётся с thank-you page (groster.order(...)) либо сервер-сервер тем же телом.
    Статусом заказа владеет 1С: существующий заказ НЕ переписываем, иначе F5 на странице
    «спасибо» откатил бы уже проставленный 'paid' обратно в 'new'.
    """
    order_id = o.order_id.strip()
    if not order_id:
        raise HTTPException(status_code=422, detail="no_order_id")
    email = o.email.strip() if valid_email(o.email) else None
    total = round(sum(i.price * i.qty for i in o.items), 2)
    items = json.dumps([i.model_dump() for i in o.items])

    async with db.pool().acquire() as con:
        # Стоп-кран рассылки. Снимаем ВСЕ живые сессии покупателя, а не только ту, из
        # которой пришёл запрос: оформить могли во второй вкладке или на другом устройстве,
        # и та сессия иначе доживёт до departed и пришлёт письмо уже купившему.
        await con.execute(
            """UPDATE cart_sessions SET state = 'converted'
               WHERE state IN ('active', 'departed')
                 AND (session_id = $1
                      OR ($2::text IS NOT NULL AND user_id = $2)
                      OR ($3::text IS NOT NULL AND email = $3))""",
            o.session_id, o.user_id, email,
        )
        # user_id проставляем, только если такой подписчик уже есть (колонка под FK).
        # Заводить подписчика по факту покупки нельзя: согласия на письма никто не давал
        # (152-ФЗ) — подписчик появляется лишь по галочке, как и в cart_ping.
        row = await con.fetchrow(
            """INSERT INTO orders(order_id, user_id, email, order_date, status, items)
               VALUES($1,
                      (SELECT user_id FROM subscribers
                        WHERE user_id = $2 OR ($3::text IS NOT NULL AND email = $3)
                        LIMIT 1),
                      $3, now(), 'new', $4::jsonb)
               ON CONFLICT (order_id) DO NOTHING
               RETURNING user_id""",
            order_id, o.user_id, email, items,
        )
        # row is None → заказ уже был (повтор/1С успела раньше): ничего не трогаем.
        if row is not None and row["user_id"]:
            await postsale.enqueue_for_orders(con, [SimpleNamespace(
                order_id=order_id, user_id=row["user_id"], status="new",
                order_date=datetime.now(timezone.utc).isoformat())])

    resp = {"ok": True, "total": total}
    if o.total is not None and abs(o.total - total) > 0.01:
        # Почти всегда это цены строкой с валютой → в позициях нули, и доход письма
        # посчитается нулевым. Видно сразу в консоли витрины при ?grdebug=1.
        resp["total_mismatch"] = o.total
    return resp


def cart_gate(
    has_items: bool, has_email: bool, order_placed: bool,
    within_cooldown: bool, unsubscribed: bool, products_found: bool = True,
    has_consent: bool = True,
) -> Optional[str]:
    """Gate-проверки перед отправкой (ТЗ 3.3). None = можно слать, иначе причина skip."""
    if not has_items:
        return "empty_cart"
    if not products_found:
        # Нечего показать: id нет в каталоге или все позиции не в наличии.
        # Письмо «вы забыли товары» ушло бы с пустым блоком.
        return "unknown_products"
    if not has_email:
        return "no_email"
    if not has_consent:
        return "no_consent"  # 152-ФЗ: подписчик без consent_at (импорт/legacy) — не шлём
    if order_placed:
        return "order_placed"
    if unsubscribed:
        return "unsubscribed"
    if within_cooldown:
        return "cooldown"
    return None


async def run_due(con, mailer=None, force: bool = False) -> int:
    """Один тик near-real-time воркера. Возвращает число отправленных писем."""
    cfg = await svc_config.load(con, "cart")
    if not force and not cfg["enabled"]:
        return 0
    mailer = mailer or get_mailer()

    # Фаза 1: активные без heartbeat дольше таймаута и с непустой корзиной → departed.
    marked = await con.execute(
        """UPDATE cart_sessions SET state = 'departed', departed_at = now()
           WHERE state = 'active'
             AND now() - last_ping_at > make_interval(secs => $1)
             AND jsonb_array_length(cart_items) > 0""",
        cfg["depart_timeout_sec"],
    )
    departed_n = int(str(marked).split()[-1]) if marked else 0
    if departed_n:
        await activity_log.write(
            con, level="info", source="cart", event="departed", service="cart",
            message=f"детект ухода: {departed_n} сессий → departed "
                    f"(timeout {cfg['depart_timeout_sec']}с)",
            details={"count": departed_n, "depart_timeout_sec": cfg["depart_timeout_sec"]},
        )

    # Фаза 2: departed дольше grace и не вернулись → обработка.
    departed = await con.fetch(
        """SELECT session_id, user_id, email, cart_items, created_at
           FROM cart_sessions
           WHERE state = 'departed'
             AND now() - departed_at > make_interval(secs => $1)
           FOR UPDATE SKIP LOCKED""",
        cfg["grace_sec"],
    )
    if not departed:
        return 0
    await activity_log.write(
        con, level="info", source="cart", event="tick_start", service="cart",
        message=f"обработка departed-сессий: {len(departed)} (grace {cfg['grace_sec']}с)"
                + (" · ручной запуск" if force else ""),
        details={"sessions": len(departed), "grace_sec": cfg["grace_sec"], "force": force},
    )
    await app_settings.load_site(con)   # адреса из админки: ссылка отписки и CTA в магазин
    look = await app_settings.template_look(con)
    tpl = await app_settings.active_template(con, "cart")
    blocks = tpl["blocks"] if tpl else DEFAULT_BLOCKS.get("cart")
    template_id = tpl["id"] if tpl else None
    sent = 0
    for s in departed:
        try:
            if await _process(con, s, mailer, cfg, look, blocks, template_id):
                sent += 1
        except Exception as e:  # noqa: BLE001 — одна битая сессия не останавливает тик
            print(f"[cart] session {s['session_id']} ERROR {type(e).__name__}: {e}")
            await activity_log.write(
                con, level="error", source="cart", event="send_failed", service="cart",
                session_id=s["session_id"],
                message=f"ошибка сессии: {type(e).__name__}: {e}",
                details={"error": str(e)[:500]},
            )
    await activity_log.write(
        con, level="info", source="cart", event="tick_done", service="cart",
        message=f"тик корзины: отправлено {sent} из {len(departed)} сессий",
        details={"sent": sent, "sessions": len(departed)},
    )
    return sent


async def _order_placed(con, user_id, email, since) -> bool:
    """Оформлен ли заказ после старта сессии (в т.ч. «в 1 клик»). ТЗ 3.2.

    Если 1С настроена — спрашиваем её (источник истины по заказам); иначе локальная БД.
    """
    if onec.configured() and user_id:
        try:
            r = await onec.order_exists(user_id, since.isoformat())
            return bool(r.get("exists"))
        except Exception as e:  # noqa: BLE001 — при сбое 1С падаем на локальную проверку
            print(f"[onec] order_exists fail: {e}")
    return await con.fetchval(
        """SELECT EXISTS(
             SELECT 1 FROM orders
             WHERE order_date >= $3
               AND (user_id = $1 OR ($2::text IS NOT NULL AND email = $2))
               AND lower(status) <> ALL($4::text[]))""",
        user_id, email, since, list(CANCELLED_STATUSES),
    )


async def _process(con, s, mailer, cfg, look, blocks=None, template_id=None) -> bool:
    cooldown_hours = cfg["cooldown_hours"]
    # Резолвим подписчика по user_id или email (нужен для капа и email_log.user_id).
    sub = await con.fetchrow(
        """SELECT user_id, email, is_unsubscribed, consent_at, last_sent_cart_at
           FROM subscribers
           WHERE user_id = $1 OR ($2::text IS NOT NULL AND email = $2)
           LIMIT 1""",
        s["user_id"], s["email"],
    )
    # Истина по составу корзины — последний ping сниппета (решение п.2): 1С данные
    # отдаёт файлом (каталог/топ-5/подписчики), живого запроса корзины по session_id нет.
    # Пустую/оформленную корзину закрывают gate has_items и проверка заказа ниже.
    raw_items = s["cart_items"]
    items = json.loads(raw_items) if isinstance(raw_items, str) else list(raw_items or [])
    email = s["email"] or (sub["email"] if sub else None)

    within_cooldown = bool(
        sub and sub["last_sent_cart_at"] is not None and
        await con.fetchval(
            "SELECT (now() - $1) < make_interval(hours => $2)",
            sub["last_sent_cart_at"], cooldown_hours,
        )
    )
    order_placed = await _order_placed(con, s["user_id"], s["email"], s["created_at"])
    from app import images
    products = await _load_products(con, [i["product_id"] for i in items])
    products = await images.warm_products(products, require_live=True)

    reason = cart_gate(
        has_items=len(items) > 0,
        has_email=bool(email) and sub is not None,  # нужен subscriber для email_log
        order_placed=order_placed,
        within_cooldown=within_cooldown,
        unsubscribed=bool(sub and sub["is_unsubscribed"]),
        products_found=bool(products),
        has_consent=bool(sub and sub["consent_at"] is not None),
    )
    if reason is not None:
        await con.execute(
            "UPDATE cart_sessions SET state = 'converted' WHERE session_id = $1"
            if reason == "order_placed" else
            "UPDATE cart_sessions SET state = 'sent' WHERE session_id = $1",  # закрываем, не ретраим
            s["session_id"],
        )
        await activity_log.write(
            con, level="warn", source="cart", event="skip", service="cart",
            user_id=s["user_id"] or (sub["user_id"] if sub else None),
            session_id=s["session_id"],
            message=f"skip: {activity_log.reason_ru(reason)}",
            details={"reason": reason, "items": len(items), "products_found": len(products),
                     "has_email": bool(email), "within_cooldown": within_cooldown},
        )
        return False

    # Двойная проверка заказа непосредственно перед отправкой (ТЗ 3.6, гонка письмо/заказ).
    if await _order_placed(con, s["user_id"], s["email"], s["created_at"]):
        await con.execute(
            "UPDATE cart_sessions SET state = 'converted' WHERE session_id = $1", s["session_id"]
        )
        await activity_log.write(
            con, level="warn", source="cart", event="skip", service="cart",
            user_id=sub["user_id"], session_id=s["session_id"],
            message=f"skip: {activity_log.reason_ru('race_order')}",
            details={"reason": "race_order"},
        )
        return False

    if blocks:
        html = render_blocks(blocks, products, sub["user_id"], "cart", look)
    else:
        intro = "<h2>Вы забыли товары в корзине</h2><p>Оформите заказ, пока товары в наличии:</p>"
        html = render_email(intro, products, sub["user_id"], "cart", cfg.get("template", "default"), look)
    product_ids = [i["product_id"] for i in items]
    sent_ids = [p["product_id"] for p in products]
    log_id = await con.fetchval(
        """INSERT INTO email_log(user_id, service, product_ids, template_id, subject, html, status)
           VALUES($1, 'cart', $2, $3, $4, $5, 'queued') RETURNING id""",
        sub["user_id"], sent_ids, template_id, cfg["subject"], html,
    )
    ok = await mailer.send(email, cfg["subject"], html,
                           cfg["sender_email"], cfg["sender_name"], meta={"log_id": log_id})
    if not ok:
        await con.execute("UPDATE email_log SET status='failed' WHERE id=$1", log_id)
        await activity_log.write(
            con, level="error", source="cart", event="send_failed", service="cart",
            user_id=sub["user_id"], session_id=s["session_id"], ref_id=log_id,
            message=f"отправка не удалась: {activity_log.reason_ru('mail_failed')}",
            details={"reason": "mail_failed", "product_ids": product_ids, "to": email},
        )
        return False

    async with con.transaction():
        await con.execute("UPDATE email_log SET status='sent', sent_at=now() WHERE id=$1", log_id)
        await con.execute(
            "UPDATE subscribers SET last_sent_cart_at = now(), last_any_trigger_at = now() WHERE user_id = $1",
            sub["user_id"],
        )
        await con.execute(
            "UPDATE cart_sessions SET state = 'sent' WHERE session_id = $1", s["session_id"]
        )
    await activity_log.write(
        con, level="info", source="cart", event="queued", service="cart",
        user_id=sub["user_id"], session_id=s["session_id"], ref_id=log_id,
        message=f"принято в очередь: брошенная корзина, товаров {len(sent_ids)} → {email}",
        details={"product_ids": sent_ids, "to": email},
    )
    return True


async def _load_products(con, product_ids: list[str]) -> list[dict]:
    # in_stock + фото: иначе кнопка «Купить» ведёт на OOS или письмо с плейсхолдерами.
    from app import images
    ids: list[str] = []
    seen: set[str] = set()
    for raw in product_ids:
        pid = str(raw or "").strip()
        if pid and pid not in seen:
            seen.add(pid)
            ids.append(pid)
    if not ids:
        return []
    rows = await con.fetch(
        f"""SELECT product_id, name, price, image_url, product_url FROM products
           WHERE product_id = ANY($1::text[]) AND in_stock
             AND {images.HAS_PHOTO_SQL}""",
        ids,
    )
    by_id = {r["product_id"]: dict(r) for r in rows}
    return [dict(by_id[pid], price=float(by_id[pid]["price"])) for pid in ids if pid in by_id]


def _demo() -> None:
    """Self-check gate-логики (ТЗ 3.3). Порядок: пусто→нет в каталоге→email→заказ→отписка→кап."""
    assert cart_gate(True, True, False, False, False) is None          # всё ок → слать
    assert cart_gate(False, True, False, False, False) == "empty_cart"
    # Товары есть, но ни одного нет в каталоге → письмо было бы пустым.
    assert cart_gate(True, True, False, False, False, products_found=False) == "unknown_products"
    assert cart_gate(False, True, False, False, False, products_found=False) == "empty_cart"
    assert cart_gate(True, False, False, False, False) == "no_email"
    assert cart_gate(True, True, False, False, False, has_consent=False) == "no_consent"
    assert cart_gate(True, True, True, False, False) == "order_placed"  # заказ перебивает
    assert cart_gate(True, True, False, False, True) == "unsubscribed"
    assert cart_gate(True, True, False, True, False) == "cooldown"
    # Заказ важнее капа и отписки (проверяем приоритет).
    assert cart_gate(True, True, True, True, True) == "order_placed"
    # Синтетический id анонима: регистронезависим и идемпотентен.
    assert anon_user_id("Foo@Bar.ru") == anon_user_id(" foo@bar.ru ") == "anon:foo@bar.ru"
    # valid_email: отсекаем мусор на границе доверия, пропускаем нормальные адреса.
    assert valid_email("a@b.ru") and valid_email(" user.name+x@mail.example.com ")
    assert not valid_email(None) and not valid_email("") and not valid_email("noatsign")
    assert not valid_email("a@b") and not valid_email("a b@c.ru") and not valid_email("a@@b.ru")
    # Письмо с промокодом ведёт в МАГАЗИН, а не на домен сервиса рассылок: регресс сюда
    # посылает покупателя на 404 домена рассылок. Явный site → ассерт ловит подмену.
    prize = _wheel_prize_html("GROSTER5", "Скидка 5%", site="https://shop.example/")
    assert 'href="https://shop.example"' in prize    # хвостовой / срезан
    assert settings.public_base_url.rstrip("/") not in prize
    assert "GROSTER5" in prize and "Скидка 5%" in prize
    print("cart._demo OK")


if __name__ == "__main__":
    _demo()
