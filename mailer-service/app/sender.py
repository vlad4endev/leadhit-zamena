"""Отправка через sendmail / SMTP-relay + обратный вызов событий в основное приложение."""
from __future__ import annotations

import asyncio
import html as _htmllib
import json
import os
import re
import smtplib
import socket
import ssl
import subprocess
import urllib.request
from email.message import EmailMessage
from email.utils import make_msgid

from app.config import settings
from app import store


# Яндекс/Mail часто показывают text/plain в сниппете. Меню шапки из HTML
# («КаталогКак купить…») туда не пускаем — только приветствие.
_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_NAV_LEAD_RE = re.compile(
    r"^(?:Каталог|Как\s*купить|Компания|Контакты|Главная|О\s*нас|Доставка|Оплата|"
    r"Catalog|Home|Shop|About|Contact|Cart|Menu)+",
    re.I,
)


def _plain_alt_from_html(html: str, limit: int = 800) -> str:
    if not html:
        return "Для просмотра письма включите HTML."
    s = re.sub(r"(?is)<(script|style|title)[^>]*>.*?</\1>", " ", html)
    s = _TAG_RE.sub(" ", s)
    s = _htmllib.unescape(s)
    s = _WS_RE.sub(" ", s).strip()
    for _ in range(8):
        nxt = _NAV_LEAD_RE.sub("", s).lstrip(" \t\r\n·•|-–—")
        if nxt == s:
            break
        s = nxt
    s = _WS_RE.sub(" ", s).strip()
    for stop in (" Купить ", " купить "):
        i = s.find(stop)
        if i > 80:
            s = s[:i].rstrip(" ,.;:")
            break
    if len(s) > limit:
        s = s[:limit].rsplit(" ", 1)[0] + "…"
    return s or "Для просмотра письма включите HTML."


def _provider(cfg: dict) -> str:
    """smtp | sendmail | dev — по конфигу."""
    t = (cfg.get("mail_transport") or "").strip().lower()
    path = cfg.get("sendmail_path") or settings.sendmail_path or "/usr/sbin/sendmail"
    if t == "smtp":
        return "smtp" if cfg.get("smtp_host") else "dev"
    if t == "sendmail":
        return "sendmail" if os.access(path, os.X_OK) else "dev"
    if cfg.get("smtp_host"):
        return "smtp"
    if os.access(path, os.X_OK):
        return "sendmail"
    return "dev"


def provider_name(cfg: dict | None = None) -> str:
    return _provider(cfg or store.config_sync())


def _assert_mta_alive() -> None:
    """sendmail часто возвращает 0 даже при остановленном postfix — ловим «mail system is down»."""
    postqueue = "/usr/sbin/postqueue"
    if not os.access(postqueue, os.X_OK):
        postqueue = "postqueue"
    try:
        q = subprocess.run(
            [postqueue, "-p"], capture_output=True, timeout=10, check=False)
    except FileNotFoundError:
        return
    except Exception:  # noqa: BLE001
        return
    err = (q.stderr or q.stdout or b"").decode(errors="replace").lower()
    if q.returncode != 0 and ("mail system is down" in err or "unavailable" in err):
        raise RuntimeError(
            "sendmail принял письмо, но MTA не запущен (postqueue: mail system is down). "
            "Запустите postfix/exim на сервере и повторите тест.")


# Таймаут на ОДНУ попытку connect к IP. Полный timeout SMTP (30с) на каждый A/AAAA
# давал 1–2 минуты, если первые адреса Яндекса недоступны с VPS.
_CONNECT_TRY_SEC = 5.0


def _connect_ipv4_first(host: str, port: int, timeout: float) -> socket.socket:
    """TCP с приоритетом IPv4.

    В Docker bridge часто нет IPv6-маршрута: getaddrinfo отдаёт AAAA первым →
    OSError 101 Network is unreachable, хотя с хоста тот же SMTP доступен по IPv4.
    """
    per_try = min(_CONNECT_TRY_SEC, float(timeout) if timeout else _CONNECT_TRY_SEC)
    errors: list[tuple[str, OSError]] = []
    for family in (socket.AF_INET, socket.AF_INET6):
        label = "IPv4" if family == socket.AF_INET else "IPv6"
        try:
            infos = socket.getaddrinfo(host, port, family, socket.SOCK_STREAM)
        except socket.gaierror as e:
            errors.append((label, OSError(str(e))))
            continue
        for af, typ, proto, _, sockaddr in infos:
            sock = socket.socket(af, typ, proto)
            sock.settimeout(per_try)
            try:
                sock.connect(sockaddr)
                # Дальше SMTP-команды живут под общим timeout сессии.
                sock.settimeout(timeout)
                return sock
            except OSError as e:
                errors.append((f"{label} {sockaddr[0]}", e))
                sock.close()
    if errors:
        detail = "; ".join(f"{where}: {err}" for where, err in errors)
        last = errors[-1][1]
        raise OSError(f"cannot connect to {host}:{port} ({detail})") from last
    raise OSError(f"cannot connect to {host}:{port}")


