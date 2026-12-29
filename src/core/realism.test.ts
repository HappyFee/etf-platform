import { expect, test } from "vitest";
import { isLatestScheduled } from "./date";
import { signalReadiness } from "./signalReadiness";
import { sizeSharePlan } from "./sharePlan";
import { defaultStrategy, defaultCompositeStrategy } from "./defaultStrategy";
import { runBacktest } from "./backtest";
import { buildValidationReport } from "./analysis";
import type { MarketBar, EtfProfile, LatestSignal } from "./types";

const s = "510300", t = "510500";
const date = "2026-12-14", next = "2026-12-15";
const latest: LatestSignal = {
  date, scheduled: true, holdings: [{ symbol: s, name: s, weight: 1 }], nextRebalanceHint: "",
  rankings: [{ symbol: s, name: s, category: "ETF", score: 1, passesFilters: true,
    factorScores: {}, filterValues: {} }]
};
const priceBar = (symbol: string, date: string, price = 1, volume = 10_000_000): MarketBar =>
  ({ symbol, date, open: price, high: price, low: price, close: price, volume, amount: price * volume });
const profiles: EtfProfile[] = [s,t].map(symbol =>
  ({ symbol, name: symbol, exchange: "SH", category: "股票", trackingIndex: symbol, expenseRatio: 0 }));
const dataset = { source: "test-real", generatedAt: "2026-12-14T10:05:00Z", latestDate: date,
  expectedLatestDate: date, nextTradingDate: next, profiles, bars: [priceBar(s,date)],
  succeededSymbols: [s], requestedSymbols: [s], discoveryMode: "live" };
const evening = Date.parse("2026-12-14T20:00:00+08:00");
const dates = Array.from({length:52},(_,i)=>new Date(Date.UTC(2026,0,5+i)))
  .filter(d=>d.getUTCDay()>0&&d.getUTCDay()<6).map(d=>d.toISOString().slice(0,10));
const config = { ...defaultStrategy, universe: [s], backtestStartDate: dates[32], filters: [],
  factors: [{ id: "return", enabled: true, weight: 1, direction: "desc" as const, params: { window: 2 } }],
  rebalance: { frequency: "daily" as const }, portfolio: { topN: 1, weighting: "equal" as const },
  risk: { cashReturnAnnual: 0 }, transactionCostBps: 0,
  execution: { ...defaultStrategy.execution!, priceLimitThreshold: 0, slippageBps: 0, minimumCommission: 0 } };
