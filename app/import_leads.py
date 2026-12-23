"""Импорт лидов из CSV-выгрузок LeadHit.

LeadHit отдаёт одну и ту же таблицу («Имя;Фамилия;Почта;…») в нескольких срезах:
общая база, не отписаны, отписаны, читают письма, переходят по ссылкам, совершили заказ.
Модуль склеивает срезы по email/телефону и пишет профиль + флаги, по которым
авторассылки решают, кому можно слать.

Правила рассылки после импорта:
- отписанные → is_unsubscribed, письма не уходят;
- не отписанные с email → consent_at (они уже были в рассылке LeadHit);
- совершили заказ → has_order и last_purchase_at (Best Offer: интервал «после покупки»);
- читают / кликают → opened_emails / clicked_links (сегменты в админке).
Повторный импорт не снимает отписку, уже стоящую в нашей базе.
Тот же человек не создаётся второй раз: сначала ищем по email, затем по user_id,
затем по телефону, если телефон указывает ровно на одного лида.
"""
from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Iterable, Optional

# LeadHit пишет даты как 27.04.2022 15:24 — местное время магазина (Волгоград / Москва).
_MSK = timezone(timedelta(hours=3))
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_JUNK_EMAIL_RE = re.compile(
    r"(^test([._+-].*)?@)|(@test\.)|(@example\.)|(^testing@)|(@1111\.ru$)|"
    r"(^12test@)|(^ordertest@)|(@test\.ru$)",
    re.I,
)
_PHONE_DIGITS = re.compile(r"\D+")

KIND_GENERAL = "general"
KIND_SUBSCRIBED = "subscribed"
KIND_UNSUBSCRIBED = "unsubscribed"
KIND_OPENED = "opened"
KIND_CLICKED = "clicked"
KIND_ORDERED = "ordered"
KINDS = (
    KIND_GENERAL, KIND_SUBSCRIBED, KIND_UNSUBSCRIBED,
    KIND_OPENED, KIND_CLICKED, KIND_ORDERED,
)
KIND_LABELS = {
    KIND_GENERAL: "Общая база",
    KIND_SUBSCRIBED: "Не отписаны",
    KIND_UNSUBSCRIBED: "Отписаны",
    KIND_OPENED: "Читают письма",
    KIND_CLICKED: "Переходят по ссылкам",
    KIND_ORDERED: "Совершили заказ",
}

_STATUS_RANK = {"постоянный": 3, "контакт": 2, "новый": 1}


@dataclass
class LeadHitRow:
    name: str = ""
    email: str = ""
    phone: str = ""
    phone_digits: str = ""
    city: str = ""
    region: str = ""
    address: str = ""
    visits: int = 0
    status: str = ""
    seen_at: Optional[datetime] = None


@dataclass
class LeadProfile:
    user_id: str
    email: Optional[str] = None
    name: str = ""
    phone: str = ""
    city: str = ""
    region: str = ""
    address: str = ""
    visits: int = 0
    lead_status: str = ""
    first_seen_at: Optional[datetime] = None
    last_seen_at: Optional[datetime] = None
    last_order_at: Optional[datetime] = None
    is_unsubscribed: bool = False
    consent_at: Optional[datetime] = None
    opened_emails: bool = False
    clicked_links: bool = False
    has_order: bool = False
    junk: bool = False
    kinds: set[str] = field(default_factory=set)


def detect_kind(filename: str) -> Optional[str]:
    """Срез LeadHit по имени файла. None — имя не распознано."""
    n = (filename or "").lower().replace("ё", "е")
    n = n.replace("_", " ").replace("-", " ")
    if "не отпис" in n or "неотпис" in n:
        return KIND_SUBSCRIBED
    if "отпис" in n:
        return KIND_UNSUBSCRIBED
    if "ссылк" in n or "переход" in n:
        return KIND_CLICKED
    if "читают" in n or "открыв" in n:
        return KIND_OPENED
    if "заказ" in n or "совершил" in n:
        return KIND_ORDERED
    if "общая" in n or "groster.me leads" in n or n.endswith("leads.csv") or " leads" in n:
        return KIND_GENERAL
    if "general" in n or "subscribed" in n or "unsubscribed" in n:
        if "unsubscribed" in n:
            return KIND_UNSUBSCRIBED
        if "subscribed" in n:
            return KIND_SUBSCRIBED
        return KIND_GENERAL
    if "clicked" in n:
        return KIND_CLICKED
    if "opened" in n:
        return KIND_OPENED
    if "ordered" in n:
        return KIND_ORDERED
    return None


