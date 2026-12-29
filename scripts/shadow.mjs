import { readFile, writeFile, mkdir } from "node:fs/promises";
import { prepareHistory, tushareFrame } from "./tushare-feed.mjs";
import { createHash } from "node:crypto";
import { auditWindow, checkCalendar, isWebhook, preflight } from "./shadow-checks.mjs";
import { createClient } from "@supabase/supabase-js";
import { evaluateShadow, blocked, localDay, cutoff, compareShadow, engine } from "../.shadow/engine/shadow.js";

const [task, slot="tail"] = process.argv.slice(2);
const env = key => {
  const value = process.env[key];
  if (!value) throw new Error("Missing "+key);
  return value;
};
// Postgres JSONB does not preserve object-key order.
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value==="object" ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;
const hash = value => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
function verify(row) {
  if (row.engine!==engine(row.frozen.state.config) || hash(row.frozen)!==row.input_hash) throw Error("Engine or frozen input mismatch");
  const {comparison,...expected}=row.result;
  const {state,frame}=row.frozen;
  let actual;
  try { actual=evaluateShadow(state,frame,row.trade_day,row.slot); }
  catch { actual=blocked("输入格式异常"); }
  if (hash(actual)!==hash(expected)) throw Error("Decision mismatch "+row.id);
}
if (task==="preflight") {
  const result=await preflight({...process.env,ETF_CALENDAR:process.argv[3]??process.env.ETF_CALENDAR});
  console.log(JSON.stringify(result,null,2));
  process.exit(result.issues.length ? 1 : 0);
}
if (task==="replay" || task==="audit") {
  const archive=JSON.parse((await readFile(slot,"utf8")).replace(/^\uFEFF/,""));
  const rows=Array.isArray(archive)?archive:[archive];
  if (!rows.length) throw Error("Empty archive");
  if (task==="audit") {
    const days=JSON.parse(await readFile(env("ETF_CALENDAR"),"utf8"));
    console.log(auditWindow(rows,days,process.argv[4],verify,(tail,review)=>
      hash(tail.frozen.state)===hash(review.frozen.state) &&
      hash(compareShadow(tail.result,review.result))===hash(review.result.comparison)));
  } else for (const row of rows) {
    verify(row);
    console.log(row.id,row.result.status,"verified");
  }
  process.exit(0);
}
const day = localDay(Date.now());
if (!["tail","review"].includes(slot)) throw Error("Invalid slot");
const folder = ".shadow/frames";
const file = folder+"/"+day+"-"+slot+".json";
const calendar = JSON.parse(await readFile(env("ETF_CALENDAR"),"utf8"));
checkCalendar(calendar);
if (calendar[0]>day || calendar.at(-1)<=day) throw Error("Calendar expired");
if (!calendar.includes(day)) {
  console.log(day,"closed");
  process.exit(0);
}
const limit = cutoff(day,slot);
function secure(key) {
  const url = new URL(env(key));
  if (url.protocol!=="https:" || url.username || url.password) throw Error("Invalid endpoint "+key);
  return url;
}
const result = async request => {
  const {data,error} = await request;
  if (error) throw new Error(error.message);
  return data;
};

async function rawFrame() {
  const url = secure("ETF_RAW_FEED");
  url.searchParams.set("day",day);
  url.searchParams.set("slot",slot);
  const headers = process.env.ETF_FEED_TOKEN ? {Authorization:"Bearer "+env("ETF_FEED_TOKEN")} : {};
  const response = await fetch(url,{headers,redirect:"error",signal:AbortSignal.timeout(8000)});
  if (!response.ok) throw Error("feed HTTP "+response.status);
  return response.json();
}

const provider = process.env.ETF_FEED_PROVIDER ?? "raw";
function checkCaptureTime(ms) {
  if (ms > limit || ms < limit-(slot==="tail"?30000:3600000)) throw Error("capture outside window");
}
async function capture() {
  checkCaptureTime(Date.now());
  if (!["raw","tushare"].includes(provider)) throw Error("Invalid ETF_FEED_PROVIDER");
  const raw = provider==="tushare" ? await tushareFrame(day,slot) : await rawFrame();
  const receivedAt = new Date();
  checkCaptureTime(+receivedAt);
  const frame = {...raw,receivedAt:receivedAt.toISOString()};
  if (frame.day!==day || frame.slot!==slot || frame.basis!=="raw" || !frame.series) throw Error("feed mismatch");
  await mkdir(folder,{recursive:true,mode:0o700});
  await writeFile(file,JSON.stringify(frame),{flag:"wx",mode:0o600});
  console.log(day,slot,"captured",hash(frame));
}

