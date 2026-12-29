import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { compareAudit } from "../scripts/check-migration.mjs";
import { defaultStrategies, defaultStrategy } from "../src/core/defaultStrategy";
import { loadSupabaseWorkspace } from "../src/core/supabaseAuth";

const sql = (path:string) => readFileSync(path,"utf8");
const audit = (db:PGlite) => db.query(sql("supabase/workspace-audit.sql")).then(r=>r.rows);

test("restore a v1 PostgreSQL backup, migrate both formats and verify owner-only reads",async()=>{
  const source=new PGlite();
  const a=crypto.randomUUID(), b=crypto.randomUUID();
  const snapshot={version:1,id:"old",strategyId:defaultStrategy.id,strategyName:defaultStrategy.name,
    config:defaultStrategy,createdAt:"2026-01-05T12:00:00Z",dataSource:"test",dataLatestDate:"2026-01-05",
    equityCurve:[],metrics:{totalReturn:0,annualizedReturn:0,maxDrawdown:0,sharpe:0},warnings:[]};
  const rows=[[a,[defaultStrategy]],[b,{version:2,strategies:defaultStrategies,snapshots:[snapshot]}]];
  let backup:Blob;
  let baseline;
  try {
    await source.exec(`create role authenticated; create role anon; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      grant usage on schema auth to authenticated,anon;
      create function auth.uid() returns uuid language sql stable as $$select current_setting('app.uid',true)::uuid$$;
      insert into auth.users values ('${a}'),('${b}');`);
    await source.exec(sql("tests/fixtures/workspaces-v1.sql"));
    await source.exec("grant all on strategy_workspaces to anon,authenticated");
    for(const [id,strategies] of rows)
      await source.query("insert into strategy_workspaces(user_id,strategies,active_strategy_id) values($1,$2,$3)",
        [id,JSON.stringify(strategies),defaultStrategy.id]);
    baseline=await audit(source);
    backup=await source.dumpDataDir();
  } finally { await source.close(); }

  const restored=new PGlite({loadDataDir:backup});
  try {
    const counts={users:2,strategies:defaultStrategies.length+1,snapshots:1};
    expect(compareAudit(baseline,await audit(restored))).toEqual(counts);
    await restored.exec(sql("supabase/schema.sql"));
    await restored.exec(sql("supabase/pilot.sql"));
    const after=await audit(restored);
    expect(compareAudit(baseline,after.reverse())).toEqual(counts);
    expect(()=>compareAudit([],[])).toThrow();
    expect(()=>compareAudit(baseline,[after[0],after[0]])).toThrow();
    expect(()=>compareAudit(baseline,[{...after[0],content_hash:"0".repeat(64)},after[1]])).toThrow();
    await restored.exec("set role anon");
    await expect(restored.query("select * from strategy_workspaces")).rejects.toThrow();
    for(const id of [a,b]) {
      await restored.exec(`reset role; set role authenticated; set app.uid='${id}'`);
      const {rows:owned}=await restored.query("select * from strategy_workspaces");
      expect(owned).toMatchObject([{user_id:id,revision:1}]);
      const client={from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:owned[0],error:null})})})})};
      const workspace=await loadSupabaseWorkspace(client,id);
      expect(workspace?.snapshots).toEqual(id===b?[snapshot]:[]);
      expect(workspace?.strategies).toEqual(id===b?defaultStrategies:[defaultStrategy]);
      await expect(restored.exec("update strategy_workspaces set revision=99")).rejects.toThrow();
    }
  } finally { await restored.close(); }
},30000);
