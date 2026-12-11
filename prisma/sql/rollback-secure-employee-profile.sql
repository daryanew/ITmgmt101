-- Rollback for secure-employee-profile.sql. No data is changed.
-- No GRANT is needed: because of the earlier default-privileges change, the
-- EmployeeProfile table never had privileges for anon/authenticated.

BEGIN;

ALTER TABLE public."EmployeeProfile" DISABLE ROW LEVEL SECURITY;

COMMIT;
