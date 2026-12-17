"""Автозагрузка каталога из YML-фида витрины.

По умолчанию https://groster.me/anyquery — та же выгрузка, что уходит в поиск.
offer id совпадает с data-id карточки на groster.me, поэтому product_id в письмах
и в корзине — один и тот же uuid. Разбор — общий import_xml/import_yml, запись —
тот же upsert, что и ручной импорт файла.

Товары, которых нет в свежем срезе, помечаются «нет в наличии»: из подборок они
выпадают, ссылки старых писем и заказов не рвутся. Короткий или схлопнувшийся фид
(обрыв, ошибка выгрузки) каталог не трогает.
"""
from __future__ import annotations

import asyncio
import json
import re
import urllib.error
import urllib.request
from datetime import datetime, timezone

from app.config import settings

# Не даём случайному интервалу в 10 секунд качать 30 МБ без остановки.
MIN_TICK_SEC = 300
# Живой фид — ~17 тысяч товаров. Меньше этой планки считаем обрывом.
MIN_PRODUCTS = 100
# Новый срез меньше половины прошлого успешного — не затираем каталог.
SHRINK_RATIO = 0.5
STATUS_KEY = "product_feed_status"
_DATE_RE = re.compile(br"""<yml_catalog\b[^>]*\bdate=["']([^"']+)["']""")

# URL из админки (app_config) поверх .env. Пустое значение → фолбэк на .env.
_overrides: dict = {}


async def load_overrides(con) -> None:
    global _overrides
    raw = await con.fetchval("SELECT value FROM app_config WHERE key = 'product_feed_url'")
    if raw is None:
        _overrides = {}
        return
    _overrides = {"product_feed_url": json.loads(raw) if isinstance(raw, str) else raw}


def feed_url() -> str:
    override = _overrides.get("product_feed_url")
    url = override if override else settings.product_feed_url
    return (url or "").strip()


def configured() -> bool:
    return bool(feed_url())


def _download(url: str) -> bytes:
    """Скачать фид целиком. Читаем не больше лимита импорта + 1 байт, чтобы поймать обрез."""
    from app.import_xml import MAX_BYTES
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "grosterhit-feed/1.0",
            "Accept": "application/xml, text/xml, */*",
            "Cache-Control": "no-cache",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            return resp.read(MAX_BYTES + 1)
    except urllib.error.HTTPError as e:
        raise ValueError(f"фид ответил HTTP {e.code}") from e
    except urllib.error.URLError as e:
        raise ValueError(f"фид недоступен: {e.reason}") from e


def _feed_date(data: bytes) -> str | None:
    m = _DATE_RE.search(data[:800])
    return m.group(1).decode("utf-8", "replace") if m else None


def prepare(data: bytes, *, previous_count: int | None = None,
            min_products: int = MIN_PRODUCTS) -> dict:
    """Байты фида → структура импорта. ValueError, если срез нельзя применять."""
    from app import import_xml
    parsed = import_xml.parse(data)
    n = len(parsed["products"])
    if n < min_products:
        raise ValueError(f"в фиде {n} товаров (< {min_products}) — каталог не обновляем")
    if (previous_count and previous_count >= min_products
            and n < previous_count * SHRINK_RATIO):
        raise ValueError(
            f"фид схлопнулся: {n} товаров при прошлых {previous_count} — каталог не обновляем")
    parsed["feed_date"] = _feed_date(data)
    return parsed


async def _load_status(con) -> dict:
    raw = await con.fetchval("SELECT value FROM app_config WHERE key = $1", STATUS_KEY)
    if raw is None:
        return {}
    data = json.loads(raw) if isinstance(raw, str) else raw
    return data if isinstance(data, dict) else {}


async def _save_status(con, patch: dict) -> dict:
    prev = await _load_status(con)
    merged = {**prev, **patch}
    if patch.get("ok"):
        merged["last_ok_products"] = patch.get("products")
        merged["last_ok_at"] = patch.get("at")
        merged["error"] = None
    await con.execute(
        """INSERT INTO app_config(key, value) VALUES($1, $2::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value""",
        STATUS_KEY, json.dumps(merged, ensure_ascii=False),
    )
    return merged


async def _last_ok_count(con) -> int | None:
    n = (await _load_status(con)).get("last_ok_products")
    try:
        return int(n) if n else None
    except (TypeError, ValueError):
        return None


async def apply(con, parsed: dict) -> dict:
    """Атомарно: upsert среза и «нет в наличии» у товаров, которых в фиде больше нет."""
    from app import import_xml
    ids = [p.product_id for p in parsed["products"]]
    async with con.transaction():
        counts = await import_xml.import_all(con, parsed)
        marked = await con.fetchval(
            """WITH upd AS (
                 UPDATE products
                    SET in_stock = FALSE, updated_at = now()
                  WHERE in_stock AND NOT (product_id = ANY($1::text[]))
                  RETURNING 1
               ) SELECT count(*) FROM upd""",
            ids,
        )
    counts["marked_out"] = int(marked or 0)
    counts["in_stock"] = sum(1 for p in parsed["products"] if p.in_stock)
    return counts


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


