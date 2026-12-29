-- Admin-only, read-only. Keep exports private. Replace both parameters before running.
with params as (select '<portfolio UUID>'::uuid as pid, date '<YYYY-MM-DD>' as start_day)
select r.*,
  coalesce((select jsonb_agg(jsonb_build_object('status',o.status,'attempts',o.attempts,'updated_at',o.updated_at))
            from public.notification_outbox o where o.run_id=r.id),'[]'::jsonb) as deliveries
from public.signal_runs r join params p on p.pid=r.portfolio_id
where r.trade_day>=p.start_day and r.trade_day<p.start_day+60
order by r.trade_day,r.slot;
