import { useEffect, useRef, useState, type FormEvent } from "react";
import { BookOpenCheck, RefreshCw } from "lucide-react";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { StrategyConfig } from "../core/types";
import type { Decision } from "../core/shadow";

type Balances = Record<string,number>;
interface Portfolio {
  id:string; name:string; strategy_id:string; revision:number; cash:number;
  marked_equity?:number|null; unit_value:number; ledger_seq:number; positions:Balances; receivables:Balances; reconciled_at:string|null;
  mode:"paper"|"manual";
}
interface Run {
  id:string; portfolio_id:string; revision:number; ledger_seq:number; trade_day:string; slot:string;
  result:Decision & {comparison?:{leaderChanged:boolean;targetL1:number}}; expires_at:string;
}
interface Entry {
  seq:number; occurred_at:string; payload:{kind:string;symbol?:string;quantity?:number;amount?:number;fee?:number;price?:number};
  after_state:{cash:number};
}
const types:Record<string,string> = {deposit:"入金",withdraw:"出金",transfer:"持仓转入",buy:"买入成交",sell:"卖出成交",
  accrue:"分红应收",payout:"分红到账",split:"份额折算",fee:"费用",interest:"利息",reconcile:"券商对账",reverse:"冲正上一笔"};
const labels = {BLOCKED:"已阻断",TARGET:"观察目标",VALID_NO_CANDIDATE:"无合格候选",NOT_SCHEDULED:"非轮动日"};
const money=(n:number)=>Number(n).toLocaleString("zh-CN",{minimumFractionDigits:2,maximumFractionDigits:2});
const chinaTime=()=>new Date(Date.now()+28800000).toISOString().slice(0,16);
const asText=(obj:Balances)=>Object.entries(obj).map(([code,n])=>code+" "+n).join(" / ") || "无";
const parseBalances=(s:string)=>{
  const pairs:Balances={};
  for (const line of s.trim().split(/[\n,，]+/).filter(Boolean)) {
    const [code,n,...extra]=line.trim().split(/[:：\s]+/);
    if (!/^\d{6}$/.test(code)||pairs[code]||extra.length||!Number.isFinite(+n)||+n<=0) throw Error("格式：代码 数值，每行一项");
    pairs[code]=+n;
  }
  return pairs;
};
function fieldError(error:unknown) {
  return error && typeof error==="object" && "message" in error ? String(error.message) : "请求失败，请刷新核对";
}

