CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS startups (
  slug                text PRIMARY KEY,
  name                text,
  description         text,
  category           text,
  mrr_cents          bigint,
  asking_price_cents bigint,
  multiple           numeric,
  mom_growth         numeric,
  is_for_sale        boolean DEFAULT false,
  founder_name       text,
  founder_handle     text,
  website            text,
  logo_url           text,
  payment_providers  text[] DEFAULT '{}',
  tech_stack         text[] DEFAULT '{}',
  rank               int,
  country            text,
  founded_year       int,
  last30_cents       bigint,
  visitors_30d       int,
  domain_rating      int,
  raw                jsonb,
  scraped_at         timestamptz DEFAULT now()
);

ALTER TABLE startups ADD COLUMN IF NOT EXISTS country       text;
ALTER TABLE startups ADD COLUMN IF NOT EXISTS founded_year  int;
ALTER TABLE startups ADD COLUMN IF NOT EXISTS last30_cents  bigint;
ALTER TABLE startups ADD COLUMN IF NOT EXISTS visitors_30d  int;
ALTER TABLE startups ADD COLUMN IF NOT EXISTS domain_rating int;

CREATE INDEX IF NOT EXISTS idx_startups_mrr        ON startups (mrr_cents DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_startups_category   ON startups (category);
CREATE INDEX IF NOT EXISTS idx_startups_growth     ON startups (mom_growth DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_startups_price      ON startups (asking_price_cents);
CREATE INDEX IF NOT EXISTS idx_startups_for_sale   ON startups (is_for_sale);
CREATE INDEX IF NOT EXISTS idx_startups_name_trgm  ON startups USING gin (name gin_trgm_ops);
