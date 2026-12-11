-- Run this in Supabase SQL Editor
-- Go to: SQL Editor (left sidebar) → New Query → Paste this → Run

-- SHEETS table (stores uploaded Excel sheet metadata)
create table if not exists sheets (
  id bigint generated always as identity primary key,
  name text not null,
  part_count integer default 0,
  created_at timestamptz default now()
);

-- PARTS table (stores all parts from uploaded Excel)
create table if not exists parts (
  id bigint generated always as identity primary key,
  sheet_id bigint references sheets(id) on delete cascade,
  part_code text not null,
  alt_code text default '',
  description text default '',
  price numeric default 0,
  hsn_no text default '',
  is_blocked text default 'N',
  created_at timestamptz default now()
);

-- Add is_blocked if table already exists
alter table parts add column if not exists is_blocked text default 'N';

-- Who added a part by hand (Add Part screen). Empty for uploaded sheets.
alter table parts add column if not exists added_by text;

-- Index for fast search on part_code (handles 1 lakh+ records)
create index if not exists idx_parts_sheet_id on parts(sheet_id);
create index if not exists idx_parts_part_code on parts(part_code);
create index if not exists idx_parts_id on parts(id);

-- ORDERS table (stores saved orders)
create table if not exists orders (
  id bigint generated always as identity primary key,
  name text not null,
  sheet_id bigint,
  sheet_name text default '',
  parts jsonb default '[]',
  total numeric default 0,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- ACTIVITY LOG table (rolling 30-day change history, with restore snapshots)
create table if not exists activity_log (
  id bigint generated always as identity primary key,
  entity_type text not null,        -- 'order' | 'sheet'
  entity_id bigint,                 -- id of the affected order/sheet (may no longer exist)
  entity_name text default '',
  action text not null,             -- 'created' | 'updated' | 'renamed' | 'deleted' | 'uploaded' | 'removed'
  description text default '',
  before_data jsonb,                -- snapshot used to restore
  after_data jsonb,
  created_at timestamptz default now()
);

create index if not exists idx_activity_log_created_at on activity_log(created_at);

-- Add device tracking columns if activity_log already existed
alter table activity_log add column if not exists device_id text;
alter table activity_log add column if not exists device_name text default 'Unknown device';

-- Auto-prune: deletes any log row older than 30 days whenever a new one is inserted
create or replace function prune_activity_log() returns trigger as $$
begin
  delete from activity_log where created_at < now() - interval '30 days';
  return new;
end;
$$ language plpgsql;

drop trigger if exists trg_prune_activity_log on activity_log;
create trigger trg_prune_activity_log
  after insert on activity_log
  execute function prune_activity_log();

-- DEVICE SESSIONS table — one row per browser/device that has ever logged in.
-- device_id is a UUID generated once and stored in that browser's localStorage,
-- so the same phone/laptop is recognised across logins.
create table if not exists device_sessions (
  id bigint generated always as identity primary key,
  device_id text unique not null,
  device_name text default 'Unknown device',
  user_name text default '',
  first_seen_at timestamptz default now(),
  last_seen_at timestamptz default now(),
  revoked boolean default false,
  revoked_at timestamptz
);

create index if not exists idx_device_sessions_device_id on device_sessions(device_id);

-- Allow all access (since this is single user private app)
alter table sheets enable row level security;
alter table parts enable row level security;
alter table orders enable row level security;
alter table activity_log enable row level security;
alter table device_sessions enable row level security;

drop policy if exists "Allow all" on sheets;
drop policy if exists "Allow all" on parts;
drop policy if exists "Allow all" on orders;
drop policy if exists "Allow all" on activity_log;
drop policy if exists "Allow all" on device_sessions;

create policy "Allow all" on sheets for all using (true) with check (true);
create policy "Allow all" on parts for all using (true) with check (true);
create policy "Allow all" on orders for all using (true) with check (true);
create policy "Allow all" on activity_log for all using (true) with check (true);
create policy "Allow all" on device_sessions for all using (true) with check (true);

-- REALTIME: enable live multi-device sync for orders, sheets (metadata),
-- activity log, and device sessions (so a remote sign-out is instant).
-- 'parts' is intentionally excluded — a sheet can hold 1 lakh+ rows, so
-- devices instead just re-fetch a sheet's parts once when notified (via
-- the 'sheets' table) that it changed, rather than streaming every row.
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and tablename='orders') then
    alter publication supabase_realtime add table orders;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and tablename='sheets') then
    alter publication supabase_realtime add table sheets;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and tablename='activity_log') then
    alter publication supabase_realtime add table activity_log;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and tablename='device_sessions') then
    alter publication supabase_realtime add table device_sessions;
  end if;
