// Offline transport for smoke-shadow only. Run the real RPCs and export query against PGlite.
import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = name => readFileSync(new URL("../supabase/"+name+".sql",import.meta.url),"utf8");

export async function shadowFixture(config,start) {
  const db=new PGlite();
  const owner=crypto.randomUUID();
  const setTime=ts=>db.query("select set_config('fixture.now',$1,false)",[ts]);
  await db.exec(`create role authenticated; create role anon; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    grant usage on schema auth to authenticated,anon;
    create function auth.uid() returns uuid language sql stable as $$select current_setting('app.uid',true)::uuid$$;
    insert into auth.users values ('${owner}'); set app.uid='${owner}';`);
  await setTime(start+"T09:00:00+08:00");
  await db.exec(sql("schema"));
  await db.exec(sql("pilot").replace(/(?:clock_timestamp|now)\(\)/g,"current_setting('fixture.now')::timestamptz"));
  await db.exec(`insert into pilot_members(user_id) values('${owner}'); set role authenticated`);
  await db.query("select save_workspace($1,0,$2,$3)",[owner,{version:2,strategies:[config],snapshots:[]},config.id]);
  const pid=(await db.query("select activate_strategy($1,$2,1,'Offline','paper',$3) as id",[owner,config.id,start])).rows[0].id;
  await db.exec(`reset role;
    insert into notification_channels(user_id,label,secret_ref,verified_at) values('${owner}','Offline','FEISHU_TEST',now());
    insert into subscriptions select '${owner}','${pid}',id,true from notification_channels;
    set role authenticated`);
  let seq=0;
  async function post(event) {
    await db.query("select post_event($1,$2,$3,gen_random_uuid(),$4)",[owner,pid,seq,event]);
    seq++;
  }
  await post({kind:"deposit",amount:10000,at:start+"T09:00:00+08:00"});
  await db.exec("set role service_role");

  // Use JSON in PostgreSQL so dates/timestamps round-trip as in the REST API, including microseconds.
  async function rows(query,args=[]) {
    const response=await db.query("select row_to_json(t) as value from ("+query+") t",args);
    return response.rows.map(r=>r.value);
  }
  const exportQuery=sql("shadow-audit").trim().replace(/;$/,"")
    .replace("'<portfolio UUID>'::uuid","$1::uuid").replace("date '<YYYY-MM-DD>'","$2::date");
  return {
    setTime,
    close:()=>db.close(),
    archive:first=>rows(exportQuery,[pid,first]),
    claim:()=>rows("select * from claim_shadow()"),
    async reconcile(date) {
      const at=date+"T14:00:00+08:00";
      await setTime(date+"T14:00:00.123456+08:00");
      await db.exec("set role authenticated");
      await post({kind:"reconcile",amount:10000,positions:{},receivables:{},at});
      await db.exec("set role service_role");
    },
    async respond(url,body) {
      assert.equal(url.host,"db.invalid");
      const method=url.pathname.split("/").at(-1);
      const eq=name=>{
        const filter=url.searchParams.get(name);
        assert.match(filter,/^eq\./);
        return filter.slice(3);
      };
      switch(method) {
        case "pilot_members": return Response.json(await rows("select user_id from pilot_members where enabled"));
        case "portfolios": return Response.json(await rows("select * from portfolios where archived_at is null"));
        case "strategies": return Response.json((await rows(
          "select config from strategies where user_id=$1 and strategy_id=$2 and revision=$3",
          [eq("user_id"),eq("strategy_id"),eq("revision")]))[0]);
        case "signal_runs": {
          const runs=await rows("select * from signal_runs where trade_day=$1 and slot=$2",[eq("trade_day"),eq("slot")]);
          return Response.json(url.searchParams.has("portfolio_id")?runs.find(r=>r.portfolio_id===eq("portfolio_id")):runs);
        }
        case "record_shadow": {
          const keys=["pid","day_key","slot_key","rev","seq","basis","outcome","digest","engine_id"];
          const args=keys.map(k=>body[k]);
          const [record]=await rows("select record_shadow($1,$2,$3,$4,$5,$6,$7,$8,$9) as id",args);
          return Response.json(record.id);
        }
        case "claim_shadow": return Response.json(await rows("select * from claim_shadow()"));
        case "finish_shadow":
          await db.query("select finish_shadow($1,$2,$3)",[body.job,body.lease,body.outcome]);
          return Response.json(null);
        case "subscriptions": return Response.json(await rows("select portfolio_id from subscriptions where enabled"));
        case "notification_outbox": return Response.json(await rows("select run_id,status from notification_outbox"));
        default: throw Error("Unexpected request "+method);
      }
    }
  };
}