class _SMTP(smtplib.SMTP):
    """SMTP, который сначала пробует IPv4 (см. _connect_ipv4_first)."""

    def _get_socket(self, host, port, timeout):
        return _connect_ipv4_first(host, port, timeout)


class _SMTP_SSL(smtplib.SMTP_SSL):
    """SMTP_SSL с IPv4-first + wrap_socket как в CPython."""

    def _get_socket(self, host, port, timeout):
        sock = _connect_ipv4_first(host, port, timeout)
        context = self.context if self.context is not None else ssl.create_default_context()
        return context.wrap_socket(sock, server_hostname=self._host or host)


def _preflight_smtp(cfg: dict) -> None:
    """Проверка настроек до TCP — иначе ESP отдаёт туманный отказ."""
    if not (cfg.get("smtp_host") or "").strip():
        raise RuntimeError(
            "SMTP-хост не задан. В админке: Настройки → Почта → пресет Яндекс/Mail.ru/Gmail, "
            "логин, пароль приложения, From → Сохранить.")
    user = (cfg.get("smtp_user") or "").strip()
    password = cfg.get("smtp_password") or ""
    if user and not password:
        raise RuntimeError(
            f"Пароль SMTP пуст (логин {user}). Укажите пароль приложения и сохраните — "
            "обычный пароль от ящика Яндекс/Mail.ru/Gmail SMTP не принимает.")
    if not user:
        raise RuntimeError(
            "Логин SMTP пуст. Укажите полный email ящика (например name@yandex.ru).")
    mail_from = (cfg.get("mail_from") or "").strip()
    if mail_from and "@" in user and "@" in mail_from:
        # Яндекс/Mail.ru режут чужой From (550 not local sender).
        if user.lower() != mail_from.lower():
            print(f"[smtp-warn] From={mail_from!r} ≠ логин={user!r} — "
                  f"провайдер может ответить 550; лучше совпадение 1:1")


def format_send_error(exc: BaseException, cfg: dict | None = None) -> str:
    """Человекочитаемая ошибка ESP для UI (тест/синхронная отправка)."""
    cfg = cfg or store.config_sync()
    host = cfg.get("smtp_host") or "?"
    port = cfg.get("smtp_port") or "?"
    use_ssl = bool(cfg.get("smtp_ssl")) or int(cfg.get("smtp_port") or 0) == 465
    msg = str(exc).strip() or type(exc).__name__
    raw = f"{type(exc).__name__}: {msg}"
    low = raw.lower()

    # Уже наши preflight/подсказки — без префикса типа исключения.
    if isinstance(exc, RuntimeError) and any(
            k in msg for k in ("SMTP", "Пароль", "Логин", "пресет", "админке")):
        return msg

    if isinstance(exc, smtplib.SMTPAuthenticationError) or "auth" in low and (
            "535" in raw or "534" in raw or "authentication" in low):
        return (f"SMTP отклонил логин/пароль ({host}). "
                f"Нужен пароль приложения, логин = полный email, "
                f"From = тот же ящик. Детали: {raw}")

    if isinstance(exc, smtplib.SMTPSenderRefused) or "550" in raw or "not local" in low \
            or "sender" in low and "refus" in low:
        return (f"Провайдер не принял From={cfg.get('mail_from')!r} "
                f"(логин SMTP {cfg.get('smtp_user')!r}). "
                f"From должен совпадать с ящиком. Детали: {raw}")

    if isinstance(exc, smtplib.SMTPRecipientsRefused) or "recipient" in low and "refus" in low:
        return f"Получатель отклонён провайдером. Детали: {raw}"

    if "wrong_version_number" in low or "unexpected_eof" in low or "ssl" in low and (
            "record" in low or "protocol" in low or "eof" in low):
        mode = "SSL/465" if use_ssl else ("STARTTLS/587" if cfg.get("smtp_starttls") else "без TLS")
        return (f"Не совпал TLS с портом (сейчас {host}:{port}, режим {mode}). "
                f"Яндекс/Mail.ru → SSL 465; Gmail → STARTTLS 587. Детали: {raw}")

    if isinstance(exc, TimeoutError) or "timed out" in low:
        if "нет ответа" in msg or "VPS" in msg:
            return msg
        return (f"Таймаут SMTP {host}:{port} (SSL={use_ssl}). "
                f"Часто VPS режет исходящий 465/587. Проверка: "
                f"docker compose exec mailer python -c "
                f"\"import socket; socket.create_connection(('{host}',{port}),5)\". "
                f"Детали: {raw}")

    if isinstance(exc, OSError) or "connection refused" in low or "unreachable" in low:
        return (f"Нет TCP до {host}:{port}. Из контейнера mailer хост недоступен "
                f"(firewall / IPv6 / неверный хост). Детали: {raw}")

    return raw