async function run(db,portfolios) {
  if (Date.now()<limit) throw Error("Too early");
  let frame = null;
  try { frame=JSON.parse(await readFile(file,"utf8")); } catch { console.error("Missing or invalid snapshot"); }
  let failures = 0;
  for (const p of portfolios) {
    try {
      const parent = slot==="review" ? await result(db.from("signal_runs").select("*")
        .eq("portfolio_id",p.id).eq("trade_day",day).eq("slot","tail").single()) : null;
      const state = parent?.frozen.state ?? {
        config:(await result(db.from("strategies").select("config").eq("user_id",p.user_id)
          .eq("strategy_id",p.strategy_id).eq("revision",p.revision).single())).config,
        positions:p.positions, reconciled:p.reconciled_at, recordedAt:p.state_recorded_at, start:p.start_date, calendar
      };
      const required = new Set([...state.config.universe,...Object.keys(state.positions),state.config.risk.cashReplacementSymbol]);
      const basis = {state,frame:frame && {...frame,series:Object.fromEntries(
        Object.entries(frame.series??{}).filter(([code])=>required.has(code)))}};
      let outcome;
      try { outcome=evaluateShadow(state,basis.frame,day,slot); }
      catch { outcome=blocked("输入格式异常"); }
      if (parent) outcome.comparison = compareShadow(parent.result,outcome);
      const id = await result(db.rpc("record_shadow",{pid:p.id,day_key:day,slot_key:slot,
        rev:parent?.revision??p.revision,seq:parent?.ledger_seq??p.ledger_seq,
        basis,outcome,digest:hash(basis),engine_id:engine(state.config)}));
      console.log(day,slot,id,outcome.status);
      if (outcome.status==="BLOCKED") failures++;
    } catch (error) { console.error(p.id,error.message); failures++; }
  }
  if (failures) process.exitCode=1;
}

async function dispatch(db) {
  const site = secure("ETF_SITE");
  for (let n=0;n<100;n++) {
    const [job] = await result(db.rpc("claim_shadow"));
    if (!job) return;
    let status="failed";
    try {
      const dest=secure(job.ref);
      if (!isWebhook(dest)) throw Error();
      const link=new URL("/",site);
      link.searchParams.set("run",job.run);
      if (Date.now()+6000>=Date.parse(job.deadline)) status="expired";
      else {
        status="unknown";
        const response=await fetch(dest,{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({msg_type:"text",content:{text:day+" ETF 尾盘观察已更新（非交易指令）\n"+link}})});
        const ack=await response.json();
        status=response.ok && ack.code===0 ? "accepted" : "failed";
      }
    } catch { /* Never log a URL or retry an ambiguous acknowledgement. */ }
    await result(db.rpc("finish_shadow",{job:job.job,lease:job.lease,outcome:status}));
    if (status!=="accepted") process.exitCode=1;
  }
}

async function main() {
  if (task==="prepare") {
    if (provider!=="tushare") throw Error("prepare requires ETF_FEED_PROVIDER=tushare");
    return prepareHistory(day,calendar);
  }
  if (task==="capture") return capture();
  const db=createClient(secure("SUPABASE_URL").href,env("SUPABASE_SERVICE_ROLE_KEY"),{
    auth:{persistSession:false,autoRefreshToken:false},global:{fetch:(url,options)=>fetch(url,{...options,signal:AbortSignal.timeout(10000)})}
  });
  if (task==="send") return dispatch(db);
  const members=await result(db.from("pilot_members").select("user_id").eq("enabled",true));
  const portfolios=(await result(db.from("portfolios").select("*").is("archived_at",null).lte("start_date",day)))
    .filter(p=>members.some(m=>m.user_id===p.user_id));
  if (task==="run") return run(db,portfolios);
  if (task==="watch") {
    const runs=await result(db.from("signal_runs").select("id,portfolio_id,result").eq("trade_day",day).eq("slot",slot));
    const subscriptions=await result(db.from("subscriptions").select("portfolio_id").eq("enabled",true));
    const missing=portfolios.filter(p=>!runs.some(r=>r.portfolio_id===p.id)).length;
    const blockedCount=runs.filter(r=>r.result.status==="BLOCKED").length;
    const jobs=slot==="tail" && runs.length ? await result(db.from("notification_outbox").select("run_id,status")
      .in("run_id",runs.map(r=>r.id))) : [];
    const pending=slot==="tail" ? runs.filter(r=>subscriptions.some(s=>s.portfolio_id===r.portfolio_id) &&
      !jobs.some(j=>j.run_id===r.id && j.status==="accepted")).length : 0;
    console.log({day,slot,expected:portfolios.length,missing,blockedCount,pending});
    if (!portfolios.length || missing || blockedCount || pending) process.exitCode=1;
    return;
  }
  throw Error("Expected prepare, capture, run, send or watch");
}
await main();