async def sync(con) -> dict | None:
    """Один прогон: скачать фид и обновить каталог. None — URL не задан.

    Ошибку пробрасываем наверх (воркер пишет её в журнал), но статус в app_config
    сохраняем до этого, чтобы админка показала причину.
    """
    from app import activity_log
    await load_overrides(con)
    url = feed_url()
    if not url:
        return None
    try:
        data = await asyncio.to_thread(_download, url)
        parsed = await asyncio.to_thread(
            prepare, data, previous_count=await _last_ok_count(con))
        counts = await apply(con, parsed)
    except Exception as e:
        await _save_status(con, {
            "url": url, "ok": False, "at": _now(),
            "error": f"{type(e).__name__}: {e}"[:500],
        })
        raise
    status = await _save_status(con, {
        "url": url, "ok": True, "at": _now(),
        "products": counts.get("products", 0),
        "categories": counts.get("categories", 0),
        "in_stock": counts.get("in_stock", 0),
        "marked_out": counts.get("marked_out", 0),
        "feed_date": parsed.get("feed_date"),
    })
    await activity_log.write(
        con, level="info", source="import", event="feed_sync_ok",
        message=(f"фид товаров: {counts.get('products', 0)} шт., "
                 f"в наличии {counts.get('in_stock', 0)}, "
                 f"снято {counts.get('marked_out', 0)}"),
        details={"url": url, "imported": counts, "feed_date": parsed.get("feed_date")},
    )
    return status


async def status(con) -> dict:
    """Последний прогон + текущий URL. Для мониторинга в админке."""
    await load_overrides(con)
    st = await _load_status(con)
    url = feed_url()
    st["url"] = url
    st["enabled"] = bool(url)
    return st


_ANYQUERY_SNIPPET = """<?xml version="1.0" encoding="UTF-8"?>
<yml_catalog date="2026-12-17T08:35:45.643Z">
  <shop>
    <name>Гростер</name>
    <categories>
      <category id="4a5c13ce-4f9c-11e9-9e9a-ac1f6b855a52">Контейнеры</category>
    </categories>
    <offers>
      <offer id="0a0a255e-cb2a-11ee-9fb8-ac1f6b855a52" available="false">
        <name>Агрокассета под рассаду</name>
        <url>https://groster.me/product/agrokasseta</url>
        <categoryId>4a5c13ce-4f9c-11e9-9e9a-ac1f6b855a52</categoryId>
        <picture>https://static.groster.me/images/shop/67304082-4919-11f1-9ee8-74563c4adfb9.png</picture>
        <price>2247</price>
        <param name="Code">136420</param>
        <stock id="4a5c13ce-4f9c-11e9-9e9a-ac1f6b855a52">
          <available>true</available><price>2247</price>
        </stock>
      </offer>
      <offer id="73c1d2ad-946c-11e2-ac6a-742f68689961" available="true">
        <name>Крышка</name>
        <url>https://groster.me/product/kryshka</url>
        <price>15</price>
        <categoryId>4a5c13ce-4f9c-11e9-9e9a-ac1f6b855a52</categoryId>
      </offer>
    </offers>
  </shop>
</yml_catalog>""".encode()


def _demo() -> None:
    """Self-check разбора фида и предохранителей (без сети и БД)."""
    parsed = prepare(_ANYQUERY_SNIPPET, min_products=1)
    assert parsed["feed_date"] == "2026-12-17T08:35:45.643Z", parsed["feed_date"]
    by_id = {p.product_id: p for p in parsed["products"]}
    assert set(by_id) == {
        "0a0a255e-cb2a-11ee-9fb8-ac1f6b855a52",
        "73c1d2ad-946c-11e2-ac6a-742f68689961",
    }
    agro = by_id["0a0a255e-cb2a-11ee-9fb8-ac1f6b855a52"]
    assert agro.price == 2247 and agro.in_stock is False
    assert agro.product_url.endswith("/agrokasseta")
    assert agro.image_url and agro.image_url.endswith(".png")
    assert agro.category_id == "4a5c13ce-4f9c-11e9-9e9a-ac1f6b855a52"
    # Два товара при пороге живого фида — отказ, каталог таким срезом не трогаем.
    try:
        prepare(_ANYQUERY_SNIPPET)
        raise AssertionError("короткий фид должен отклоняться")
    except ValueError as e:
        assert "не обновляем" in str(e), e
    # Схлопывание относительно прошлого успешного среза.
    try:
        prepare(_ANYQUERY_SNIPPET, previous_count=10, min_products=1)
        raise AssertionError("схлопнувшийся фид должен отклоняться")
    except ValueError as e:
        assert "схлопнулся" in str(e), e
    # 2 из 3 — ещё не половина, такой срез принимаем.
    assert len(prepare(_ANYQUERY_SNIPPET, previous_count=3, min_products=1)["products"]) == 2
    try:
        prepare(b"")
        raise AssertionError("пустой фид должен падать")
    except ValueError:
        pass
    print("product_feed._demo OK")


if __name__ == "__main__":
    _demo()
