-- Профиль и сегменты лидов из выгрузки LeadHit. Идемпотентна.
-- Прод: schema.sql применяется только к новой БД, существующую обновляем этим файлом.
--   psql "$DATABASE_URL" -f db/migrations/010_leadhit_leads.sql

ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS name            TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS phone           TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS city            TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS region          TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS address         TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS visits          INT NOT NULL DEFAULT 0;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS lead_status     TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS first_seen_at   TIMESTAMPTZ;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS last_seen_at    TIMESTAMPTZ;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS opened_emails   BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS clicked_links   BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS has_order       BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS lead_source     TEXT;

CREATE INDEX IF NOT EXISTS subscribers_email_lower_idx
    ON subscribers (lower(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS subscribers_phone_idx
    ON subscribers (phone) WHERE phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS subscribers_opened_idx
    ON subscribers (opened_emails) WHERE opened_emails;
CREATE INDEX IF NOT EXISTS subscribers_clicked_idx
    ON subscribers (clicked_links) WHERE clicked_links;
CREATE INDEX IF NOT EXISTS subscribers_has_order_idx
    ON subscribers (has_order) WHERE has_order;
