"""Точка входа. Поднимает пул БД на старте, отдаёт /health с реальным пингом."""
from __future__ import annotations

import time
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app import app_settings, auth, db, users
from app.admin import router as admin_router
from app.analytics import router as analytics_router
from app.cart import router as cart_router
from app.feeds import router as feeds_router
from app.images import router as images_router
from app.users import router as users_router


@asynccontextmanager
async def lifespan(_: FastAPI):
    await db.connect()
    # Адреса и домены из админки поверх .env. Не фатально: без них работаем на значениях
    # .env, а вот упавший старт означал бы 502 на всей витрине из-за одной настройки.
    try:
        async with db.pool().acquire() as con:
            await app_settings.load_site(con)
    except Exception as e:  # noqa: BLE001 — БД/таблица недоступна: логируем и живём на .env
        print(f"[startup] настройки адресов не прочитаны ({type(e).__name__}): работаем на .env")
    try:
        await users.ensure_schema()
        if settings.admin_password and await users.user_count() == 0:
            await users.bootstrap_admin(settings.admin_username, settings.admin_password)
    except Exception as e:  # noqa: BLE001 — без таблицы вход остаётся на паре из .env
        print(f"[startup] учётки админки не подготовлены ({type(e).__name__}: {e})")
    try:
        from app.import_leads import ensure_schema as ensure_lead_schema
        async with db.pool().acquire() as con:
            await ensure_lead_schema(con)
    except Exception as e:  # noqa: BLE001 — список лидов подождёт миграцию 010
        print(f"[startup] колонки лидов LeadHit не подготовлены ({type(e).__name__}: {e})")
    # Почта: типичная поломка — URL http://mailer:8080 при host-network mailer.
    try:
        from urllib.parse import urlparse
        from app.config import settings as env
        import urllib.request
        murl = (env.mailer_service_url or "").strip()
        if murl:
            host = (urlparse(murl).hostname or "").lower()
            if host == "mailer":
                print("[startup] WARN: MAILER_SERVICE_URL указывает на hostname «mailer» — "
                      "при network_mode:host mailer так не резолвится. "
                      "Нужен http://host.docker.internal:8080 + MAILER_HOST_IP. "
                      "См. deploy/check-mail.sh")
            else:
                try:
                    urllib.request.urlopen(murl.rstrip("/") + "/health", timeout=3).read()
                    print(f"[startup] mailer OK {murl}")
                except Exception as me:  # noqa: BLE001
                    print(f"[startup] WARN: mailer недоступен ({murl}): "
                          f"{type(me).__name__}: {me} — bash deploy/check-mail.sh")
    except Exception as e:  # noqa: BLE001
        print(f"[startup] mailer probe skipped: {type(e).__name__}")
    yield
    await db.disconnect()


app = FastAPI(title="GrosterHit", lifespan=lifespan)

# Витрины, с которых сайт шлёт события. Держим здесь, а не только в поле админки:
# тестовый стенд на другом домене, и пока его нет в списке — браузер режет cart-ping.
STOREFRONT_ORIGINS = (
    "https://groster.me",
    "https://www.groster.me",
    "https://groster-dev.vertical-tech.ru",
)

# Кэш адресов свой у каждого воркера. Подтягиваем список из БД не реже раза в 5 секунд,
# иначе «Сохранить» в админке обновляет только тот процесс, который принял запрос.
_CORS_REFRESH_SEC = 5.0
_cors_refresh_at = 0.0


def origin_allowed(origin: str, raw: str) -> bool:
    """Пустой список — любой origin (дев). Иначе список из админки плюс витрины выше.

    Сравниваем scheme://host: путь в сохранённом адресе («/e») браузер в Origin не кладёт.
    """
    origin = app_settings.normalize_origin(origin)
    allowed = [o for o in (app_settings.normalize_origin(p) for p in (raw or "").split(",")) if o]
    if not allowed:
        return True
    return bool(origin) and (origin in allowed or origin in STOREFRONT_ORIGINS)


async def _refresh_site_cache() -> None:
    global _cors_refresh_at
    now = time.monotonic()
    if now - _cors_refresh_at < _CORS_REFRESH_SEC:
        return
    _cors_refresh_at = now
    if db._pool is None:
        return
    try:
        async with db.pool().acquire() as con:
            await app_settings.load_site(con)
    except Exception as e:  # noqa: BLE001 — CORS не должен падать из-за временного сбоя БД
        print(f"[cors] список доменов не обновлён ({type(e).__name__})")


class DynamicCORS(CORSMiddleware):
    """Домены витрины правятся в админке («Интеграция»). Пустой список — любой origin."""

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            await _refresh_site_cache()
        await super().__call__(scope, receive, send)

    def is_allowed_origin(self, origin: str) -> bool:
        return origin_allowed(origin, app_settings.site()["cors_origins"])


# CORS для триггер-сниппета: cart-ping шлётся кросс-доменно с groster.me.
# credentials не нужны — session_id едет в теле, а не в cookie сервиса.
# allow_origins непустой и без "*" — иначе Starlette зашьёт заголовок "*" на старте и
# is_allowed_origin спрашивать не будет.
app.add_middleware(
    DynamicCORS,
    allow_origins=["https://dynamic.invalid"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type"],
)

# Гейт админки: /admin* доступен только с валидной сессией (см. app/auth.py).
# Пустой ADMIN_PASSWORD и нет учёток → вход отключён (дев / за NPM Basic Auth).
# После входа проверяем доступ к разделу по роли пользователя.
@app.middleware("http")
async def admin_gate(request, call_next):
    path = request.url.path
    if not path.startswith("/admin"):
        return await call_next(request)
    needed = await users.auth_required()
    if needed:
        user = await users.current_user(request)
        if user is None:
            return auth.unauthorized(request)
    else:
        user = users.virtual_admin()
    request.state.admin_user = user
    if not users.has_access(user, users.required_perm(path)):
        if "text/html" in request.headers.get("accept", "") and path in ("/admin", "/admin/"):
            return await call_next(request)
        return auth.forbidden()
    return await call_next(request)


app.include_router(auth.router)
app.include_router(feeds_router)
app.include_router(cart_router)
app.include_router(analytics_router)
app.include_router(images_router)
app.include_router(users_router)
app.include_router(admin_router)


@app.get("/health")
async def health() -> dict:
    one = await db.pool().fetchval("SELECT 1")
    return {"status": "ok", "db": one == 1}


def _demo() -> None:
    """Пустой список пускает всех; заполненный — админку и известные витрины, не чужой сайт."""
    assert origin_allowed("https://evil.example", "")
    listed = "https://groster.me,https://www.groster.me"
    assert origin_allowed("https://groster.me", listed)
    assert origin_allowed("https://groster-dev.vertical-tech.ru", listed)
    assert origin_allowed("https://groster-dev.vertical-tech.ru/", listed)
    # Хвост пути в сохранённом списке не должен отрезать настоящий Origin браузера.
    assert origin_allowed(
        "https://groster-dev.vertical-tech.ru",
        "https://groster-dev.vertical-tech.ru/e, https://www.groster-dev.vertical-tech.ru",
    )
    assert app_settings.normalize_origin_list(
        "https://groster-dev.vertical-tech.ru/e, https://www.groster-dev.vertical-tech.ru"
    ) == "https://groster-dev.vertical-tech.ru,https://www.groster-dev.vertical-tech.ru"
    assert not origin_allowed("https://evil.example", listed)
    print("main._demo OK")


if __name__ == "__main__":
    _demo()