test("realistic eligibility fails closed with missing or price-only candidates", () => {
  expect(signalReadiness(dataset,config,latest,true,evening).status).toBe("paper");
  for (const d of [{ ...dataset, bars: [priceBar(s,date,1,0)] }, { ...dataset, succeededSymbols: [] }]) {
    expect(signalReadiness(d,config,latest,true,evening).missing).toEqual([s]);
  }
  expect(signalReadiness(dataset,config,latest,false,evening).status).toBe("blocked");
  expect(signalReadiness(dataset,config,{ ...latest, scheduled:false },true,evening).status).toBe("observe");
  expect(signalReadiness(dataset,{ ...config, universe:[s,t] },latest,true,evening).status).toBe("blocked");
});
test("expiry and historical dates cannot produce an active plan", () => {
  expect(signalReadiness(dataset,config,latest,true,Date.parse("2026-12-15T14:57:00+08:00")).status).toBe("expired");
  expect(signalReadiness(dataset,{ ...config,execution: { ...config.execution,price:"next_open" }},
    latest,true,Date.parse("2026-12-15T09:15:00+08:00")).status).toBe("expired");
  expect(signalReadiness(dataset,config,{ ...latest,date:"2026-09-02" },true,evening).status).toBe("blocked");
  expect(signalReadiness({...dataset,discoveryMode:"cached"},
    {...config,universeSelection:{ ...defaultStrategy.universeSelection!, mode:"dynamic" }}, latest,true,evening).status).toBe("blocked");
});
test("next exchange session, not last available row, determines shortened week", () => {
  const cfg = { frequency: "weekly" as const, weeklyDay: 5 };
  const rows = ["2026-12-14","2026-12-15","2026-12-16"];
  expect(isLatestScheduled(rows,cfg,0,"2026-12-17")).toBe(false);
  expect(isLatestScheduled(rows,cfg,0,"2026-12-21")).toBe(true);
  expect(isLatestScheduled(rows,cfg,0)).toBe(false);
});
test("an open quote without traded volume does not fill", () => {
  const bars=dates.map((d,i)=>priceBar(s,d,1,i===33?0:10_000_000));
  const r=runBacktest({bars,profiles,config:{...config,execution:{...config.execution,price:"next_open"}}});
  expect(r.rebalances[0].fillRate).toBe(0);
  expect(r.rebalances[0].orders?.[0]).toMatchObject({ filledNotional:0,commission:0 });
});
test("missing valuation freezes position and recovers the entire price move", () => {
  const bars=[...dates.flatMap((d,i)=>i===34?[]:[priceBar(s,d,i>34?0.8:1)]),...dates.map(d=>priceBar(t,d))];
  const r=runBacktest({bars,profiles,config});
  expect(r.equityCurve.find(p=>p.date===dates[34])?.equity).toBeCloseTo(1);
  expect(r.equityCurve.at(-1)?.equity).toBeCloseTo(0.8);
});
test("a single 10bp fee is reserved and not deducted again in the composite", () => {
  const bars=dates.map(d=>priceBar(s,d));
  const child={...config,transactionCostBps:10,backtestEndDate:dates[33]};
  const single=runBacktest({bars,profiles,config:child});
  const oneLeg=runBacktest({bars,profiles,strategyBook:[child],config:{...defaultCompositeStrategy,
    components:[{strategyId:child.id,weight:1}],backtestStartDate:dates[32],backtestEndDate:dates[33],
    transactionCostBps:10,execution:{...config.execution}}});
  const event=single.rebalances[0];
  expect(event.orders?.[0].filledNotional).toBeLessThan(100_000);
  expect((event.orders?.[0].filledNotional ?? 0)+(event.orders?.[0].commission ?? 0)+(event.cashAfter ?? 0))
    .toBeCloseTo(100_000,6);
  expect(oneLeg.equityCurve.at(-1)?.equity).toBeCloseTo(single.equityCurve.at(-1)!.equity,8);
  expect(oneLeg.rebalances[0].fillRate).toBeUndefined();
});
test("a rebalance band suppresses only small same-name drift and never overrides a cap", () => {
  const bars=dates.flatMap((d,i)=>[priceBar(s,d,i<34?1:1.01),priceBar(t,d)]);
  const base={...config,universe:[s,t],portfolio:{...config.portfolio,topN:2}};
  const run=(band:number,cap?:number)=>runBacktest({bars,profiles,config:{...base,
    execution:{...config.execution,rebalanceBand:band},risk:{...config.risk,maxPositionWeight:cap}}});
  expect(run(0).rebalances[1].orders?.length).toBeGreaterThan(0);
  const noTrade = run(0.01);
  expect(noTrade.rebalances[0].orders).toHaveLength(2);
  expect(noTrade.rebalances[1].orders).toHaveLength(0);
  expect(noTrade.rebalances[1].holdings.find(h=>h.symbol===s)?.weight).toBeCloseTo(1.01/2.01);
  expect(run(0.01,0.5).rebalances[1].orders?.[0].side).toBe("sell");
  expect(run(0.001).rebalances[1].orders?.length).toBeGreaterThan(0);
});
test("no fills in sample never looks stable", () => {
  const ds=Array.from({length:220},(_,i)=>new Date(Date.UTC(2025,0,1+i)))
    .filter(d=>d.getUTCDay()>0&&d.getUTCDay()<6).map(d=>d.toISOString().slice(0,10));
  const o=buildValidationReport({ bars:ds.map(d=>priceBar(s,d)), profiles, strategyBook:[],
    config:{...config,backtestStartDate:undefined,filters:[{factorId:"amount_ma",operator:">",value:1e20,params:{window:2}}]} });
  expect(o.status).toBe("unavailable");
  expect(o.outOfSample?.filledRebalances).toBe(0);
});
test("share sizing respects raw price tick, funded whole lots and broker sellable balance", () => {
  const input = { cash: 1_005, feeBps: 3, minimumCommission: 5, targets: latest.holdings,
    rows: [{symbol:s,quantity:0,sellable:0,rawPrice:1,status:"可交易" as const},
      {symbol:t,quantity:1000,sellable:200,rawPrice:1,status:"可交易" as const}] };
  const p = sizeSharePlan(input);
  expect(p.orders.map(o=>[o.direction,o.quantity])).toEqual([["卖",200],["买",1000]]);
  expect(p.remainingCash).toBe(0);
  expect(p.projected.orders[1].quantity).toBe(1100);
  expect(p.projected.remainingCash).toBe(95);
  expect(() => sizeSharePlan({...input, rows:[{...input.rows[0],rawPrice:1.0001}]})).toThrow("档位");
});
