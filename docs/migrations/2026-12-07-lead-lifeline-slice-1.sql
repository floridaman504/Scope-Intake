-- 2026-12-07: Lead Lifeline, slice 1 -- the tables
-- (design: "Scope Command Center: Phase 2 Design (Solo slice)")
--
-- Adds the eight tables the save-first inbound path needs, plus one
-- column on companies (timezone). Everything is ADDITIVE (expand-contract
-- "expand" step): no existing table loses or changes a column, no
-- existing policy or function is touched, so nothing already live can
-- break. Rollback: 2026-12-07-lead-lifeline-slice-1-rollback.sql.
--
-- Rules these tables follow:
--   * every table carries company_id and has RLS on (multi-tenant);
--   * leads / lead_events / messages are WRITTEN ONLY by the server using
--     the service role (Twilio webhooks run server-side). Signed-in staff
--     can only read their own company's rows. lead_events is append-only;
--     nobody gets update/delete on it;
--   * settings tables (phone numbers, hours, holidays, on-call schedule,
--     ladder) are readable by owner and dispatcher and editable by the
--     owner only;
--   * no anon access to any of them.
--
-- NOTE on roles: employees.role is currently owner | dispatcher | plumber.
-- A manager role arrives in a later phase, and a dispatcher fills that
-- place until then. ladder_settings points at employees by id, so adding
-- a role later needs no change here.

