"""Учётки админки: роли, доступы к разделам, хеш пароля, CRUD.

Не путать с subscribers — это покупатели магазина. Здесь сотрудники, которые
входят в /admin. Пароль хранится как pbkdf2-sha256 (stdlib), без новых зависимостей.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
from typing import Any, Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import activity_log, db
from app.config import settings

router = APIRouter(prefix="/admin", tags=["users"])

PBKDF2_ITERS = 200_000
USERNAME_RE = re.compile(r"^[a-z0-9._-]{3,32}$")
MIN_PASSWORD = 8

# Разделы админки = пункты меню. overview всегда полезен как точка входа.
PERMISSIONS: list[dict[str, str]] = [
    {"id": "overview", "group": "Обзор", "label": "Рабочий стол",
     "hint": "Статус работы, база лидов, три рассылки и последние письма"},
    {"id": "leads", "group": "Лиды", "label": "Лиды",
     "hint": "База подписчиков и карточка лида"},
    {"id": "services", "group": "Инструменты", "label": "Авторассылки",
     "hint": "Сценарии, параметры, тест и ручной запуск"},
    {"id": "feeds", "group": "Инструменты", "label": "Товарные рекомендации",
     "hint": "Каталог, топ-5, импорт и синхронизация"},
    {"id": "templates", "group": "Инструменты", "label": "Шаблоны писем",
     "hint": "Библиотека и конструктор писем"},
    {"id": "wheel", "group": "Инструменты", "label": "Колесо фортуны",
     "hint": "Призы, веса и тексты колеса"},
    {"id": "report", "group": "Отчёты", "label": "Эффективность",
     "hint": "Атрибуция дохода и выгрузка CSV"},
    {"id": "analytics", "group": "Отчёты", "label": "Аналитика",
     "hint": "KPI и тренды по дням и часам"},
    {"id": "emails", "group": "Отчёты", "label": "Журнал писем",
     "hint": "История отправок и превью письма"},
    {"id": "settings", "group": "Система", "label": "Настройки",
     "hint": "Почта, параметры, интеграции и диагностические логи"},
    {"id": "integration", "group": "Система", "label": "Интеграция",
     "hint": "Код для сайта, домены и самопроверка"},
    {"id": "users", "group": "Система", "label": "Пользователи",
     "hint": "Создание учёток, роли и доступы"},
]
PERM_IDS = tuple(p["id"] for p in PERMISSIONS)
ALL_PERMS = list(PERM_IDS)

ROLES: dict[str, dict[str, Any]] = {
    "admin": {
        "label": "Администратор",
        "hint": "Полный доступ, включая пользователей и настройки",
        "permissions": ALL_PERMS,
    },
    "manager": {
        "label": "Менеджер",
        "hint": "Рассылки, лиды, шаблоны и отчёты — без системных настроек",
        "permissions": [
            "overview", "leads", "services", "feeds", "templates", "wheel",
            "report", "analytics", "emails",
        ],
    },
    "analyst": {
        "label": "Аналитик",
        "hint": "Просмотр лидов, отчётов и журнала писем",
        "permissions": ["overview", "leads", "report", "analytics", "emails"],
    },
    "operator": {
        "label": "Оператор",
        "hint": "Лиды, авторассылки, шаблоны и журнал писем",
        "permissions": ["overview", "leads", "services", "templates", "emails"],
    },
    "custom": {
        "label": "Свой набор",
        "hint": "Доступы отмечаются вручную",
        "permissions": ["overview"],
    },
}

# Какие разделы открывают конкретный путь API. None — любой вошедший.
# Кортеж — достаточно одного из перечисленных доступов.
_PATH_RULES: list[tuple[str, Any]] = [
    ("/admin/users", "users"),
    ("/admin/me", None),
    ("/admin/conn", None),
    ("/admin/uploads", None),
    ("/admin/vendor", None),
    ("/admin/activity-log", "settings"),
    ("/admin/settings", "settings"),
    ("/admin/mail", "settings"),
    ("/admin/onec", "settings"),
    ("/admin/selftest", "integration"),
    ("/admin/integration", ("integration", "overview")),
    ("/admin/leads", "leads"),
    ("/admin/lead/", "leads"),
    ("/admin/audience", ("leads", "overview", "analytics")),
    ("/admin/import-leads", "leads"),
    ("/admin/scenario-meta", "services"),
    ("/admin/scenario/", "services"),
    ("/admin/services-summary", "services"),
    ("/admin/run/", "services"),
    ("/admin/config", ("services", "overview")),
    ("/admin/queue", ("overview", "services")),
    ("/admin/recommendations", "feeds"),
    ("/admin/catalog", "feeds"),
    ("/admin/compute-top5", "feeds"),
    ("/admin/sync-catalog", "feeds"),
    ("/admin/sync-yml", "feeds"),
    ("/admin/import-xml", "feeds"),
    ("/admin/import-json", "feeds"),
    ("/admin/feeds-status", ("overview", "feeds")),
    ("/admin/kpi", ("overview", "analytics")),
    ("/admin/trends/", "analytics"),
    ("/admin/report/", "report"),
    ("/admin/logs", ("emails", "overview")),
    ("/admin/templates", "templates"),
    ("/admin/template-settings", "templates"),
    ("/admin/template/", "templates"),
    ("/admin/upload", "templates"),
    ("/admin/wheel", "wheel"),
]


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITERS)
    return f"pbkdf2${PBKDF2_ITERS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        kind, iters, salt_hex, hash_hex = stored.split("$", 3)
        if kind != "pbkdf2":
            return False
        dk = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), bytes.fromhex(salt_hex), int(iters))
        return hmac.compare_digest(dk.hex(), hash_hex)
    except Exception:  # noqa: BLE001 — битая запись = отказ, без деталей наружу
        return False


def normalize_username(raw: str) -> str:
    return (raw or "").strip().lower()


def validate_username(username: str) -> Optional[str]:
    if not USERNAME_RE.match(username):
        return "логин: 3–32 символа, латиница, цифры, точка, дефис или подчёркивание"
    return None


def validate_password(password: str) -> Optional[str]:
    if len(password or "") < MIN_PASSWORD:
        return f"пароль не короче {MIN_PASSWORD} символов"
    return None


def clean_permissions(raw: Any) -> list[str]:
    if not isinstance(raw, (list, tuple)):
        return []
    seen = []
    for item in raw:
        pid = str(item)
        if pid in PERM_IDS and pid not in seen:
            seen.append(pid)
    return seen


def permissions_for(role: str, custom: Any = None) -> list[str]:
    if role == "admin":
        return list(ALL_PERMS)
    if role == "custom":
        perms = clean_permissions(custom)
        return perms or ["overview"]
    meta = ROLES.get(role)
    if not meta:
        return ["overview"]
    return list(meta["permissions"])


def required_perm(path: str) -> Any:
    """Какой доступ нужен для пути. None — любой вошедший. False — путь не из правил, пускаем HTML."""
    if path in ("/admin", "/admin/"):
        return None
    for prefix, perm in _PATH_RULES:
        if path == prefix or path.startswith(prefix.rstrip("/") + "/") or path.startswith(prefix):
            return perm
    return None


def has_access(user: dict, needed: Any) -> bool:
    if needed is None:
        return True
    perms = set(user.get("permissions") or [])
    if user.get("role") == "admin":
        return True
    if isinstance(needed, (tuple, list)):
        return any(p in perms for p in needed)
    return needed in perms


def public_user(row) -> dict:
    role = row["role"]
    perms = permissions_for(role, list(row["permissions"] or []))
    return {
        "id": int(row["id"]),
        "username": row["username"],
        "display_name": row["display_name"] or row["username"],
        "role": role,
        "role_label": ROLES.get(role, {}).get("label", role),
        "permissions": perms,
        "is_active": bool(row["is_active"]),
        "last_login_at": row["last_login_at"].isoformat() if row["last_login_at"] else None,
        "created_at": row["created_at"].isoformat() if row["created_at"] else None,
        "updated_at": row["updated_at"].isoformat() if row["updated_at"] else None,
    }


def virtual_admin() -> dict:
    """Дев без пароля: вход выключен, считаем текущего человека администратором."""
    return {
        "id": 0,
        "username": settings.admin_username or "admin",
        "display_name": "Администратор",
        "role": "admin",
        "role_label": ROLES["admin"]["label"],
        "permissions": list(ALL_PERMS),
        "is_active": True,
        "last_login_at": None,
        "created_at": None,
        "updated_at": None,
        "auth_disabled": True,
    }


async def table_ready(con=None) -> bool:
    sql = "SELECT to_regclass('public.admin_users') IS NOT NULL"
    try:
        if con is not None:
            return bool(await con.fetchval(sql))
        return bool(await db.pool().fetchval(sql))
    except Exception:  # noqa: BLE001
        return False


async def ensure_schema() -> None:
    """Таблица на старте: прод мог ещё не применить миграцию 009."""
    await db.pool().execute(
        """CREATE TABLE IF NOT EXISTS admin_users (
             id            BIGSERIAL PRIMARY KEY,
             username      TEXT NOT NULL UNIQUE,
             display_name  TEXT NOT NULL DEFAULT '',
             password_hash TEXT NOT NULL,
             role          TEXT NOT NULL DEFAULT 'operator'
                           CHECK (role IN ('admin', 'manager', 'analyst', 'operator', 'custom')),
             permissions   TEXT[] NOT NULL DEFAULT '{}',
             is_active     BOOLEAN NOT NULL DEFAULT TRUE,
             last_login_at TIMESTAMPTZ,
             created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
             updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
           )""")
    await db.pool().execute(
        "CREATE INDEX IF NOT EXISTS admin_users_role_idx ON admin_users(role)")
    await db.pool().execute(
        "CREATE INDEX IF NOT EXISTS admin_users_active_idx ON admin_users(is_active)")


async def user_count() -> int:
    if not await table_ready():
        return 0
    return int(await db.pool().fetchval("SELECT count(*) FROM admin_users") or 0)


async def auth_required() -> bool:
    """Вход нужен, если задан ADMIN_PASSWORD или в базе уже есть учётки."""
    if settings.admin_password:
        return True
    return (await user_count()) > 0


async def get_by_username(username: str):
    if not await table_ready():
        return None
    return await db.pool().fetchrow(
        "SELECT * FROM admin_users WHERE username = $1", normalize_username(username))


async def get_by_id(uid: int):
    return await db.pool().fetchrow("SELECT * FROM admin_users WHERE id = $1", uid)


async def bootstrap_admin(username: str, password: str) -> Optional[dict]:
    """Первый вход по ADMIN_USERNAME/ADMIN_PASSWORD заводит администратора в БД."""
    if not password or not await table_ready():
        return None
    if await user_count() > 0:
        return None
    uname = normalize_username(username) or "admin"
    if validate_username(uname):
        uname = "admin"
    row = await db.pool().fetchrow(
        """INSERT INTO admin_users(username, display_name, password_hash, role, permissions)
           VALUES($1, $2, $3, 'admin', $4)
           RETURNING *""",
        uname, "Администратор", hash_password(password), ALL_PERMS)
    await activity_log.write(
        level="info", source="admin", event="user_bootstrap",
        message=f"создан первый администратор {uname}",
        details={"username": uname},
    )
    return public_user(row)


async def authenticate(username: str, password: str) -> Optional[dict]:
    """Проверка логина. Сначала учётки в БД; пустая таблица — вход из .env и bootstrap."""
    uname = normalize_username(username)
    row = await get_by_username(uname)
    if row is not None:
        if not row["is_active"]:
            return None
        if not verify_password(password, row["password_hash"]):
            return None
        await db.pool().execute(
            "UPDATE admin_users SET last_login_at = now() WHERE id = $1", row["id"])
        fresh = await get_by_id(row["id"])
        return public_user(fresh)
    # Пустая таблица: пускаем пару из окружения и сразу сохраняем администратора.
    if (await user_count()) == 0 and settings.admin_password:
        ok_user = hmac.compare_digest(uname, normalize_username(settings.admin_username))
        ok_pwd = hmac.compare_digest(password, settings.admin_password)
        if ok_user and ok_pwd:
            created = await bootstrap_admin(uname, password)
            if created:
                await db.pool().execute(
                    "UPDATE admin_users SET last_login_at = now() WHERE id = $1", created["id"])
                return created
            return virtual_admin()
    return None


async def current_user(request: Request) -> Optional[dict]:
    from app import auth
    if not await auth_required():
        return virtual_admin()
    username = auth.session_username(request)
    if not username:
        return None
    row = await get_by_username(username)
    if row is not None:
        if not row["is_active"]:
            return None
        return public_user(row)
    # Сессия ещё от env-логина, учёток нет — пускаем как админа.
    if (await user_count()) == 0 and hmac.compare_digest(
            normalize_username(username), normalize_username(settings.admin_username)):
        return virtual_admin()
    return None


async def _admin_count(exclude_id: Optional[int] = None) -> int:
    if exclude_id is None:
        return int(await db.pool().fetchval(
            "SELECT count(*) FROM admin_users WHERE role = 'admin' AND is_active") or 0)
    return int(await db.pool().fetchval(
        """SELECT count(*) FROM admin_users
           WHERE role = 'admin' AND is_active AND id <> $1""", exclude_id) or 0)


def _deny(reason: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"ok": False, "reason": reason}, status_code=status)


async def _actor(request: Request) -> dict:
    user = getattr(request.state, "admin_user", None)
    if user:
        return user
    found = await current_user(request)
    return found or virtual_admin()


@router.get("/me")
async def me(request: Request) -> dict:
    user = await current_user(request)
    if user is None:
        return JSONResponse({"ok": False, "reason": "unauthorized"}, status_code=401)
    return {"ok": True, "user": user, "roles": _roles_meta(), "permissions": PERMISSIONS}


@router.get("/conn")
async def conn_status() -> dict:
    """Короткий статус связи для шапки — без URL 1С и прочих деталей интеграции."""
    async with db.pool().acquire() as con:
        last_ping = await con.fetchval("SELECT max(last_ping_at) FROM cart_sessions")
        sessions_today = await con.fetchval(
            "SELECT count(*) FROM cart_sessions WHERE last_ping_at >= date_trunc('day', now())")
        try:
            hits = await con.fetchrow(
                """SELECT max(last_at) AS last_script_at,
                          COALESCE(sum(hits) FILTER (WHERE day >= current_date - 1), 0)
                            AS script_hits_2d
                   FROM script_hits""")
        except Exception:  # noqa: BLE001
            hits = {"last_script_at": None, "script_hits_2d": 0}
    return {
        "last_ping_at": last_ping.isoformat() if last_ping else None,
        "sessions_today": int(sessions_today or 0),
        "last_script_at": hits["last_script_at"].isoformat() if hits["last_script_at"] else None,
        "script_hits_2d": int(hits["script_hits_2d"] or 0),
    }


def _roles_meta() -> list[dict]:
    return [{
        "id": rid, "label": meta["label"], "hint": meta["hint"],
        "permissions": list(meta["permissions"]) if rid != "admin" else list(ALL_PERMS),
    } for rid, meta in ROLES.items()]


@router.get("/users/meta")
async def users_meta() -> dict:
    return {"roles": _roles_meta(), "permissions": PERMISSIONS}


@router.get("/users")
async def list_users(q: Optional[str] = None, role: Optional[str] = None,
                     status: Optional[str] = None) -> dict:
    needle = (q or "").strip() or None
    role_f = role if role in ROLES else None
    rows = await db.pool().fetch(
        """SELECT * FROM admin_users
           WHERE ($1::text IS NULL OR username ILIKE '%'||$1||'%'
                  OR display_name ILIKE '%'||$1||'%')
             AND ($2::text IS NULL OR role = $2)
             AND ($3::text IS NULL
                  OR ($3 = 'active' AND is_active)
                  OR ($3 = 'disabled' AND NOT is_active))
           ORDER BY is_active DESC, role = 'admin' DESC, lower(display_name), username""",
        needle, role_f, status if status in ("active", "disabled") else None,
    )
    stats = await db.pool().fetchrow(
        """SELECT count(*) AS total,
                  count(*) FILTER (WHERE is_active) AS active,
                  count(*) FILTER (WHERE NOT is_active) AS disabled,
                  count(*) FILTER (WHERE role = 'admin' AND is_active) AS admins
           FROM admin_users""")
    return {
        "items": [public_user(r) for r in rows],
        "stats": {k: int(stats[k] or 0) for k in ("total", "active", "disabled", "admins")},
    }


@router.get("/users/{uid}")
async def get_user(uid: int) -> dict:
    row = await get_by_id(uid)
    if row is None:
        return {"ok": False, "reason": "пользователь не найден"}
    return {"ok": True, "user": public_user(row)}


@router.post("/users")
async def create_user(request: Request, body: dict) -> dict:
    actor = await _actor(request)
    username = normalize_username(str(body.get("username") or ""))
    display = str(body.get("display_name") or "").strip()[:80]
    password = str(body.get("password") or "")
    role = str(body.get("role") or "operator")
    if role not in ROLES:
        return _deny("неизвестная роль")
    err = validate_username(username) or validate_password(password)
    if err:
        return _deny(err)
    perms = permissions_for(role, body.get("permissions"))
    if role == "custom" and not clean_permissions(body.get("permissions")):
        return _deny("для своего набора отметьте хотя бы один раздел")
    if not display:
        display = username
    try:
        row = await db.pool().fetchrow(
            """INSERT INTO admin_users(username, display_name, password_hash, role, permissions, is_active)
               VALUES($1, $2, $3, $4, $5, $6) RETURNING *""",
            username, display, hash_password(password), role, perms,
            bool(body.get("is_active", True)))
    except Exception as e:  # noqa: BLE001
        if "unique" in str(e).lower() or "duplicate" in str(e).lower():
            return _deny("такой логин уже занят")
        raise
    await activity_log.write(
        level="info", source="admin", event="user_created",
        message=f"{actor.get('username')}: создан пользователь {username} ({role})",
        details={"username": username, "role": role, "by": actor.get("username")},
    )
    return {"ok": True, "user": public_user(row)}


@router.put("/users/{uid}")
async def update_user(uid: int, request: Request, body: dict) -> dict:
    actor = await _actor(request)
    row = await get_by_id(uid)
    if row is None:
        return _deny("пользователь не найден", 404)
    display = str(body.get("display_name") if "display_name" in body else row["display_name"] or "").strip()[:80]
    role = str(body.get("role") or row["role"])
    if role not in ROLES:
        return _deny("неизвестная роль")
    perms = permissions_for(role, body.get("permissions") if "permissions" in body else row["permissions"])
    if role == "custom" and not clean_permissions(
            body.get("permissions") if "permissions" in body else row["permissions"]):
        return _deny("для своего набора отметьте хотя бы один раздел")
    is_active = bool(body["is_active"]) if "is_active" in body else bool(row["is_active"])
    # Нельзя снять последнего активного администратора — иначе в админку никто не войдёт.
    was_admin = row["role"] == "admin" and row["is_active"]
    stays_admin = role == "admin" and is_active
    if was_admin and not stays_admin and (await _admin_count(exclude_id=uid)) == 0:
        return _deny("нельзя снять последнего администратора")
    if not display:
        display = row["username"]
    updated = await db.pool().fetchrow(
        """UPDATE admin_users
           SET display_name = $2, role = $3, permissions = $4, is_active = $5, updated_at = now()
           WHERE id = $1 RETURNING *""",
        uid, display, role, perms, is_active)
    await activity_log.write(
        level="info", source="admin", event="user_updated",
        message=f"{actor.get('username')}: обновлён пользователь {row['username']}",
        details={"username": row["username"], "role": role, "is_active": is_active,
                 "by": actor.get("username")},
    )
    return {"ok": True, "user": public_user(updated)}


@router.post("/users/{uid}/password")
async def set_password(uid: int, request: Request, body: dict) -> dict:
    actor = await _actor(request)
    row = await get_by_id(uid)
    if row is None:
        return _deny("пользователь не найден", 404)
    password = str(body.get("password") or "")
    err = validate_password(password)
    if err:
        return _deny(err)
    await db.pool().execute(
        "UPDATE admin_users SET password_hash = $2, updated_at = now() WHERE id = $1",
        uid, hash_password(password))
    await activity_log.write(
        level="info", source="admin", event="user_password",
        message=f"{actor.get('username')}: сменён пароль {row['username']}",
        details={"username": row["username"], "by": actor.get("username")},
    )
    return {"ok": True}


@router.post("/users/{uid}/delete")
async def delete_user(uid: int, request: Request) -> dict:
    actor = await _actor(request)
    row = await get_by_id(uid)
    if row is None:
        return _deny("пользователь не найден", 404)
    if actor.get("id") and int(actor["id"]) == int(uid):
        return _deny("нельзя удалить свою учётку")
    if row["role"] == "admin" and row["is_active"] and (await _admin_count(exclude_id=uid)) == 0:
        return _deny("нельзя удалить последнего администратора")
    await db.pool().execute("DELETE FROM admin_users WHERE id = $1", uid)
    await activity_log.write(
        level="warn", source="admin", event="user_deleted",
        message=f"{actor.get('username')}: удалён пользователь {row['username']}",
        details={"username": row["username"], "by": actor.get("username")},
    )
    return {"ok": True}


def generate_password(n: int = 12) -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
    return "".join(secrets.choice(alphabet) for _ in range(n))


def _demo() -> None:
    h = hash_password("secret-pass")
    assert verify_password("secret-pass", h)
    assert not verify_password("wrong", h)
    assert not verify_password("secret-pass", "broken")
    assert validate_username("ivan.petrov") is None
    assert validate_username("ab") is not None
    assert permissions_for("admin") == ALL_PERMS
    assert "users" not in permissions_for("manager")
    assert permissions_for("custom", ["leads", "nope"]) == ["leads"]
    assert required_perm("/admin") is None
    assert required_perm("/admin/users") == "users"
    assert required_perm("/admin/users/3") == "users"
    admin = {"role": "admin", "permissions": ALL_PERMS}
    analyst = {"role": "analyst", "permissions": permissions_for("analyst")}
    assert has_access(admin, "users")
    assert not has_access(analyst, "users")
    assert has_access(analyst, ("emails", "overview"))
    print("users._demo OK")


if __name__ == "__main__":
    _demo()