def normalize_email(raw: str) -> str:
    return (raw or "").strip().lower()


def valid_email(email: str) -> bool:
    return bool(email) and bool(_EMAIL_RE.match(email))


def is_junk_email(email: str) -> bool:
    return bool(email) and bool(_JUNK_EMAIL_RE.search(email))


def normalize_phone(raw: str) -> tuple[str, str]:
    """Вернуть (как в выгрузке, только цифры). Короткий мусор отбрасываем."""
    display = (raw or "").strip()
    digits = _PHONE_DIGITS.sub("", display)
    if digits.startswith("8") and len(digits) == 11:
        digits = "7" + digits[1:]
    if len(digits) < 10:
        return display, ""
    return display, digits


def parse_seen_at(raw: str) -> Optional[datetime]:
    s = (raw or "").strip()
    if not s:
        return None
    for fmt in ("%d.%m.%Y %H:%M", "%d.%m.%Y %H:%M:%S", "%d.%m.%Y"):
        try:
            return datetime.strptime(s, fmt).replace(tzinfo=_MSK)
        except ValueError:
            continue
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=_MSK)
    except ValueError:
        return None


def _decode(data: bytes | str) -> str:
    if isinstance(data, str):
        return data.lstrip("\ufeff")
    for enc in ("utf-8-sig", "utf-8", "cp1251"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def parse_csv(data: bytes | str) -> list[LeadHitRow]:
    """Разобрать CSV LeadHit. Пустые строки без почты, телефона и имени пропускаем."""
    text = _decode(data)
    sample = text[:4096]
    delim = ";" if sample.count(";") >= sample.count(",") else ","
    reader = csv.DictReader(io.StringIO(text), delimiter=delim)
    if not reader.fieldnames:
        raise ValueError("CSV без заголовка")
    fields = {(f or "").strip().lower(): f for f in reader.fieldnames}

    def col(*names: str) -> Optional[str]:
        for n in names:
            if n in fields:
                return fields[n]
        return None

    c_first = col("имя", "name", "first_name")
    c_last = col("фамилия", "last_name")
    c_email = col("почта", "email", "e-mail")
    c_phone = col("телефон", "phone")
    c_city = col("город", "city")
    c_region = col("регион", "region")
    c_addr = col("адрес", "address")
    c_visits = col("визитов", "visits")
    c_status = col("статус", "status")
    c_seen = col("дата появления", "дата", "created_at")
    if not c_email and not c_phone:
        raise ValueError("в CSV нет колонки «Почта» или «Телефон»")

    rows: list[LeadHitRow] = []
    for raw in reader:
        first = (raw.get(c_first) or "").strip() if c_first else ""
        last = (raw.get(c_last) or "").strip() if c_last else ""
        name = " ".join(p for p in (first, last) if p).strip()
        email = normalize_email(raw.get(c_email) or "") if c_email else ""
        phone, digits = normalize_phone(raw.get(c_phone) or "") if c_phone else ("", "")
        if email and not valid_email(email):
            email = ""
        if not email and not digits and not name:
            continue
        visits = 0
        if c_visits:
            try:
                visits = max(0, int(str(raw.get(c_visits) or "0").strip() or 0))
            except ValueError:
                visits = 0
        rows.append(LeadHitRow(
            name=name,
            email=email,
            phone=phone,
            phone_digits=digits,
            city=(raw.get(c_city) or "").strip() if c_city else "",
            region=(raw.get(c_region) or "").strip() if c_region else "",
            address=(raw.get(c_addr) or "").strip() if c_addr else "",
            visits=visits,
            status=(raw.get(c_status) or "").strip() if c_status else "",
            seen_at=parse_seen_at(raw.get(c_seen) or "") if c_seen else None,
        ))
    return rows


def _better_text(old: str, new: str) -> str:
    if not new:
        return old
    if not old:
        return new
    return new if len(new) > len(old) else old


def _better_status(old: str, new: str) -> str:
    if not new:
        return old
    if not old:
        return new
    return new if _STATUS_RANK.get(new.lower(), 0) > _STATUS_RANK.get(old.lower(), 0) else old


def _touch(profile: LeadProfile, row: LeadHitRow, kind: str) -> None:
    profile.kinds.add(kind)
    profile.name = _better_text(profile.name, row.name)
    profile.phone = _better_text(profile.phone, row.phone)
    profile.city = _better_text(profile.city, row.city)
    profile.region = _better_text(profile.region, row.region)
    profile.address = _better_text(profile.address, row.address)
    profile.visits = max(profile.visits, row.visits)
    profile.lead_status = _better_status(profile.lead_status, row.status)
    if row.email:
        profile.email = row.email
    if row.seen_at:
        if profile.first_seen_at is None or row.seen_at < profile.first_seen_at:
            profile.first_seen_at = row.seen_at
        if profile.last_seen_at is None or row.seen_at > profile.last_seen_at:
            profile.last_seen_at = row.seen_at
        if kind == KIND_ORDERED:
            if profile.last_order_at is None or row.seen_at > profile.last_order_at:
                profile.last_order_at = row.seen_at


def merge_segments(files: dict[str, bytes | str]) -> list[LeadProfile]:
    """Склеить срезы LeadHit в уникальные профили.

    `files` — kind → содержимое CSV. Неизвестные ключи отвергаем.
    """
    unknown = [k for k in files if k not in KINDS]
    if unknown:
        raise ValueError("неизвестный срез: " + ", ".join(unknown))
    if not files:
        raise ValueError("нет файлов для импорта")

    parsed = {kind: parse_csv(blob) for kind, blob in files.items()}
    profiles: dict[str, LeadProfile] = {}
    phone_to_email: dict[str, str] = {}

    # Сначала email-строки, потом телефонные — чтобы телефон без почты приклеился
    # к уже известному email, если такой телефон встречался вместе с почтой.
    ordered_kinds = [k for k in KINDS if k in parsed]
    email_rows: list[tuple[str, LeadHitRow]] = []
    phone_rows: list[tuple[str, LeadHitRow]] = []
    for kind in ordered_kinds:
        for row in parsed[kind]:
            if row.email:
                email_rows.append((kind, row))
                if row.phone_digits:
                    phone_to_email.setdefault(row.phone_digits, row.email)
            elif row.phone_digits:
                phone_rows.append((kind, row))

    def get_profile(key: str, row: LeadHitRow) -> LeadProfile:
        p = profiles.get(key)
        if p is None:
            if row.email:
                uid = "anon:" + row.email
            else:
                uid = "phone:" + row.phone_digits
            p = LeadProfile(user_id=uid, email=row.email or None, phone=row.phone)
            profiles[key] = p
        return p

    for kind, row in email_rows:
        _touch(get_profile("e:" + row.email, row), row, kind)
    for kind, row in phone_rows:
        email = phone_to_email.get(row.phone_digits)
        if email:
            _touch(get_profile("e:" + email, row), row, kind)
        else:
            _touch(get_profile("p:" + row.phone_digits, row), row, kind)

    subscribed = {r.email for r in parsed.get(KIND_SUBSCRIBED, []) if r.email}
    unsubscribed = {r.email for r in parsed.get(KIND_UNSUBSCRIBED, []) if r.email}
    opened = {r.email for r in parsed.get(KIND_OPENED, []) if r.email}
    clicked = {r.email for r in parsed.get(KIND_CLICKED, []) if r.email}
    ordered = {r.email for r in parsed.get(KIND_ORDERED, []) if r.email}
    ordered_phones = {r.phone_digits for r in parsed.get(KIND_ORDERED, []) if r.phone_digits}
    have_sub_lists = KIND_SUBSCRIBED in parsed or KIND_UNSUBSCRIBED in parsed

    out: list[LeadProfile] = []
    for p in profiles.values():
        email = p.email or ""
        p.junk = is_junk_email(email)
        p.clicked_links = bool(email) and email in clicked
        # Клик без пикселя всё равно значит, что письмо открывали.
        p.opened_emails = bool(email) and (email in opened or email in clicked)
        _, digits = normalize_phone(p.phone)
        p.has_order = (bool(email) and email in ordered) or (bool(digits) and digits in ordered_phones)
        if p.has_order and p.last_order_at is None:
            p.last_order_at = p.last_seen_at or p.first_seen_at

        if email and email in unsubscribed:
            p.is_unsubscribed = True
        elif email and email in subscribed:
            p.is_unsubscribed = False
        elif have_sub_lists and email:
            # Есть списки отписки, а адреса нет ни в одном — не считаем подписанным.
            p.is_unsubscribed = True
        else:
            p.is_unsubscribed = False

        # Не отписанные с живым email уже получали письма LeadHit — фиксируем согласие
        # датой появления. Отписанным и тестовым ящикам consent не ставим: рассылка их не берёт.
        if email and not p.is_unsubscribed and not p.junk:
            p.consent_at = p.first_seen_at or datetime.now(_MSK)
        else:
            p.consent_at = None
        if p.junk:
            p.is_unsubscribed = True
        out.append(p)
    return out


def mailing_eligible(p: LeadProfile) -> bool:
    """Можно ли слать авторассылку: email, согласие, не отписан, не тестовый ящик."""
    return bool(p.email) and not p.is_unsubscribed and p.consent_at is not None and not p.junk


async def ensure_schema(con=None) -> None:
    """Колонки профиля/сегментов: прод мог ещё не применить миграцию 010."""
    from app import db
    executor = con or db.pool()
    stmts = [
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS name TEXT",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS phone TEXT",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS city TEXT",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS region TEXT",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS address TEXT",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS visits INT NOT NULL DEFAULT 0",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS lead_status TEXT",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMPTZ",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS opened_emails BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS clicked_links BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS has_order BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS lead_source TEXT",
        "CREATE INDEX IF NOT EXISTS subscribers_email_lower_idx ON subscribers (lower(email)) WHERE email IS NOT NULL",
        "CREATE INDEX IF NOT EXISTS subscribers_phone_idx ON subscribers (phone) WHERE phone IS NOT NULL",
        "CREATE INDEX IF NOT EXISTS subscribers_opened_idx ON subscribers (opened_emails) WHERE opened_emails",
        "CREATE INDEX IF NOT EXISTS subscribers_clicked_idx ON subscribers (clicked_links) WHERE clicked_links",
        "CREATE INDEX IF NOT EXISTS subscribers_has_order_idx ON subscribers (has_order) WHERE has_order",
    ]
    for sql in stmts:
        await executor.execute(sql)


_SUBSCRIBER_MATCH = """user_id, email, is_unsubscribed, consent_at, last_purchase_at,
                          wheel_spun_at"""

# Телефон в выгрузке пишут и как +7, и как 8, и с пробелами. Сравниваем цифры.
_PHONE_DIGITS_SQL = """CASE
    WHEN regexp_replace(coalesce(phone, ''), '\\D', '', 'g') ~ '^8[0-9]{10}$'
      THEN '7' || substr(regexp_replace(phone, '\\D', '', 'g'), 2)
    ELSE regexp_replace(coalesce(phone, ''), '\\D', '', 'g')
END"""


async def _matches_by_phone(con, digits: str) -> list:
    if not digits:
        return []
    return await con.fetch(
        f"""SELECT {_SUBSCRIBER_MATCH}
              FROM subscribers
             WHERE user_id = $2
                OR (phone IS NOT NULL AND phone <> '' AND {_PHONE_DIGITS_SQL} = $1)
             ORDER BY user_id""",
        digits, "phone:" + digits,
    )


async def find_existing(con, profile: LeadProfile):
    """Найти уже записанного лида, чтобы новая выгрузка обновила его, а не создала дубль.

    Порядок: email без учёта регистра, затем user_id, затем телефон.
    Телефон склеивает только однозначный случай:
    - у лида ещё нет email, а в новой строке email появился;
    - строка без email, и этот телефон есть ровно у одного лида.
    Один телефон у нескольких разных email — разные люди, их не склеиваем.
    """
    existing = None
    if profile.email:
        existing = await con.fetchrow(
            f"""SELECT {_SUBSCRIBER_MATCH}
                  FROM subscribers WHERE lower(email) = $1
                  ORDER BY (user_id = $2) DESC, user_id
                  LIMIT 1""",
            profile.email, profile.user_id,
        )
    if existing is None:
        existing = await con.fetchrow(
            f"""SELECT {_SUBSCRIBER_MATCH}
                  FROM subscribers WHERE user_id = $1""",
            profile.user_id,
        )
    if existing is not None:
        return existing

    _, digits = normalize_phone(profile.phone)
    rows = await _matches_by_phone(con, digits)
    if profile.email:
        bare = [r for r in rows if not r["email"]]
        return bare[0] if len(bare) == 1 else None
    if len(rows) == 1:
        return rows[0]
    bare = [r for r in rows if not r["email"]]
    if len(bare) == 1:
        return bare[0]
    return None


async def apply_profiles(con, profiles: Iterable[LeadProfile]) -> dict:
    """Записать профили. Совпадение: email, user_id, затем однозначный телефон.

    Отписку в нашей базе не снимаем. consent_at не затираем более поздней датой.
    last_purchase_at двигаем только вперёд и только если в выгрузке был заказ.
    """
    inserted = updated = 0
    for p in profiles:
        existing = await find_existing(con, p)
        uid = existing["user_id"] if existing else p.user_id
        keep_unsub = bool(existing and existing["is_unsubscribed"]) or p.is_unsubscribed
        consent = p.consent_at
        if existing and existing["consent_at"] is not None:
            consent = existing["consent_at"]
        if keep_unsub:
            # Отписанному новые письма не открываем; старую дату согласия не трогаем.
            consent = existing["consent_at"] if existing else None
        last_purchase = p.last_order_at if p.has_order else None
        if existing and existing["last_purchase_at"] is not None:
            if last_purchase is None or existing["last_purchase_at"] > last_purchase:
                last_purchase = existing["last_purchase_at"]

        await con.execute(
            """INSERT INTO subscribers(
                   user_id, email, is_unsubscribed, consent_at, last_purchase_at,
                   name, phone, city, region, address, visits, lead_status,
                   first_seen_at, last_seen_at, opened_emails, clicked_links,
                   has_order, lead_source)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'leadhit')
               ON CONFLICT (user_id) DO UPDATE SET
                 email = COALESCE(EXCLUDED.email, subscribers.email),
                 is_unsubscribed = subscribers.is_unsubscribed OR EXCLUDED.is_unsubscribed,
                 consent_at = CASE
                     WHEN subscribers.is_unsubscribed OR EXCLUDED.is_unsubscribed
                       THEN subscribers.consent_at
                     ELSE COALESCE(subscribers.consent_at, EXCLUDED.consent_at)
                 END,
                 last_purchase_at = CASE
                     WHEN EXCLUDED.last_purchase_at IS NULL THEN subscribers.last_purchase_at
                     WHEN subscribers.last_purchase_at IS NULL THEN EXCLUDED.last_purchase_at
                     ELSE GREATEST(subscribers.last_purchase_at, EXCLUDED.last_purchase_at)
                 END,
                 name = COALESCE(NULLIF(EXCLUDED.name, ''), subscribers.name),
                 phone = COALESCE(NULLIF(EXCLUDED.phone, ''), subscribers.phone),
                 city = COALESCE(NULLIF(EXCLUDED.city, ''), subscribers.city),
                 region = COALESCE(NULLIF(EXCLUDED.region, ''), subscribers.region),
                 address = COALESCE(NULLIF(EXCLUDED.address, ''), subscribers.address),
                 visits = GREATEST(subscribers.visits, EXCLUDED.visits),
                 lead_status = COALESCE(NULLIF(EXCLUDED.lead_status, ''), subscribers.lead_status),
                 first_seen_at = CASE
                     WHEN EXCLUDED.first_seen_at IS NULL THEN subscribers.first_seen_at
                     WHEN subscribers.first_seen_at IS NULL THEN EXCLUDED.first_seen_at
                     ELSE LEAST(subscribers.first_seen_at, EXCLUDED.first_seen_at)
                 END,
                 last_seen_at = CASE
                     WHEN EXCLUDED.last_seen_at IS NULL THEN subscribers.last_seen_at
                     WHEN subscribers.last_seen_at IS NULL THEN EXCLUDED.last_seen_at
                     ELSE GREATEST(subscribers.last_seen_at, EXCLUDED.last_seen_at)
                 END,
                 opened_emails = subscribers.opened_emails OR EXCLUDED.opened_emails,
                 clicked_links = subscribers.clicked_links OR EXCLUDED.clicked_links,
                 has_order = subscribers.has_order OR EXCLUDED.has_order,
                 lead_source = COALESCE(subscribers.lead_source, EXCLUDED.lead_source)""",
            uid, p.email, keep_unsub, consent, last_purchase,
            p.name, p.phone, p.city, p.region, p.address, p.visits, p.lead_status,
            p.first_seen_at, p.last_seen_at, p.opened_emails, p.clicked_links,
            p.has_order,
        )
        if existing:
            updated += 1
        else:
            inserted += 1
    return {"inserted": inserted, "updated": updated, "total": inserted + updated}


async def import_files(con, files: dict[str, bytes | str]) -> dict:
    await ensure_schema(con)
    profiles = merge_segments(files)
    counts = await apply_profiles(con, profiles)
    summary = summarize(profiles)
    summary.update(counts)
    return summary


def summarize(profiles: list[LeadProfile]) -> dict:
    emails = [p for p in profiles if p.email]
    return {
        "profiles": len(profiles),
        "with_email": len(emails),
        "phone_only": sum(1 for p in profiles if not p.email and p.phone),
        "unsubscribed": sum(1 for p in emails if p.is_unsubscribed),
        "mailable": sum(1 for p in profiles if mailing_eligible(p)),
        "opened": sum(1 for p in profiles if p.opened_emails),
        "clicked": sum(1 for p in profiles if p.clicked_links),
        "ordered": sum(1 for p in profiles if p.has_order),
        "junk": sum(1 for p in emails if p.junk),
        "mailable_opened": sum(1 for p in profiles if mailing_eligible(p) and p.opened_emails),
        "mailable_clicked": sum(1 for p in profiles if mailing_eligible(p) and p.clicked_links),
        "mailable_ordered": sum(1 for p in profiles if mailing_eligible(p) and p.has_order),
    }


def preview_uploads(items: list[dict]) -> dict:
    """Раскладка файлов по срезам LeadHit до записи в базу."""
    mapped = []
    unknown = []
    seen: dict[str, str] = {}
    for item in items:
        name = str(item.get("name") or "")
        text = item.get("text")
        kind = item.get("kind") or detect_kind(name)
        row = {"name": name, "kind": kind, "label": KIND_LABELS.get(kind or "", "не распознан"),
               "rows": 0, "emails": 0}
        if text is not None:
            try:
                parsed = parse_csv(text)
                row["rows"] = len(parsed)
                row["emails"] = len({r.email for r in parsed if r.email})
            except ValueError as e:
                row["error"] = str(e)
        if kind not in KINDS:
            unknown.append(name or "?")
        elif kind in seen:
            row["error"] = f"срез «{KIND_LABELS[kind]}» уже занят файлом {seen[kind]}"
        else:
            seen[kind] = name
        mapped.append(row)
    missing = [k for k in KINDS if k not in seen]
    return {
        "files": mapped,
        "unknown": unknown,
        "missing": missing,
        "missing_labels": [KIND_LABELS[k] for k in missing],
        "ready": not unknown and not any(f.get("error") for f in mapped) and bool(seen),
    }


def classify_uploads(items: list[dict]) -> dict[str, str]:
    """[{name, text|kind}] → kind → csv text. Явный kind в элементе важнее имени файла."""
    files: dict[str, str] = {}
    unknown: list[str] = []
    for item in items:
        name = str(item.get("name") or "")
        text = item.get("text")
        if text is None:
            raise ValueError(f"файл {name or '?'}: пустое содержимое")
        kind = item.get("kind") or detect_kind(name)
        if kind not in KINDS:
            unknown.append(name or "?")
            continue
        files[kind] = text if isinstance(text, str) else _decode(text)
    if unknown:
        raise ValueError(
            "не понял срез LeadHit по имени файла: " + ", ".join(unknown)
            + ". Нужны имена вроде «Общая база», «Не отписаны», «Отписаны», "
            "«Читают письма», «Переходят по ссылкам», «Совершили заказ»."
        )
    if not files:
        raise ValueError("нет распознанных CSV")
    return files


def _demo() -> None:
    header = "Имя;Фамилия;Почта;Телефон;Страна;Регион;Город;Адрес;Визитов;Статус;Дата появления\n"
    general = header + (
        "Анна;Лидова;anna@mail.ru;+7 (900) 111-22-33;;;Волгоград;ул. Мира 1;3;Новый;01.05.2022 10:00\n"
        "Борис;;boris@mail.ru;79002223344;;;;;1;Новый;02.05.2022 11:00\n"
        ";;;79003334455;;;;;1;Новый;03.05.2022 12:00\n"
        "Тест;;test@test.ru;;;;;;1;Новый;04.05.2022 13:00\n"
        ";;;;;;;;1;Новый;05.05.2022 14:00\n"
        "Анна;Лидова;anna@mail.ru;+7 (900) 111-22-33;;;Волгоград;;8;Постоянный;10.06.2023 09:00\n"
    )
    subscribed = header + (
        "Анна;Лидова;anna@mail.ru;+7 (900) 111-22-33;;;Волгоград;ул. Мира 1;3;Новый;01.05.2022 10:00\n"
        "Тест;;test@test.ru;;;;;;1;Новый;04.05.2022 13:00\n"
    )
    unsubscribed = header + (
        "Борис;;boris@mail.ru;79002223344;;;;;1;Новый;02.05.2022 11:00\n"
    )
    opened = header + (
        "Анна;Лидова;anna@mail.ru;;;;;;3;Новый;01.05.2022 10:00\n"
    )
    clicked = header + (
        "Анна;Лидова;anna@mail.ru;;;;;;3;Новый;01.05.2022 10:00\n"
    )
    ordered = header + (
        "Анна;Лидова;anna@mail.ru;;;;;;3;Новый;12.07.2024 18:30\n"
        ";;;79003334455;;;;;2;Новый;12.07.2024 18:40\n"
    )
    assert detect_kind("НЕ отписаны-Таблица 1.csv") == KIND_SUBSCRIBED
    assert detect_kind("Отписаны-Таблица 1.csv") == KIND_UNSUBSCRIBED
    assert detect_kind("Общая база-groster.me leads.csv") == KIND_GENERAL
    assert detect_kind("Переходят по ссылкам -Таблица 1.csv") == KIND_CLICKED
    assert detect_kind("Читают письма-Таблица 1.csv") == KIND_OPENED
    assert detect_kind("Совершили заказ-Таблица 1.csv") == KIND_ORDERED
    preview = preview_uploads([
        {"name": "Общая база-groster.me leads.csv", "text": general},
        {"name": "НЕ отписаны-Таблица 1.csv", "text": subscribed},
        {"name": "Отписаны-Таблица 1.csv", "text": unsubscribed},
        {"name": "Читают письма-Таблица 1.csv", "text": opened},
        {"name": "Переходят по ссылкам -Таблица 1.csv", "text": clicked},
        {"name": "Совершили заказ-Таблица 1.csv", "text": ordered},
    ])
    assert preview["ready"] and not preview["missing"]
    assert {f["kind"] for f in preview["files"]} == set(KINDS)

    profiles = merge_segments({
        KIND_GENERAL: general,
        KIND_SUBSCRIBED: subscribed,
        KIND_UNSUBSCRIBED: unsubscribed,
        KIND_OPENED: opened,
        KIND_CLICKED: clicked,
        KIND_ORDERED: ordered,
    })
    by_email = {p.email: p for p in profiles if p.email}
    anna = by_email["anna@mail.ru"]
    boris = by_email["boris@mail.ru"]
    junk = by_email["test@test.ru"]
    assert mailing_eligible(anna) and anna.clicked_links and anna.opened_emails and anna.has_order
    assert anna.visits == 8 and anna.lead_status == "Постоянный"
    assert anna.last_order_at and anna.last_order_at.year == 2024
    assert boris.is_unsubscribed and not mailing_eligible(boris)
    assert junk.is_unsubscribed and junk.junk and not mailing_eligible(junk)
    phone_only = [p for p in profiles if not p.email]
    assert len(phone_only) == 1 and phone_only[0].user_id == "phone:79003334455"
    # Телефон из среза «совершили заказ» без почты всё равно помечаем как покупателя.
    assert phone_only[0].has_order is True
    s = summarize(profiles)
    assert s["mailable"] == 1 and s["unsubscribed"] == 2 and s["clicked"] == 1
    # 8XXXXXXXXXX и +7 — один телефон: иначе повторная выгрузка плодит дубль.
    assert normalize_phone("8 (900) 333-44-55")[1] == normalize_phone("+7 900 333-44-55")[1]
    print("import_leads._demo OK")


async def _demo_db() -> None:
    """Проверка на живой БД: повтор и смена телефона/email обновляют лида, а не плодят строку.

    Пишет во временной транзакции и откатывает её, рабочая база не меняется.
    """
    from app import db

    header = "Имя;Фамилия;Почта;Телефон;Страна;Регион;Город;Адрес;Визитов;Статус;Дата появления\n"
    phone_only = header + "Ната;;;8 (900) 333-44-55;;;;Волгоград;;1;Новый;01.05.2022 10:00\n"
    with_email = header + "Ната;Лидова;nata-dedup@mail.ru;+7 900 333-44-55;;;;Волгоград;;3;Контакт;02.06.2023 11:00\n"
    phone_again = header + ";;;+7 (900) 333-44-55;;;;;4;Новый;03.07.2024 12:00\n"
    shared = header + (
        "Аня;;anya-dedup@mail.ru;79005556677;;;;Волгоград;;1;Новый;01.05.2022 10:00\n"
        "Оля;;olya-dedup@mail.ru;79005556677;;;;Волгоград;;1;Новый;01.05.2022 10:00\n"
    )
    shared_phone = header + ";;;79005556677;;;;;1;Новый;01.05.2022 10:00\n"
    case_csv = header + "Новое;;NATA-DEDUP@MAIL.RU;+7 900 333-44-55;;;Волгоград;;9;Постоянный;04.08.2024 09:00\n"

    await db.connect()
    try:
        async with db.pool().acquire() as con:
            tx = con.transaction()
            await tx.start()
            try:
                before = await con.fetchval("SELECT count(*) FROM subscribers")
                created = await import_files(con, {KIND_GENERAL: phone_only})
                assert created["inserted"] == 1
                again = await import_files(con, {KIND_GENERAL: phone_only})
                assert again["inserted"] == 0 and again["updated"] == 1

                promoted = await import_files(
                    con, {KIND_GENERAL: with_email, KIND_SUBSCRIBED: with_email}
                )
                assert promoted["inserted"] == 0 and promoted["updated"] == 1
                row = await con.fetchrow(
                    "SELECT user_id, email FROM subscribers WHERE user_id = 'phone:79003334455'"
                )
                assert row["email"] == "nata-dedup@mail.ru"
                assert await con.fetchval(
                    "SELECT count(*) FROM subscribers WHERE lower(email) = 'nata-dedup@mail.ru'"
                ) == 1

                ordered = await import_files(con, {KIND_ORDERED: phone_again})
                assert ordered["inserted"] == 0 and ordered["updated"] == 1
                assert await con.fetchval(
                    "SELECT has_order FROM subscribers WHERE lower(email) = 'nata-dedup@mail.ru'"
                )

                cased = await import_files(con, {KIND_GENERAL: case_csv})
                assert cased["inserted"] == 0 and cased["updated"] == 1
                assert await con.fetchval(
                    "SELECT visits FROM subscribers WHERE lower(email) = 'nata-dedup@mail.ru'"
                ) == 9

                await import_files(con, {KIND_GENERAL: shared})
                ambiguous = await import_files(con, {KIND_ORDERED: shared_phone})
                # Телефон общий у двух email — строка без почты остаётся отдельным лидом.
                assert ambiguous["inserted"] == 1
                assert await con.fetchval("SELECT count(*) FROM subscribers") == before + 4
            finally:
                await tx.rollback()
        left = await db.pool().fetchval(
            """SELECT count(*) FROM subscribers
                WHERE lower(email) IN ('nata-dedup@mail.ru', 'anya-dedup@mail.ru', 'olya-dedup@mail.ru')
                   OR user_id IN ('phone:79003334455', 'phone:79005556677')"""
        )
        assert left == 0
    finally:
        await db.disconnect()
    print("import_leads._demo_db OK")


async def _cli(argv: list[str]) -> None:
    """Загрузить каталог CSV: python -m app.import_leads /path/to/csv-dir"""
    from pathlib import Path

    from app import db

    if len(argv) < 2 or argv[1] in ("-h", "--help"):
        print("usage: python -m app.import_leads <csv-dir-or-file> [...]")
        raise SystemExit(2)
    items = []
    for raw in argv[1:]:
        path = Path(raw)
        paths = sorted(path.glob("*.csv")) if path.is_dir() else [path]
        for p in paths:
            items.append({"name": p.name, "text": p.read_bytes()})
    files = classify_uploads(items)
    await db.connect()
    try:
        async with db.pool().acquire() as con:
            async with con.transaction():
                summary = await import_files(con, files)
        print(summary)
    finally:
        await db.disconnect()


if __name__ == "__main__":
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == "--db-check":
        import asyncio
        asyncio.run(_demo_db())
    elif len(sys.argv) > 1:
        import asyncio
        asyncio.run(_cli(sys.argv))
    else:
        _demo()