end $$;

-- IMPORTANT: Remove default row limit so all parts load correctly
alter role authenticator set statement_timeout = '120s';

-- STORAGE USAGE — real live figures for the Account page's donut chart.
-- Returns actual on-disk size (bytes) of each of our tables, including
-- their indexes, so the app can show accurate, per-table usage.
create or replace function get_table_sizes()
returns table(table_name text, size_bytes bigint)
language sql
security definer
as $$
  select
    c.relname as table_name,
    pg_total_relation_size(c.oid) as size_bytes
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relname in ('sheets','parts','orders','activity_log','device_sessions')
    and c.relkind = 'r';
$$;

-- Returns total database size (bytes) — compared against the Supabase
-- Free plan's 500 MB cap to compute % used / % free.
create or replace function get_db_size()
returns bigint
language sql
security definer
as $$
  select pg_database_size(current_database());
$$;

grant execute on function get_table_sizes() to anon, authenticated;
grant execute on function get_db_size() to anon, authenticated;

-- APP CREDENTIALS — single shared row so Change Username/Password on any
-- device applies to every device immediately, instead of a per-device
-- localStorage override that other devices never saw.
create table if not exists app_credentials (
  id bigint primary key default 1,
  username text not null default 'test123',
  password text not null default 'pass123',
  updated_at timestamptz default now(),
  constraint single_row check (id = 1)
);
insert into app_credentials (id, username, password)
  values (1, 'test123', 'pass123')
  on conflict (id) do nothing;

alter table app_credentials enable row level security;
drop policy if exists "Allow all" on app_credentials;
create policy "Allow all" on app_credentials for all using (true) with check (true);

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and tablename='app_credentials') then
    alter publication supabase_realtime add table app_credentials;
  end if;
end $$;

-- ================================================================
-- MULTI-USER + ADMIN (v2)
-- Safe to run on the live database: it only ADDS tables/columns/
-- functions. No existing order, sheet or part is deleted or changed,
-- except that existing orders get an owner (the current login).
-- ================================================================

create extension if not exists pgcrypto with schema extensions;

