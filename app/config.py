"""Настройки из окружения. Параметры сценариев правятся здесь/в админке, не в коде."""
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = "postgresql://localhost/grosterhit_dev"

    # Внешний mailer-service (микросервис отправки). Задан → письма идут через него.
    mailer_service_url: str = ""
    mailer_service_token: str = ""

    # Транспорт: sendmail | smtp | '' (авто: mailer-service → sendmail → smtp → log).
    # На хосте без ESP: MAIL_TRANSPORT=sendmail (локальный MTA: postfix/exim/ssmtp).
    mail_transport: str = ""
    sendmail_path: str = "/usr/sbin/sendmail"

    # SMTP: ESP или свой ящик. Нужен при mail_transport=smtp (или авто без sendmail).
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_starttls: bool = True
    smtp_ssl: bool = False  # порт 465 / implicit SSL; иначе STARTTLS на 587
    mail_from: str = "noreply@mail.groster.me"
    mail_from_name: str = "groster.me"

    # 1С HTTP-сервис (pull). Пустой base_url → 1С не используется (дев работает на push-фидах).
    onec_base_url: str = ""
    onec_token: str = ""
    onec_sync_tick_sec: int = 86400  # синхронизация каталога раз/сутки

    # YML витрины. Пусто → не тянем. По умолчанию живая выгрузка groster.me:
    # без неё cart-ping принимает GUID, которых нет в каталоге, и письмо не собирается.
    catalog_yml_url: str = "https://groster.me/anyquery"
    catalog_yml_tick_sec: int = 86400

    # Интервалы воркеров (сек) для worker_loop.
    cart_tick_sec: int = 30
    postsale_tick_sec: int = 300
    attribution_tick_sec: int = 300
    best_offer_tick_sec: int = 3600  # ежечасно; гейт send_hour держит «раз/сутки в заданный час»

    # Тайминги сценариев (ТЗ разделы 2–4).
    best_offer_interval_days: int = 30
    best_offer_after_purchase_days: int = 20
    postsale_delay_days: int = 7
    cart_cooldown_hours: int = 72
    cart_depart_timeout_sec: int = 180
    cart_grace_sec: int = 90
    attribution_window_hours: int = 72

    # CORS для триггер-сниппета (cart-ping идёт кросс-доменно с groster.me).
    # Пусто → "*" (дев). Прод: "https://groster.me,https://www.groster.me".
    cors_origins: str = ""

    # Публичный адрес СЕРВИСА (ссылки отписки, сниппет в админке). Без хвостового /.
    public_base_url: str = "https://hit.groster.me"

    # Адрес МАГАЗИНА — куда ведут кнопки «в магазин» в письмах. Отдельно от сервиса:
    # домен витрины меняется независимо, а вести покупателя на домен рассылок нельзя.
    shop_url: str = "https://groster.me"

    # Авторизация админки. Пустой ADMIN_PASSWORD → вход отключён (дев/за NPM Basic Auth).
    # SESSION_SECRET пуст → подпись куки выводится из пароля (смена пароля рвёт сессии).
    admin_username: str = "admin"
    admin_password: str = ""
    session_secret: str = ""


settings = Settings()
