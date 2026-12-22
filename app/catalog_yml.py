"""Каталог из YML-выгрузки витрины (groster.me/anyquery).

1С pull остаётся отдельным источником. Этот модуль нужен, когда 1С не настроена:
витрина шлёт product_id как GUID из YML, и без импорта каждый cart-ping возвращает
их в unknown — письмо о брошенной корзине тогда не из чего собрать.
"""
from __future__ import annotations

import asyncio
import urllib.request

from app import import_xml
from app.config import settings
from app.import_yml import MAX_BYTES

_TIMEOUT_SEC = 180


def feed_url() -> str:
    return (settings.catalog_yml_url or "").strip()


def configured() -> bool:
    return bool(feed_url())


def _download(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "grosterhit-catalog"})
    with urllib.request.urlopen(req, timeout=_TIMEOUT_SEC) as resp:
        data = resp.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError(f"YML больше {MAX_BYTES // (1024 * 1024)} МБ")
    if not data:
        raise ValueError("пустой YML")
    return data


async def sync_catalog(con) -> int:
    """Скачать YML, разобрать и upsert'нуть каталог. Возвращает число товаров."""
    url = feed_url()
    if not url:
        return 0
    data = await asyncio.to_thread(_download, url)
    parsed = import_xml.parse(data)
    counts = await import_xml.import_all(con, parsed)
    return int(counts.get("products") or 0)
