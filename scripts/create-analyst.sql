-- A read-only login for data analysis (Metabase, Power BI, Excel, Python, DBeaver…).
-- It can read every table and the analysis.* views, and can change nothing.
--
-- Run once as the database owner or the postgres superuser, after `npm run migrate`:
--   psql -U postgres -d grocery_saas -f scripts/create-analyst.sql
-- Change the password below first. Safe to run again — do so after future migrations so new tables are readable too.
-- To remove the login later: DROP OWNED BY analyst; DROP ROLE analyst;
--
-- Note: the tables hold every shop's data. Share this login only with people allowed to see all shops,
-- and keep shop_id in every analysis.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'analyst') THEN
    CREATE ROLE analyst LOGIN PASSWORD 'change-me-please';
  END IF;
END $$;

GRANT CONNECT ON DATABASE grocery_saas TO analyst;
GRANT USAGE ON SCHEMA public, analysis TO analyst;
GRANT SELECT ON ALL TABLES IN SCHEMA public, analysis TO analyst;
-- Never allowed to see password hashes.
REVOKE SELECT ON users FROM analyst;
GRANT SELECT (id, name, mobile, email, is_platform_admin, created_at) ON users TO analyst;
