import { holdingsFromRows } from "./backtest";
import { isLatestScheduled } from "./date";
import { compareRotation, rotationRulesError, trendQuality } from "./rotation";
import type { BaseStrategyConfig, EvaluationRow, Holding } from "./types";

export const engine = (config: BaseStrategyConfig) =>
  config.rotationRules?.ranking === "trend" ? "fixed-trend-tri-v1" : "fixed-return-tri-v2";
export type Slot = "tail" | "review";
export interface Point {
  date: string;
  price: number;             // Unadjusted CNY, no qfq conversion.
  units: number;             // New units per old unit, explicitly 1 when unchanged.
  dividend: number;          // Cash per old unit at ex date.
  verified: boolean;
  tradable: boolean;
  observedAt: string;
  knownAt: string;           // Latest availability time across price, event and trading status.
}
export interface Frame {
  day: string;
  slot: Slot;
  source: string;
  eventVersion: string;
  receivedAt: string;
  basis: "raw";
  series: Record<string, Point[]>;
}
export interface State {
  config: BaseStrategyConfig;
  start: string;
  positions: Record<string, number>;
  reconciled: string | null;
  recordedAt: string;
  calendar: string[]; // Independent ordered sessions, including T+1.
}
export interface Decision {
  status: "BLOCKED" | "NOT_SCHEDULED" | "TARGET" | "VALID_NO_CANDIDATE";
  reason: string;
  rankings: {symbol:string; periodReturn:number; trendScore?:number; rSquared?:number}[];
  targets: Holding[];
  sampledAt?: string;
}
export const cutoff = (day: string, slot: Slot) =>
  Date.parse(day + (slot === "tail" ? "T14:40:00" : "T18:45:00") + "+08:00");
export const blocked = (reason: string): Decision => ({status:"BLOCKED", reason, rankings:[],targets:[]});
export const localDay = (ms: number) => new Date(ms + 28800000).toISOString().slice(0,10);
const instant = (s:string) => /(?:Z|[+-]\d{2}:\d{2})$/.test(s) ? Date.parse(s) : NaN;

