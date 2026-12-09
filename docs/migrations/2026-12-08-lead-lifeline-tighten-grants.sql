-- 2026-12-08: Lead Lifeline slice 1 follow-up -- tighten table grants.
--
-- Found after applying 2026-12-07-lead-lifeline-slice-1.sql to production:
-- Supabase's default privileges had already granted ALL privileges on the
-- eight new tables to anon and authenticated, so the comment in that file
-- ("a new table starts with none") was wrong, and its explicit GRANTs only
-- added to what the defaults gave.
--
-- Not an exposure today: RLS is on for all eight tables and none of the
-- policies mention anon, so anon reads zero rows. But table-level grants
-- are the backstop (TRUNCATE bypasses RLS, and a future SECURITY INVOKER
-- function could slip), and the append-only intent for lead_events / leads
-- / messages should not rest on RLS alone. Same reasoning and same scheme as
-- 2026-08-13-tighten-table-grants.sql.
--
-- Revoke everything from anon and authenticated, then grant back only what
-- the design intends. service_role (the server) is untouched.
-- Rollback: 2026-12-08-lead-lifeline-tighten-grants-rollback.sql.

revoke all on public.company_phone_numbers from anon, authenticated;
revoke all on public.company_hours         from anon, authenticated;
revoke all on public.company_holidays      from anon, authenticated;
revoke all on public.oncall_schedule       from anon, authenticated;
revoke all on public.ladder_settings       from anon, authenticated;
revoke all on public.leads                 from anon, authenticated;
revoke all on public.lead_events           from anon, authenticated;
revoke all on public.messages              from anon, authenticated;

-- Settings tables: signed-in staff get the four row privileges, RLS decides who.
grant select, insert, update, delete on public.company_phone_numbers to authenticated;
grant select, insert, update, delete on public.company_hours         to authenticated;
grant select, insert, update, delete on public.company_holidays      to authenticated;
grant select, insert, update, delete on public.oncall_schedule       to authenticated;
grant select, insert, update, delete on public.ladder_settings       to authenticated;

-- Event tables: read only for staff. Only the server writes them.
grant select on public.leads       to authenticated;
grant select on public.lead_events to authenticated;
grant select on public.messages    to authenticated;

-- Verify (expect anon false everywhere; authenticated insert false on the
-- three event tables, true on the five settings tables):
--   select tablename,
--          has_table_privilege('anon', 'public.'||tablename, 'select') as anon_select,
--          has_table_privilege('authenticated', 'public.'||tablename, 'insert') as auth_insert
--   from pg_tables where schemaname='public' and tablename in
--     ('company_phone_numbers','company_hours','company_holidays','oncall_schedule',
--      'ladder_settings','leads','lead_events','messages') order by 1;
