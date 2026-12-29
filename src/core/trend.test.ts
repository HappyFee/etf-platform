import { expect, test } from "vitest";
import { runBacktest } from "./backtest";
import { defaultStrategy } from "./defaultStrategy";
import { defaultRotationRules, rotationRulesError, trendQuality } from "./rotation";
import { etfProfiles, marketBars } from "./sampleData";
import { engine, evaluateShadow, type Frame, type State } from "./shadow";
import type { BaseStrategyConfig } from "./types";

const dates = Array.from({length: 66}, (_,i) => new Date(Date.UTC(2026,2,2+i)))
  .filter(d => d.getUTCDay()%6 !== 0).map(d => d.toISOString().slice(0,10));
const day = dates.at(-2)!;
const config: BaseStrategyConfig = {
  ...defaultStrategy, filters: [], universe:["510300","510500"], rebalance:{frequency:"daily"},
  risk:{cashReturnAnnual:0}, portfolio:{topN:1,weighting:"equal"},
  rotationRules:{...defaultRotationRules, ranking:"trend", sell:{match:"any",rankBelow:1}}
};
const bars = config.universe.flatMap((symbol,j) => dates.slice(0,-1).map((date,i) => {
  const close = j ? 1.0025 ** i * (i%2 ? 1.04 : 0.96) : 1.002 ** i;
  return {...marketBars[0],symbol,date,close,open:close,low:close,high:close,volume:1e8,amount:1e8};
}));
const input = {config,bars,profiles:etfProfiles,nextTradingDate:dates.at(-1)};

test("weighted trend is scale invariant, valid on flat prices and rejects invalid inputs", () => {
  expect(trendQuality([1,1,1])).toEqual({trendScore:0,rSquared:0});
  expect(trendQuality([1,2,0])).toBeNull();
  expect(trendQuality([1,NaN,2])).toBeNull();
  expect(trendQuality([1,2])).toBeNull();
  expect(trendQuality([1,0.99,0.9801])!.trendScore).toBeLessThan(0);
  expect(rotationRulesError({...config.rotationRules!,window:1})).toBeTruthy();
  const smooth = trendQuality([10,10.01,10.02001])!;
  expect(smooth.rSquared).toBeCloseTo(1,10);
  expect(smooth.trendScore).toBeCloseTo(1.001**252-1,10);
});

test("research and tail agree on 21 points; return thresholds do not use the annualized score", () => {
  const raw = runBacktest({...input,config:{...config,rotationRules:defaultRotationRules}});
  expect(raw.latestSignal.rankings[0].symbol).toBe("510500");
  const research = runBacktest(input).latestSignal;
  expect(research.rankings[0].symbol).toBe("510300");
  const state:State={config,calendar:dates,start:dates[1],positions:{},
    recordedAt:day+"T14:00:00+08:00",reconciled:day+"T12:00:00+08:00"};
  const frame:Frame={day,slot:"tail",basis:"raw",source:"mock",eventVersion:"1",
    receivedAt:day+"T14:39:58+08:00",series:{}};
  for (const code of config.universe) {
    frame.series[code]=bars.filter(b=>b.symbol===code).slice(-21).map(({date,close},i)=>{
      const time = date+(date===day?"T14:39:55":"T15:00:00")+"+08:00";
      return {date,price:i<10?close:close/2,units:i===10?2:1,dividend:0,observedAt:time,
        knownAt:time,verified:true,tradable:true};
    });
  }
  expect(engine(config)).toBe("fixed-trend-tri-v1");
  expect(engine({...config,rotationRules:defaultRotationRules})).toBe("fixed-return-tri-v2");
  const live = evaluateShadow(state,frame,day,"tail");
  expect(live.targets[0].symbol).toBe(research.holdings[0].symbol);
  expect(live.rankings[0].trendScore).toBeCloseTo(research.rankings[0].trendScore!,10);
  const strict = {...config,rotationRules:{...config.rotationRules!,buy:{...defaultRotationRules.buy,minReturn:0.06}}};
  expect(evaluateShadow({...state,config:strict},frame,day,"tail").status).toBe("VALID_NO_CANDIDATE");
  frame.series["510300"].splice(5,1);
  expect(evaluateShadow(state,frame,day,"tail").status).toBe("BLOCKED");
});

test("a gap inside a held ETF's window must not use an older price or force a sale", () => {
  const partial = bars.filter(b => b.symbol!=="510300" || b.date!==dates.at(-4));
  const result = runBacktest({...input,bars:partial});
  expect(result.latestSignal.decision).toBe("DATA_INVALID");
  expect(result.latestSignal.holdings[0].symbol).toBe("510300");
  expect(result.latestSignal.holdings).toEqual(result.latestSignal.simulatedHoldings);
  expect(result.warnings.join()).toContain("连续有效行情");
});
