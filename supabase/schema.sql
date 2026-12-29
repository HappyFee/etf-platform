begin;
create table if not exists public.strategy_workspaces (
  user_id uuid primary key references auth.users(id) on delete cascade,
  strategies jsonb not null,
  active_strategy_id text not null,
  updated_at timestamptz not null default now()
);

alter table public.strategy_workspaces enable row level security;

drop policy if exists "Users can read own workspace"
on public.strategy_workspaces;

create policy "Users can read own workspace"
on public.strategy_workspaces
for select
using (auth.uid() = user_id);

drop policy if exists "Users can insert own workspace" on public.strategy_workspaces;
drop policy if exists "Users can update own workspace" on public.strategy_workspaces;
alter table public.strategy_workspaces add column if not exists revision bigint not null default 1;
revoke all on public.strategy_workspaces from public, anon, authenticated;
grant select on public.strategy_workspaces to authenticated;

create or replace function public.save_workspace(owner_id uuid, expected_revision bigint,
  strategies jsonb, active_strategy_id text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare saved bigint;
begin
  if auth.uid() is null or auth.uid() is distinct from owner_id then raise exception 'wrong session'; end if;
  if strategies->'version' is distinct from '2'::jsonb or
     jsonb_typeof(strategies->'strategies') is distinct from 'array' or
     jsonb_typeof(strategies->'snapshots') is distinct from 'array' or
     not exists(select from jsonb_array_elements(strategies->'strategies') s where s->>'id' = $4)
     or (select count(distinct nullif(trim(s->>'id'),'')) from jsonb_array_elements(strategies->'strategies') s)
       <> jsonb_array_length(strategies->'strategies')
     or exists(select from jsonb_array_elements(strategies->'strategies') s
       where coalesce(s->>'kind','') not in ('base','composite') or jsonb_typeof(s->'name') is distinct from 'string')
     then raise exception 'invalid workspace'; end if;
  if expected_revision=0 then
    insert into public.strategy_workspaces(user_id,strategies,active_strategy_id)
    values(owner_id,$3,$4) on conflict do nothing returning revision into saved;
  else
    update public.strategy_workspaces w set strategies=$3, active_strategy_id=$4, revision=w.revision+1
      where w.user_id=owner_id and w.revision=expected_revision returning revision into saved;
  end if;
  if saved is null then raise exception '工作区版本冲突，请导出后重新加载'; end if;
  return saved;
end $$;
revoke all on function public.save_workspace(uuid,bigint,jsonb,text) from public,anon;
grant execute on function public.save_workspace(uuid,bigint,jsonb,text) to authenticated;

create or replace function public.touch_strategy_workspace_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists strategy_workspaces_touch_updated_at
on public.strategy_workspaces;

create trigger strategy_workspaces_touch_updated_at
before update on public.strategy_workspaces
for each row
execute function public.touch_strategy_workspace_updated_at();
commit;