export function evaluateShadow(state: State, frame: Frame | null, day: string, slot: Slot): Decision {
  const {config:c,calendar,positions} = state;
  const rules = c.rotationRules;
  const i = calendar.indexOf(day);
  const start = calendar.findIndex(d => d >= state.start);
  if (start < 1 || start > i || !calendar[i+1] ||
      calendar.some((d,n) => !/^\d{4}-\d\d-\d\d$/.test(d) || (n>0 && d<=calendar[n-1])))
    return blocked("独立日历缺失或调仓锚点不确定");
  if (c.kind !== "base" || c.universeSelection?.mode === "dynamic" || c.filters.length ||
      c.portfolio.weighting !== "equal" || !rules?.enabled || rotationRulesError(rules) ||
      !Number.isSafeInteger(c.portfolio.topN) || c.portfolio.topN < 1 ||
      !["daily","weekly","monthly","interval"].includes(c.rebalance.frequency) ||
      [c.portfolio.investedWeight,c.risk.minCashWeight,c.risk.maxPositionWeight].some(
        x => x !== undefined && (!Number.isFinite(x) || x < 0 || x > 1)))
    return blocked("策略不符合固定池等权轮动试点");
  const limit = cutoff(day,slot);
  const decisionTime = cutoff(day,"tail");
  const recorded = instant(state.recordedAt);
  if (!Number.isFinite(recorded) || recorded > decisionTime) return blocked("持仓或版本在决策截止后入库");
  const reconciled = state.reconciled && instant(state.reconciled);
  if (!reconciled || reconciled > recorded || reconciled < Date.parse(calendar[i-1]+"T15:00:00+08:00"))
    return blocked("缺少上个收盘后且决策前的持仓核对");
  if (!frame || frame.slot!==slot || frame.basis!=="raw" || !frame.source || !frame.eventVersion ||
      frame.day!==day || !Number.isFinite(instant(frame.receivedAt)) || instant(frame.receivedAt)>limit ||
      localDay(instant(frame.receivedAt))!==day) return blocked("缺少截止前收到的原价与权益快照");
  const replacement = c.risk.cashReplacementSymbol?.trim();
  const universe = [...new Set(c.universe.filter(code => code !== replacement))];
  const codes = new Set([...universe,...Object.keys(positions),...(replacement?[replacement]:[])]);
  if (!universe.length || i<rules.window) return blocked("候选池为空或预热不足");
  const dates = calendar.slice(i-rules.window,i+1);
  const times: number[] = [];
  const rankings: Decision["rankings"] = [];
  for (const code of codes) {
    if (!/^\d{6}$/.test(code)) return blocked("候选代码无效");
    const points = new Map<string,Point>();
    for (const row of frame.series[code] ?? []) {
      if (!dates.includes(row.date) || instant(row.knownAt)>limit || instant(row.observedAt)>limit) continue;
      if (points.has(row.date)) return blocked(code+" 重复行情");
      points.set(row.date,row);
    }
    let total = 1, last = 0;
    const wealth: number[] = [];
    for (const date of dates) {
      const p = points.get(date);
      if (!p || p.verified!==true || p.tradable!==true || ![p.price,p.units,p.dividend].every(Number.isFinite) ||
          p.price<=0 || p.units<=0 || p.dividend<0) return blocked(code+" "+date+" 报价、权益或交易状态未核实");
      const time = instant(p.observedAt);
      const known = instant(p.knownAt);
      if (![time,known].every(Number.isFinite) || time>known || known>instant(frame.receivedAt) || localDay(time)!==date ||
          ((date!==day || slot==="review") && time<Date.parse(date+"T15:00:00+08:00")))
        return blocked(code+" 行情时间异常");
      if (date===day) {
        if (slot==="tail" && limit-time>30000) return blocked(code+" 报价过旧");
        times.push(time);
      }
      if (last) total *= (p.units*p.price+p.dividend)/last;
      if (rules.ranking==="trend") wealth.push(total);
      last=p.price;
    }
    if (!Number.isFinite(total) || total<=0) return blocked(code+" 总收益异常");
    if (universe.includes(code)) {
      const trend = rules.ranking==="trend" ? trendQuality(wealth) : {};
      if (!trend) return blocked(code+" 趋势异常");
      rankings.push({symbol:code,periodReturn:total-1,...trend});
    }
  }
  if (slot==="tail" && Math.max(...times)-Math.min(...times)>15000) return blocked("行情截面跨度超过15秒");
  if (!isLatestScheduled(calendar.slice(0,i+1),c.rebalance,start,calendar[i+1]))
    return { ...blocked("非调仓日"),status:"NOT_SCHEDULED",sampledAt:new Date(Math.min(...times)).toISOString() };
  rankings.sort(compareRotation);
  const rows: EvaluationRow[] = rankings.map((r,index)=>({...r,name:r.symbol,category:"ETF",passesFilters:true,
    score:1-index/rankings.length,factorScores:{},filterValues:{}}));
  const previous = Object.entries(positions).filter(([,n])=>n>0).map(([symbol])=>({symbol,name:symbol,weight:1}));
  const targets = holdingsFromRows(rows,c,[],previous);
  return {status:targets.some(t=>t.symbol!==replacement)?"TARGET":"VALID_NO_CANDIDATE",
    reason:"影子观察，非交易指令", rankings, targets, sampledAt:new Date(Math.min(...times)).toISOString()};
}

export function compareShadow(tail: Decision, review: Decision) {
  if (!tail.rankings.length || !review.rankings.length) return null;
  const diff = new Map(tail.targets.map(h=>[h.symbol,h.weight]));
  for (const h of review.targets) diff.set(h.symbol,(diff.get(h.symbol)??0)-h.weight);
  return { leaderChanged:tail.rankings[0].symbol!==review.rankings[0].symbol,
    targetL1:[...diff.values()].reduce((s,v)=>s+Math.abs(v),0) };
}
