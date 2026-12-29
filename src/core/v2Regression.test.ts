import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { loadGeneratedDataset, loadPublishedDataset } from "./dataSource";
import { defaultCompositeStrategy, defaultStrategy } from "./defaultStrategy";
import { runBacktest, createCloseLookup } from "./backtest";
import { weekKey } from "./date";
import { sizeSharePlan } from "./sharePlan";
import { marketBars, etfProfiles } from "./sampleData";

test("cross year trading week is one period and a suspended benchmark keeps its mark", () => {
  expect(weekKey("2024-12-31")).toBe(weekKey("2025-01-02"));
  const lookup = createCloseLookup([{...marketBars[0],high:100,low:0.001,date:"2025-01-02",close:10},
    {...marketBars[0],high:100,low:0.001,date:"2025-01-06",close:8}]);
  expect(lookup.getClose(marketBars[0].symbol,"2025-01-03")).toBe(10);
});

test("archived 1:2 split cannot silently become a 50% drawdown", async () => {
  const bytes = readFileSync("public/data/a-share-etf-bars.generated.json");
  const data = await loadGeneratedDataset(async () => new Response(bytes));
  expect(data).toBeTruthy();
  for (const bar of data!.bars.filter(b => b.unsafeTransition)) {
    const result = runBacktest({...data!,config:{...defaultStrategy,universe:[bar.symbol]}});
    expect(result.equityCurve).toEqual([]);
    expect(result.warnings.join()).toContain("断点");
  }
  const sample = { ...marketBars[0],high:100,low:0.001, symbol: "159583" };
  const broken = await loadGeneratedDataset(async () => Response.json({ profiles:etfProfiles,
    bars:[{...sample, date:"2025-11-05", close:2.118},{...sample,date:"2025-11-06",close:1.089}] }));
  expect(broken?.bars[1].unsafeTransition).toBe(true);
  const bad = await loadPublishedDataset(async url => String(url).endsWith("manifest.json")
    ? Response.json({schema:1,priceAdjustment:"qfq",sha256:"0".repeat(64)}) : new Response(bytes), "/");
  expect(bad).toBeNull();
});

test("invalid legs and duplicate trade targets fail closed", () => {
  expect(runBacktest({ bars:marketBars, profiles:etfProfiles, config:defaultCompositeStrategy,
    strategyBook:[defaultStrategy] }).warnings.join()).toContain("无效");
  const h = {symbol:"510300",weight:0.4,name:"ETF"};
  expect(() => sizeSharePlan({cash:100,feeBps:1,minimumCommission:5,targets:[h,h],rows:[]})).toThrow("重复");
});
