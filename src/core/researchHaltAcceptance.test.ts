import { expect, test } from "vitest";
import { runBacktest } from "./backtest";
import { loadResearchDataset } from "./dataSource";
import { defaultStrategy } from "./defaultStrategy";
import type { BaseStrategyConfig, MarketBar } from "./types";

// Exact adjusted daily rows served 2026-12-23, through 2026-12-22.
// SSE query returned dateSource=2, startStopType=LSTP, stopTime=915 for 12/22; verified exchange record.
const halted="513500", other="511260";
const dates=["2026-12-18","2026-12-21","2026-12-22"];
const rows: [string, number, number, number, number, number, number, number][]=[
  [halted,0,2.546,2.555,2.52,2.52,69475100,175827600],
  [halted,1,2.541,2.554,2.541,2.553,119218700,303809300],
  [halted,2,2.566,2.577,2.556,2.572,100819900,259075600],
  [other,0,135.107,135.143,134.89,134.943,18857000,2583551300],
  [other,1,134.919,134.927,134.731,134.746,18722500,2561620000],
  [other,2,134.859,134.91,134.752,134.905,26647600,3591540000],
];
const bars: MarketBar[]=rows.map(([symbol,i,open,high,low,close,volume,amount])=>({symbol,date:dates[i],open,high,low,close,volume,amount}));
const config: BaseStrategyConfig={...defaultStrategy,universe:[halted,other],backtestStartDate:dates[0],
  rebalance:{frequency:"daily"},portfolio:{weighting:"symbol",topN:2,symbolWeights:{[halted]:.5,[other]:.5}},
  execution:{price:"next_open",minimumCommission:0,slippageBps:0,priceLimitThreshold:0,maxParticipationRate:0},
  transactionCostBps:0,risk:{cashReturnAnnual:0}};
const run=(start:string,haltMap:Record<string,string[]>,input=bars,close=false)=>runBacktest({
  bars:input,profiles:[],config:{...config,backtestStartDate:start,
    execution:{...config.execution!,price:close?"next_close":"next_open"}},openingHalts:haltMap});
const original={[dates[0]]:[halted]};
const candidate={...original,[dates[2]]:[halted]};
const order=(start:string,haltMap:Record<string,string[]>,input=bars,close=false)=>
  run(start,haltMap,input,close).rebalances.find(e=>e.tradeDate===dates[2])!.orders!;

test("forced Dec21 signal: positive Dec22 daily bar does not prove the scheduled opening was tradable",()=>{
  const before=order(dates[1],original).find(o=>o.symbol===halted);
  const after=order(dates[1],candidate).find(o=>o.symbol===halted);
  expect(before?.filledNotional).toBeGreaterThan(0);
  expect(after).toMatchObject({side:"buy",filledNotional:0,commission:0,reason:"计划开盘时停牌"});
  expect(after?.referencePrice).toBeUndefined();
  expect(order(dates[1],candidate).find(o=>o.symbol===other)?.filledNotional).toBeGreaterThan(0);
  expect(order(dates[1],candidate,bars,true).find(o=>o.symbol===halted)?.filledNotional).toBeGreaterThan(0);

});
test("forced sell cannot fund a second leg or use the later reopening quote at the scheduled open",()=>{
  // Counterfactual first entry for controlled sale test; this is not a claim Dec21 was a normal opening.
  const before=order(dates[0],original);
  const after=order(dates[0],candidate);
  expect(before.find(o=>o.symbol===halted)?.filledNotional).toBeGreaterThan(0);
  expect(after.find(o=>o.symbol===halted)).toMatchObject({side:"sell",filledNotional:0,commission:0,reason:"计划开盘时停牌"});
  expect(after.find(o=>o.symbol===other)).toMatchObject({side:"buy",filledNotional:0});
  const modified=bars.map(b=>b.symbol===halted&&b.date===dates[2]?{...b,open:2.7,high:2.7}:b);
  expect(order(dates[0],candidate,modified)).toEqual(after);

});

