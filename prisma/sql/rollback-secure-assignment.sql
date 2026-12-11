-- Rollback for secure-assignment.sql. No data is changed.
-- No GRANT is needed: because of the earlier default-privileges change, the
-- Assignment table never had privileges for anon/authenticated.

BEGIN;

ALTER TABLE public."Assignment" DISABLE ROW LEVEL SECURITY;

COMMIT;
