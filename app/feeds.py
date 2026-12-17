"""Приём фидов от заказчика/магазина (Этап 0.1). Идемпотентные upsert'ы.

Форматы соответствуют контракту роадмапа. Если заказчик отдаёт CSV/другой транспорт —
меняется только парсер на входе, схема БД остаётся.
"""
from __future__ import annotations

import json
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from app import db, images, postsale

router = APIRouter(prefix="/feeds", tags=["feeds"])


class Category(BaseModel):
    category_id: str
    name: str
    sort_order: int


class Product(BaseModel):
    product_id: str
    name: str
    price: float
    image_url: Optional[str] = None
    category_id: str
    product_url: str
    in_stock: bool = True
    tags: list[str] = []  # членство в фидах: Новинка/Топ/Сопутствующий


class Top5Row(BaseModel):
    category_id: str
    position: int
    product_id: str


class OrderItem(BaseModel):
    product_id: str
    category_id: str
    price: float
    qty: int = 1


class Order(BaseModel):
    order_id: str
    user_id: str
    email: Optional[str] = None
    order_date: str  # ISO8601
    status: str
    items: list[OrderItem]


class Subscriber(BaseModel):
    user_id: str
    email: Optional[str] = None
    is_unsubscribed: bool = False
    consent_at: Optional[str] = None  # ISO8601; 152-ФЗ
    last_purchase_at: Optional[str] = None
    last_purchase_category_id: Optional[str] = None


# --- Ядро upsert'ов (принимают соединение) — переиспользуется endpoint'ами и XML-импортом. ---

async def upsert_subscribers_rows(con, rows: list[Subscriber]) -> None:
    await con.executemany(
        """INSERT INTO subscribers(user_id, email, is_unsubscribed, consent_at,
                                   last_purchase_at, last_purchase_category_id)
           VALUES($1, $2, $3, $4::text::timestamptz, $5::text::timestamptz, $6)
           ON CONFLICT (user_id) DO UPDATE SET
             email = EXCLUDED.email,
             is_unsubscribed = EXCLUDED.is_unsubscribed,
             consent_at = EXCLUDED.consent_at,
             last_purchase_at = EXCLUDED.last_purchase_at,
             last_purchase_category_id = EXCLUDED.last_purchase_category_id""",
        [(s.user_id, s.email, s.is_unsubscribed, s.consent_at,
          s.last_purchase_at, s.last_purchase_category_id) for s in rows],
    )


# Разделитель тегов внутри текстового массива unnest. В названиях тегов его нет.
_TAG_SEP = "\x1f"
_UPSERT_CHUNK = 2000


