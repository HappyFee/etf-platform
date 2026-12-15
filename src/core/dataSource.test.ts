import { describe, expect, test } from "vitest";
import { generatedDatasetUrl, loadGeneratedDataset } from "./dataSource";
import { etfProfiles, marketBars } from "./sampleData";

describe("market data source", () => {
  test("builds generated data URL from the Vite base path", () => {
    expect(generatedDatasetUrl("/")).toBe("/data/a-share-etf-bars.generated.json");
    expect(generatedDatasetUrl("/etf-platform/")).toBe(
      "/etf-platform/data/a-share-etf-bars.generated.json"
    );
  });

  test("loads generated JSON when it has profiles and bars", async () => {
    const dataset = await loadGeneratedDataset(async () => {
      return {
        ok: true,
        json: async () => ({
          source: "unit-test",
          generatedAt: "2026-05-28T00:00:00Z",
          latestDate: "2026-05-29",
          nextTradingDate: "2026-06-01",
          requestedSymbols: ["510300", "159915"],
          succeededSymbols: ["510300"],
          failedSymbols: { "159915": "provider timeout" },
          universeSnapshots: [
            { date: "2026-05-28", symbols: ["510300", "159915"] }
          ],
          profiles: etfProfiles.slice(0, 1),
          bars: marketBars.filter(bar => bar.symbol === "510300").slice(0, 3).map((bar,i) => i === 2 ? {...bar,date:"2026-05-29"} : bar)
        })
      } as Response;
    }, "/etf-platform/data/a-share-etf-bars.generated.json");

    expect(dataset?.source).toBe("unit-test");
    expect(dataset?.latestDate).toBe("2026-05-29");
    expect(dataset?.nextTradingDate).toBe("2026-06-01");
    expect(dataset?.succeededSymbols).toEqual(["510300"]);
    expect(dataset?.failedSymbols).toEqual({ "159915": "provider timeout" });
    expect(dataset?.universeSnapshots).toEqual([
      { date: "2026-05-28", symbols: ["510300", "159915"] }
    ]);
    expect(dataset?.profiles).toHaveLength(1);
    expect(dataset?.bars).toHaveLength(3);
  });

  test("does not invent cash replacement bars when real data omits them", async () => {
    const sourceBars = marketBars.filter((bar) => bar.symbol === "510300").slice(0, 2);

    const dataset = await loadGeneratedDataset(async () => {
      return {
        ok: true,
        json: async () => ({
          source: "unit-test",
          generatedAt: "2026-05-28T00:00:00Z",
          profiles: etfProfiles.filter((profile) => profile.symbol === "510300"),
          bars: sourceBars
        })
      } as Response;
    });

    expect(dataset?.profiles.some((profile) => profile.symbol === "511880")).toBe(false);
    expect(dataset?.bars.filter((bar) => bar.symbol === "511880")).toHaveLength(0);
    expect(dataset?.bars.find((bar) => bar.symbol === "511880")).toBeUndefined();
  });

  test("returns null when the generated JSON file is missing", async () => {
    const dataset = await loadGeneratedDataset(async () => {
      return {
        ok: false,
        status: 404,
        json: async () => ({})
      } as Response;
    });

    expect(dataset).toBeNull();
  });
});
