-- Read-only. Export privately before and after schema.sql; compare by user_id.
with workspaces as (
 select user_id,active_strategy_id,strategies,updated_at,
   case when jsonb_typeof(strategies)='array' then strategies
        when strategies->'version'='2'::jsonb and jsonb_typeof(strategies->'strategies')='array'
          and jsonb_typeof(strategies->'snapshots')='array' then strategies->'strategies' end as configs
 from public.strategy_workspaces
)
select user_id,updated_at,
 encode(sha256(convert_to(jsonb_build_array(active_strategy_id,strategies)::text,'UTF8')),'hex') as content_hash,
 jsonb_array_length(configs) as strategy_count,
 case when jsonb_typeof(strategies->'snapshots')='array' then jsonb_array_length(strategies->'snapshots') else 0 end snapshot_count,
 case when configs is null or jsonb_array_length(configs)=0 then 'invalid'
      when (select count(distinct nullif(trim(s->>'id'),'')) from jsonb_array_elements(configs) s)
           <>jsonb_array_length(configs) then 'invalid ids'
      when not exists(select from jsonb_array_elements(configs) s where s->>'id'=active_strategy_id)
        then 'missing active' else 'ok' end as structural_check
from workspaces order by user_id;