const profiles=[halted,other].map(symbol=>({symbol,name:symbol,exchange:"SH",category:"research",trackingIndex:symbol,expenseRatio:0}));
const verifiedCninfo="https://dataclouds.cninfo.com.cn/sjother2/fund/2026/20261213/cffb78a26dcc5e179d89f4a3a261fd4e.pdf";
const loadFixture=(source:string)=>loadResearchDataset(async()=>({ok:true,json:async()=>({
  schemaVersion:1,source:"test",generatedAt:"2026-12-23T01:00:00Z",startDate:dates[0],latestDate:dates[2],bars,profiles,
  openingHalts:[{date:dates[2],symbol:halted,source}]
})} as Response),"https://example.invalid/");
test("official CNINFO PDF path accepted; arbitrary domain and credentials rejected",async()=>{
  expect((await loadFixture(verifiedCninfo))?.openingHalts[dates[2]]).toEqual([halted]);
  const query="https://query.sse.com.cn/sseQuery/commonSoaQuery.do?sqlId=SSE_PL_JYTS_TFPXX_JJ&secCode=513500&startDate=20261222&endDate=20261222";
  expect((await loadFixture(query))?.openingHalts[dates[2]]).toEqual([halted]);
  expect(await loadFixture(query.replace("513500","511260"))).toBeNull();
  expect(await loadFixture(query.replace("startDate=20261222","startDate=20261221"))).toBeNull();
  for(const url of [verifiedCninfo.replace("cninfo.com.cn","cninfo.com.cn.example.invalid"),
    "https://dataclouds.cninfo.com.cn/not-an-announcement",
    "https://attacker@dataclouds.cninfo.com.cn/sjother2/fund/test.pdf",
    "http://dataclouds.cninfo.com.cn/sjother2/fund/test.pdf"])
    expect(await loadFixture(url)).toBeNull();
});

// Exact public research JSON served through 2026-12-24 (generated 17:32 UTC).
const newerDates = ["2026-12-22", "2026-12-23", "2026-12-24"];
const newerBars: MarketBar[] = [
  {
    "symbol": "513500",
    "date": "2026-12-22",
    "open": 2.566,
    "high": 2.577,
    "low": 2.556,
    "close": 2.572,
    "volume": 100819900,
    "amount": 259075600
  },
  {
    "symbol": "513500",
    "date": "2026-12-23",
    "open": 2.571,
    "high": 2.571,
    "low": 2.56,
    "close": 2.566,
    "volume": 46703400,
    "amount": 119861400
  },
  {
    "symbol": "513500",
    "date": "2026-12-24",
    "open": 2.583,
    "high": 2.599,
    "low": 2.582,
    "close": 2.599,
    "volume": 77807700,
    "amount": 201807700
  },
  {
    "symbol": "511260",
    "date": "2026-12-22",
    "open": 134.859,
    "high": 134.91,
    "low": 134.752,
    "close": 134.905,
    "volume": 26647600,
    "amount": 3591540000
  },
  {
    "symbol": "511260",
    "date": "2026-12-23",
    "open": 134.81,
    "high": 134.84,
    "low": 134.711,
    "close": 134.764,
    "volume": 28664600,
    "amount": 3863351600
  },
  {
    "symbol": "511260",
    "date": "2026-12-24",
    "open": 134.766,
    "high": 134.826,
    "low": 134.726,
    "close": 134.76,
    "volume": 22807900,
    "amount": 3074130800
  }
];

const newerOrders=(start:string,halts:Record<string,string[]>,close=false,input=newerBars)=>runBacktest({
  bars:input,profiles:[],config:{...config,backtestStartDate:start,
    execution:{...config.execution!,price:close?"next_close":"next_open"}},openingHalts:halts
}).rebalances.find(e=>e.tradeDate===newerDates[2])!.orders!;
test("forced Dec23 signal: SSE confirmed Dec24 opening halt despite positive public bar",()=>{
  const before=newerOrders(newerDates[1],{}).find(o=>o.symbol===halted);
  const after=newerOrders(newerDates[1],{[newerDates[2]]:[halted]}).find(o=>o.symbol===halted);
  expect(before?.filledNotional).toBeGreaterThan(0);
  expect(after).toMatchObject({side:"buy",filledNotional:0,commission:0,reason:"计划开盘时停牌"});
  expect(after?.referencePrice).toBeUndefined();
  expect(newerOrders(newerDates[1],{[newerDates[2]]:[halted]},true).find(o=>o.symbol===halted)?.filledNotional).toBeGreaterThan(0);
});
test("counterfactual earlier entry: Dec24 halted sale cannot fund a buy",()=>{
  // Earlier entry is forced for the acceptance case, not evidence Dec23 traded at 09:30.
  // Controlled prior close forces a sale at stale valuation; Dec24 rows remain actual.
  const input=newerBars.map(b=>b.symbol===halted&&b.date===newerDates[1]?{...b,high:2.59,close:2.59}:b);
  const before=newerOrders(newerDates[0],{},false,input);
  const after=newerOrders(newerDates[0],{[newerDates[2]]:[halted]},false,input);
  expect(before.find(o=>o.symbol===halted)?.filledNotional).toBeGreaterThan(0);
  expect(after.find(o=>o.symbol===halted)).toMatchObject({side:"sell",filledNotional:0,commission:0,reason:"计划开盘时停牌"});
  expect(after.find(o=>o.symbol===other)?.side).toBe("buy");
  expect(after.find(o=>o.symbol===other)?.filledNotional).toBeLessThan(1e-8);
});

