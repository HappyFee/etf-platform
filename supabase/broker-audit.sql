-- Export ONE manual portfolio and ONE statement date for offline reconciliation.
-- Replace both parameters. No account IDs, names, access tokens or research configurations returned.
with params as (select '<portfolio UUID>'::uuid as pid, date '<YYYY-MM-DD>' as business_day)
select q.business_day, p.mode, e.seq, e.occurred_at,
  e.payload->>'kind' as kind, e.payload->>'ref' as reversal_seq,
  e.payload->>'fillId' as fill_id, e.payload->>'symbol' as symbol,
  e.payload->>'price' as price, e.payload->>'quantity' as quantity, e.payload->>'fee' as fee,
  e.after_state->>'cash' as cash, e.after_state->'positions' as positions,
  e.after_state->'receivables' as receivables, e.after_state->>'equity' as equity
from params q join public.portfolios p on p.id=q.pid and p.mode='manual'
join public.ledger_events e on e.portfolio_id=p.id and e.user_id=p.user_id
where (e.occurred_at at time zone 'Asia/Shanghai')::date=q.business_day
order by e.seq;
