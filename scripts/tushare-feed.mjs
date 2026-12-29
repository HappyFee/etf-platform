import { readFile, writeFile, mkdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const compact = day => day.replaceAll("-", "");
const present = s => typeof s === "string" && !!s.trim();
const positive = v => Number.isFinite(v) && v > 0;
const prepared = day => ".shadow/frames/" + day + "-history.json";
const read = async path => JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));

async function query(api_name, params, signal) {
  const token = process.env.TUSHARE_TOKEN;
  if (!present(token)) throw Error("Missing TUSHARE_TOKEN");
  const time = api_name === "fund_daily" ? "trade_date" : "trade_time";
  const fields = ["ts_code", time, "open", "high", "low", "close", "vol", "amount"];
  const response = await fetch("https://api.tushare.pro", {
    method: "POST", redirect: "error", signal, headers: {"Content-Type": "application/json"},
    body: JSON.stringify({api_name, token, params, fields: fields.join(",")})
  });
  if (!response.ok) throw Error(api_name + " HTTP " + response.status);
  const {code, data} = await response.json();
  if (code !== 0 || !Array.isArray(data?.items) || !Array.isArray(data.fields) ||
      new Set(data.fields).size !== data.fields.length || !fields.every(f => data.fields.includes(f)))
    throw Error(api_name + " unavailable or missing required fields");
  return data.items.map(values => {
    if (!Array.isArray(values) || values.length !== data.fields.length) throw Error("Invalid Tushare row");
    return Object.fromEntries(data.fields.map((f,i) => [f,values[i]]));
  });
}

function validBar(row) {
  return row && [row.open,row.high,row.low,row.close,row.vol,row.amount].every(positive) &&
    row.low <= Math.min(row.open,row.close) && row.high >= Math.max(row.open,row.close);
}

function observation(time, day) {
  // Never infer a missing trade date from the machine clock.
  const parts = typeof time === "string" &&
    /^(\d{4})-?(\d\d)-?(\d\d)[ T]?(\d\d):?(\d\d):?(\d\d)(\.\d{1,3})?(?:\+08:00)?$/.exec(time);
  if (!parts || parts.slice(1,4).join("-") !== day) return null;
  const iso = day+"T"+parts.slice(4,7).join(":")+(parts[7]??"")+"+08:00";
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

function confirmation(value, day) {
  const time = Date.parse(value);
  if (!/(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(time) ||
      time < Date.parse(day+"T00:00:00+08:00") || time > Date.now())
    throw Error("Invalid or future confirmation");
  return time;
}

// Raw history is frozen once, before the tail slot. No per-symbol HTTP loop at 14:40.
export async function prepareHistory(day, calendar) {
  const deadline = Date.parse(day+"T14:39:30+08:00");
  if (Date.now() >= deadline) throw Error("History preparation too late");
  const {from, day:target, symbols} = await read(process.env.ETF_TUSHARE_PLAN);
  const start = calendar.indexOf(from), end = calendar.indexOf(day);
  if (target !== day || start < 0 || end <= start || end-start > 5000 ||
      !Array.isArray(symbols) || !symbols.length || new Set(symbols).size !== symbols.length ||
      symbols.some(s => !/^(?:5\d{5}\.SH|1\d{5}\.SZ)$/.test(s))) throw Error("Invalid Tushare plan");
  const dates = calendar.slice(start,end);
  const history = {};
  for (const ts_code of symbols) {
    if (Object.keys(history).length) await sleep(300);
    if (Date.now() >= deadline) throw Error("History preparation too late");
    const rows = await query("fund_daily", {ts_code,start_date:compact(from),end_date:compact(dates.at(-1))},
      AbortSignal.timeout(8000));
    const byDay = new Map();
    for (const row of rows) {
      if (row.ts_code !== ts_code || byDay.has(row.trade_date)) throw Error("Unexpected or duplicate daily bar");
      byDay.set(row.trade_date,row);
    }
    history[ts_code] = dates.map(date => {
      const row = byDay.get(compact(date));
      return validBar(row) ? {date,price:row.close} : {date,price:null};
    });
    if (history[ts_code].some(p => p.price === null)) console.warn(ts_code, "incomplete raw history");
  }
  const receivedAt = new Date().toISOString();
  if (Date.now() >= deadline) throw Error("History preparation too late");
  await mkdir(".shadow/frames",{recursive:true,mode:0o700});
  await writeFile(prepared(day), JSON.stringify({day,from,receivedAt,history}), {flag:"wx",mode:0o600});
  console.log(day, symbols.length, "symbols prepared");
}

export async function tushareFrame(day, slot) {
  const plan = await read(process.env.ETF_TUSHARE_PLAN);
  const cache = await read(prepared(day));
  const symbols = Object.keys(cache.history);
  if (plan.day !== day || cache.day !== day || plan.from !== cache.from ||
      JSON.stringify(symbols) !== JSON.stringify(plan.symbols) ||
      !present(plan.eventVersion) || !present(plan.source) || plan.slot !== slot)
    throw Error("Tushare history or confirmation mismatch");
  const confirmed = confirmation(plan.verifiedAt,day);
  if (confirmed < Date.parse(day+(slot==="tail"?"T14:39:00":"T15:00:00")+"+08:00") ||
      confirmation(cache.receivedAt,day) > confirmed) throw Error("Stale confirmation");
  const signal = AbortSignal.timeout(8000);
  const markets = new Set(symbols.map(code => code[0]+"*."+code.slice(-2)));
  const rows = slot === "tail"
    ? (await Promise.all([...markets].map(ts_code => query("rt_etf_k",{ts_code},signal)))).flat()
    : await query("fund_daily",{trade_date:compact(day)},signal);
  const knownAt = new Date().toISOString();
  const series = {};
  for (const code of symbols) {
    const proof = plan.confirmations?.[code];
    const prices = cache.history[code];
    const matches = rows.filter(r => r.ts_code === code);
    const row = matches.length === 1 && validBar(matches[0]) ? matches[0] : null;
    const time = slot === "tail" ? observation(row?.trade_time,day)
      : row?.trade_date === compact(day) ? day+"T15:00:00+08:00" : null;
    const dates = [...prices.map(p => p.date),day];
    // An empty event list is meaningful only with explicit full-range confirmation.
    if (!time || proof?.confirmed !== true || !Array.isArray(proof.halted) ||
        proof.halted.some(d => !dates.includes(d)) || !proof.events || Array.isArray(proof.events) ||
        typeof proof.events !== "object" || Object.entries(proof.events).some(([date,e]) =>
          !dates.includes(date) || !positive(e?.units) || !Number.isFinite(e.dividend) || e.dividend<0)) continue;
    series[code.slice(0,6)] = [...prices,{date:day,price:row.close}].map(({date,price}) => {
      const event = proof.events[date] ?? {units:1,dividend:0};
      return {date,price,units:event.units,dividend:event.dividend,verified:positive(price),
        tradable:!proof.halted.includes(date) && (date!==day || proof.tradable===true),
        observedAt:date===day?time:date+"T15:00:00+08:00",knownAt};
    });
  }
  return {day,slot,basis:"raw",source:"tushare+"+plan.source,eventVersion:plan.eventVersion,
    verifiedAt:plan.verifiedAt,historyReceivedAt:cache.receivedAt,series};
}
