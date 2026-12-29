import { readFile } from "node:fs/promises";

export function checkCalendar(days) {
  if (!Array.isArray(days) || !days.length || days.some((d,i) => {
    if (typeof d !== "string" || !/^\d{4}-\d\d-\d\d$/.test(d) || (i && d<=days[i-1])) return true;
    const date = new Date(d+"T00:00:00Z");
    return !Number.isFinite(+date) || date.toISOString().slice(0,10)!==d || [0,6].includes(date.getUTCDay());
  })) throw Error("Invalid, unsorted or duplicate trading sessions");
  return days;
}

export function isWebhook(dest) {
  return dest.protocol==="https:" && dest.host==="open.feishu.cn" &&
    /^\/open-apis\/bot\/v2\/hook\/[\da-f-]+$/i.test(dest.pathname) &&
    !dest.username && !dest.password && !dest.search && !dest.hash;
}

export async function preflight(env,now=Date.now()) {
  const issues=[];
  const provider=env.ETF_FEED_PROVIDER??"raw";
  const endpoints=["SUPABASE_URL","ETF_SITE"];
  if (provider==="raw") endpoints.push("ETF_RAW_FEED");
  else if (provider==="tushare") {
    if (!env.TUSHARE_TOKEN?.trim()) issues.push("TUSHARE_TOKEN");
    try {
      const plan=JSON.parse(await readFile(env.ETF_TUSHARE_PLAN,"utf8"));
      if (!plan.day || !plan.from || !Array.isArray(plan.symbols) || !plan.symbols.length) throw Error();
    } catch { issues.push("ETF_TUSHARE_PLAN"); }
  } else issues.push("ETF_FEED_PROVIDER");
  for (const key of endpoints) {
    try {
      const url=new URL(env[key]);
      if (url.protocol!=="https:" || url.username || url.password || url.hash ||
          key!=="ETF_RAW_FEED" && (url.pathname!=="/" || url.search)) throw Error();
    } catch { issues.push(key); }
  }
  if (!env.SUPABASE_SERVICE_ROLE_KEY?.trim() || env.SUPABASE_SERVICE_ROLE_KEY.startsWith("sb_publishable_"))
    issues.push("SUPABASE_SERVICE_ROLE_KEY");
  const channels=Object.keys(env).filter(k=>/^FEISHU_[A-Z0-9_]{1,48}$/.test(k));
  if (!channels.length) issues.push("FEISHU_*");
  for (const k of channels) {
    try { if (!isWebhook(new URL(env[k]))) throw Error(); }
    catch { issues.push(k); }
  }
  let through=null, available=0;
  try {
    const days=checkCalendar(JSON.parse(await readFile(env.ETF_CALENDAR,"utf8")));
    through=days.at(-1);
    const next=days.findIndex(d=>Date.parse(d+"T14:39:50+08:00")>now);
    if (next<20) issues.push("missing calendar horizon or 20-day warmup");
    if (next>=0) available=days.length-next-1; // Each decision also needs T+1.
    if (available<20) issues.push("fewer than 20 sessions with T+1");
  } catch { issues.push("ETF_CALENDAR"); }
  return {check:"offline configuration only",through,available,issues};
}

// Checks the exported evidence only; physical receipt and broker reconciliation are separate gates.
export function auditWindow(rows,calendar,start,verify,compare,now=Date.now()) {
  checkCalendar(calendar);
  const first=calendar.indexOf(start);
  if (first<0 || !calendar[first+20]) throw Error("20 sessions plus T+1 required");
  const days=calendar.slice(first,first+20);
  if (!Array.isArray(rows) || !rows.length) throw Error("No shadow evidence");
  const selected=rows.filter(r=>days.includes(r.trade_day));
  const accounts=new Set(selected.map(r=>r.portfolio_id));
  if (accounts.size!==1 || !selected[0]?.portfolio_id) throw Error("Expected one portfolio");
  const seen=new Set();
  let scheduled=0, changes=0, worstGatewayMs=0;
  for (const day of days) {
    const pair=selected.filter(r=>r.trade_day===day);
    const tail=pair.find(r=>r.slot==="tail"), review=pair.find(r=>r.slot==="review");
    const fail=reason=>{throw Error(day+": "+reason);};
    if (pair.length!==2 || !tail || !review) fail("missing or duplicate slot");
    if (tail.parent_id!==null || review.parent_id!==tail.id || tail.revision!==review.revision ||
        tail.ledger_seq!==review.ledger_seq || tail.strategy_id!==review.strategy_id ||
        tail.revision!==selected[0].revision || tail.strategy_id!==selected[0].strategy_id)
      fail("version, ledger or parent mismatch");
    for (const r of pair) {
      if (!r.id || seen.has(r.id)) fail("duplicate run id");
      seen.add(r.id);
      const cutoff=Date.parse(day+(r.slot==="tail"?"T14:40:00":"T18:45:00")+"+08:00");
      const created=Date.parse(r.created_at);
      if (Date.parse(r.as_of)!==cutoff || Date.parse(r.expires_at)!==cutoff+300000 ||
          !(created>=cutoff && created<cutoff+300000 && created<=now)) fail("missed creation deadline");
      const state=r.frozen.state;
      const i=state.calendar.indexOf(day);
      const expected=calendar.indexOf(day);
      if (i<0 || state.calendar[i+1]!==calendar[expected+1] ||
          state.calendar.slice(0,i+1).join()!==calendar.slice(0,expected+1).join()) fail("calendar changed");
      verify(r);
      if (r.result.status==="BLOCKED") fail("blocked decision");
    }
    if (!compare(tail,review)) fail("review mismatch");
    if (tail.result.status!=="NOT_SCHEDULED") scheduled++;
    if (review.result.comparison?.leaderChanged) changes++;
    const job=tail.deliveries?.[0];
    const accepted=Date.parse(job?.updated_at);
    if (tail.deliveries?.length!==1 || review.deliveries?.length!==0 ||
        job.status!=="accepted" || job.attempts!==1 ||
        !(accepted>=Date.parse(tail.created_at) && accepted<Date.parse(tail.expires_at) && accepted<=now))
      fail("missing, late or duplicate gateway acceptance");
    worstGatewayMs=Math.max(worstGatewayMs,accepted-Date.parse(tail.as_of));
  }
  if (!scheduled) throw Error("No scheduled rotation covered");
  return {sessions:20,scheduled,leaderChanges:changes,worstGatewayMs,
    scope:"technical evidence only; device receipt, failure drills and broker checks still required"};
}