-- ---------------------------------------------------------------------------
-- companies.timezone -- each company's own clock, so "after hours" means
-- after THEIR hours. Default is Central (the pilot's region); owners change it.
-- ---------------------------------------------------------------------------
alter table public.companies
  add column if not exists timezone text not null default 'America/Chicago';

-- ---------------------------------------------------------------------------
-- employees.phone_e164 -- the number the ring ladder and alerts reach each
-- person on. Nullable and additive: existing rows and screens are unaffected.
-- The employee screen to set it comes in a later slice; until then it is
-- filled in by hand, and alerts fall back to email (and the env fallback
-- list) for anyone without one.
-- ---------------------------------------------------------------------------
alter table public.employees
  add column if not exists phone_e164 text
  check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{7,14}$');

-- ---------------------------------------------------------------------------
-- company_phone_numbers -- which business number belongs to which company.
-- The webhook looks the dialed number up here to find the tenant.
-- ---------------------------------------------------------------------------
create table public.company_phone_numbers (
  id          uuid not null default gen_random_uuid(),
  company_id  uuid not null,
  phone_e164  text not null,
  label       text,
  created_at  timestamptz not null default now(),
  constraint company_phone_numbers_pkey primary key (id),
  constraint company_phone_numbers_phone_key unique (phone_e164),
  constraint company_phone_numbers_company_fkey foreign key (company_id) references companies(id),
  constraint company_phone_numbers_phone_format check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$')
);
create index company_phone_numbers_company_idx on public.company_phone_numbers (company_id);

-- ---------------------------------------------------------------------------
-- company_hours -- regular hours per weekday, in the company's timezone.
-- Anything outside them counts as after hours. A weekday with no row, or
-- closed = true, is closed all day.
-- ---------------------------------------------------------------------------
create table public.company_hours (
  id           uuid not null default gen_random_uuid(),
  company_id   uuid not null,
  day_of_week  smallint not null check (day_of_week between 0 and 6), -- 0 = Sunday
  opens_at     time,
  closes_at    time,
  closed       boolean not null default false,
  constraint company_hours_pkey primary key (id),
  constraint company_hours_company_day_key unique (company_id, day_of_week),
  constraint company_hours_company_fkey foreign key (company_id) references companies(id),
  constraint company_hours_open_has_times check (closed or (opens_at is not null and closes_at is not null and closes_at > opens_at))
);

-- ---------------------------------------------------------------------------
-- company_holidays -- each company's own holiday list. One row per fixed
-- date, or per rule (e.g. 'last monday of may'). New companies get a
-- default list copied in by the app, which the owner can edit freely.
-- ---------------------------------------------------------------------------
create table public.company_holidays (
  id            uuid not null default gen_random_uuid(),
  company_id    uuid not null,
  name          text not null check (char_length(name) <= 100),
  holiday_date  date,
  rule          text check (char_length(rule) <= 100),
  created_at    timestamptz not null default now(),
  constraint company_holidays_pkey primary key (id),
  constraint company_holidays_company_fkey foreign key (company_id) references companies(id),
  constraint company_holidays_date_or_rule check ((holiday_date is not null) <> (rule is not null))
);
create index company_holidays_company_idx on public.company_holidays (company_id);

-- ---------------------------------------------------------------------------
-- oncall_schedule -- who is the on-call tech for which dates.
-- ---------------------------------------------------------------------------
create table public.oncall_schedule (
  id           uuid not null default gen_random_uuid(),
  company_id   uuid not null,
  employee_id  uuid not null,
  starts_at    timestamptz not null,
  ends_at      timestamptz not null,
  created_at   timestamptz not null default now(),
  constraint oncall_schedule_pkey primary key (id),
  constraint oncall_schedule_company_fkey foreign key (company_id) references companies(id),
  constraint oncall_schedule_employee_fkey foreign key (employee_id) references employees(id),
  constraint oncall_schedule_range check (ends_at > starts_at)
);
create index oncall_schedule_company_range_idx on public.oncall_schedule (company_id, starts_at, ends_at);

-- ---------------------------------------------------------------------------
-- ladder_settings -- the ring ladder: order, who sits at each step, wait.
-- Default design: on-call tech, then manager, then owner, 20 seconds each.
-- A step with employee_id null means "whoever is on call right now".
-- ---------------------------------------------------------------------------
create table public.ladder_settings (
  id            uuid not null default gen_random_uuid(),
  company_id    uuid not null,
  step          smallint not null check (step between 1 and 10),
  employee_id   uuid,
  wait_seconds  integer not null default 20 check (wait_seconds between 5 and 120),
  constraint ladder_settings_pkey primary key (id),
  constraint ladder_settings_company_step_key unique (company_id, step),
  constraint ladder_settings_company_fkey foreign key (company_id) references companies(id),
  constraint ladder_settings_employee_fkey foreign key (employee_id) references employees(id)
);

-- ---------------------------------------------------------------------------
-- leads -- one row per inbound call or text. Written FIRST, before any AI
-- or alerting. provider_id is Twilio's own id (MessageSid / CallSid): the
-- unique constraint is the dedupe, so Twilio resending the same webhook
-- can never create a second lead.
-- ---------------------------------------------------------------------------
create table public.leads (
  id               uuid not null default gen_random_uuid(),
  company_id       uuid not null,
  channel          text not null check (channel in ('call', 'text')),
  provider_id      text not null,
  from_number      text,
  to_number        text,
  body             text check (char_length(body) <= 5000),
  transcript       text,
  recording_path   text,
  urgency          text,
  status           text not null default 'new' check (status in ('new', 'dispatched', 'arrived', 'closed', 'late', 'overdue')),
  received_at      timestamptz not null default now(),
  clock_started_at timestamptz not null default now(),
  dispatched_at    timestamptz,
  job_id           uuid,
  raw_payload      jsonb,
  recovered        boolean not null default false, -- true when filled in later from Twilio's own log
  created_at       timestamptz not null default now(),
  constraint leads_pkey primary key (id),
  constraint leads_provider_id_key unique (provider_id),
  constraint leads_company_fkey foreign key (company_id) references companies(id),
  constraint leads_job_fkey foreign key (job_id) references jobs(id)
);
create index leads_company_received_idx on public.leads (company_id, received_at desc);
create index leads_company_status_idx on public.leads (company_id, status);

-- ---------------------------------------------------------------------------
-- lead_events -- append-only log of everything that happens to a lead
-- (ring, answer, text sent, Dispatch, Arrive, alert). Later feeds the
-- Dispute Pack. Nobody gets update or delete on it.
-- ---------------------------------------------------------------------------
create table public.lead_events (
  id          uuid not null default gen_random_uuid(),
  company_id  uuid not null,
  lead_id     uuid not null,
  event_type  text not null,
  detail      jsonb,
  created_at  timestamptz not null default now(),
  constraint lead_events_pkey primary key (id),
  constraint lead_events_company_fkey foreign key (company_id) references companies(id),
  constraint lead_events_lead_fkey foreign key (lead_id) references leads(id)
);
create index lead_events_lead_idx on public.lead_events (lead_id, created_at);

-- ---------------------------------------------------------------------------
-- messages -- every text in or out. kind records STOP / START replies; a
-- number is opted out if its newest opt row says opt_out.
-- ---------------------------------------------------------------------------
create table public.messages (
  id           uuid not null default gen_random_uuid(),
  company_id   uuid not null,
  lead_id      uuid,
  direction    text not null check (direction in ('in', 'out')),
  kind         text not null default 'normal' check (kind in ('normal', 'opt_out', 'opt_in')),
  from_number  text,
  to_number    text,
  body         text check (char_length(body) <= 5000),
  provider_id  text,
  status       text,
  created_at   timestamptz not null default now(),
  constraint messages_pkey primary key (id),
  constraint messages_provider_id_key unique (provider_id),
  constraint messages_company_fkey foreign key (company_id) references companies(id),
  constraint messages_lead_fkey foreign key (lead_id) references leads(id)
);
create index messages_company_created_idx on public.messages (company_id, created_at desc);
create index messages_lead_idx on public.messages (lead_id);

-- ---------------------------------------------------------------------------
-- RLS. Same shape as the rest of Scope: get_my_company_id() / get_my_role().
-- ---------------------------------------------------------------------------
alter table public.company_phone_numbers enable row level security;
alter table public.company_hours         enable row level security;
alter table public.company_holidays      enable row level security;
alter table public.oncall_schedule       enable row level security;
alter table public.ladder_settings       enable row level security;
alter table public.leads                 enable row level security;
alter table public.lead_events           enable row level security;
alter table public.messages              enable row level security;

-- Read: owner and dispatcher, own company only.
create policy company_phone_numbers_select on public.company_phone_numbers for select to authenticated
  using (company_id = get_my_company_id() and get_my_role() in ('owner', 'dispatcher'));
create policy company_hours_select on public.company_hours for select to authenticated
  using (company_id = get_my_company_id() and get_my_role() in ('owner', 'dispatcher'));
create policy company_holidays_select on public.company_holidays for select to authenticated
  using (company_id = get_my_company_id() and get_my_role() in ('owner', 'dispatcher'));
create policy oncall_schedule_select on public.oncall_schedule for select to authenticated
  using (company_id = get_my_company_id() and get_my_role() in ('owner', 'dispatcher'));
create policy ladder_settings_select on public.ladder_settings for select to authenticated
  using (company_id = get_my_company_id() and get_my_role() in ('owner', 'dispatcher'));
create policy leads_select on public.leads for select to authenticated
  using (company_id = get_my_company_id() and get_my_role() in ('owner', 'dispatcher'));
create policy lead_events_select on public.lead_events for select to authenticated
  using (company_id = get_my_company_id() and get_my_role() in ('owner', 'dispatcher'));
create policy messages_select on public.messages for select to authenticated
  using (company_id = get_my_company_id() and get_my_role() in ('owner', 'dispatcher'));

-- Write (settings tables only): owner, own company only.
create policy company_phone_numbers_write on public.company_phone_numbers for all to authenticated
  using (company_id = get_my_company_id() and get_my_role() = 'owner')
  with check (company_id = get_my_company_id() and get_my_role() = 'owner');
create policy company_hours_write on public.company_hours for all to authenticated
  using (company_id = get_my_company_id() and get_my_role() = 'owner')
  with check (company_id = get_my_company_id() and get_my_role() = 'owner');
create policy company_holidays_write on public.company_holidays for all to authenticated
  using (company_id = get_my_company_id() and get_my_role() = 'owner')
  with check (company_id = get_my_company_id() and get_my_role() = 'owner');
create policy oncall_schedule_write on public.oncall_schedule for all to authenticated
  using (company_id = get_my_company_id() and get_my_role() = 'owner')
  with check (company_id = get_my_company_id() and get_my_role() = 'owner');
create policy ladder_settings_write on public.ladder_settings for all to authenticated
  using (company_id = get_my_company_id() and get_my_role() = 'owner')
  with check (company_id = get_my_company_id() and get_my_role() = 'owner');

-- ---------------------------------------------------------------------------
-- Grants. A new table starts with none (see 2026-08-13-tighten-table-grants.sql).
-- Settings tables: signed-in staff get the privileges, RLS decides who.
-- Event tables: read only. service_role (the server) gets everything.
-- Nothing for anon.
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on public.company_phone_numbers to authenticated;
grant select, insert, update, delete on public.company_hours         to authenticated;
grant select, insert, update, delete on public.company_holidays      to authenticated;
grant select, insert, update, delete on public.oncall_schedule       to authenticated;
grant select, insert, update, delete on public.ladder_settings       to authenticated;
grant select on public.leads       to authenticated;
grant select on public.lead_events to authenticated;
grant select on public.messages    to authenticated;

grant all on public.company_phone_numbers to service_role;
grant all on public.company_hours         to service_role;
grant all on public.company_holidays      to service_role;
grant all on public.oncall_schedule       to service_role;
grant all on public.ladder_settings       to service_role;
grant all on public.leads                 to service_role;
grant all on public.lead_events           to service_role;
grant all on public.messages              to service_role;

-- Verify after applying (expect 8 rows, all rowsecurity = true):
--   select tablename, rowsecurity from pg_tables where schemaname='public'
--     and tablename in ('company_phone_numbers','company_hours','company_holidays',
--       'oncall_schedule','ladder_settings','leads','lead_events','messages');
-- And that anon has nothing (expect false for each):
--   select has_table_privilege('anon', 'public.leads', 'select');
