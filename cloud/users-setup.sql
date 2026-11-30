-- Shared users in the cloud (Supabase): one list of users for every computer that runs the platform.
-- Run once in the Supabase SQL editor. Safe to run again.
--
-- Sign-up and sign-in are Supabase Auth (passwords are stored only as a bcrypt hash; nobody can read them).
-- This file adds the "profiles" table: the role of every user, and who may see and change what.
--   pending  - signed up, waits for an admin to approve; cannot enter the platform
--   user     - a tester: uses the platform, cannot manage users
--   admin    - manages users
-- The first user to sign up becomes the admin. Everyone after that starts as "pending".
-- Row level security: a user sees only their own row; an admin sees and changes all rows.

create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  email       text not null,
  role        text not null default 'pending' check (role in ('pending', 'user', 'admin')),
  created_at  timestamptz not null default now(),
  last_login  timestamptz,
  logins      integer not null default 0
);
alter table public.profiles enable row level security;

-- Is the signed-in user an admin? (security definer, so the check itself is not blocked by the row rules)
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

-- Every new sign-up gets a profile: the very first one is the admin, the rest wait for approval.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, role)
  values (new.id, lower(new.email), case when exists (select 1 from public.profiles) then 'pending' else 'admin' end);
  return new;
end;
$$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- Counts each sign-in (the user can only touch their own row, and only these two fields).
create or replace function public.touch_login() returns void
language sql security definer set search_path = public as $$
  update public.profiles set last_login = now(), logins = logins + 1 where id = auth.uid();
$$;

-- There is always one admin left: the last admin cannot be demoted or deleted.
create or replace function public.keep_one_admin() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.role = 'admin' and (tg_op = 'DELETE' or new.role <> 'admin')
     and (select count(*) from public.profiles where role = 'admin') <= 1 then
    raise exception 'LAST_ADMIN';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;
drop trigger if exists keep_one_admin on public.profiles;
create trigger keep_one_admin before update or delete on public.profiles for each row execute function public.keep_one_admin();

-- Deleting a user from the list deletes the account too (so the email can sign up again later).
create or replace function public.delete_user(uid uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'FORBIDDEN'; end if;
  if uid = auth.uid() then raise exception 'CANNOT_DELETE_SELF'; end if;
  delete from public.profiles where id = uid;
  delete from auth.users where id = uid;
end;
$$;

drop policy if exists "see own or admin" on public.profiles;
create policy "see own or admin" on public.profiles for select using (id = (select auth.uid()) or (select public.is_admin()));
drop policy if exists "admin changes" on public.profiles;
create policy "admin changes" on public.profiles for update using ((select public.is_admin())) with check ((select public.is_admin()));
drop policy if exists "admin deletes" on public.profiles;
create policy "admin deletes" on public.profiles for delete using ((select public.is_admin()));
-- No insert policy: rows are created only by the sign-up trigger.

-- Only signed-in users reach the table and the functions (the row rules above still decide which rows).
-- Needed when the project does not expose new tables automatically.
revoke all on public.profiles from anon;
grant select, update, delete on public.profiles to authenticated;
revoke execute on function public.delete_user(uuid) from public, anon;
revoke execute on function public.touch_login() from public, anon;
grant execute on function public.delete_user(uuid) to authenticated;
grant execute on function public.touch_login() to authenticated;
grant execute on function public.is_admin() to authenticated;
revoke execute on function public.is_admin() from public, anon;
-- trigger functions are never called directly
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.keep_one_admin() from public, anon, authenticated;
