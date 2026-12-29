import { beforeAll, afterAll, test, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { defaultRotationRules } from "../src/core/rotation";
import { defaultStrategy } from "../src/core/defaultStrategy";

const db = new PGlite();
const a = "00000000-0000-4000-8000-000000000001";
const b = "00000000-0000-4000-8000-000000000002";
const login = (id: string) => db.exec(`reset role; set role authenticated; set app.uid='${id}'`);
const migrate = (file: string) => db.exec(readFileSync("supabase/" + file, "utf8"));
beforeAll(async () => {
  await db.exec(`create role authenticated; create role anon; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    grant usage on schema auth to authenticated,anon;
    create function auth.uid() returns uuid language sql stable as $$select current_setting('app.uid',true)::uuid$$;
    insert into auth.users values ('${a}'),('${b}');`);
  await migrate("schema.sql");
  await migrate("schema.sql");
}, 30000);
afterAll(async () => { await db.close(); });

test("workspace CAS rejects stale and direct writes, including wrong owner", async () => {
  const save = (revision: number) => db.query("select save_workspace($1,$2,$3,$4) as rev",
    [a,revision,JSON.stringify({version:2,strategies:[defaultStrategy],snapshots:[]}),defaultStrategy.id]);
  await login(a);
  expect((await save(0)).rows).toEqual([{rev:1}]);
  await expect(save(0)).rejects.toThrow("冲突");
  await save(1);
  await expect(save(1)).rejects.toThrow("冲突");
  const audit=await db.query(readFileSync("supabase/workspace-audit.sql","utf8"));
  expect(audit.rows).toMatchObject([{strategy_count:1,snapshot_count:0,structural_check:"ok"}]);
  await expect(db.exec("update strategy_workspaces set revision=100")).rejects.toThrow();
  await login(b);
  expect((await db.query("select * from strategy_workspaces")).rows).toHaveLength(0);
  await expect(save(2)).rejects.toThrow("wrong session");
});
test("pilot: member isolation, atomic fills, accrual, split, reversal, shadow lease", async () => {
  await db.exec("reset role");
  // Pin only the test database clock for deterministic trading-day gates.
  const sql = readFileSync("supabase/pilot.sql","utf8");
  await db.exec(sql.replaceAll("now()", "timestamptz '2026-01-05 14:41+08'")
    .replaceAll("clock_timestamp()", "timestamptz '2026-01-05 14:39+08'"));
  await db.exec(`insert into pilot_members(user_id) values('${a}'),('${b}')`);
  await login(a);
  const cfg = {...defaultStrategy,id:"test-pilot",filters:[],rotationRules:defaultRotationRules};
  const current=await db.query<{revision:number}>("select revision from strategy_workspaces");
  const expected=current.rows[0]?.revision ?? 0;
  await db.query("select save_workspace($1,$4,$2,$3)",[a,JSON.stringify({version:2,strategies:[cfg],snapshots:[]}),cfg.id,expected]);
  const {rows:[{pid}]} = await db.query<{pid:string}>(
    "select activate_strategy($1,$2,$3,'first','manual','2025-01-01') pid",[a,cfg.id,expected+1]);
  const post = (seq:number,event:object,key=crypto.randomUUID(),owner=a) =>
    db.query("select post_event($1,$2,$3,$4,$5) seq",[owner,pid,seq,key,
      JSON.stringify({at:"2025-01-02T10:00:00+08:00",...event})]);
  const key = crypto.randomUUID();
  const deposit = {kind:"deposit",amount:10000};
  await post(0,deposit,key);
  expect((await post(0,deposit,key)).rows).toEqual([{seq:1}]);
  await expect(post(0,{...deposit,amount:2},key)).rejects.toThrow("idempotency");
  await expect(post(0,deposit)).rejects.toThrow("刷新");
  const symbol="510300";
  const fill={kind:"buy",symbol,quantity:1000,price:2,fee:5};
  await expect(post(1,fill)).rejects.toThrow("券商");
  await post(1,{...fill,source:"broker",fillId:"part1"});
  await post(2,{kind:"accrue",symbol,amount:50});
  await post(3,{kind:"payout",symbol,amount:50});
  await expect(post(4,{kind:"payout",symbol,amount:50})).rejects.toThrow("不足");
  await post(4,{kind:"split",symbol,quantity:1000});
  await post(5,{kind:"fee",amount:1});
  await post(6,{kind:"reverse",ref:6});
  const verify = {kind:"reconcile",at:"2025-01-02T16:00:00+08:00",amount:8045,positions:{[symbol]:2000},receivables:{},marks:{[symbol]:1}};
  await expect(post(7,{...verify,marks:{}})).rejects.toThrow("原价");
  await post(7,verify);
  expect((await db.query("select unit_value::float as nav from portfolios")).rows).toEqual([{nav:1.0045}]);
  const second=await db.query<{id:string}>("select activate_strategy($1,$2,$3,'second','paper','2025-01-01') id",[a,cfg.id,expected+1]);
  for(const [n,amount] of [100000,50000].entries()) {
    await db.query("select post_event($1,$2,$3,gen_random_uuid(),$4)",[a,second.rows[0].id,n,
      JSON.stringify({kind:"deposit",amount,at:"2025-01-02T10:00:00+08:00"})]);
  }
  expect((await db.query("select unit_value::float nav,units::float shares from portfolios where name='second'")).rows)
    .toEqual([{nav:1,shares:150000}]);
  await expect(db.exec("delete from ledger_events")).rejects.toThrow();
  await expect(db.exec("select * from notification_channels")).rejects.toThrow();
  await expect(db.exec("select claim_shadow()")).rejects.toThrow();
  await login(b);
  for (const t of ["strategies","ledger_events","portfolios"]) expect((await db.query("select * from "+t)).rows).toEqual([]);
  await expect(post(8,deposit,undefined,b)).rejects.toThrow();
  await db.exec(`reset role;
    insert into notification_channels(user_id,label,secret_ref,verified_at) values('${a}','test','FEISHU_A',now());
    insert into subscriptions select '${a}','${pid}',id,true from notification_channels;
    set role service_role`);
  const state={config:cfg,positions:verify.positions,start:"2025-01-01",reconciled:"2025-01-02T16:00:00+08:00",
    recordedAt:"2026-01-05T14:39:00+08:00"};
  const run = (frozen=state,status="TARGET") => db.query(
    "select record_shadow($1,'2026-01-05','tail',$2,8,$3,$4,repeat('a',64),'test')",
    [pid,expected+1,JSON.stringify({state:frozen}),JSON.stringify({status})]);
  await expect(run({...state,recordedAt:"2026-01-05T14:37:00+08:00"})).rejects.toThrow("inconsistent");
  expect((await run()).rows).toEqual((await run()).rows);
  await expect(run(state,"BLOCKED")).rejects.toThrow("immutable run conflict");
  const claimed = await db.query<{job:string,lease:string}>("select * from claim_shadow()");
  expect(claimed.rows).toHaveLength(1);
  expect((await db.query("select * from claim_shadow()")).rows).toHaveLength(0);
  await db.query("select finish_shadow($1,$2,'accepted')",[claimed.rows[0].job,claimed.rows[0].lease]);
  const exportDay = (file:string,date:string) => db.query(readFileSync("supabase/"+file,"utf8")
    .replace("<portfolio UUID>",pid).replace("<YYYY-MM-DD>",date));
  const ledger = await exportDay("broker-audit.sql","2025-01-02");
  expect(ledger.rows).toHaveLength(8);
  expect(ledger.rows.at(-1)).toMatchObject({mode:"manual",kind:"reconcile",cash:"8045.00",positions:verify.positions});
  const evidence = await exportDay("shadow-audit.sql","2026-01-05");
  expect(evidence.rows).toMatchObject([{portfolio_id:pid,deliveries:[{status:"accepted",attempts:1}]}]);
  await login(b);
  expect((await db.query("select * from signal_runs")).rows).toHaveLength(0);
});
