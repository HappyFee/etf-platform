-- Run once after schema.sql, in a staging project first.
begin;

create table public.pilot_members (
 user_id uuid primary key references auth.users(id), enabled boolean not null default true
);
-- Immutable activations; drafts remain in strategy_workspaces behind its CAS.
create table public.strategies (
 user_id uuid not null references public.pilot_members,
 strategy_id text not null, revision bigint not null check(revision>0),
 config jsonb not null, activated_at timestamptz not null default now(),
 primary key(user_id,strategy_id,revision)
);
create table public.portfolios (
 id uuid primary key default gen_random_uuid(), user_id uuid not null,
 strategy_id text not null, revision bigint not null, name text not null,
 mode text not null check(mode in ('paper','manual')), currency text not null default 'CNY' check(currency='CNY'),
 start_date date not null, archived_at timestamptz,
 state_recorded_at timestamptz not null default clock_timestamp(),
 ledger_seq bigint not null default 0, cash numeric(18,2) not null default 0 check(cash>=0),
 units numeric(30,12) not null default 0 check(units>=0), unit_value numeric(24,12) not null default 1,
 marked_equity numeric(18,2), positions jsonb not null default '{}', receivables jsonb not null default '{}', reconciled_at timestamptz,
 unique(user_id,id), unique(user_id,id,strategy_id),
 foreign key(user_id,strategy_id,revision) references public.strategies
);
create table public.notification_channels (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references public.pilot_members,
 label text not null, secret_ref text not null check(secret_ref ~ '^FEISHU_[A-Z0-9_]{1,48}$'),
 verified_at timestamptz, disabled_at timestamptz, unique(user_id,id)
);
create table public.subscriptions (
 user_id uuid not null, portfolio_id uuid primary key, channel_id uuid not null, enabled boolean not null default false,
 foreign key(user_id,portfolio_id) references public.portfolios(user_id,id),
 foreign key(user_id,channel_id) references public.notification_channels(user_id,id)
);
create table public.signal_runs (
 id uuid primary key default gen_random_uuid(), user_id uuid not null, portfolio_id uuid not null,
 strategy_id text not null, revision bigint not null, ledger_seq bigint not null, trade_day date not null,
 slot text not null check(slot in ('tail','review')), parent_id uuid,
 as_of timestamptz not null, expires_at timestamptz not null, created_at timestamptz not null default now(),
 input_hash text not null, engine text not null, frozen jsonb not null, result jsonb not null,
 unique(portfolio_id,trade_day,slot), unique(user_id,portfolio_id,id),
 foreign key(user_id,portfolio_id,strategy_id) references public.portfolios(user_id,id,strategy_id),
 foreign key(user_id,strategy_id,revision) references public.strategies,
 foreign key(user_id,portfolio_id,parent_id) references public.signal_runs(user_id,portfolio_id,id),
 check((slot='tail')=(parent_id is null))
);
create table public.ledger_events (
 user_id uuid not null, portfolio_id uuid not null, seq bigint not null,
 client_id uuid not null, occurred_at timestamptz not null, recorded_at timestamptz not null default now(),
 payload jsonb not null, run_id uuid, before_state jsonb not null, after_state jsonb not null,
 primary key(portfolio_id,seq), unique(portfolio_id,client_id),
 foreign key(user_id,portfolio_id) references public.portfolios(user_id,id),
 foreign key(user_id,portfolio_id,run_id) references public.signal_runs(user_id,portfolio_id,id)
);
create unique index unique_fill on public.ledger_events(portfolio_id, ((occurred_at at time zone 'Asia/Shanghai')::date),
 (payload->>'fillId')) where payload->>'kind' in ('buy','sell') and payload->>'fillId' <> '';

