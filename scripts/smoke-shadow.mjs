// In-process PostgreSQL, synthetic sessions, frozen clocks and no remote requests.
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tushareFrame } from "./tushare-feed.mjs";
import { shadowFixture } from "./shadow-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const realDate=Date;
const calendar=Array.from({length:40},(_,i)=>new realDate(realDate.UTC(2025,2,3+i)))
  .filter(d=>d.getUTCDay()%6!==0).map(d=>d.toISOString().slice(0,10));
let day=calendar[2];
const at=time=>day+"T"+time+"+08:00";
let now;

const cwd=process.cwd();
const tmp=await mkdtemp(join(tmpdir(),"etf-shadow-"));
const script=fileURLToPath(new URL("./shadow.mjs",import.meta.url));
const env={
  SUPABASE_URL:"https://db.invalid",SUPABASE_SERVICE_ROLE_KEY:"test-only",
  ETF_SITE:"https://site.invalid",ETF_CALENDAR:join(tmp,"dates.json"),
  ETF_FEED_PROVIDER:"raw", ETF_TUSHARE_PLAN:join(tmp,"plan.json"), TUSHARE_TOKEN:"mock-only",
  ETF_RAW_FEED:"https://feed.invalid",ETF_FEED_TOKEN:"fake",FEISHU_TEST:"https://open.feishu.cn/open-apis/bot/v2/hook/abc"
};
Object.assign(process.env,env);
const config={id:"rotation",name:"Rotation",kind:"base",filters:[],universe:["510300"],rotationRules:{enabled:true,window:1,
  buy:{rankFrom:1,rankTo:1,maxNewPositions:1},sell:{rankBelow:2,match:"any"}},
  rebalance:{frequency:"daily"},portfolio:{topN:1,weighting:"equal"},risk:{cashReturnAnnual:0}};
