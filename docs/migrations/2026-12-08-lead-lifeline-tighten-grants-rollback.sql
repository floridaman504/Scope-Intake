-- Rollback for 2026-12-08-lead-lifeline-tighten-grants.sql.
-- Restores Supabase's default (wide) grants on the eight tables. RLS still
-- protects the rows; this only undoes the extra table-level backstop.
grant all on public.company_phone_numbers to anon, authenticated;
grant all on public.company_hours         to anon, authenticated;
grant all on public.company_holidays      to anon, authenticated;
grant all on public.oncall_schedule       to anon, authenticated;
grant all on public.ladder_settings       to anon, authenticated;
grant all on public.leads                 to anon, authenticated;
grant all on public.lead_events           to anon, authenticated;
grant all on public.messages              to anon, authenticated;