create table public.notification_outbox (
 id uuid primary key default gen_random_uuid(), user_id uuid not null, portfolio_id uuid not null,
 run_id uuid not null, channel_id uuid not null, status text not null default 'pending'
 check(status in ('pending','leased','accepted','failed','unknown','expired')),
 attempts integer not null default 0, lease_id uuid, lease_until timestamptz, updated_at timestamptz not null default now(),
 unique(run_id,channel_id), foreign key(user_id,portfolio_id,run_id) references public.signal_runs(user_id,portfolio_id,id),
 foreign key(user_id,channel_id) references public.notification_channels(user_id,id)
);

do $$
declare t text;
begin
 foreach t in array array['pilot_members','strategies','portfolios','notification_channels','subscriptions',
   'signal_runs','ledger_events','notification_outbox'] loop
   execute format('alter table public.%I enable row level security',t);
   execute format('revoke all on public.%I from public,anon,authenticated,service_role',t);
   execute format('grant select on public.%I to service_role',t);
   if t='pilot_members' then
     create policy member_read on public.pilot_members for select to authenticated using(user_id=auth.uid() and enabled);
   elsif t not in ('notification_channels','notification_outbox') then
     execute format('create policy owner_read on public.%I for select to authenticated using
        (user_id=auth.uid() and exists(select from public.pilot_members where user_id=auth.uid() and enabled))',t);
   else continue;
   end if;
   execute format('grant select on public.%I to authenticated',t);
 end loop;
end $$;

create function public.activate_strategy(owner_id uuid, strategy text, expected_revision bigint,
  portfolio_name text, account_mode text, first_day date, existing_id uuid default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare cfg jsonb; pid uuid;
begin
 if owner_id is distinct from auth.uid() or not exists(select from public.pilot_members where user_id=owner_id and enabled)
   then raise exception 'unauthorized'; end if;
 if nullif(trim(portfolio_name),'') is null or length(portfolio_name)>60 then raise exception 'invalid name'; end if;
 select s into strict cfg from public.strategy_workspaces w,
   lateral jsonb_array_elements(case when jsonb_typeof(w.strategies)='array' then w.strategies else w.strategies->'strategies' end) s
   where w.user_id=owner_id and w.revision=expected_revision and s->>'id'=strategy for share of w;
 if cfg->>'kind' is distinct from 'base' or cfg#>>'{universeSelection,mode}'='dynamic'
    or cfg#>>'{rotationRules,enabled}' is distinct from 'true' or cfg#>>'{portfolio,weighting}' is distinct from 'equal'
    or cfg->'filters' is distinct from '[]'::jsonb or coalesce(jsonb_array_length(cfg->'universe'),0) not between 1 and 150
    then raise exception '仅支持固定池、无额外过滤、涨幅轮动、等权'; end if;
 insert into public.strategies(user_id,strategy_id,revision,config) values(owner_id,strategy,expected_revision,cfg)
   on conflict do nothing;
 if existing_id is null then
   insert into public.portfolios(user_id,strategy_id,revision,name,mode,start_date)
    values(owner_id,strategy,expected_revision,portfolio_name,account_mode,first_day) returning id into pid;
 else
   update public.portfolios set revision=expected_revision,reconciled_at=null,state_recorded_at=clock_timestamp()
     where id=existing_id and user_id=owner_id and strategy_id=strategy and archived_at is null returning id into strict pid;
 end if;
 return pid;
end $$;
revoke all on function public.activate_strategy from public,anon;
grant execute on function public.activate_strategy to authenticated;

create function public.post_event(owner_id uuid,pid uuid,expected_seq bigint,client_key uuid,event jsonb)
returns bigint language plpgsql security definer set search_path='' as $$
declare p public.portfolios; old public.ledger_events; last_event public.ledger_events;
 kind text:=event->>'kind'; code text:=event->>'symbol'; ts timestamptz:=(event->>'at')::timestamptz;
 qty numeric:=coalesce((event->>'quantity')::numeric,0); px numeric:=coalesce((event->>'price')::numeric,0);
 amt numeric:=coalesce((event->>'amount')::numeric,0); fee numeric:=coalesce((event->>'fee')::numeric,0);
 flow numeric:=0; equity numeric; marks jsonb:=coalesce(event->'marks','{}'::jsonb);
 shares numeric; due numeric; before_snapshot jsonb; cleared boolean:=false;
begin
 if owner_id is distinct from auth.uid() or not exists(select from public.pilot_members where user_id=owner_id and enabled)
   then raise exception 'unauthorized'; end if;
 select * into strict p from public.portfolios where id=pid and user_id=owner_id and archived_at is null for update;
 select * into old from public.ledger_events where portfolio_id=pid and client_id=client_key;
 if found then
   if event is distinct from old.payload then raise exception 'idempotency conflict'; end if;
   return old.seq;
 end if;
 if expected_seq is distinct from p.ledger_seq then raise exception '余额已变更，请刷新'; end if;
 select * into last_event from public.ledger_events where portfolio_id=pid and seq=p.ledger_seq;
 if ts is null or ts>clock_timestamp() or (ts at time zone 'Asia/Shanghai')::date<p.start_date or ts<last_event.occurred_at
   then raise exception '时间无效，须按实际发生顺序录入'; end if;
 if not (amt between 0 and 1e14 and fee between 0 and 1e10 and abs(qty)<=1e12 and px between 0 and 1e7)
    or round(amt,2)<>amt or round(fee,2)<>fee or round(qty)<>qty or round(px,6)<>px
    then raise exception '金额、价格或份额精度错误'; end if;
 if kind in ('buy','sell','transfer','split','accrue','payout') and coalesce(code,'') !~ '^[0-9]{6}$'
    then raise exception '代码无效'; end if;
 before_snapshot:=jsonb_build_object('cash',p.cash,'positions',p.positions,'receivables',p.receivables,
   'units',p.units,'unitValue',p.unit_value,'equity',p.marked_equity);
 p.marked_equity:=null;
 -- Price the existing fund immediately before each external flow. Unpaid dividends are assets.
 if kind in ('deposit','withdraw','transfer','reconcile') then
   if exists(select from jsonb_each_text(p.positions) h where
       coalesce(marks->>h.key,'') !~ '^[0-9]+([.][0-9]{1,6})?$' or (marks->>h.key)::numeric<=0)
     then raise exception '缺少持仓原价'; end if;
   equity:=p.cash + coalesce((select sum(h.value::numeric*(marks->>h.key)::numeric) from jsonb_each_text(p.positions) h),0)
     + coalesce((select sum(r.value::numeric) from jsonb_each_text(p.receivables) r),0);
   if p.units>0 then p.unit_value:=equity/p.units;
   elsif equity<>0 then raise exception '初始权益必须先转入或入金'; end if;
   flow:=case kind when 'deposit' then amt when 'withdraw' then -amt when 'transfer' then round(px*qty,2) else 0 end;
   if p.unit_value<=0 or equity+flow<0 then raise exception '权益不足或净值为零'; end if;
   p.units:=case when equity+flow=0 then 0 else (equity+flow)/p.unit_value end;
   p.marked_equity:=equity+flow;
 end if;
 shares:=coalesce((p.positions->>code)::numeric,0);
 due:=coalesce((p.receivables->>code)::numeric,0);
 if kind in ('deposit','withdraw','interest','fee','accrue','payout') and amt<=0 then raise exception '金额必须为正'; end if;
 case
 when kind in ('deposit','interest') then p.cash:=p.cash+amt;
 when kind in ('withdraw','fee') then p.cash:=p.cash-amt;
 when kind in ('buy','sell','transfer') then
   if qty<=0 or px<=0 then raise exception '请录入真实价格和份额'; end if;
   if kind<>'transfer' then
     if p.mode='manual' and (event->>'source' is distinct from 'broker' or nullif(trim(event->>'fillId'),'') is null)
       then raise exception '实盘须录入券商成交编号'; end if;
     p.cash:=p.cash+round(px*qty,2)*(case when kind='buy' then -1 else 1 end)-fee;
   end if;
   shares:=shares+qty*(case when kind='sell' then -1 else 1 end);
 when kind='split' then
   if shares<=0 or qty=0 then raise exception '无效折算'; end if;
   shares:=shares+qty; p.cash:=p.cash+amt;
 when kind='accrue' then due:=due+amt;
 when kind='payout' then due:=due-amt; p.cash:=p.cash+amt;
 when kind='reverse' then
   if last_event.seq is null or last_event.payload->>'kind'='reverse' or (event->>'ref')::bigint is distinct from last_event.seq
     then raise exception '只能冲正上一笔'; end if;
   p.units:=(last_event.before_state->>'units')::numeric;
   p.unit_value:=(last_event.before_state->>'unitValue')::numeric;
   p.marked_equity:=(last_event.before_state->>'equity')::numeric;
   p.cash:=(last_event.before_state->>'cash')::numeric;
   p.positions:=last_event.before_state->'positions'; p.receivables:=last_event.before_state->'receivables';
 when kind='reconcile' then
   if not(event ? 'amount') or amt<>p.cash or event->'positions' is distinct from p.positions or event->'receivables' is distinct from p.receivables
      then raise exception '券商余额、份额或应收不一致'; end if;
   cleared:=true;
 else raise exception '未知流水类型';
 end case;
 if p.cash<0 or shares<0 or due<0 then raise exception '余额、份额或应收不足，需核账'; end if;
 if kind in ('buy','sell','transfer','split') then
   p.positions:=case when shares=0 then p.positions-code else jsonb_set(p.positions,array[code],to_jsonb(shares)) end;
 elsif kind in ('accrue','payout') then
   p.receivables:=case when due=0 then p.receivables-code else jsonb_set(p.receivables,array[code],to_jsonb(due)) end;
 end if;
 insert into public.ledger_events values(owner_id,pid,p.ledger_seq+1,client_key,ts,now(),event,
   (event->>'runId')::uuid,before_snapshot,jsonb_build_object('units',p.units,'unitValue',p.unit_value,'equity',p.marked_equity,'cash',p.cash,'positions',p.positions,'receivables',p.receivables));
 update public.portfolios set units=p.units,unit_value=p.unit_value,marked_equity=p.marked_equity,cash=p.cash,positions=p.positions,receivables=p.receivables,ledger_seq=p.ledger_seq+1,
    reconciled_at=case when cleared then ts end,state_recorded_at=clock_timestamp() where id=pid;
 return p.ledger_seq+1;
end $$;
revoke all on function public.post_event from public,anon;
grant execute on function public.post_event to authenticated;

-- Only the server can write a run. A review must reuse its parent's frozen state.
create function public.record_shadow(pid uuid, day_key date, slot_key text, rev bigint, seq bigint,
  basis jsonb, outcome jsonb, digest text, engine_id text) returns uuid
language plpgsql security definer set search_path='' as $$
declare p public.portfolios; parent public.signal_runs; rid uuid; cutoff timestamptz;
begin
 select * into strict p from public.portfolios where id=pid and archived_at is null for update;
 if not exists(select from public.pilot_members where user_id=p.user_id and enabled) then raise exception 'disabled'; end if;
 if day_key<>(now() at time zone 'Asia/Shanghai')::date or day_key<p.start_date or digest !~ '^[0-9a-f]{64}$'
    then raise exception 'invalid day or hash'; end if;
 if slot_key='tail' then
   if p.ledger_seq<>seq or p.revision<>rev then raise exception 'stale state'; end if;
   cutoff:=(day_key+time '14:40') at time zone 'Asia/Shanghai';
   if (basis#>>'{state,recordedAt}')::timestamptz is distinct from p.state_recorded_at
      or (p.state_recorded_at>cutoff and outcome->>'status' is distinct from 'BLOCKED')
      or basis#>'{state,positions}' is distinct from p.positions
      or (basis#>>'{state,reconciled}')::timestamptz is distinct from p.reconciled_at
      or (basis#>>'{state,start}')::date is distinct from p.start_date
      or not exists(select from public.strategies s where s.user_id=p.user_id and s.strategy_id=p.strategy_id
         and s.revision=rev and s.config=basis#>'{state,config}')
      then raise exception 'decision state unavailable at cutoff or inconsistent'; end if;
 else
   select * into strict parent from public.signal_runs where portfolio_id=pid and trade_day=day_key and slot='tail';
   if parent.revision<>rev or parent.ledger_seq<>seq or parent.frozen->'state' is distinct from basis->'state'
      or parent.engine<>engine_id then raise exception 'review state mismatch'; end if;
   cutoff:=(day_key+time '18:45') at time zone 'Asia/Shanghai';
 end if;
 if now()<cutoff then raise exception 'too early'; end if;
 insert into public.signal_runs(user_id,portfolio_id,strategy_id,revision,ledger_seq,trade_day,slot,parent_id,
    as_of,expires_at,input_hash,engine,frozen,result)
 values(p.user_id,p.id,p.strategy_id,rev,seq,day_key,slot_key,parent.id,cutoff,cutoff+interval '5 minutes',
    digest,engine_id,basis,outcome)
 on conflict do nothing returning id into rid;
 if rid is null then
   select id into rid from public.signal_runs where portfolio_id=pid and trade_day=day_key and slot=slot_key
     and revision=rev and ledger_seq=seq and input_hash=digest and engine=engine_id and frozen=basis and result=outcome;
   if rid is null then raise exception 'immutable run conflict'; end if;
 elsif slot_key='tail' and now()<cutoff+interval '5 minutes' then
   insert into public.notification_outbox(user_id,portfolio_id,run_id,channel_id)
    select p.user_id,pid,rid,c.id from public.subscriptions s join public.notification_channels c on c.id=s.channel_id
    where s.portfolio_id=pid and s.enabled and c.verified_at is not null and c.disabled_at is null;
 end if;
 return rid;
end $$;

create function public.claim_shadow() returns table(job uuid,lease uuid,run uuid,ref text,deadline timestamptz)
language plpgsql security definer set search_path='' as $$
begin
 -- No idempotency contract with webhooks: a lost acknowledgement must not trigger another send.
 update public.notification_outbox set status='unknown',updated_at=now() where status='leased' and lease_until<now();
 update public.notification_outbox o set status='expired',updated_at=now() from public.signal_runs r
   where r.id=o.run_id and o.status='pending' and r.expires_at<=now()+interval '8 seconds';
 return query
 with candidate as (
   select o.id,c.secret_ref,r.expires_at from public.notification_outbox o
   join public.notification_channels c on c.id=o.channel_id
   join public.pilot_members m on m.user_id=o.user_id
   join public.signal_runs r on r.id=o.run_id
   join public.portfolios p on p.id=o.portfolio_id
   join public.subscriptions s on s.portfolio_id=p.id and s.channel_id=c.id
   where o.status='pending' and m.enabled and s.enabled and c.disabled_at is null and c.verified_at is not null
     and p.archived_at is null and p.revision=r.revision and p.ledger_seq=r.ledger_seq
     and r.expires_at>now()+interval '8 seconds'
   order by r.expires_at for update of o skip locked limit 1
 )
 update public.notification_outbox o set status='leased',lease_id=gen_random_uuid(),attempts=attempts+1,
    lease_until=now()+interval '30 seconds',updated_at=now() from candidate c where o.id=c.id
 returning o.id,o.lease_id,o.run_id,c.secret_ref,c.expires_at;
end $$;

create function public.finish_shadow(job uuid,lease uuid,outcome text) returns void
language plpgsql security definer set search_path='' as $$
begin
 if outcome not in ('accepted','failed','unknown','expired') then raise exception 'invalid outcome'; end if;
 update public.notification_outbox set status=outcome,updated_at=now()
   where id=job and lease_id=lease and status='leased';
 if not found then raise exception 'lease lost'; end if;
end $$;
revoke all on function public.record_shadow, public.claim_shadow, public.finish_shadow from public,anon,authenticated;
grant execute on function public.record_shadow, public.claim_shadow, public.finish_shadow to service_role;
commit;
