import { expect, test } from "vitest";
import { runBacktest } from "./backtest";
import { defaultStrategy } from "./defaultStrategy";
import type { BaseStrategyConfig, MarketBar } from "./types";

const a = "510300", b = "518880";
const dates = ["2026-01-29", "2026-01-30", "2026-02-02", "2026-02-03"];
const feed: MarketBar[] = dates.flatMap((date,i) => [a,b].map((symbol,j) => {
  const price = 1 + (j===0 ? i*0.01 : 0);
  return { symbol, date, open: price, close: price, high: price, low: price, volume: 1000000, amount: 1000000 };
}));
const config: BaseStrategyConfig = {
  ...defaultStrategy, universe:[a,b], backtestStartDate:dates[0],
  rebalance:{frequency:"daily"}, portfolio:{weighting:"symbol",topN:1,symbolWeights:{[a]:.2,[b]:.8}},
  execution:{price:"next_open",minimumCommission:0,slippageBps:0,priceLimitThreshold:0,maxParticipationRate:0},
  transactionCostBps:0, risk:{cashReturnAnnual:0}
};
const run = (bars: MarketBar[], c=config) => runBacktest({config:c,bars,profiles:[]});
test("fixed allocation binds weights to ETF codes, not rank, filter selection or Top N", () => {
  const result=run(feed);
  expect(result.rebalances[0].holdings.map(x=>[x.symbol,x.weight]).sort()).toEqual([[a,.2],[b,.8]]);
  const reordered=run(feed,{...config,universe:[b,a]});
  expect(reordered.rebalances[0].holdings.find(x=>x.symbol===b)?.weight).toBeCloseTo(.8);
  expect(reordered.rebalances[0].holdings.find(x=>x.symbol===a)?.weight).toBeCloseTo(.2);
});
test("invalid weights and missing full history fail instead of renormalizing to available ETFs", () => {
  const missing=run(feed.filter(x=>x.symbol!==b));
  expect(missing.equityCurve).toEqual([]);
  expect(missing.warnings.join()).toContain(b);
  expect(run(feed,{...config,portfolio:{...config.portfolio,symbolWeights:{[a]:.2,[b]:.7}}}).rebalances).toEqual([]);
});
test("missing signal-day bar skips the whole allocation rather than shifting the missing weight", () => {
  const result=run(feed.filter(x=>x.symbol!==b||x.date!==dates[0]));
  expect(result.rebalances[0].signalDate).toBe(dates[1]);
  expect(result.warnings.join()).toContain("跳过整组调仓");
});

test("positive full-day turnover is not evidence of trading at a halted open", () => {
  const halted = runBacktest({config,bars:feed,profiles:[],openingHalts:{[dates[1]]:[b]}});
  const buy = halted.rebalances[0].orders?.find(x=>x.symbol===b);
  expect(buy).toMatchObject({side:"buy",filledNotional:0,commission:0,reason:"计划开盘时停牌"});
  expect(buy?.referencePrice).toBeUndefined();
  expect(run(feed).rebalances[0].orders?.find(x=>x.symbol===b)?.filledNotional).toBeGreaterThan(0);
  const nextClose = runBacktest({
    config:{...config,execution:{slippageBps: 0, initialCapital: 100000, ...config.execution,price:"next_close"}},
    bars:feed,profiles:[],openingHalts:{[dates[1]]:[b]}
  });
  expect(nextClose.rebalances[0].orders?.find(x=>x.symbol===b)?.filledNotional).toBeGreaterThan(0);
});

test("a blocked opening sale neither funds another leg nor uses a future reopening mark", () => {
  const scenario = (reopeningPrice:number) => {
    const bars = feed.map(row => {
      if (row.symbol!==a || row.date===dates[0]) return row;
      const open = row.date===dates[2] ? reopeningPrice : 1;
      return {...row,open,close:2,high:Math.max(open,2),low:Math.min(open,2)};
    });
    return runBacktest({config,bars,profiles:[],openingHalts:{[dates[2]]:[a]}}).rebalances[1].orders!;
  };
  const orders=scenario(3);
  expect(orders.find(x=>x.symbol===a)).toMatchObject({side:"sell",filledNotional:0,reason:"计划开盘时停牌"});
  expect(orders.find(x=>x.symbol===b)).toMatchObject({side:"buy",filledNotional:0});
  expect(scenario(4)).toEqual(orders);
});