-- USERS — passwords are stored as bcrypt hashes. RLS is ON with NO
-- policy, and all privileges are revoked, so the public (anon) key can
-- NOT read this table. It is only reachable through the functions below.
create table if not exists app_users (
  id bigint generated always as identity primary key,
  username text not null,
  password_hash text not null,
  role text not null default 'user' check (role in ('admin','user')),
  active boolean not null default true,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create unique index if not exists idx_app_users_username_lower on app_users(lower(username));
alter table app_users enable row level security;
revoke all on app_users from anon, authenticated;

-- LOGIN SESSIONS — one random token per login. Changing a user's
-- password, renaming or disabling them removes their tokens, which signs
-- them out on every device within ~30 seconds.
create table if not exists app_sessions (
  token text primary key,
  username text not null,
  device_id text,
  created_at timestamptz default now(),
  last_seen_at timestamptz default now()
);
alter table app_sessions enable row level security;
revoke all on app_sessions from anon, authenticated;

-- VIEWABLE PASSWORDS (for the admin only)
-- password_hash stays the one-way hash used to check logins. password_enc is
-- an ENCRYPTED copy so the admin can see a user's current password. The key
-- lives in app_secrets, which the public key cannot read; only the admin
-- functions below can decrypt, and only for a valid admin session.
create table if not exists app_secrets (
  id int primary key check (id = 1),
  enc_key text not null
);
alter table app_secrets enable row level security;
revoke all on app_secrets from anon, authenticated;
insert into app_secrets (id, enc_key)
select 1, encode(extensions.gen_random_bytes(32), 'hex')
where not exists (select 1 from app_secrets);

alter table app_users add column if not exists password_enc bytea;

create or replace function app_secret_key() returns text
language sql security definer set search_path = public as $$
  select enc_key from app_secrets where id = 1;
$$;
revoke execute on function app_secret_key() from public, anon, authenticated;

-- Seed 1: the CURRENT shared login (e.g. test123 / its current password)
-- becomes the first normal user. It must be created before the admin so
-- it is the oldest 'user' row — that row owns all existing orders.
insert into app_users (username, password_hash, role, password_enc)
select c.username, extensions.crypt(c.password, extensions.gen_salt('bf')), 'user',
       extensions.pgp_sym_encrypt(c.password, app_secret_key())
from app_credentials c
where c.id = 1
  and not exists (select 1 from app_users u where lower(u.username) = lower(c.username));

-- Seed 2: admin / admin
insert into app_users (username, password_hash, role, password_enc)
select 'admin', extensions.crypt('admin', extensions.gen_salt('bf')), 'admin',
       extensions.pgp_sym_encrypt('admin', app_secret_key())
where not exists (select 1 from app_users u where lower(u.username) = 'admin');

-- Databases set up before viewable passwords: if a user is still on a known
-- default password, store its encrypted copy now (others fill in at next login).
update app_users set password_enc = extensions.pgp_sym_encrypt('admin', app_secret_key())
 where password_enc is null and lower(username) = 'admin'
   and password_hash = extensions.crypt('admin', password_hash);
update app_users set password_enc = extensions.pgp_sym_encrypt('pass123', app_secret_key())
 where password_enc is null and lower(username) = 'test123'
   and password_hash = extensions.crypt('pass123', password_hash);

-- The old shared login kept its password in PLAIN TEXT, readable with the
-- public key. It has just been copied (hashed) into app_users above, so the
-- plain-text copy is scrambled. Log in as before with the same password.
update app_credentials set password = encode(extensions.gen_random_bytes(16), 'hex'), updated_at = now() where id = 1;

-- ORDER OWNER — every existing order is assigned to the current login,
-- so that login keeps seeing exactly the orders it sees today.
alter table orders add column if not exists created_by text;
update orders
   set created_by = (select username from app_users where role = 'user' order by id limit 1)
 where created_by is null;
create index if not exists idx_orders_created_by on orders(created_by);

-- Safety net: an order saved by an older copy of the app (open on some
-- device before it was refreshed) has no owner — give it to that same
-- original login instead of leaving it invisible.
create or replace function orders_default_owner() returns trigger as $$
begin
  if new.created_by is null or new.created_by = '' then
    new.created_by := (select username from app_users where role = 'user' order by id limit 1);
  end if;
  return new;
end;
$$ language plpgsql security definer set search_path = public;

drop trigger if exists trg_orders_default_owner on orders;
create trigger trg_orders_default_owner
  before insert on orders
  for each row execute function orders_default_owner();

-- Activity log now records which user did each action
alter table activity_log add column if not exists user_name text;

-- ── LOGIN / SESSION FUNCTIONS ─────────────────────────────────────
create or replace function app_login(p_username text, p_password text, p_device_id text)
returns table(session_token text, user_name text, user_role text)
language plpgsql security definer set search_path = public, extensions as $$
declare
  u app_users%rowtype;
  t text;
begin
  select * into u from app_users a
   where lower(a.username) = lower(trim(p_username)) and a.active;
  if not found or u.password_hash <> extensions.crypt(p_password, u.password_hash) then
    return;  -- no rows = wrong username/password
  end if;
  delete from app_sessions s where s.last_seen_at < now() - interval '30 days';
  -- Users created before viewable passwords: keep an encrypted copy from now on
  if u.password_enc is null then
    update app_users a set password_enc = extensions.pgp_sym_encrypt(p_password, app_secret_key()) where a.id = u.id;
  end if;
  t := encode(extensions.gen_random_bytes(24), 'hex');
  insert into app_sessions(token, username, device_id) values (t, u.username, p_device_id);
  return query select t, u.username, u.role;
end $$;

-- Returns the user for a valid token (no rows = signed out / changed / disabled)
create or replace function app_session_check(p_token text)
returns table(user_name text, user_role text)
language plpgsql security definer set search_path = public as $$
begin
  update app_sessions s set last_seen_at = now() where s.token = p_token;
  return query
    select a.username, a.role
      from app_sessions s join app_users a on lower(a.username) = lower(s.username)
     where s.token = p_token and a.active;
end $$;

create or replace function app_logout(p_token text) returns void
language sql security definer set search_path = public as $$
  delete from app_sessions where token = p_token;
$$;

-- Internal: returns the admin's username for a valid admin token, else errors
create or replace function app_require_admin(p_token text) returns text
language plpgsql security definer set search_path = public as $$
declare v text;
begin
  select a.username into v
    from app_sessions s join app_users a on lower(a.username) = lower(s.username)
   where s.token = p_token and a.active and a.role = 'admin';
  if v is null then raise exception 'Only an admin can do this'; end if;
  return v;
end $$;

-- ── ADMIN FUNCTIONS (all require a valid admin session) ──────────
create or replace function app_list_users(p_token text)
returns table(id bigint, username text, role text, active boolean, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  perform app_require_admin(p_token);
  return query select a.id, a.username, a.role, a.active, a.created_at from app_users a order by a.id;
end $$;

create or replace function app_create_user(p_token text, p_username text, p_password text, p_role text)
returns void
language plpgsql security definer set search_path = public, extensions as $$
declare v_name text := trim(p_username);
begin
  perform app_require_admin(p_token);
  if v_name !~ '^[A-Za-z0-9._@-]{3,30}$' then raise exception 'Username: 3-30 letters/numbers (. _ - @ allowed, no spaces)'; end if;
  if length(coalesce(p_password,'')) < 4 then raise exception 'Password must be at least 4 characters'; end if;
  if p_role not in ('admin','user') then raise exception 'Invalid role'; end if;
  if exists (select 1 from app_users a where lower(a.username) = lower(v_name)) then
    raise exception 'Username "%" already exists', v_name;
  end if;
  insert into app_users(username, password_hash, role, password_enc)
  values (v_name, extensions.crypt(p_password, extensions.gen_salt('bf')), p_role,
          extensions.pgp_sym_encrypt(p_password, app_secret_key()));
end $$;

create or replace function app_set_password(p_token text, p_username text, p_password text)
returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform app_require_admin(p_token);
  if length(coalesce(p_password,'')) < 4 then raise exception 'Password must be at least 4 characters'; end if;
  update app_users set password_hash = extensions.crypt(p_password, extensions.gen_salt('bf')),
                       password_enc = extensions.pgp_sym_encrypt(p_password, app_secret_key()),
                       updated_at = now()
   where lower(username) = lower(p_username);
  if not found then raise exception 'User not found'; end if;
  -- sign that user out everywhere (but keep the admin's own current login)
  delete from app_sessions where lower(username) = lower(p_username) and token <> p_token;
end $$;

create or replace function app_set_active(p_token text, p_username text, p_active boolean)
returns void
language plpgsql security definer set search_path = public as $$
declare me text;
begin
  me := app_require_admin(p_token);
  if lower(me) = lower(p_username) and not p_active then raise exception 'You cannot disable your own account'; end if;
  update app_users set active = p_active, updated_at = now() where lower(username) = lower(p_username);
  if not found then raise exception 'User not found'; end if;
  if not p_active then delete from app_sessions where lower(username) = lower(p_username); end if;
end $$;

-- Rename keeps all of that user's orders attached to them
create or replace function app_rename_user(p_token text, p_old text, p_new text)
returns void
language plpgsql security definer set search_path = public as $$
declare v_old text; v_new text := trim(p_new);
begin
  perform app_require_admin(p_token);
  if v_new !~ '^[A-Za-z0-9._@-]{3,30}$' then raise exception 'Username: 3-30 letters/numbers (. _ - @ allowed, no spaces)'; end if;
  select username into v_old from app_users where lower(username) = lower(p_old);
  if v_old is null then raise exception 'User not found'; end if;
  if lower(v_old) <> lower(v_new) and exists (select 1 from app_users where lower(username) = lower(v_new)) then
    raise exception 'Username "%" already exists', v_new;
  end if;
  update app_users set username = v_new, updated_at = now() where username = v_old;
  update orders set created_by = v_new where created_by = v_old;
  update parts set added_by = v_new where added_by = v_old;
  update app_sessions set username = v_new where username = v_old;
  update device_sessions set user_name = v_new where user_name = v_old;
end $$;

grant execute on function app_login(text,text,text) to anon, authenticated;
grant execute on function app_session_check(text) to anon, authenticated;
grant execute on function app_logout(text) to anon, authenticated;
grant execute on function app_require_admin(text) to anon, authenticated;
grant execute on function app_list_users(text) to anon, authenticated;
grant execute on function app_create_user(text,text,text,text) to anon, authenticated;
grant execute on function app_set_password(text,text,text) to anon, authenticated;
grant execute on function app_set_active(text,text,boolean) to anon, authenticated;
grant execute on function app_rename_user(text,text,text) to anon, authenticated;

-- Admin: see a user's current password (NULL = not available yet — it
-- appears after that user's next login, or once the admin sets a new one)
create or replace function app_get_password(p_token text, p_username text)
returns text
language plpgsql security definer set search_path = public, extensions as $$
declare v bytea;
begin
  perform app_require_admin(p_token);
  select password_enc into v from app_users where lower(username) = lower(p_username);
  if not found then raise exception 'User not found'; end if;
  if v is null then return null; end if;
  return extensions.pgp_sym_decrypt(v, app_secret_key());
end $$;

-- Admin: remove a user completely. Their login, sessions and devices go;
-- their ORDERS ARE KEPT, renamed to "<name> (removed)" so sales history stays
-- and a new user with the same name doesn't inherit them.
create or replace function app_delete_user(p_token text, p_username text)
returns void
language plpgsql security definer set search_path = public as $$
declare me text; v_name text; v_role text;
begin
  me := app_require_admin(p_token);
  select username, role into v_name, v_role from app_users where lower(username) = lower(p_username);
  if v_name is null then raise exception 'User not found'; end if;
  if lower(v_name) = lower(me) then raise exception 'You cannot remove your own account'; end if;
  update orders set created_by = v_name || ' (removed)' where created_by = v_name;
  update parts set added_by = v_name || ' (removed)' where added_by = v_name;
  delete from app_sessions where lower(username) = lower(v_name);
  update device_sessions set revoked = true, revoked_at = now() where user_name = v_name and not revoked;
  delete from app_users where username = v_name;
end $$;

grant execute on function app_get_password(text,text) to anon, authenticated;
grant execute on function app_delete_user(text,text) to anon, authenticated;

-- ── APP LOCK (admin can pause all changes by normal users) ─────────
-- Everyone can READ the lock state (so every device knows instantly via
-- realtime); only an admin session can change it, through app_set_lock().
create table if not exists app_settings (
  id int primary key check (id = 1),
  locked boolean not null default false,
  locked_by text,
  locked_at timestamptz,
  updated_at timestamptz default now()
);
insert into app_settings (id) values (1) on conflict (id) do nothing;
alter table app_settings enable row level security;
drop policy if exists "Read settings" on app_settings;
create policy "Read settings" on app_settings for select using (true);
revoke insert, update, delete on app_settings from anon, authenticated;
grant select on app_settings to anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and tablename='app_settings') then
    alter publication supabase_realtime add table app_settings;
  end if;
end $$;

create or replace function app_set_lock(p_token text, p_locked boolean)
returns void
language plpgsql security definer set search_path = public as $$
declare me text;
begin
  me := app_require_admin(p_token);
  update app_settings
     set locked = p_locked,
         locked_by = case when p_locked then me else null end,
         locked_at = case when p_locked then now() else null end,
         updated_at = now()
   where id = 1;
end $$;
grant execute on function app_set_lock(text,boolean) to anon, authenticated;

-- ── LOGIN WITH CLEAR REASONS + DAILY WRONG-PASSWORD COUNT ──────────
-- status: ok | no_user | disabled | wrong_password
-- failed_today: wrong passwords for that username today (India time),
-- counted across all devices; reset after a successful login.
create table if not exists app_login_failures (
  username text not null,
  day date not null,
  attempts int not null default 0,
  primary key (username, day)
);
alter table app_login_failures enable row level security;
revoke all on app_login_failures from anon, authenticated;

create or replace function app_login2(p_username text, p_password text, p_device_id text)
returns table(status text, session_token text, user_name text, user_role text, failed_today int)
language plpgsql security definer set search_path = public, extensions as $$
declare
  u app_users%rowtype;
  t text;
  f int;
  v_day date := (now() at time zone 'Asia/Kolkata')::date;
begin
  select * into u from app_users a where lower(a.username) = lower(trim(p_username));
  if not found then
    return query select 'no_user'::text, null::text, null::text, null::text, 0;
    return;
  end if;
  if not u.active then
    return query select 'disabled'::text, null::text, null::text, null::text, 0;
    return;
  end if;
  if u.password_hash <> extensions.crypt(p_password, u.password_hash) then
    delete from app_login_failures lf where lf.day < v_day - 7;
    insert into app_login_failures as lf (username, day, attempts)
    values (lower(u.username), v_day, 1)
    on conflict (username, day) do update set attempts = lf.attempts + 1
    returning lf.attempts into f;
    return query select 'wrong_password'::text, null::text, null::text, null::text, f;
    return;
  end if;
  delete from app_login_failures lf where lf.username = lower(u.username);
  delete from app_sessions s where s.last_seen_at < now() - interval '30 days';
  if u.password_enc is null then
    update app_users a set password_enc = extensions.pgp_sym_encrypt(p_password, app_secret_key()) where a.id = u.id;
  end if;
  t := encode(extensions.gen_random_bytes(24), 'hex');
  insert into app_sessions(token, username, device_id) values (t, u.username, p_device_id);
  return query select 'ok'::text, t, u.username, u.role, 0;
end $$;
grant execute on function app_login2(text,text,text) to anon, authenticated;

-- Make the new functions visible to the API immediately
notify pgrst, 'reload schema';

select 'Setup complete! All tables ready.' as result;
