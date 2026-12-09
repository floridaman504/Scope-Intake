// Runs docs/migrations/2026-12-07-lead-lifeline-slice-1.sql (and its rollback) on an
// in-memory Postgres with stand-ins for companies/employees/jobs, and checks
// RLS, tenant isolation and the duplicate guard. Run: npm run test:lifeline-migration
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
const db = new PGlite();
await db.exec(`
create role authenticated; create role service_role; create role anon;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
create table companies(id uuid primary key default gen_random_uuid(), name text, subdomain text);
create table employees(id uuid primary key default gen_random_uuid(), company_id uuid, role text);
create table jobs(id uuid primary key default gen_random_uuid());
create function get_my_company_id() returns uuid language sql as $$ select nullif(current_setting('app.company',true),'')::uuid $$;
create function get_my_role() returns text language sql as $$ select nullif(current_setting('app.role',true),'') $$;
`);
const dir=new URL('../docs/migrations/', import.meta.url).pathname;
await db.exec(fs.readFileSync(dir+'2026-12-07-lead-lifeline-slice-1.sql','utf8'));
console.log('BEFORE tighten, anon can read leads:', (await db.query(`select has_table_privilege('anon','public.leads','select') a`)).rows[0].a, '(expect true: Supabase defaults)');
await db.exec(fs.readFileSync(dir+'2026-12-08-lead-lifeline-tighten-grants.sql','utf8'));
const g = (await db.query(`select tablename, has_table_privilege('anon','public.'||tablename,'select') a, has_table_privilege('authenticated','public.'||tablename,'insert') i, has_table_privilege('authenticated','public.'||tablename,'select') s from pg_tables where schemaname='public' and tablename in ('company_phone_numbers','company_hours','company_holidays','oncall_schedule','ladder_settings','leads','lead_events','messages')`)).rows;
const ev=['leads','lead_events','messages'];
console.log('AFTER tighten: anon reads none:', g.every(r=>!r.a), '| staff read all:', g.every(r=>r.s), '| staff cannot insert event tables:', g.filter(r=>ev.includes(r.tablename)).every(r=>!r.i), '| staff can write settings:', g.filter(r=>!ev.includes(r.tablename)).every(r=>r.i));
const r = await db.query(`select tablename, rowsecurity from pg_tables where schemaname='public' and tablename in ('company_phone_numbers','company_hours','company_holidays','oncall_schedule','ladder_settings','leads','lead_events','messages') order by 1`);
console.log('tables:', r.rows.length, r.rows.every(x=>x.rowsecurity));
console.log('anon select leads:', (await db.query(`select has_table_privilege('anon','public.leads','select') a`)).rows[0].a);
// behaviour: two companies, tenant isolation, dedupe, constraints
const a=(await db.query(`insert into companies(name,subdomain) values('A','a') returning id`)).rows[0].id;
const b=(await db.query(`insert into companies(name,subdomain) values('B','b') returning id`)).rows[0].id;
await db.query(`insert into leads(company_id,channel,provider_id) values($1,'text','SM1'),($2,'text','SM2')`,[a,b]);
let dup='no'; try{ await db.query(`insert into leads(company_id,channel,provider_id) values($1,'text','SM1')`,[a]); }catch(e){dup='blocked'}
console.log('duplicate provider_id:', dup);
await db.exec(`set role authenticated; set app.company='${a}'; set app.role='owner'`);
console.log('owner A sees leads:', (await db.query(`select count(*)::int c from leads`)).rows[0].c, '(expect 1)');
await db.exec(`set app.role='plumber'`);
console.log('plumber sees leads:', (await db.query(`select count(*)::int c from leads`)).rows[0].c, '(expect 0)');
let w='ok'; try{ await db.query(`insert into leads(company_id,channel,provider_id) values('${a}','text','SM9')`);}catch(e){w='denied'}
console.log('staff insert into leads:', w, '(expect denied)');
let hh='ok'; await db.exec(`set app.role='dispatcher'`); try{ await db.query(`insert into company_hours(company_id,day_of_week,opens_at,closes_at) values('${a}',1,'07:00','17:00')`); const n=(await db.query(`select count(*)::int c from company_hours`)).rows[0].c; hh = n===0?'denied':'ok'; }catch(e){hh='denied'}
console.log('dispatcher writes hours:', hh, '(expect denied)');
await db.exec(`set app.role='owner'`);
await db.query(`insert into company_hours(company_id,day_of_week,opens_at,closes_at) values('${a}',1,'07:00','17:00')`);
let cross='ok'; try{ await db.query(`insert into company_hours(company_id,day_of_week,opens_at,closes_at) values('${b}',1,'07:00','17:00')`);}catch(e){cross='denied'}
console.log('owner A writes company B hours:', cross, '(expect denied)');
await db.exec(`reset role`);
await db.exec(fs.readFileSync(dir+'2026-12-07-lead-lifeline-slice-1-rollback.sql','utf8'));
console.log('rollback tables left:', (await db.query(`select count(*)::int c from pg_tables where tablename in ('leads','messages','lead_events')`)).rows[0].c, '(expect 0)');
