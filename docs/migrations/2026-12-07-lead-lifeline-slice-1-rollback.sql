-- Rollback for 2026-12-07-lead-lifeline-slice-1.sql
--
-- Drops in dependency order (children before parents). This DELETES any
-- leads, events and messages already saved, so only run it before real
-- leads exist, or after exporting them.

drop table if exists public.lead_events;
drop table if exists public.messages;
drop table if exists public.leads;
drop table if exists public.ladder_settings;
drop table if exists public.oncall_schedule;
drop table if exists public.company_holidays;
drop table if exists public.company_hours;
drop table if exists public.company_phone_numbers;

alter table public.companies drop column if exists timezone;
alter table public.employees drop column if exists phone_e164;
