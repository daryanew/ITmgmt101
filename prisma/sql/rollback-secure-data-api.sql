-- Rollback for secure-data-api.sql: restores the exact state observed on the
-- development database before the change (RLS disabled; anon/authenticated
-- hold TRUNCATE, REFERENCES, TRIGGER, MAINTAIN on the tables and by default).
-- No data is changed.

BEGIN;

ALTER TABLE public."User"        DISABLE ROW LEVEL SECURITY;
ALTER TABLE public."AuthSession" DISABLE ROW LEVEL SECURITY;
ALTER TABLE public."AuditEvent"  DISABLE ROW LEVEL SECURITY;

GRANT TRUNCATE, REFERENCES, TRIGGER, MAINTAIN
  ON TABLE public."User", public."AuthSession", public."AuditEvent"
  TO anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLES TO anon, authenticated;

COMMIT;