const db=await shadowFixture(config,calendar[1]);
globalThis.Date=class extends realDate {
  constructor(...args) { super(...(args.length?args:[now])); }
  static now(){return now;}
};
let fault;
async function confirm(slot,changes={}) {
  const from=calendar[calendar.indexOf(day)-1];
  const proof={confirmed:true,tradable:true,halted:[],events:{[day]:{units:2,dividend:0.01}},...changes};
  await writeFile(env.ETF_TUSHARE_PLAN,JSON.stringify({
    day,from,slot,symbols:["510300.SH"],eventVersion:"v1",source:"mock",
    verifiedAt:at(slot==="tail"?"14:39:45":"16:00:00"),confirmations:{"510300.SH":proof}
  }));
}
let sends=0, timeout=false, invocation=0;
globalThis.fetch=async (request,opts={})=>{
  const url=new URL(request);
  const body=opts.body && JSON.parse(opts.body);
  if (url.host==="api.tushare.pro") {
    assert.equal(url.protocol,"https:");
    assert.equal(opts.redirect,"error");
    assert.equal(body.token,"mock-only");
    const fields=body.fields.split(",").reverse();
    const live=body.api_name==="rt_etf_k";
    if (live) {
      assert.equal(body.params.ts_code,"5*.SH");
      assert.ok(fields.includes("trade_time"));
    } else assert.equal(body.api_name,"fund_daily");
    const price=body.params.start_date?2:1.045;
    const row={ts_code:"510300.SH",trade_date:body.params.start_date??body.params.trade_date,
      trade_time:fault==="time"?null:day+" 14:39:52",open:price,high:price,low:price,close:price,vol:1,amount:1};
    const values=fields.map(k=>row[k]);
    return Response.json({code:fault==="access"?-1:0,data:{fields,items:fault==="duplicate"?[values,values]:[values]}});
  }
  if (url.host==="feed.invalid") {
    const slot=url.searchParams.get("slot");
    const series=[calendar[calendar.indexOf(day)-1],day].map((date,i)=>{
      const time=date+"T"+(i && slot==="tail"?"14:39:52":"15:00:00")+"+08:00";
      return {date,observedAt:time,knownAt:time,price:2+i*.1,units:1,dividend:0,verified:true,tradable:true};
    });
    return Response.json({source:"test",day,slot,eventVersion:"1",basis:"raw",series:{"510300":series}});
  }
  if (url.host==="open.feishu.cn") {
    assert.equal(opts.redirect,"error");
    assert.match(body.content.text,/site.invalid.*run=[a-f0-9-]{36}/);
    sends++;
    if (timeout) throw new Error("Lost gateway acknowledgement");
    assert.doesNotMatch(body.content.text,/510300/);
    return Response.json({code:0});
  }
  return db.respond(url,body);
};
async function invoke(task,slot,time,expectedExit=0) {
  now=Date.parse(at(time));
  await db.setTime(at(time));
  process.argv=[process.execPath,script,task,slot];
  await import("./shadow.mjs?invocation="+(++invocation));
  assert.equal(process.exitCode??0,expectedExit,task+" "+day);
  process.exitCode=0;
}
async function tail(i) {
  day=calendar[i];
  process.env.ETF_FEED_PROVIDER=i%2===0?"tushare":"raw";
  if (i%2===0) {
    await confirm("tail");
    await invoke("prepare","tail","14:25:00");
    if (i===2) {
      await assert.rejects(invoke("capture","tail","14:25:05"),/outside window/);
      now=Date.parse(at("14:39:55"));
      for (fault of ["duplicate","time"]) assert.deepEqual((await tushareFrame(day,"tail")).series,{});
      fault="access";
      await assert.rejects(tushareFrame(day,"tail"),/unavailable/);
      fault=undefined;
      for (const change of [{confirmed:false},{events:{[day]:{units:0,dividend:0}}}]) {
        await confirm("tail",change);
        assert.deepEqual((await tushareFrame(day,"tail")).series,{});
      }
      await confirm("tail",{halted:[day]});
      assert.equal((await tushareFrame(day,"tail")).series["510300"][1].tradable,false);
      await confirm("tail");
    }
  }
  await db.reconcile(day);
  await invoke("capture","tail","14:39:55");
  await invoke("run","tail","14:40:01");
}
const log=console.log;
try {
  process.chdir(tmp);
  await writeFile(env.ETF_CALENDAR,JSON.stringify(calendar));
  console.log=()=>{};
  for (let i=2;i<22;i++) {
    await tail(i);
    if (i===2) await invoke("run","tail","14:40:02");
    await invoke("send","tail","14:40:05");
    await invoke("send","tail","14:41:00");
    await invoke("watch","tail","14:42:00");
    if (i%2===0) await confirm("review");
    await invoke("capture","review","18:44:00");
    await invoke("run","review","18:45:00");
    await invoke("watch","review","18:47:00");
  }
  assert.equal(sends,20);
  const archive=await db.archive(calendar[2]);
  assert.equal(archive.length,40);
  assert.equal(archive.filter(r=>r.frozen.frame.source==="tushare+mock").length,20);
  for (const row of archive) assert.ok(Math.abs(row.result.rankings[0].periodReturn-.05)<1e-10);
  await writeFile("archive.json",JSON.stringify(archive[0]));
  execFileSync(process.execPath,[script,"replay","archive.json"],{stdio:"inherit"});

  await tail(22);
  timeout=true;
  await invoke("send","tail","14:40:05",1);
  timeout=false;
  await invoke("send","tail","14:41:00");
  await invoke("watch","tail","14:42:00",1);
  await tail(23);
  assert.equal((await db.claim()).length,1); // Simulate a process crash with the job leased.
  await invoke("send","tail","14:41:00");
  await tail(24);
  await invoke("send","tail","14:45:01");
  assert.equal(sends,21);
  const faults=await db.archive(calendar[22]);
  assert.deepEqual(faults.map(r=>r.deliveries[0].status),["unknown","unknown","expired"]);
  assert.deepEqual(faults.map(r=>r.deliveries[0].attempts),[1,1,0]);
  console.log=log;
  log("PGlite: 40 runs, 20 accepted; timeout, abandoned lease and expiry did not resend.");
  const check=async rows=>{
    await writeFile("period.json",JSON.stringify(rows));
    return execFileSync(process.execPath,[script,"audit","period.json",calendar[2]],{stdio:"pipe",encoding:"utf8"});
  };
  assert.match(await check(archive),/sessions: 20/);
  await assert.rejects(check(archive.slice(1)),/missing or duplicate slot/);
  await assert.rejects(check([...archive,archive[0]]),/missing or duplicate slot/);
  const late=structuredClone(archive);
  const lateTail=late.find(r=>r.slot==="tail");
  lateTail.deliveries[0].updated_at=lateTail.expires_at;
  await assert.rejects(check(late),/gateway acceptance/);
  const repeated=structuredClone(archive);
  repeated.find(r=>r.slot==="tail").deliveries[0].attempts=2;
  await assert.rejects(check(repeated),/gateway acceptance/);
  const tampered=structuredClone(archive);
  tampered[1].frozen.state.positions["510500"]=100;
  await assert.rejects(check(tampered),/frozen input mismatch/);
  console.log("Synthetic 20-session audit passed; missing, duplicate, late, retried and modified records rejected.");
  assert.equal(process.exitCode??0,0);
} finally {
  console.log=log;
  globalThis.Date=realDate;
  await db.close();
  process.chdir(cwd);
  await rm(tmp,{recursive:true,force:true});
}