// Actual served Dec25 data, after previous confirmation of the opening halt.
const fridayDates = ["2026-12-23", "2026-12-24", "2026-12-25"];
const fridayBars: MarketBar[] = [
  {
    "symbol": "513500",
    "date": "2026-12-23",
    "open": 2.571,
    "high": 2.571,
    "low": 2.56,
    "close": 2.566,
    "volume": 46703400,
    "amount": 119861400
  },
  {
    "symbol": "513500",
    "date": "2026-12-24",
    "open": 2.583,
    "high": 2.599,
    "low": 2.582,
    "close": 2.599,
    "volume": 77807700,
    "amount": 201807700
  },
  {
    "symbol": "513500",
    "date": "2026-12-25",
    "open": 2.61,
    "high": 2.613,
    "low": 2.599,
    "close": 2.613,
    "volume": 66131800,
    "amount": 172459800
  },
  {
    "symbol": "511260",
    "date": "2026-12-23",
    "open": 134.81,
    "high": 134.84,
    "low": 134.711,
    "close": 134.764,
    "volume": 28664600,
    "amount": 3863351600
  },
  {
    "symbol": "511260",
    "date": "2026-12-24",
    "open": 134.766,
    "high": 134.826,
    "low": 134.726,
    "close": 134.76,
    "volume": 22807900,
    "amount": 3074130800
  },
  {
    "symbol": "511260",
    "date": "2026-12-25",
    "open": 134.724,
    "high": 134.749,
    "low": 134.582,
    "close": 134.652,
    "volume": 25963000,
    "amount": 3495449600
  }
];

const fridayHalt={[fridayDates[2]]:[halted]};
const fridayOrders=(start:string,halts:Record<string,string[]>,close=false)=>runBacktest({
  bars:fridayBars,profiles:[],config:{...config,backtestStartDate:start,
    execution:{...config.execution!,price:close?"next_close":"next_open"}},openingHalts:halts
}).rebalances.find(e=>e.tradeDate===fridayDates[2])!.orders!;
test("Dec25 actual bar: forced Dec24 signal cannot fill at a halted opening",()=>{
  expect(fridayOrders(fridayDates[1],{}).find(o=>o.symbol===halted)?.filledNotional).toBeGreaterThan(0);
  const actual=fridayOrders(fridayDates[1],fridayHalt).find(o=>o.symbol===halted);
  expect(actual).toMatchObject({side:"buy",filledNotional:0,commission:0,reason:"计划开盘时停牌"});
  expect(actual?.referencePrice).toBeUndefined();
  expect(fridayOrders(fridayDates[1],fridayHalt,true).find(o=>o.symbol===halted)?.filledNotional).toBeGreaterThan(0);
});
test("Dec25 actual bar: prior counterfactual entry produces blocked sale, not funding",()=>{
  // Prior holding is controlled setup; actual Dec24 halt is deliberately omitted for the setup only.
  const before=fridayOrders(fridayDates[0],{});
  const after=fridayOrders(fridayDates[0],fridayHalt);
  expect(before.find(o=>o.symbol===halted)).toMatchObject({side:"sell"});
  expect(before.find(o=>o.symbol===halted)?.filledNotional).toBeGreaterThan(0);
  expect(after.find(o=>o.symbol===halted)).toMatchObject({side:"sell",filledNotional:0,commission:0,reason:"计划开盘时停牌"});
  expect(after.find(o=>o.symbol===other)?.side).toBe("buy");
  expect(after.find(o=>o.symbol===other)?.filledNotional).toBeLessThan(1e-8);
});
