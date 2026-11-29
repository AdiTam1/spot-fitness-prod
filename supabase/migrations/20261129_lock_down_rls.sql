-- Lock down sensitive tables (idempotent).
-- Previously these tables had "for all using (true)" policies, so any holder of the
-- (public) anon key could read/write them, including password hashes.
-- The application accesses the DB with the service-role key, which bypasses RLS,
-- so removing the policies does not affect it.
--
-- APPLY ONLY AFTER confirming SUPABASE_SERVICE_ROLE_KEY is set in Vercel (and the worker).
-- Without it the app can no longer reach these tables.

drop policy if exists "Allow full access to coaches" on public.coaches;
drop policy if exists "Allow full access to trainee_groups" on public.trainee_groups;
drop policy if exists "Allow full access to nutrition_templates" on public.nutrition_templates;
drop policy if exists "Allow full access to trainees" on public.trainees;

alter table public.coaches enable row level security;
alter table public.trainee_groups enable row level security;
alter table public.nutrition_templates enable row level security;
alter table public.trainees enable row level security;

-- Defense in depth: no direct table privileges for client-facing roles.
revoke all on public.coaches from anon, authenticated;
revoke all on public.trainee_groups from anon, authenticated;
revoke all on public.nutrition_templates from anon, authenticated;
revoke all on public.trainees from anon, authenticated;

notify pgrst, 'reload schema';