def send_sync(to: str, subject: str, html: str, from_email: str, from_name: str) -> str:
    """Отправляет письмо, возвращает Message-ID. provider=dev — только лог."""
    cfg = store.config_sync()
    message_id = make_msgid(domain=(cfg["mail_from"].split("@")[-1] or "mail.local"))
    mode = _provider(cfg)

    msg = EmailMessage()
    msg["Message-ID"] = message_id
    msg["From"] = f"{from_name or cfg['mail_from_name']} <{cfg['mail_from']}>"
    if from_email and from_email != cfg["mail_from"]:
        msg["Reply-To"] = from_email
    msg["To"] = to
    msg["Subject"] = subject
    # Не заглушка: Яндекс иначе парсит HTML и в сниппете «КаталогКак купить…».
    msg.set_content(_plain_alt_from_html(html))
    msg.add_alternative(html, subtype="html")

    if mode == "dev":
        print(f"[DEV-MAIL] to={to} subject={subject!r} mid={message_id} html_len={len(html)}")
        return message_id

    if mode == "sendmail":
        path = cfg.get("sendmail_path") or settings.sendmail_path or "/usr/sbin/sendmail"
        if not os.access(path, os.X_OK):
            raise FileNotFoundError(f"sendmail не найден или не исполняемый: {path}")
        _assert_mta_alive()
        cmd = [path, "-t", "-oi", "-f", cfg["mail_from"]]
        proc = subprocess.run(
            cmd, input=msg.as_bytes(), capture_output=True, timeout=60, check=False)
        if proc.returncode != 0:
            err = (proc.stderr or proc.stdout or b"").decode(errors="replace").strip()
            raise RuntimeError(err or f"sendmail exit {proc.returncode}")
        _assert_mta_alive()
        return message_id

    # smtp
    _preflight_smtp(cfg)
    use_ssl = bool(cfg.get("smtp_ssl")) or int(cfg.get("smtp_port") or 0) == 465
    host, port = cfg["smtp_host"], int(cfg["smtp_port"])
    try:
        if use_ssl:
            with _SMTP_SSL(host, port, timeout=30) as s:
                s.login(cfg["smtp_user"], cfg["smtp_password"])
                s.send_message(msg)
        else:
            with _SMTP(host, port, timeout=30) as s:
                if cfg["smtp_starttls"]:
                    s.starttls()
                s.login(cfg["smtp_user"], cfg["smtp_password"])
                s.send_message(msg)
    except TimeoutError as e:
        raise TimeoutError(
            f"нет ответа от {host}:{port} за 30с "
            f"(SSL={use_ssl}). Часто VPS режет исходящий SMTP — "
            f"проверьте: docker compose exec mailer "
            f"python -c \"import socket; socket.create_connection(('{host}',{port}),5)\""
        ) from e
    except OSError as e:
        if getattr(e, "errno", None) == 101 or "unreachable" in str(e).lower():
            raise OSError(
                f"[Errno 101] Network is unreachable → {host}:{port}. "
                f"С хоста SMTP доступен, из контейнера нет (часто IPv6 без маршрута). "
                f"Обновите mailer (IPv4-first) или проверьте: "
                f"docker compose exec mailer python -c "
                f"\"import socket; print(socket.getaddrinfo('{host}',{port}))\""
            ) from e
        raise
    return message_id


def _callback_sync(payload: dict) -> None:
    """Best-effort POST в api. 3 попытки — api иногда кратко недоступен при recreate."""
    if not settings.callback_url:
        return
    import time
    headers = {"Content-Type": "application/json"}
    if settings.callback_token:
        headers["Authorization"] = f"Bearer {settings.callback_token}"
    body = json.dumps(payload).encode()
    last: Exception | None = None
    for attempt in range(3):
        req = urllib.request.Request(
            settings.callback_url, data=body, method="POST", headers=headers)
        try:
            # Короткий timeout: callback не должен тормозить очередь.
            urllib.request.urlopen(req, timeout=3).read()
            return
        except Exception as e:  # noqa: BLE001 — доставка события best-effort
            last = e
            if attempt < 2:
                time.sleep(0.5 * (attempt + 1))
    print(f"[callback-fail] {type(last).__name__}: {last}")


async def send(to, subject, html, from_email, from_name) -> str:
    return await asyncio.to_thread(send_sync, to, subject, html, from_email, from_name)


async def callback(meta: dict, event: str, **extra) -> None:
    """Пробрасывает событие доставки в основное приложение (meta + event + детали ошибки)."""
    payload = {**(meta or {}), "event": event, **extra}
    # Убираем None — иначе pydantic на стороне api может споткнуться о лишнее.
    payload = {k: v for k, v in payload.items() if v is not None}
    await asyncio.to_thread(_callback_sync, payload)