export function Pilot({client,owner,config,revision,runId,preset}:{
  client:SupabaseClient|null;owner:string|null;config:StrategyConfig;revision:number|null;
  runId:string|null;preset:()=>void;
}) {
  const [online,setOnline]=useState(()=>typeof navigator==="undefined" || navigator.onLine!==false);
  const [portfolios,setPortfolios]=useState<Portfolio[]>([]);
  const [selected,setSelected]=useState("");
  const [runs,setRuns]=useState<Run[]>([]);
  const [entries,setEntries]=useState<Entry[]>([]);
  const [kind,setKind]=useState("deposit");
  const [busy,setBusy]=useState(false);
  const [ready,setReady]=useState(false);
  const [error,setError]=useState("");
  const [uncertain,setUncertain]=useState(false);
  const [refresh,reload]=useState(0);
  const [link,setLink]=useState(runId);
  const lock=useRef(false);
  const current=portfolios.find(p=>p.id===selected);
  const compatible=config.kind==="base" && config.rotationRules?.enabled && config.portfolio.weighting==="equal" &&
    !config.filters.length && config.universeSelection?.mode!=="dynamic";
  useEffect(()=>{
    const change=()=>setOnline(navigator.onLine);
    window.addEventListener("online",change);
    window.addEventListener("offline",change);
    return ()=>{window.removeEventListener("online",change);window.removeEventListener("offline",change);};
  },[]);
  useEffect(()=>{
    if (!client || !owner || !online) return;
    let stale=false;
    setReady(false);
    setError("");
    async function load(db:SupabaseClient) {
      const row=await db.from("pilot_members").select("user_id").eq("user_id",owner).maybeSingle().throwOnError();
      if (!row.data) throw Error("当前账号未开通试点");
      const {data:all}=await db.from("portfolios").select("*").eq("user_id",owner).is("archived_at",null)
        .order("name").throwOnError();
      const list=all as Portfolio[];
      const query=db.from("signal_runs").select("id,portfolio_id,revision,ledger_seq,trade_day,slot,result,expires_at")
        .eq("user_id",owner);
      const id=selected || list[0]?.id;
      const history=link ? await query.eq("id",link).throwOnError()
        : id ? await query.eq("portfolio_id",id).order("created_at",{ascending:false}).limit(6).throwOnError() : {data:[]};
      const portfolio=link ? history.data[0]?.portfolio_id : id;
      if (link && !list.some(p=>p.id===portfolio)) throw Error("此观察记录不可访问或组合已归档");
      const ledger=portfolio ? await db.from("ledger_events").select("seq,occurred_at,payload,after_state")
        .eq("user_id",owner).eq("portfolio_id",portfolio).order("seq",{ascending:false}).limit(50).throwOnError() : {data:[]};
      if (stale) return;
      setPortfolios(list);
      setSelected(portfolio || "");
      setEntries(ledger.data as Entry[]);
      setRuns(history.data as Run[]);
      setReady(true);
      setUncertain(false);
    }
    void load(client).catch(e=>{if(!stale) setError(fieldError(e));});
    return ()=>{stale=true;};
  },[client,owner,link,selected,online,refresh]);

  async function submit(e:FormEvent<HTMLFormElement>,activate=false) {
    e.preventDefault();
    if (!owner || !client || lock.current || !online || !ready || uncertain) return;
    const form=e.currentTarget;
    const data=new FormData(form);
    const value=(key:string)=>String(data.get(key)??"").trim();
    lock.current=true;
    setBusy(true);
    setError("");
    try {
      if (activate) {
        if (!compatible || !revision) throw Error("策略未同步或不支持");
        const replace=value("mode")==="replace";
        if (replace && current?.strategy_id!==config.id) throw Error("必须是同一条策略");
        const answer=await client.rpc("activate_strategy",{owner_id:owner,strategy:config.id,expected_revision:revision,
          portfolio_name:value("name"),account_mode:replace?current?.mode:value("mode"),first_day:value("start"),
          existing_id:replace?current?.id:null}).throwOnError();
        setSelected(String(answer.data));
      } else if (current) {
        const event:Record<string,unknown>={kind,at:value("at")+":00+08:00"};
        for (const k of ["quantity","amount","price","fee"]) if(value(k)) event[k]=Number(value(k));
        for (const k of ["symbol","fillId","orderId"]) if(value(k)) event[k]=value(k);
        if (value("marks")) event.marks=parseBalances(value("marks"));
        if (kind==="reverse") event.ref=current.ledger_seq;
        if (kind==="reconcile") {
          event.positions=parseBalances(value("positions"));
          event.receivables=parseBalances(value("receivables"));
        }
        event.source=current.mode==="manual"?"broker":"paper";
        await client.rpc("post_event",{owner_id:owner,pid:current.id,expected_seq:current.ledger_seq,
          client_key:crypto.randomUUID(),event}).throwOnError();
        form.reset();
      }
      setReady(false);
      setLink(null);
      reload(n=>n+1);
    } catch (e) {
      setError(fieldError(e));
      if (!(e instanceof Error) || !("code" in e) || !e.code) setUncertain(true);
    } finally { setBusy(false);lock.current=false; }
  }

  const fill=kind==="buy"||kind==="sell";
  const locked=busy || !online || !ready || uncertain;
  if (!owner || !client) return <section className="pilot"><h2>组合账本</h2><p>请使用受邀的云账号登录</p></section>;
  return <section className="pilot">
    <header><h2>组合账本</h2>
      <button type="button" disabled={busy||!online} title="重新核对组合" aria-label="重新核对组合"
        onClick={()=>reload(n=>n+1)}><RefreshCw size={16}/></button></header>
    {!online && <p role="alert">网络中断 · 只读快照</p>}
    {error && <p role="alert">{error}{uncertain && " · 请先刷新核对入账结果"}</p>}
    {!ready && !error && online && <p>正在验证访问权限…</p>}
    {link && <button onClick={()=>{location.replace(location.pathname+"?pilot=1");}}>返回我的组合</button>}
    {ready && !link && <details open={!current}><summary>激活策略版本</summary>
      {!compatible ? <div><p>试点范围：固定池、等权、涨幅或趋势轮动、无额外过滤</p>
        <button onClick={preset} disabled={locked}>新建 20 日轮动策略</button></div> :
      <form onSubmit={e=>void submit(e,true)}>
        <label>研究策略 · {revision?"v"+revision:"同步中"}<strong>{config.name}</strong></label>
        <label>组合名称<input name="name" required maxLength={60} defaultValue={config.name}/></label>
        <label>模式<select name="mode"><option value="paper">模拟账本</option><option value="manual">实盘手录</option>
          {current?.strategy_id===config.id && <option value="replace">更新当前组合版本</option>}</select></label>
        <label>起算日<input name="start" type="date" required defaultValue={chinaTime().slice(0,10)}/></label>
        <button className="pilot-action" disabled={locked||!revision}>确认激活</button>
      </form>}
    </details>}
    {ready && current && <>
      <header><select aria-label="当前组合" disabled={busy||!!link} value={selected}
        onChange={e=>{setReady(false);setSelected(e.target.value);}}>
        {portfolios.map(p=><option key={p.id} value={p.id}>{p.name} · v{p.revision} · {p.mode==="manual"?"实盘手录":"模拟"}</option>)}
      </select><span>{current.reconciled_at?"上次对账 "+new Date(current.reconciled_at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"}):"待对账"}</span></header>
      {!link && <dl><div><dt>现金余额（元）</dt><dd>{money(current.cash)}</dd></div>
        {current.marked_equity!=null && <div><dt>核算权益 / 单位净值</dt>
          <dd>{money(current.marked_equity)} / {Number(current.unit_value).toFixed(4)}</dd></div>}
        <div><dt>持有份额</dt><dd>{asText(current.positions)}</dd></div>
        <div><dt>分红应收（元）</dt><dd>{asText(current.receivables)}</dd></div></dl>}
      <h3>尾盘观察</h3>
      {!runs.length && <p>尚无运行记录</p>}
      {runs.map(r=><details key={r.id} open={!!link || r===runs[0]}>
        <summary>{r.trade_day} · {r.slot==="tail"?"14:40":"收盘复核"} · {labels[r.result.status]} · v{r.revision}</summary>
        <p>{r.result.reason} · 只读
          {(!online || Date.parse(r.expires_at)<=Date.now()) && " · 已失效"}
          {(current.revision!==r.revision || current.ledger_seq!==r.ledger_seq) && " · 策略或持仓已变动"}</p>
        {r.result.sampledAt && <p>采样起点 {new Date(r.result.sampledAt).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})}（北京）</p>}
        {r.result.targets.map(h=><span className="pilot-weight" key={h.symbol}>{h.symbol} {(h.weight*100).toFixed(2)}%</span>)}
        {r.result.comparison && <p>首位{r.result.comparison.leaderChanged?"变化":"不变"} · 权重绝对差合计 {(r.result.comparison.targetL1*100).toFixed(2)}%</p>}
        <p>{r.result.rankings.map(t=>t.symbol+" "+(t.periodReturn*100).toFixed(2)+"%"+
          (t.trendScore===undefined?"":"（趋势分 "+t.trendScore.toFixed(3)+"）")).join(" / ")}</p>
      </details>)}
      {!link && <>
        <h3>新增流水 · {current.mode==="manual"?"券商实录":"模拟"}</h3>
        <form key={selected+kind+current.ledger_seq} onSubmit={e=>void submit(e)}>
          <label>业务<select value={kind} onChange={e=>setKind(e.target.value)}>
            {Object.entries(types).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
          <label>发生时间（北京）<input name="at" type="datetime-local" defaultValue={chinaTime()} required/></label>
          {["buy","sell","transfer","split","accrue","payout"].includes(kind) &&
            <label>ETF 代码<input name="symbol" pattern="[0-9]{6}" inputMode="numeric" required/></label>}
          {(fill||kind==="transfer"||kind==="split") && <label>{kind==="split"?"份额增减量":"份额"}
            <input name="quantity" type="number" min={kind==="split"?undefined:1} required/></label>}
          {(fill||kind==="transfer") && <label>{fill?"成交单价":"转入估值单价"}
            <input name="price" type="number" min="0.000001" step="0.000001" required/></label>}
          {fill && <><label>实际费用<input name="fee" type="number" min="0" step=".01" required/></label>
            <label>成交编号<input name="fillId" required={current.mode==="manual"}/></label>
            <label>委托编号<input name="orderId"/></label></>}
          {!fill && !["transfer","reverse"].includes(kind) && <label>
            {kind==="reconcile"?"券商现金":kind==="split"?"尾差到账":"金额（元）"}
            <input name="amount" type="number" min="0" step=".01" required/></label>}
          {Object.keys(current.positions).length>0 && ["deposit","withdraw","transfer","reconcile"].includes(kind) &&
            <label>原持仓估值（代码 原价）<textarea name="marks" required/></label>}
          {kind==="reconcile" && <><label>持仓（代码 份额）<textarea name="positions"/></label>
            <label>应收（代码 金额）<textarea name="receivables"/></label></>}
          <button className="pilot-action" disabled={locked}><BookOpenCheck size={16}/>确认{types[kind]}</button>
        </form>
        <h3>最近流水</h3>
        {entries.length===0 && <p>暂无流水</p>}
        {entries.map(({seq,occurred_at,payload:v,after_state})=><div className="pilot-row" key={seq}>
          <span>#{seq} · {new Date(occurred_at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})}</span>
          <strong>{types[v.kind]} {v.symbol} {v.quantity} {v.price && "× "+v.price} {v.amount!==undefined && money(v.amount)}</strong>
          <span>余额 {money(after_state.cash)}</span></div>)}
      </>}
    </>}
  </section>;
}