async def upsert_products_rows(con, rows: list[Product]) -> None:
    """Пачечный upsert. Один executemany на десятки тысяч строк не укладывается
    в таймаут прокси; unnest пишет пачку одним запросом.

    Повтор product_id в одном срезе схлопываем (последний побеждает): PostgreSQL
    не даёт ON CONFLICT задеть одну строку дважды в одном INSERT.
    """
    by_id: dict[str, Product] = {}
    for p in rows:
        by_id[p.product_id] = p
    rows = list(by_id.values())
    if not rows:
        return
    sql = """INSERT INTO products(product_id, name, price, image_url,
                                  category_id, product_url, in_stock, tags, updated_at)
             SELECT product_id, name, price, image_url, category_id, product_url, in_stock,
                    CASE WHEN tags_s = '' THEN '{}'::text[] ELSE string_to_array(tags_s, chr(31)) END,
                    now()
             FROM unnest($1::text[], $2::text[], $3::numeric[], $4::text[],
                         $5::text[], $6::text[], $7::bool[], $8::text[])
                  AS u(product_id, name, price, image_url, category_id,
                       product_url, in_stock, tags_s)
             ON CONFLICT (product_id) DO UPDATE SET
               name = EXCLUDED.name, price = EXCLUDED.price,
               -- COALESCE: выгрузка без картинки не затирает уже известную ссылку —
               -- один товар приходит из нескольких фидов, и у «сопутствующих» фото нет.
               -- ponytail: обратная сторона — снять фото импортом больше нельзя, только
               -- прислать новое; понадобится очистка — заводить явный признак «фото нет».
               image_url = COALESCE(EXCLUDED.image_url, products.image_url),
               category_id = EXCLUDED.category_id,
               product_url = EXCLUDED.product_url, in_stock = EXCLUDED.in_stock,
               -- union-merge тегов: товар накапливает членство в фидах (Новинка+Топ и т.п.)
               tags = COALESCE((SELECT array_agg(DISTINCT x)
                                FROM unnest(products.tags || EXCLUDED.tags) AS x), '{}'),
               updated_at = now()"""
    for i in range(0, len(rows), _UPSERT_CHUNK):
        part = rows[i:i + _UPSERT_CHUNK]
        await con.execute(
            sql,
            [p.product_id for p in part],
            [p.name for p in part],
            [p.price for p in part],
            # image_url — через images.proxied: выгрузка всем ставит .png, часть файлов на
            # static лежит как .jpg (см. app/images.py). Сети тут нет, только подмена префикса.
            [images.proxied(p.image_url, p.product_id) for p in part],
            [p.category_id for p in part],
            [p.product_url for p in part],
            [p.in_stock for p in part],
            [_TAG_SEP.join(p.tags) for p in part],
        )


async def upsert_top5_rows(con, rows: list[Top5Row]) -> None:
    # Полная замена: присылается актуальный срез целиком.
    async with con.transaction():
        await con.execute("TRUNCATE top5_by_category")
        await con.executemany(
            """INSERT INTO top5_by_category(category_id, position, product_id, updated_at)
               VALUES($1, $2, $3, now())""",
            [(r.category_id, r.position, r.product_id) for r in rows],
        )


@router.put("/subscribers")
async def upsert_subscribers(rows: list[Subscriber]) -> dict:
    async with db.pool().acquire() as con:
        await upsert_subscribers_rows(con, rows)
    return {"upserted": len(rows)}


@router.put("/categories")
async def upsert_categories(rows: list[Category]) -> dict:
    async with db.pool().acquire() as con:
        await con.executemany(
            """INSERT INTO categories(category_id, name, sort_order)
               VALUES($1, $2, $3)
               ON CONFLICT (category_id) DO UPDATE
               SET name = EXCLUDED.name, sort_order = EXCLUDED.sort_order""",
            [(c.category_id, c.name, c.sort_order) for c in rows],
        )
    return {"upserted": len(rows)}


@router.put("/products")
async def upsert_products(rows: list[Product]) -> dict:
    async with db.pool().acquire() as con:
        await upsert_products_rows(con, rows)
    return {"upserted": len(rows)}


@router.put("/top5")
async def upsert_top5(rows: list[Top5Row]) -> dict:
    async with db.pool().acquire() as con:
        await upsert_top5_rows(con, rows)
    return {"replaced": len(rows)}


@router.put("/orders")
async def upsert_orders(rows: list[Order]) -> dict:
    async with db.pool().acquire() as con:
        await con.executemany(
            """INSERT INTO orders(order_id, user_id, email, order_date, status, items)
               VALUES($1, $2, $3, $4::text::timestamptz, $5, $6::jsonb)
               ON CONFLICT (order_id) DO UPDATE SET
                 status = EXCLUDED.status, items = EXCLUDED.items,
                 email = EXCLUDED.email""",
            [(o.order_id, o.user_id, o.email, o.order_date, o.status,
              json.dumps([i.model_dump() for i in o.items])) for o in rows],
        )
        # Триггер Постпродажи: ставим отложенную задачу на +N дней (идемпотентно).
        await postsale.enqueue_for_orders(con, rows)
    return {"upserted": len(rows)}
