import { describe, expect, test } from "vitest";
import { createCloseLookup, runBacktest } from "./backtest";
import {
  defaultCompositeStrategy,
  defaultStrategy,
  defensiveStrategy,
  growthStrategy,
  universeEqualWeightBenchmark
} from "./defaultStrategy";
import { etfProfiles, marketBars } from "./sampleData";
import { defaultDynamicUniverseConfig } from "./universeSelection";
import { defaultRotationRules } from "./rotation";

describe("backtest engine", () => {
  test("executes return-ranked buy/sell rules with position and allocation limits on scheduled cycles", () => {
    const config = {
      ...defaultStrategy,
      factors: [], filters: [],
      backtestStartDate: "2026-01-05", backtestEndDate: "2026-05-20",
      rotationRules: { ...defaultRotationRules, buy: { rankFrom: 1, rankTo: 12, maxNewPositions: 1 } },
      rebalance: { frequency: "interval" as const, intervalDays: 5 },
      portfolio: { topN: 2, weighting: "equal" as const, investedWeight: 0.6 },
      risk: { ...defaultStrategy.risk, maxPositionWeight: 0.5 },
      execution: { ...defaultStrategy.execution!, maxParticipationRate: 1, minimumCommission: 0 }
    };
    const result = runBacktest({ bars: marketBars, profiles: etfProfiles, config });
    expect(result.rebalances.length).toBeGreaterThan(5);
    expect(result.latestSignal.rankings.every(r => r.periodReturn !== undefined)).toBe(true);
    expect(result.latestSignal.rankings.map(r => r.periodReturn!))
      .toEqual(result.latestSignal.rankings.map(r => r.periodReturn!).sort((a, b) => b - a));
    for (const event of result.rebalances) {
      const risky = event.holdings.filter(h => h.symbol !== "511880");
      expect(risky.length).toBeLessThanOrEqual(2);
      expect(risky.reduce((sum, h) => sum + h.weight, 0)).toBeLessThanOrEqual(0.6001); // existing holdings may drift relative to post-fee NAV
      expect(event.signalDate! < event.tradeDate!).toBe(true);
    }
    expect(result.rebalances[0].holdings.filter(h => h.symbol !== "511880")).toHaveLength(1);
    const signalDate = result.rebalances[2].signalDate!;
    const replay = runBacktest({ bars: marketBars.filter(b => b.date <= signalDate), profiles: etfProfiles,
      config: { ...config, backtestEndDate: signalDate } });
    expect(replay.latestSignal.rankings.map(r => r.symbol))
      .toEqual(result.rebalances[2].rankings.map(r => r.symbol));
  });
  test("runs a complete weekly ETF rotation backtest with metrics and signals", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: defaultStrategy
    });

    expect(result.equityCurve.length).toBeGreaterThan(250);
    expect(result.rebalances.length).toBeGreaterThan(20);
    expect(result.metrics.totalReturn).toBeGreaterThan(-1);
    expect(result.metrics.maxDrawdown).toBeGreaterThanOrEqual(0);
    expect(result.benchmark?.equityCurve.length).toBe(result.equityCurve.length);
    expect(result.benchmark?.name).toContain("沪深300ETF");
    expect(result.metrics.benchmarkTotalReturn).toBeTypeOf("number");
    expect(result.latestSignal.holdings.length).toBeLessThanOrEqual(
      defaultStrategy.portfolio.topN
    );
    expect(result.latestSignal.rankings.length).toBeGreaterThan(0);
  });

  test("rebuilds and audits a dynamic universe monthly", () => {
    const allowedSymbols = defaultStrategy.universe.slice(0, 6);
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      universeSnapshots: [
        {
          date: marketBars[0].date,
          symbols: allowedSymbols
        }
      ],
      config: {
        ...defaultStrategy,
        benchmarkSymbol: universeEqualWeightBenchmark,
        universeSelection: {
          ...defaultDynamicUniverseConfig,
          minimumHistoryDays: 60,
          coverageLookbackDays: 60,
          minimumCoverageRatio: 0.9,
          liquidityLookbackDays: 20,
          minimumMedianAmount: 0,
          maximumSymbols: 4,
          maximumPerCategory: 2
        }
      }
    });

    expect(result.universeHistory?.length).toBeGreaterThan(12);
    expect(result.latestSignal.universe?.selected.length).toBeLessThanOrEqual(4);
    expect(result.latestSignal.universe?.usedHistoricalMembershipFallback).toBe(false);
    expect(result.benchmark?.name).toBe("动态 ETF 池等权基准");
    expect(
      result.universeHistory?.every((record) =>
        record.selected.every((member) => allowedSymbols.includes(member.symbol))
      )
    ).toBe(true);
    expect(result.rebalances.every((event) => Array.isArray(event.universeSymbols))).toBe(true);
    expect(
      new Set(result.universeHistory?.map((record) => record.date.slice(0, 7))).size
    ).toBe(result.universeHistory?.length);
  });

  test("returns warnings when filters remove every ETF", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        filters: [
          {
            factorId: "amount_ma20",
            operator: ">",
            value: Number.MAX_SAFE_INTEGER,
            params: { window: 20 }
          }
        ]
      }
    });

    expect(result.warnings.some((warning) => warning.includes("过滤"))).toBe(true);
    expect(result.latestSignal.holdings).toEqual([
      {
        symbol: "511880",
        name: "银华日利ETF",
        weight: 1
      }
    ]);
  });

  test("does not create holdings when every factor is disabled", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        factors: defaultStrategy.factors.map((factor) => ({
          ...factor,
          enabled: false
        }))
      }
    });
    expect(result.latestSignal.holdings).toEqual([]);
    expect(result.latestSignal.decision).toBe("DATA_INVALID");
    expect(result.rebalances).toHaveLength(0);
    expect(result.warnings.some((warning) => warning.includes("因子"))).toBe(true);
  });

  test("keeps current holdings when latest candidate ranking is empty between rebalances", () => {
    const latestDate = marketBars.at(-1)!.date;
    const stressedBars = marketBars.map((bar) =>
      bar.date === latestDate
        ? {
            ...bar,
            open: 0.0001,
            high: 0.0001,
            low: 0.0001,
            close: 0.0001
          }
        : bar
    );

    const result = runBacktest({
      bars: stressedBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        filters: [
          {
            factorId: "close_ma20_ratio",
            operator: ">",
            value: -0.99,
            params: { window: 20 }
          }
        ]
      }
    });

    const latestRebalance = result.rebalances.at(-1)!;

    expect(latestRebalance.date).not.toBe(latestDate);
    expect(latestRebalance.holdings.length).toBeGreaterThan(0);
    expect(result.latestSignal.rankings).toEqual([]);
    expect(result.latestSignal.holdings).toEqual(result.latestSignal.simulatedHoldings);
    expect(result.latestSignal.scheduled).toBe(false);
  });

  test("records transaction costs in the rebalance day's daily return", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        transactionCostBps: 1000
      }
    });

    const firstRebalance = result.rebalances.find((event) => event.turnover > 0)!;
    const curvePoint = result.equityCurve.find(
      (point) => point.date === firstRebalance.date
    )!;

    expect(firstRebalance.signalDate).not.toBe(firstRebalance.tradeDate);
    expect(firstRebalance.costBps).toBe(1000);
    expect(firstRebalance.slippageBps).toBeGreaterThan(0);
    expect(curvePoint.dailyReturn).toBeLessThan(0);
  });

  test("applies minimum commission per filled order", () => {
    const freeResult = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        transactionCostBps: 0,
        execution: {
          price: "next_close",
          slippageBps: 0,
          initialCapital: 10_000,
          minimumCommission: 0,
          maxParticipationRate: 0,
          priceLimitThreshold: 0
        }
      }
    });
    const commissionedResult = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        transactionCostBps: 0,
        execution: {
          price: "next_close",
          slippageBps: 0,
          initialCapital: 10_000,
          minimumCommission: 5,
          maxParticipationRate: 0,
          priceLimitThreshold: 0
        }
      }
    });

    expect(commissionedResult.rebalances.some((event) => (event.commissionAmount ?? 0) > 0))
      .toBe(true);
    expect(commissionedResult.metrics.totalReturn).toBeLessThan(
      freeResult.metrics.totalReturn
    );
  });

  test("limits fills when an order exceeds configured market participation", () => {
    const constrainedBars = marketBars.map((bar) => ({
      ...bar,
      amount: 1_000_000
    }));
    const result = runBacktest({
      bars: constrainedBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        transactionCostBps: 0,
        execution: {
          price: "next_close",
          slippageBps: 0,
          initialCapital: 100_000,
          minimumCommission: 0,
          maxParticipationRate: 0.01,
          priceLimitThreshold: 0
        }
      }
    });

    expect(result.rebalances.some((event) => (event.fillRate ?? 1) < 1)).toBe(true);
    expect(result.rebalances.some((event) => (event.constraintCount ?? 0) > 0)).toBe(true);
    expect(result.warnings.some((warning) => warning.includes("成交额参与率"))).toBe(true);
  });

  test("blocks a buy when the execution bar is locked at the configured price limit", () => {
    const baseline = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        execution: {
          price: "next_close",
          slippageBps: 0,
          initialCapital: 100_000,
          minimumCommission: 0,
          maxParticipationRate: 0,
          priceLimitThreshold: 0
        }
      }
    });
    const firstTrade = baseline.rebalances.find((event) => event.holdings.length > 0)!;
    const symbol = firstTrade.holdings[0].symbol;
    const dates = [...new Set(marketBars.map((bar) => bar.date))].sort();
    const tradeIndex = dates.indexOf(firstTrade.date);
    const previousDate = dates[tradeIndex - 1];
    const previousClose = marketBars.find(
      (bar) => bar.symbol === symbol && bar.date === previousDate
    )!.close;
    const limitPrice = previousClose * 1.1;
    const lockedBars = marketBars.map((bar) =>
      bar.symbol === symbol && bar.date === firstTrade.date
        ? {
            ...bar,
            open: limitPrice,
            high: limitPrice,
            low: limitPrice,
            close: limitPrice
          }
        : bar
    );
    const result = runBacktest({
      bars: lockedBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        transactionCostBps: 0,
        execution: {
          price: "next_close",
          slippageBps: 0,
          initialCapital: 100_000,
          minimumCommission: 0,
          maxParticipationRate: 0,
          priceLimitThreshold: 0.1
        }
      }
    });

    expect(result.warnings.some((warning) => warning.includes("涨跌停约束"))).toBe(true);
    expect(result.rebalances.some((event) => (event.constraintCount ?? 0) > 0)).toBe(true);
  });

  test("supports next-open execution with overnight and intraday returns", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        execution: {
          ...defaultStrategy.execution!,
          price: "next_open",
          maxParticipationRate: 0,
          priceLimitThreshold: 0
        }
      }
    });

    expect(result.rebalances.length).toBeGreaterThan(0);
    expect(result.latestSignal.nextRebalanceHint).toContain("开盘");
    expect(result.equityCurve.every((point) => Number.isFinite(point.equity))).toBe(true);
  });

  test("supports a saved backtest date range without losing factor warmup history", () => {
    const dates = [...new Set(marketBars.map((bar) => bar.date))].sort();
    const startDate = dates[Math.floor(dates.length * 0.65)];
    const endDate = dates[Math.floor(dates.length * 0.85)];
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        backtestStartDate: startDate,
        backtestEndDate: endDate
      }
    });

    expect(result.equityCurve.length).toBeGreaterThan(20);
    expect(result.equityCurve[0].date >= startDate).toBe(true);
    expect(result.equityCurve.at(-1)!.date <= endDate).toBe(true);
    expect(result.latestSignal.date).toBe(result.equityCurve.at(-1)!.date);
  });

  test("supports a selected ETF benchmark and an explicit ETF-pool benchmark", () => {
    const selected = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: { ...defaultStrategy, benchmarkSymbol: "511010" }
    });
    const equalWeight = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        benchmarkSymbol: universeEqualWeightBenchmark
      }
    });

    expect(selected.benchmark?.name).toBe("国债ETF（511010）");
    expect(equalWeight.benchmark?.name).toBe("ETF池等权基准");
  });

  test("applies configured transaction costs to composite strategies", () => {
    const baseComposite = {
      ...defaultCompositeStrategy,
      transactionCostBps: 0,
      execution: { price: "next_close" as const, slippageBps: 0 }
    };
    const costlyComposite = {
      ...baseComposite,
      transactionCostBps: 1000
    };
    const strategyBook = [defaultStrategy, defensiveStrategy, growthStrategy, baseComposite];

    const noCostResult = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: baseComposite,
      strategyBook
    });
    const costlyResult = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: costlyComposite,
      strategyBook: [defaultStrategy, defensiveStrategy, growthStrategy, costlyComposite]
    });

    expect(costlyResult.rebalances.length).toBeGreaterThan(0);
    expect(costlyResult.rebalances.some((event) => event.costBps === 1000)).toBe(true);
    expect(costlyResult.metrics.totalReturn).toBeLessThan(noCostResult.metrics.totalReturn);
  });

  test("builds a close-price lookup keyed by symbol and date", () => {
    const lookup = createCloseLookup(marketBars);
    const firstBar = marketBars[0];

    expect(lookup.getClose(firstBar.symbol, firstBar.date)).toBe(firstBar.close);
    expect(lookup.getClose(firstBar.symbol, "1900-01-01")).toBeNull();
    expect(lookup.getClose("missing", firstBar.date)).toBeNull();
  });

  test("allocates fixed rank weights to selected ETFs", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        portfolio: {
          topN: 3,
          weighting: "fixed",
          fixedWeights: [0.5, 0.3, 0.2]
        }
      }
    });

    expect(result.latestSignal.holdings.map((holding) => holding.weight)).toEqual([
      0.5,
      0.3,
      0.2
    ]);
  });

  test("applies max position and minimum cash constraints to selected ETF weights", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        portfolio: {
          topN: 3,
          weighting: "fixed",
          fixedWeights: [0.7, 0.2, 0.1]
        },
        risk: {
          ...defaultStrategy.risk,
          maxPositionWeight: 0.4,
          minCashWeight: 0.1
        }
      }
    });

    expect(result.latestSignal.holdings.every((holding) => holding.weight <= 0.4)).toBe(
      true
    );
    expect(result.latestSignal.holdings.find((holding) => holding.symbol === "511880")?.weight)
      .toBeUndefined();
    expect(
      result.latestSignal.holdings.reduce((total, holding) => total + holding.weight, 0)
    ).toBeCloseTo(0.9, 6);
  });

  test("allocates idle cash weight to a configured replacement ETF", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        portfolio: { ...defaultStrategy.portfolio, investedWeight: 0.65 },
        risk: {
          ...defaultStrategy.risk,
          minCashWeight: 0.1,
          cashReplacementSymbol: "511880"
        }
      }
    });

    const replacement = result.latestSignal.holdings.find(
      (holding) => holding.symbol === "511880"
    );

    expect(replacement?.name).toBe("银华日利ETF");
    expect(replacement?.weight).toBeCloseTo(0.25, 6);
    expect(
      result.latestSignal.holdings.reduce((total, holding) => total + holding.weight, 0)
    ).toBeCloseTo(0.9, 6);
  });

  test("leaves idle cash uninvested when no replacement ETF is configured", () => {
    const result = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultStrategy,
        risk: {
          ...defaultStrategy.risk,
          minCashWeight: 0.25,
          cashReplacementSymbol: undefined
        }
      }
    });

    expect(
      result.latestSignal.holdings.some((holding) => holding.symbol === "511880")
    ).toBe(false);
    expect(
      result.latestSignal.holdings.reduce((total, holding) => total + holding.weight, 0)
    ).toBeCloseTo(0.75, 6);
  });

  test("warns and retains the last marked price when a held ETF is missing a daily bar", () => {
    const baseline = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: defaultStrategy
    });
    const latestDate = marketBars.at(-1)!.date;
    const heldSymbol = baseline.latestSignal.holdings[0].symbol;

    const result = runBacktest({
      bars: marketBars.filter(
        (bar) => !(bar.symbol === heldSymbol && bar.date === latestDate)
      ),
      profiles: etfProfiles,
      config: defaultStrategy
    });

    expect(result.warnings.some((warning) => warning.includes("缺少行情"))).toBe(true);
  });

  test("combines multiple base strategies into a composite strategy", () => {
    const baseResult = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: defaultStrategy
    });
    const defensiveResult = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: defensiveStrategy
    });
    const compositeResult = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: defaultCompositeStrategy,
      strategyBook: [defaultStrategy, defensiveStrategy, growthStrategy, defaultCompositeStrategy]
    });

    expect(compositeResult.equityCurve.length).toBeGreaterThan(250);
    expect(compositeResult.latestSignal.date).toBe(marketBars.at(-1)!.date);
    expect(compositeResult.latestSignal.holdings.length).toBeGreaterThan(0);
    expect(
      compositeResult.rebalances.every(
        (event) => event.signalDate && event.tradeDate && event.signalDate < event.tradeDate
      )
    ).toBe(true);
    expect(compositeResult.benchmark?.name).toContain("沪深300ETF");
    expect(compositeResult.metrics.benchmarkTotalReturn).toBeTypeOf("number");
    expect(compositeResult.metrics.totalReturn).toBeGreaterThan(
      Math.min(baseResult.metrics.totalReturn, defensiveResult.metrics.totalReturn) - 0.1
    );
    expect(compositeResult.metrics.totalReturn).toBeLessThan(
      Math.max(baseResult.metrics.totalReturn, defensiveResult.metrics.totalReturn) + 0.1
    );
  });

  test("lets the composite strategy own its evaluation window", () => {
    const dates = [...new Set(marketBars.map((bar) => bar.date))].sort();
    const childEndDate = dates[Math.floor(dates.length * 0.75)];
    const rangedChild = {
      ...defaultStrategy,
      backtestEndDate: childEndDate
    };
    const fullComposite = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: defaultCompositeStrategy,
      strategyBook: [rangedChild, defensiveStrategy, growthStrategy, defaultCompositeStrategy]
    });
    const rangedComposite = runBacktest({
      bars: marketBars,
      profiles: etfProfiles,
      config: {
        ...defaultCompositeStrategy,
        backtestStartDate: dates[Math.floor(dates.length * 0.65)],
        backtestEndDate: childEndDate
      },
      strategyBook: [rangedChild, defensiveStrategy, growthStrategy, defaultCompositeStrategy]
    });

    expect(fullComposite.latestSignal.date).toBe(marketBars.at(-1)!.date);
    expect(rangedComposite.latestSignal.date <= childEndDate).toBe(true);
    expect(rangedComposite.equityCurve[0].date >= dates[Math.floor(dates.length * 0.65)]).toBe(
      true
    );
  });
});
