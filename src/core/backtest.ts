import { isLatestScheduled, nextRebalanceHint, shouldRebalance } from "./date";
import { defaultBenchmarkSymbol, universeEqualWeightBenchmark } from "./defaultStrategy";
import { evaluateUniverse } from "./factors";
import { isTradedBar } from "./marketQuality";
import { rotationRulesError, selectRotationRows } from "./rotation";
import { maxDrawdown, mean, rollingReturns, safeDivide, standardDeviation } from "./math";
import { groupBarsBySymbol } from "./sampleData";
import {
  isDynamicUniverse,
  sameSelectionMonth,
  selectDynamicUniverse
} from "./universeSelection";
import type {
  BaseStrategyConfig,
  BenchmarkResult,
  BacktestMetrics,
  BacktestResult,
  CompositeStrategyConfig,
  EquityPoint,
  EtfProfile,
  EvaluationRow,
  ExecutionConfig,
  Holding,
  MarketBar,
  RebalanceEvent,
  SimulatedOrder,
  StrategyConfig,
  UniverseMembershipSnapshot,
  UniverseSelectionRecord
} from "./types";

interface RunBacktestInput {
  bars: MarketBar[];
  profiles: EtfProfile[];
  config: StrategyConfig;
  strategyBook?: StrategyConfig[];
  universeSnapshots?: UniverseMembershipSnapshot[];
  nextTradingDate?: string;
  // Research input: confirmed secondary-market halts at the scheduled opening.
  openingHalts?: Readonly<Record<string, readonly string[]>>;
}

interface DailyPortfolioReturn {
  dailyReturn: number;
  warnings: string[];
}

interface MarkedPortfolioReturn extends DailyPortfolioReturn {
  holdings: Holding[];
}

interface ResolvedExecutionConfig {
  price: ExecutionConfig["price"];
  slippageBps: number;
  initialCapital: number;
  minimumCommission: number;
  rebalanceBand: number;
  maxParticipationRate: number;
  priceLimitThreshold: number;
}

interface MarketLookup {
  getBar: (symbol: string, date: string) => MarketBar | null;
  lastClose: (symbol: string, date: string) => number | undefined;
}

interface RebalanceExecution {
  orders: SimulatedOrder[];
  cashAfter: number;
  holdings: Holding[];
  turnover: number;
  tradedWeight: number;
  costRate: number;
  commissionAmount: number;
  fillRate: number;
  constraintCount: number;
  warnings: string[];
}

interface PendingRebalance {
  signalDate: string;
  tradeDate: string;
  holdings: Holding[];
  rankings: EvaluationRow[];
  universeSymbols?: string[];
}

interface BenchmarkBuildResult {
  benchmark: BenchmarkResult;
  warning?: string;
}

interface BacktestRange {
  dates: string[];
  startIndex: number;
  warnings: string[];
}

export interface CloseLookup {
  getClose: (symbol: string, date: string) => number | null;
}

function uniqueSortedDates(bars: MarketBar[]): string[] {
  return [...new Set(bars.map((bar) => bar.date))].sort();
}

export function createCloseLookup(bars: MarketBar[]): CloseLookup {
  const closesBySymbol = new Map<string, Map<string, number>>();

  for (const bar of bars) {
    const closesByDate = closesBySymbol.get(bar.symbol) ?? new Map<string, number>();
    closesByDate.set(bar.date, bar.close);
    closesBySymbol.set(bar.symbol, closesByDate);
  }

  const marks = createMarketLookup(bars);
  return {
    getClose(symbol: string, date: string): number | null {
      return closesBySymbol.get(symbol)?.get(date) ?? marks.lastClose(symbol, date) ?? null;
    }
  };
}

function createMarketLookup(bars: MarketBar[]): MarketLookup {
  const barsBySymbol = new Map<string, Map<string, MarketBar>>();

  for (const bar of bars) {
    const barsByDate = barsBySymbol.get(bar.symbol) ?? new Map<string, MarketBar>();
    if (isTradedBar(bar)) barsByDate.set(bar.date, bar);
    barsBySymbol.set(bar.symbol, barsByDate);
  }

  const sorted = new Map([...barsBySymbol].map(([symbol, byDate]) =>
    [symbol, [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))]));
  return {
    lastClose(symbol, date) {
      const rows = sorted.get(symbol) ?? [];
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (rows[mid].date <= date) lo = mid + 1;
        else hi = mid;
      }
      return rows[lo - 1]?.close;
    },
    getBar(symbol: string, date: string): MarketBar | null {
      return barsBySymbol.get(symbol)?.get(date) ?? null;
    }
  };
}

function defaultExecution(config: StrategyConfig): ResolvedExecutionConfig {
  return {
    price: config.execution?.price ?? "next_close",
    slippageBps: Math.max(0, config.execution?.slippageBps ?? 3),
    initialCapital: Math.max(1, config.execution?.initialCapital ?? 100_000),
    rebalanceBand: Math.min(1, Math.max(0, config.execution?.rebalanceBand ?? 0)),
    minimumCommission: Math.max(
      0,
      config.execution?.minimumCommission ?? (config.kind === "composite" ? 0 : 5)
    ),
    maxParticipationRate: Math.min(
      1,
      Math.max(0, config.execution?.maxParticipationRate ?? 0.1)
    ),
    priceLimitThreshold: Math.min(
      1,
      Math.max(0, config.execution?.priceLimitThreshold ?? 0.1)
    )
  };
}

function portfolioPeriodReturn(
  marketLookup: MarketLookup,
  startDate: string,
  startField: "open" | "close",
  endDate: string,
  endField: "open" | "close",
  holdings: Holding[],
  cashReturnAnnual: number,
  dayFraction = 1,
  openMarkBeforeHalt?: (symbol: string) => number | undefined
): MarkedPortfolioReturn {
  const cashPeriodReturn = (cashReturnAnnual / 252) * dayFraction;

  if (holdings.length === 0) {
    return { dailyReturn: cashPeriodReturn, warnings: [], holdings: [] };
  }

  const warnings: string[] = [];
  const investedWeight = holdings.reduce((total, holding) => total + holding.weight, 0);
  const cashWeight = Math.max(0, 1 - investedWeight);
  const marked = holdings.map((holding) => {
    const startBar = marketLookup.getBar(holding.symbol, startDate);
    const endBar = marketLookup.getBar(holding.symbol, endDate);
    const startPrice = (startField === "open" ? openMarkBeforeHalt?.(holding.symbol) : undefined)
      ?? startBar?.[startField] ?? marketLookup.lastClose(holding.symbol, startDate);
    const endPrice = (endField === "open" ? openMarkBeforeHalt?.(holding.symbol) : undefined)
      ?? endBar?.[endField] ?? marketLookup.lastClose(holding.symbol, endDate);
    if (!startBar || !endBar) {
      warnings.push(`${endDate} ${holding.symbol} 缺少行情或没有有效成交；沿用最后有效估值，恢复时补计涨跌。`);
    }
    if (!startPrice || !endPrice) return holding;
    return { ...holding, weight: holding.weight * (endPrice / startPrice) };
  });
  const portfolioGrowth = marked.reduce((total, holding) => total + holding.weight,
    cashWeight * (1 + cashPeriodReturn));

  return {
    dailyReturn: portfolioGrowth - 1,
    warnings,
    holdings: portfolioGrowth > 0
      ? marked.map(holding => ({ ...holding, weight: holding.weight / portfolioGrowth }))
      : []
  };
}

function dailyPortfolioReturn(
  closeLookup: CloseLookup,
  previousDate: string,
  currentDate: string,
  holdings: Holding[],
  cashReturnAnnual: number
): DailyPortfolioReturn {
  const cashDailyReturn = cashReturnAnnual / 252;
  const investedWeight = holdings.reduce((total, holding) => total + holding.weight, 0);
  const cashWeight = Math.max(0, 1 - investedWeight);
  const dailyReturn = holdings.reduce((total, holding) => {
    const previous = closeLookup.getClose(holding.symbol, previousDate);
    const current = closeLookup.getClose(holding.symbol, currentDate);
    if (!previous || !current) {
      return total + holding.weight * cashDailyReturn;
    }
    return total + holding.weight * (current / previous - 1);
  }, cashWeight * cashDailyReturn);

  return { dailyReturn, warnings: [] };
}

function isCompositeStrategy(config: StrategyConfig): config is CompositeStrategyConfig {
  return config.kind === "composite";
}

function isBaseStrategy(config: StrategyConfig): config is BaseStrategyConfig {
  return config.kind !== "composite";
}

export function holdingsFromRows(
  rows: EvaluationRow[],
  config: BaseStrategyConfig,
  profiles: EtfProfile[],
  previous: Holding[] = []
): Holding[] {
  const selected = config.rotationRules?.enabled
    ? selectRotationRows(rows, previous, config.rotationRules, config.portfolio.topN, config.risk.cashReplacementSymbol)
    : rows.slice(0, Math.max(0, config.portfolio.topN));
  const profileBySymbol = new Map(profiles.map((profile) => [profile.symbol, profile]));
  if (selected.length === 0) {
    return applyCashReplacement([], config, profileBySymbol);
  }

  let holdings: Holding[];

  if (config.portfolio.weighting === "fixed") {
    const configuredWeights = config.portfolio.fixedWeights ?? [];
    const rawWeights = selected.map((_, index) => Math.max(0, configuredWeights[index] ?? 0));
    const totalWeight = rawWeights.reduce((total, weight) => total + weight, 0);

    if (totalWeight > 0) {
      holdings = selected.map((row, index) => ({
        symbol: row.symbol,
        name: row.name,
        weight: rawWeights[index] / totalWeight
      }));
      return applyCashReplacement(applyRiskConstraints(holdings, config), config, profileBySymbol);
    }
  }

  if (config.portfolio.weighting === "score") {
    const scoreTotal = selected.reduce((total, row) => total + Math.max(0, row.score), 0);
    if (scoreTotal > 0) {
      holdings = selected.map((row) => ({
        symbol: row.symbol,
        name: row.name,
        weight: Math.max(0, row.score) / scoreTotal
      }));
      return applyCashReplacement(applyRiskConstraints(holdings, config), config, profileBySymbol);
    }
  }

  holdings = selected.map((row) => ({
    symbol: row.symbol,
    name: row.name,
    weight: 1 / selected.length
  }));
  return applyCashReplacement(applyRiskConstraints(holdings, config), config, profileBySymbol);
}

function applyCashReplacement(
  holdings: Holding[],
  config: BaseStrategyConfig,
  profileBySymbol: Map<string, EtfProfile>
): Holding[] {
  const replacementSymbol = config.risk.cashReplacementSymbol?.trim();
  if (!replacementSymbol) {
    return holdings;
  }

  const investedWeight = holdings.reduce((total, holding) => total + holding.weight, 0);
  const idleWeight = Math.max(0, 1 - Math.max(0, config.risk.minCashWeight ?? 0) - investedWeight);
  if (idleWeight <= 0.0001) {
    return holdings;
  }

  const existing = holdings.find((holding) => holding.symbol === replacementSymbol);
  if (existing) {
    return holdings.map((holding) =>
      holding.symbol === replacementSymbol
        ? { ...holding, weight: holding.weight + idleWeight }
        : holding
    );
  }

  return [
    ...holdings,
    {
      symbol: replacementSymbol,
      name: profileBySymbol.get(replacementSymbol)?.name ?? replacementSymbol,
      weight: idleWeight
    }
  ];
}

function applyRiskConstraints(
  holdings: Holding[],
  config: BaseStrategyConfig
): Holding[] {
  if (holdings.length === 0) {
    return holdings;
  }

  const minCashWeight = Math.min(1, Math.max(0, config.risk.minCashWeight ?? 0));
  const targetInvestedWeight = Math.min(1 - minCashWeight, Math.max(0, config.portfolio.investedWeight ?? 1));
  const maxPositionWeight = Math.min(
    targetInvestedWeight,
    Math.max(0, config.risk.maxPositionWeight ?? targetInvestedWeight)
  );

  if (targetInvestedWeight <= 0 || maxPositionWeight <= 0) {
    return [];
  }

  let next = normalizeHoldings(holdings).map((holding) => ({
    ...holding,
    weight: holding.weight * targetInvestedWeight
  }));

  for (let iteration = 0; iteration < next.length; iteration += 1) {
    next = next.map(holding => ({ ...holding, weight: Math.min(maxPositionWeight, holding.weight) }));
    const excess = targetInvestedWeight - next.reduce((total, holding) => total + holding.weight, 0);
    if (excess <= 1e-12) break;
    const receivers = next.filter((holding) => holding.weight < maxPositionWeight - 1e-12);
    const receiverTotal = receivers.reduce((total, holding) => total + holding.weight, 0);
    if (receivers.length === 0 || receiverTotal <= 0) {
      break;
    }

    next = next.map((holding) => {
      if (holding.weight >= maxPositionWeight - 1e-12) {
        return holding;
      }
      const addWeight = excess * (holding.weight / receiverTotal);
      return {
        ...holding,
        weight: Math.min(maxPositionWeight, holding.weight + addWeight)
      };
    });
  }

  return next.filter((holding) => holding.weight > 0.0001);
}

function normalizeHoldings(holdings: Holding[]): Holding[] {
  const totalWeight = holdings.reduce((total, holding) => total + Math.max(0, holding.weight), 0);
  if (totalWeight <= 0) {
    return holdings.map((holding) => ({ ...holding, weight: 1 / holdings.length }));
  }
  return holdings.map((holding) => ({
    ...holding,
    weight: Math.max(0, holding.weight) / totalWeight
  }));
}

function tradeBlockedByPriceLimit(
  marketLookup: MarketLookup,
  symbol: string,
  previousDate: string,
  tradeDate: string,
  direction: 1 | -1,
  execution: ResolvedExecutionConfig
): boolean {
  if (execution.priceLimitThreshold <= 0) {
    return false;
  }

  const previousBar = marketLookup.getBar(symbol, previousDate);
  const tradeBar = marketLookup.getBar(symbol, tradeDate);
  const tradePrice = execution.price === "next_open" ? tradeBar?.open : tradeBar?.close;
  if (!previousBar?.close || !tradePrice || !tradeBar) {
    return true;
  }

  const move = tradePrice / previousBar.close - 1;
  const threshold = execution.priceLimitThreshold - 1e-10;
  const reachesDirectionalLimit = direction > 0 ? move >= threshold : move <= -threshold;
  if (!reachesDirectionalLimit) {
    return false;
  }

  if (execution.price === "next_open") {
    return true;
  }

  return tradeBar.high === tradeBar.low;
}

function orderCapacityWeight(
  marketLookup: MarketLookup,
  symbol: string,
  previousDate: string,
  tradeDate: string,
  portfolioValue: number,
  execution: ResolvedExecutionConfig
): number {
  if (execution.maxParticipationRate <= 0) {
    return Number.POSITIVE_INFINITY;
  }

  const liquidityDate = execution.price === "next_open" ? previousDate : tradeDate;
  const liquidity = marketLookup.getBar(symbol, liquidityDate);
  if (liquidity?.estimatedAmount) return 0;
  const amount = liquidity?.amount;
  if (!Number.isFinite(amount) || amount! <= 0) {
    return 0;
  }

  return (amount! * execution.maxParticipationRate) / Math.max(1, portfolioValue);
}

function executeRebalance({
  previous,
  target,
  marketLookup,
  previousDate,
  tradeDate,
  portfolioValue,
  transactionCostBps,
  execution,
  maximumPositions,
  maximumInvestedWeight,
  risk,
  replacementSymbol,
  haltedAtOpen
}: {
  previous: Holding[];
  target: Holding[];
  marketLookup: MarketLookup;
  previousDate: string;
  tradeDate: string;
  portfolioValue: number;
  transactionCostBps: number;
  execution: ResolvedExecutionConfig;
  maximumPositions?: number;
  maximumInvestedWeight?: number;
  risk: BaseStrategyConfig["risk"];
  replacementSymbol?: string;
  haltedAtOpen?: ReadonlySet<string>;
}): RebalanceExecution {
  const epsilon = 1e-10;
  const previousMap = new Map(previous.map((holding) => [holding.symbol, holding]));
  const desired = new Map(target.map(holding => [holding.symbol, holding]));
  // Skip the whole adjustment, never a single leg that funds another order.
  const withinBand = execution.rebalanceBand > 0 && previousMap.size === desired.size &&
    previous.every(h => {
      const goal = desired.get(h.symbol);
      return goal && goal.weight > epsilon && h.weight > epsilon &&
        Math.abs(goal.weight - h.weight) < execution.rebalanceBand - epsilon &&
        (h.symbol === replacementSymbol || h.weight <= (risk.maxPositionWeight ?? 1) + epsilon);
    }) &&
    previous.reduce((sum,h) => sum + h.weight, 0) <= 1 - (risk.minCashWeight ?? 0) + epsilon &&
    previous.reduce((sum,h) => sum + (h.symbol === replacementSymbol ? 0 : h.weight), 0)
      <= (maximumInvestedWeight ?? 1) + epsilon;
  const targetMap = withinBand ? previousMap : desired;
  const nextMap = new Map(
    previous.map((holding) => [holding.symbol, { ...holding }])
  );
  const symbols = new Set([...previousMap.keys(), ...targetMap.keys()]);
  const requestedTradedWeight = [...symbols].reduce((total, symbol) => {
    const previousWeight = previousMap.get(symbol)?.weight ?? 0;
    const targetWeight = targetMap.get(symbol)?.weight ?? 0;
    return total + Math.abs(targetWeight - previousWeight);
  }, 0);
  let priceLimitBlocks = 0;
  let volumeLimits = 0;
  let cashLimits = 0;
  let missingQuotes = 0;
  let openingHaltBlocks = 0;
  let positionLimits = 0;
  let allocationLimits = 0;
  const orders: SimulatedOrder[] = [];
  const nav = Math.max(1e-10, portfolioValue);
  const feeRate = Math.max(0, transactionCostBps) / 10_000;
  const slippageRate = execution.slippageBps / 10_000;
  const fees = (notional: number) => notional > epsilon
    ? Math.max(notional * feeRate, execution.minimumCommission) : 0;
  const cost = (notional: number) => fees(notional) + notional * slippageRate;
  const isHalted = (symbol: string) => execution.price === "next_open" && haltedAtOpen?.has(symbol);
  const record = (symbol: string, side: SimulatedOrder["side"], requested: number,
    filled: number, reason?: string) => {
    const bar = marketLookup.getBar(symbol, tradeDate);
    const notional = filled * nav;
    orders.push({ symbol, side, requestedNotional: requested * nav, filledNotional: notional,
      referencePrice: isHalted(symbol) ? undefined : bar?.[execution.price === "next_open" ? "open" : "close"],
      commission: fees(notional), slippage: notional * slippageRate, reason });
  };
  const canTrade = (symbol: string) => !isHalted(symbol) && isTradedBar(marketLookup.getBar(symbol, tradeDate));
  let sellCosts = 0;

  for (const symbol of symbols) {
    const current = nextMap.get(symbol);
    const previousWeight = current?.weight ?? 0;
    const targetWeight = targetMap.get(symbol)?.weight ?? 0;
    if (targetWeight >= previousWeight - epsilon) {
      continue;
    }

    const requested = previousWeight - targetWeight;
    if (!canTrade(symbol)) {
      const halted = isHalted(symbol);
      if (halted) openingHaltBlocks += 1;
      else missingQuotes += 1;
      record(symbol, "sell", requested, 0, halted ? "计划开盘时停牌" : "缺少当日有效成交行情");
      continue;
    }
    if (
      tradeBlockedByPriceLimit(
        marketLookup,
        symbol,
        previousDate,
        tradeDate,
        -1,
        execution
      )
    ) {
      priceLimitBlocks += 1;
      record(symbol, "sell", requested, 0, "价格限制");
      continue;
    }

    const capacity = orderCapacityWeight(
      marketLookup,
      symbol,
      previousDate,
      tradeDate,
      portfolioValue,
      execution
    );
    const filled = Math.min(requested, capacity);
    if (filled < requested - epsilon) {
      volumeLimits += 1;
    }
    if (filled * nav <= cost(filled * nav)) {
      record(symbol, "sell", requested, 0, "可模拟卖出金额不足以覆盖成本");
      continue;
    }
    record(symbol, "sell", requested, filled, filled < requested - epsilon ? "参与率上限" : undefined);
    sellCosts += cost(filled * nav);
    if (filled <= epsilon) {
      continue;
    }
    if (current) {
      nextMap.set(symbol, { ...current, weight: previousWeight - filled });
    }
  }

  let availableCash = Math.max(
    0,
    1 - sellCosts / nav - [...nextMap.values()].reduce((total, holding) => total + holding.weight, 0)
  );

  // Reserve an upper bound on buy costs before testing the after-cost risk budget.
  const projectedBuyCosts = [...symbols].reduce((sum, symbol) => {
    const buy = (targetMap.get(symbol)?.weight ?? 0) - (previousMap.get(symbol)?.weight ?? 0);
    return sum + (buy > epsilon && canTrade(symbol) ? cost(buy * nav) : 0);
  }, 0);
  const conservativeEquity = Math.max(0, 1 - (sellCosts + projectedBuyCosts) / nav);

  const priority = [...targetMap.keys()].sort((a,b) => Number(a === replacementSymbol) - Number(b === replacementSymbol));
  for (const symbol of priority) {
    const previousWeight = previousMap.get(symbol)?.weight ?? 0;
    const targetHolding = targetMap.get(symbol);
    const targetWeight = targetHolding?.weight ?? 0;
    if (!targetHolding || targetWeight <= previousWeight + epsilon) {
      continue;
    }

    const requested = targetWeight - previousWeight;
    if (!canTrade(symbol)) {
      const halted = isHalted(symbol);
      if (halted) openingHaltBlocks += 1;
      else missingQuotes += 1;
      record(symbol, "buy", requested, 0, halted ? "计划开盘时停牌" : "缺少当日有效成交行情");
      continue;
    }
    const actualPositionCount = [...nextMap.values()].filter(holding =>
      holding.symbol !== replacementSymbol && holding.weight > epsilon).length;
    if (maximumPositions !== undefined && symbol !== replacementSymbol &&
      (nextMap.get(symbol)?.weight ?? 0) <= epsilon && actualPositionCount >= maximumPositions) {
      positionLimits += 1;
      record(symbol, "buy", requested, 0, "持仓数量上限");
      continue;
    }
    if (
      tradeBlockedByPriceLimit(
        marketLookup,
        symbol,
        previousDate,
        tradeDate,
        1,
        execution
      )
    ) {
      priceLimitBlocks += 1;
      record(symbol, "buy", requested, 0, "价格限制");
      continue;
    }

    const capacity = orderCapacityWeight(
      marketLookup,
      symbol,
      previousDate,
      tradeDate,
      portfolioValue,
      execution
    );
    const liquidityFilled = Math.min(requested, capacity);
    if (liquidityFilled < requested - epsilon) {
      volumeLimits += 1;
    }
    const currentInvestedWeight = [...nextMap.values()].reduce((sum, holding) =>
      sum + (holding.symbol === replacementSymbol ? 0 : holding.weight), 0);
    const allocationCapacity = symbol === replacementSymbol ? Number.POSITIVE_INFINITY
      : Math.max(0, (maximumInvestedWeight ?? 1) * conservativeEquity - currentInvestedWeight);
    const positionCap = symbol === replacementSymbol || risk.maxPositionWeight == null
      ? Infinity : Math.max(0, risk.maxPositionWeight * conservativeEquity - previousWeight);
    const allocationFilled = Math.min(liquidityFilled, allocationCapacity, positionCap);
    if (allocationFilled < liquidityFilled - epsilon) allocationLimits += 1;
    const budget = Math.max(0, availableCash - Math.max(0, risk.minCashWeight ?? 0)) * nav;
    const cashCap = Math.max(0, Math.min(
      budget / (1 + feeRate + slippageRate),
      (budget - execution.minimumCommission) / (1 + slippageRate)
    )) / nav;
    const filled = Math.min(allocationFilled, cashCap);
    record(symbol, "buy", requested, filled, filled < requested - epsilon
      ? filled < allocationFilled - epsilon ? "可用现金含费用不足" : "参与率或配置上限"
      : undefined);
    if (filled < allocationFilled - epsilon) {
      cashLimits += 1;
    }
    if (filled <= epsilon) {
      continue;
    }

    const current = nextMap.get(symbol) ?? { ...targetHolding, weight: 0 };
    nextMap.set(symbol, { ...current, weight: current.weight + filled });
    availableCash = Math.max(0, availableCash - filled - cost(filled * nav) / nav);
  }

  const holdings = [...nextMap.values()]
    .filter((holding) => holding.weight > epsilon)
    .sort((left, right) => right.weight - left.weight);
  const tradedWeight = [...symbols].reduce((total, symbol) => {
    const previousWeight = previousMap.get(symbol)?.weight ?? 0;
    const nextWeight = holdings.find((holding) => holding.symbol === symbol)?.weight ?? 0;
    return total + Math.abs(nextWeight - previousWeight);
  }, 0);
  const commissionAmount = orders.reduce((total, order) => total + order.commission, 0);
  const slippageAmount = orders.reduce((total, order) => total + order.slippage, 0);
  const costRate = (commissionAmount + slippageAmount) / nav;
  const postCostRatio = Math.max(1e-10, 1 - costRate);
  const warnings: string[] = [];
  if (availableCash / postCostRatio + epsilon < (risk.minCashWeight ?? 0) ||
      holdings.some(h => h.symbol !== replacementSymbol && h.weight / postCostRatio > (risk.maxPositionWeight ?? 1) + epsilon))
    warnings.push(`${tradeDate} 成交后现金或单票仓位越界，受费用或成交限制。`);
  if (openingHaltBlocks > 0) {
    warnings.push(`${tradeDate} 有 ${openingHaltBlocks} 笔交易因计划开盘时停牌，未成交。`);
  }
  if (missingQuotes > 0) {
    warnings.push(`${tradeDate} 有 ${missingQuotes} 笔交易缺少有效成交行情，未成交。`);
  }
  if (positionLimits > 0) {
    warnings.push(`${tradeDate} 有 ${positionLimits} 笔买入因实际持仓数量已达上限，未成交。`);
  }
  if (allocationLimits > 0) {
    warnings.push(`${tradeDate} 有 ${allocationLimits} 笔买入受策略持仓比例上限限制，仅部分成交或未成交。`);
  }

  if (priceLimitBlocks > 0) {
    warnings.push(`${tradeDate} 有 ${priceLimitBlocks} 笔交易触发涨跌停约束，未成交。`);
  }
  if (volumeLimits > 0) {
    warnings.push(`${tradeDate} 有 ${volumeLimits} 笔交易受成交额参与率限制，仅部分成交。`);
  }
  if (cashLimits > 0) {
    warnings.push(`${tradeDate} 有 ${cashLimits} 笔买入因可用现金不足，仅部分成交。`);
  }

  return {
    holdings: holdings.map(holding => ({ ...holding, weight: holding.weight / postCostRatio })),
    orders,
    cashAfter: availableCash * nav,
    turnover: tradedWeight / 2,
    tradedWeight,
    costRate,
    commissionAmount,
    fillRate:
      requestedTradedWeight <= epsilon
        ? 1
        : Math.min(1, tradedWeight / requestedTradedWeight),
    constraintCount: priceLimitBlocks + volumeLimits + cashLimits + missingQuotes + positionLimits + allocationLimits + openingHaltBlocks,
    warnings
  };
}

function drawdownAt(equity: number, peak: number): number {
  return peak === 0 ? 0 : Math.max(0, (peak - equity) / peak);
}

export function calculateMetrics(
  curve: EquityPoint[],
  rebalances: RebalanceEvent[],
  benchmarkCurve?: EquityPoint[]
): BacktestMetrics {
  if (curve.length === 0) {
    return {
      totalReturn: 0,
      annualizedReturn: 0,
      annualizedVolatility: 0,
      maxDrawdown: 0,
      sharpe: 0,
      calmar: 0,
      winRate: 0,
      rebalanceCount: 0,
      averageTurnover: 0
    };
  }

  const finalEquity = curve.at(-1)!.equity;
  const totalReturn = finalEquity - 1;
  const years = Math.max(1 / 252, (curve.length - 1) / 252);
  const annualizedReturn = finalEquity > 0 ? finalEquity ** (1 / years) - 1 : -1;
  const returns = curve.map((point) => point.dailyReturn).slice(1);
  const annualizedVolatility = standardDeviation(returns) * Math.sqrt(252);
  const maxCurveDrawdown = maxDrawdown(curve.map((point) => point.equity));
  const positiveDays = returns.filter((value) => value > 0).length;
  const activeDays = returns.filter((value) => value !== 0).length;
  const averageTurnover = mean(rebalances.map((event) => event.turnover));
  const benchmarkFinalEquity = benchmarkCurve?.at(-1)?.equity;
  const benchmarkTotalReturn =
    benchmarkFinalEquity === undefined ? undefined : benchmarkFinalEquity - 1;
  const excessReturns =
    benchmarkCurve && benchmarkCurve.length > 1
      ? curve
          .slice(1)
          .map((point, index) => point.dailyReturn - (benchmarkCurve[index + 1]?.dailyReturn ?? 0))
      : [];
  const benchmarkAnnualizedReturn =
    benchmarkFinalEquity === undefined
      ? undefined
      : benchmarkFinalEquity > 0
        ? benchmarkFinalEquity ** (1 / years) - 1
        : -1;
  const excessAnnualizedReturn =
    benchmarkAnnualizedReturn === undefined
      ? undefined
      : annualizedReturn - benchmarkAnnualizedReturn;
  const informationRatio =
    excessReturns.length === 0
      ? undefined
      : safeDivide(mean(excessReturns) * 252, standardDeviation(excessReturns) * Math.sqrt(252));

  return {
    totalReturn,
    annualizedReturn,
    annualizedVolatility,
    maxDrawdown: maxCurveDrawdown,
    sharpe: safeDivide(mean(returns) * 252, annualizedVolatility),
    calmar: safeDivide(annualizedReturn, maxCurveDrawdown),
    winRate: activeDays === 0 ? 0 : positiveDays / activeDays,
    rebalanceCount: rebalances.length,
    averageTurnover,
    benchmarkTotalReturn,
    excessAnnualizedReturn,
    informationRatio
  };
}

function buildBenchmark(
  barsBySymbol: Map<string, MarketBar[]>,
  closeLookup: CloseLookup,
  profiles: EtfProfile[],
  universe: string[],
  dates: string[],
  startIndex: number,
  cashReturnAnnual: number,
  benchmarkSymbol?: string
): BenchmarkBuildResult {
  const profileBySymbol = new Map(profiles.map((profile) => [profile.symbol, profile]));
  const requestedSymbol = benchmarkSymbol ?? defaultBenchmarkSymbol;
  const useUniverse = requestedSymbol === universeEqualWeightBenchmark;
  const hasRequestedSymbol = barsBySymbol.has(requestedSymbol);
  const symbols =
    !useUniverse && hasRequestedSymbol
      ? [requestedSymbol]
      : universe.filter((symbol) => barsBySymbol.has(symbol));
  const name =
    !useUniverse && hasRequestedSymbol
      ? `${profileBySymbol.get(requestedSymbol)?.name ?? requestedSymbol}（${requestedSymbol}）`
      : "ETF池等权基准";
  const warning =
    !useUniverse && !hasRequestedSymbol
      ? `基准 ${requestedSymbol} 缺少行情，已回退到 ETF 池等权基准。`
      : undefined;
  const holdings: Holding[] = symbols.map((symbol) => ({
    symbol,
    name: profileBySymbol.get(symbol)?.name ?? symbol,
    weight: symbols.length === 0 ? 0 : 1 / symbols.length
  }));
  const curve: EquityPoint[] = [];
  let equity = 1;
  let peak = 1;

  for (let index = startIndex; index < dates.length; index += 1) {
    const date = dates[index];
    const dailyReturn =
      index === startIndex
        ? 0
        : dailyPortfolioReturn(
            closeLookup,
            dates[index - 1],
            date,
            holdings,
            cashReturnAnnual
          ).dailyReturn;
    equity *= 1 + dailyReturn;
    peak = Math.max(peak, equity);
    curve.push({
      date,
      equity,
      dailyReturn,
      drawdown: drawdownAt(equity, peak)
    });
  }

  return {
    benchmark: {
      name,
      equityCurve: curve,
      metrics: calculateMetrics(curve, [])
    },
    warning
  };
}

function buildDynamicUniverseBenchmark(
  closeLookup: CloseLookup,
  profiles: EtfProfile[],
  dates: string[],
  startIndex: number,
  cashReturnAnnual: number,
  history: UniverseSelectionRecord[]
): BenchmarkResult {
  const profileBySymbol = new Map(profiles.map((profile) => [profile.symbol, profile]));
  const records = [...history].sort((left, right) => left.date.localeCompare(right.date));
  let recordIndex = 0;
  let holdings: Holding[] = [];
  let equity = 1;
  let peak = 1;
  const curve: EquityPoint[] = [];

  for (let index = startIndex; index < dates.length; index += 1) {
    const date = dates[index];
    const previousDate = index > startIndex ? dates[index - 1] : date;

    while (recordIndex < records.length && records[recordIndex].date <= previousDate) {
      const symbols = records[recordIndex].selected.map((member) => member.symbol);
      holdings = symbols.map((symbol) => ({
        symbol,
        name: profileBySymbol.get(symbol)?.name ?? symbol,
        weight: symbols.length === 0 ? 0 : 1 / symbols.length
      }));
      recordIndex += 1;
    }

    const dailyReturn =
      index === startIndex
        ? 0
        : dailyPortfolioReturn(
            closeLookup,
            dates[index - 1],
            date,
            holdings,
            cashReturnAnnual
          ).dailyReturn;
    equity *= 1 + dailyReturn;
    peak = Math.max(peak, equity);
    curve.push({
      date,
      equity,
      dailyReturn,
      drawdown: drawdownAt(equity, peak)
    });
  }

  return {
    name: "动态 ETF 池等权基准",
    equityCurve: curve,
    metrics: calculateMetrics(curve, [])
  };
}

function attachBenchmark(curve: EquityPoint[], benchmark: BenchmarkResult): EquityPoint[] {
  const benchmarkByDate = new Map(benchmark.equityCurve.map((point) => [point.date, point]));
  return curve.map((point) => {
    const benchmarkPoint = benchmarkByDate.get(point.date);
    return {
      ...point,
      benchmarkEquity: benchmarkPoint?.equity,
      excessReturn: benchmarkPoint ? point.equity - benchmarkPoint.equity : undefined
    };
  });
}

export function warmupLength(config: BaseStrategyConfig): number {
  if (config.portfolio.weighting === "symbol") return 0;
  const factorWindows = config.factors.filter(f => f.enabled && f.weight > 0)
    .map((factor) => factor.params?.window)
    .filter((value): value is number => typeof value === "number");
  const filterWindows = config.filters
    .map((filter) => filter.params?.window)
    .filter((value): value is number => typeof value === "number");

  const pool = config.universeSelection;
  const poolWindow = pool?.mode === "dynamic" ? Math.max(pool.minimumHistoryDays, pool.liquidityLookbackDays, pool.coverageLookbackDays) : 0;
  return Math.max(30, poolWindow, ...(config.rotationRules?.enabled ? [config.rotationRules.window] : factorWindows), ...filterWindows) + 2;
}

function resolveBacktestRange(allDates: string[], config: BaseStrategyConfig): BacktestRange {
  const warnings: string[] = [];

  if (
    config.backtestStartDate &&
    config.backtestEndDate &&
    config.backtestStartDate > config.backtestEndDate
  ) {
    return {
      dates: [],
      startIndex: 0,
      warnings: ["回测开始日期不能晚于结束日期。"]
    };
  }

  const dates = config.backtestEndDate
    ? allDates.filter((date) => date <= config.backtestEndDate!)
    : allDates;

  if (dates.length === 0) {
    return {
      dates,
      startIndex: 0,
      warnings: ["回测区间没有可用行情，请调整结束日期。"]
    };
  }

  const warmupIndex = warmupLength(config);
  if (warmupIndex >= dates.length) return { dates: [], startIndex: 0, warnings: ["历史不足，无法完成因子预热。"] };
  let startIndex = warmupIndex;

  if (config.backtestStartDate) {
    const requestedStartIndex = dates.findIndex((date) => date >= config.backtestStartDate!);
    if (requestedStartIndex < 0) {
      return {
        dates: [],
        startIndex: 0,
        warnings: ["回测区间没有可用行情，请调整开始日期。"]
      };
    }

    startIndex = Math.max(warmupIndex, requestedStartIndex);
    if (requestedStartIndex < warmupIndex) {
      warnings.push(`因子需要预热，实际回测从 ${dates[startIndex]} 开始。`);
    }
  }

  return { dates, startIndex, warnings };
}

function warningsFrom(...collections: string[][]): string[] {
  return [...new Set(collections.flat())];
}

function emptyBacktestResult(warnings: string[]): BacktestResult {
  return {
    equityCurve: [],
    rebalances: [],
    metrics: calculateMetrics([], []),
    latestSignal: {
      date: "",
      holdings: [],
      rankings: [],
      nextRebalanceHint: "请先调整回测区间"
    },
    universeHistory: [],
    warnings
  };
}

function runBaseBacktest(input: RunBacktestInput & { config: BaseStrategyConfig }): BacktestResult {
  const bySymbol = input.config.portfolio.weighting === "symbol";
  const symbols = [...new Set(input.config.universe)];
  const fixedWeights = input.config.portfolio.symbolWeights ?? {};
  if (bySymbol && (input.config.universeSelection?.mode === "dynamic" || symbols.length === 0 ||
      symbols.some(symbol => !Number.isFinite(fixedWeights[symbol]) || fixedWeights[symbol] <= 0) ||
      Math.abs(symbols.reduce((sum, symbol) => sum + (fixedWeights[symbol] ?? 0), 0) - 1) > 1e-7)) {
    return emptyBacktestResult(["按标的固定配比需要固定池、每只 ETF 的正权重，以及合计 100%。"]);
  }
  if (!bySymbol && input.config.rotationRules?.enabled) {
    const error = rotationRulesError(input.config.rotationRules);
    if (error) return emptyBacktestResult([`策略规则无效：${error}`]);
  }
  const barsBySymbol = groupBarsBySymbol(input.bars.filter(isTradedBar));
  const closeLookup = createCloseLookup(input.bars.filter(isTradedBar));
  const marketLookup = createMarketLookup(input.bars);
  const unavailableSymbols = bySymbol ? symbols.filter(symbol => !barsBySymbol.has(symbol)) : [];
  if (unavailableSymbols.length) return emptyBacktestResult([
    `按标的固定配比缺少有效历史行情：${unavailableSymbols.join("、")}。不会重分配缺失标的的仓位。`
  ]);
  const profileBySymbol = new Map(input.profiles.map(profile => [profile.symbol, profile]));
  const staticHoldings = () => applyCashReplacement(applyRiskConstraints(symbols.map(symbol => ({
    symbol, name: profileBySymbol.get(symbol)?.name ?? symbol, weight: fixedWeights[symbol]
  })), input.config), input.config, profileBySymbol);
  const maximumPositions = bySymbol ? symbols.length : Math.max(0, Math.floor(input.config.portfolio.topN));
  const range = resolveBacktestRange(uniqueSortedDates(input.bars), input.config);
  const { dates } = range;
  let startIndex = range.startIndex;
  const dynamic = input.config.universeSelection?.mode === "dynamic";
  const priceWindow = warmupLength({ ...input.config, universeSelection: undefined });
  const rotationDates = (index: number) => input.config.rotationRules?.enabled
    ? dates.slice(Math.max(0, index - input.config.rotationRules.window), index + 1) : undefined;
  const firstPool = input.universeSnapshots?.[0]?.date;
  if (dynamic && firstPool && dates.length && firstPool > dates[startIndex]) {
    startIndex = dates.findIndex(d => d >= firstPool);
    if (startIndex < 0) return emptyBacktestResult(["当前区间没有成员快照。"]);
    // No portfolio existed before the first snapshot. Warm up price factors after any prior break.
    for (const b of input.bars) if (b.unsafeTransition && b.date <= firstPool)
      startIndex = Math.max(startIndex, dates.indexOf(b.date) + priceWindow + 1);
    range.warnings.push("动态池从已有成员快照及连续价格窗口重新起算；名单可知时点未经核验，仅供研究。");
  }

  if (dates.length === 0 || startIndex >= dates.length) {
    return emptyBacktestResult(range.warnings);
  }
  const dependencies = new Set([...symbols, input.config.benchmarkSymbol ?? defaultBenchmarkSymbol, input.config.risk.cashReplacementSymbol]);
  const invalid = input.bars.find(b => b.unsafeTransition && b.date <= dates.at(-1)! &&
    b.date >= dates[Math.max(0, startIndex - priceWindow)] &&
    (dependencies.has(b.symbol) || input.config.universeSelection?.mode === "dynamic"));
  if (invalid) return emptyBacktestResult([`${invalid.symbol} ${invalid.date} 价格断点未核实，本区间已隔离。`]);
  const absentInRange = bySymbol ? symbols.filter(symbol => !(barsBySymbol.get(symbol) ?? []).some(
    bar => bar.date >= dates[startIndex] && bar.date <= dates.at(-1)!
  )) : [];
  if (absentInRange.length) return emptyBacktestResult([
    `回测区间缺少固定配比标的有效行情：${absentInRange.join("、")}。`
  ]);

  const execution = defaultExecution(input.config);
  const maximumInvestedWeight = Math.min(
    1 - Math.min(1, Math.max(0, input.config.risk.minCashWeight ?? 0)),
    Math.max(0, input.config.portfolio.investedWeight ?? 1)
  );
  const dynamicUniverse = isDynamicUniverse(input.config.universeSelection);
  const requestedBenchmark = input.config.benchmarkSymbol ?? defaultBenchmarkSymbol;
  const useDynamicBenchmark =
    dynamicUniverse &&
    (requestedBenchmark === universeEqualWeightBenchmark || !barsBySymbol.has(requestedBenchmark));
  const staticBenchmarkBuild = useDynamicBenchmark
    ? null
    : buildBenchmark(
        barsBySymbol,
        closeLookup,
        input.profiles,
        input.config.universe,
        dates,
        startIndex,
        input.config.risk.cashReturnAnnual,
        input.config.benchmarkSymbol
      );
  const curve: EquityPoint[] = [];
  const rebalances: RebalanceEvent[] = [];
  const warnings: string[] = [...range.warnings];
  if (staticBenchmarkBuild?.warning) {
    warnings.push(staticBenchmarkBuild.warning);
  }
  if (useDynamicBenchmark && requestedBenchmark !== universeEqualWeightBenchmark) {
    warnings.push(`基准 ${requestedBenchmark} 缺少行情，已回退到动态 ETF 池等权基准。`);
  }
  let pendingRebalance: PendingRebalance | null = null;
  let holdings: Holding[] = [];
  let activeUniverse: UniverseSelectionRecord | undefined;
  let warnedMembershipFallback = false;
  const universeHistory: UniverseSelectionRecord[] = [];
  let equity = 1;
  let peak = 1;

  function universeAt(date: string): {
    symbols: string[];
    record?: UniverseSelectionRecord;
  } {
    if (!dynamicUniverse || !input.config.universeSelection) {
      return { symbols: input.config.universe };
    }
    if (activeUniverse && sameSelectionMonth(activeUniverse.date, date)) {
      return {
        symbols: activeUniverse.selected.map((member) => member.symbol),
        record: activeUniverse
      };
    }

    activeUniverse = selectDynamicUniverse({
      date,
      dates,
      barsBySymbol,
      profiles: input.profiles,
      config: input.config.universeSelection,
      previous: activeUniverse,
      membershipSnapshots: input.universeSnapshots
    });
    universeHistory.push(activeUniverse);

    if (activeUniverse.usedHistoricalMembershipFallback && !warnedMembershipFallback) {
      warnings.push(
        "动态母池缺少对应日期的历史成员快照，早期区间按数据文件中的可用标的重建，可能存在幸存者偏差。"
      );
      warnedMembershipFallback = true;
    }
    if (activeUniverse.selected.length === 0) {
      warnings.push(`${date} 动态 ETF 池没有符合条件的标的，本期保持现金。`);
    }

    return {
      symbols: activeUniverse.selected.map((member) => member.symbol),
      record: activeUniverse
    };
  }

  for (let index = startIndex; index < dates.length; index += 1) {
    const date = dates[index];
    const dayStartingEquity = equity;

    if (index > startIndex) {
      const previousDate = dates[index - 1];
      const pendingTrade = pendingRebalance as PendingRebalance | null;
      const tradesToday = pendingTrade?.tradeDate === date;

      if (tradesToday && pendingTrade && execution.price === "next_open") {
        const haltedAtOpen = new Set(input.openingHalts?.[date]);
        const openMarkBeforeHalt = (symbol: string) => haltedAtOpen.has(symbol)
          ? marketLookup.lastClose(symbol, previousDate) : undefined;
        const overnight = portfolioPeriodReturn(
          marketLookup,
          previousDate,
          "close",
          date,
          "open",
          holdings,
          input.config.risk.cashReturnAnnual,
          0.5,
          openMarkBeforeHalt
        );
        warnings.push(...overnight.warnings);
        equity *= 1 + overnight.dailyReturn;
        holdings = overnight.holdings;

        const trade = executeRebalance({
          previous: holdings,
          target: pendingTrade.holdings,
          marketLookup,
          previousDate,
          tradeDate: date,
          portfolioValue: execution.initialCapital * equity,
          transactionCostBps: input.config.transactionCostBps,
          execution,
          maximumPositions,
          maximumInvestedWeight,
          risk: input.config.risk,
          replacementSymbol: input.config.risk.cashReplacementSymbol,
          haltedAtOpen
        });
        warnings.push(...trade.warnings);
        equity *= 1 - trade.costRate;
        holdings = trade.holdings;
        rebalances.push({
          date,
          signalDate: pendingTrade.signalDate,
          tradeDate: pendingTrade.tradeDate,
          holdings,
          rankings: pendingTrade.rankings,
          turnover: trade.turnover,
          tradedWeight: trade.tradedWeight,
          costBps: input.config.transactionCostBps,
          slippageBps: execution.slippageBps,
          costRate: trade.costRate,
          commissionAmount: trade.commissionAmount,
          orders: trade.orders, cashAfter: trade.cashAfter,
          fillRate: trade.fillRate,
          constraintCount: trade.constraintCount,
          universeSymbols: pendingTrade.universeSymbols
        });
        pendingRebalance = null;

        const intraday = portfolioPeriodReturn(
          marketLookup,
          date,
          "open",
          date,
          "close",
          holdings,
          input.config.risk.cashReturnAnnual,
          0.5,
          openMarkBeforeHalt
        );
        warnings.push(...intraday.warnings);
        equity *= 1 + intraday.dailyReturn;
        holdings = intraday.holdings;
      } else {
        const dailyResult = portfolioPeriodReturn(
          marketLookup,
          previousDate,
          "close",
          date,
          "close",
          holdings,
          input.config.risk.cashReturnAnnual
        );
        warnings.push(...dailyResult.warnings);
        equity *= 1 + dailyResult.dailyReturn;
        holdings = dailyResult.holdings;

        if (tradesToday && pendingTrade) {
          const trade = executeRebalance({
            previous: holdings,
            target: pendingTrade.holdings,
            marketLookup,
            previousDate,
            tradeDate: date,
            portfolioValue: execution.initialCapital * equity,
            transactionCostBps: input.config.transactionCostBps,
            execution,
            maximumPositions,
            maximumInvestedWeight,
            risk: input.config.risk,
            replacementSymbol: input.config.risk.cashReplacementSymbol
          });
          warnings.push(...trade.warnings);
          equity *= 1 - trade.costRate;
          holdings = trade.holdings;
          rebalances.push({
            date,
            signalDate: pendingTrade.signalDate,
            tradeDate: pendingTrade.tradeDate,
            holdings,
            rankings: pendingTrade.rankings,
            turnover: trade.turnover,
            tradedWeight: trade.tradedWeight,
            costBps: input.config.transactionCostBps,
            slippageBps: execution.slippageBps,
            costRate: trade.costRate,
            commissionAmount: trade.commissionAmount,
            orders: trade.orders, cashAfter: trade.cashAfter,
            fillRate: trade.fillRate,
            constraintCount: trade.constraintCount,
            universeSymbols: pendingTrade.universeSymbols
          });
          pendingRebalance = null;
        }
      }
    }

    peak = Math.max(peak, equity);
    curve.push({
      date,
      equity,
      dailyReturn: dayStartingEquity === 0 ? 0 : equity / dayStartingEquity - 1,
      drawdown: drawdownAt(equity, peak)
    });

    if (shouldRebalance(dates, index, input.config.rebalance,
      index !== startIndex, startIndex)) {
      const selectedUniverse = universeAt(date);
      if (holdings.some(holding => !marketLookup.getBar(holding.symbol, date))) {
        warnings.push(`${date} 持仓缺少有效行情；跳过本次模拟调仓，不自动清仓。`);
        continue;
      }
      const missingStatic = bySymbol ? symbols.filter(symbol => !marketLookup.getBar(symbol, date)) : [];
      if (missingStatic.length) {
        warnings.push(`${date} 固定配比缺少有效行情（${missingStatic.join("、")}）；跳过整组调仓。`);
        continue;
      }
      const evaluation = bySymbol ? { rows: [], warnings: [], incomplete: false } : evaluateUniverse({
        barsBySymbol,
        profiles: input.profiles,
        rotationDates: rotationDates(index),
        config: { ...input.config, universe: selectedUniverse.symbols },
        date
      });
      warnings.push(...evaluation.warnings);

      if (evaluation.incomplete && (input.config.rotationRules?.enabled || !evaluation.rows.length)) {
        warnings.push(`${date} 排名数据不完整，不将缺数解释为清仓。`);
        continue;
      }
      const nextHoldings = bySymbol ? staticHoldings() : holdingsFromRows(evaluation.rows, input.config, input.profiles, holdings);
      const tradeDate = dates[index + 1];
      if (tradeDate) {
        pendingRebalance = {
          signalDate: date,
          tradeDate,
          holdings: nextHoldings,
          rankings: evaluation.rows,
          universeSymbols: selectedUniverse.symbols
        };
      } else {
        warnings.push(`${date} 已是最后一个交易日，信号仅用于跟踪，不纳入回测成交。`);
      }
    }
  }

  const latestDate = dates.at(-1) ?? "";
  const latestUniverse = universeAt(latestDate);
  const latestEvaluation = bySymbol ? { rows: [], warnings: [], incomplete: false } : evaluateUniverse({
    barsBySymbol,
    profiles: input.profiles,
    rotationDates: rotationDates(dates.length - 1),
    config: { ...input.config, universe: latestUniverse.symbols },
    date: latestDate
  });
  warnings.push(...latestEvaluation.warnings);

  const stale = holdings.filter(h => !marketLookup.getBar(h.symbol, latestDate));
  if (stale.length) warnings.push("持仓末日缺价，净值不可验证：" + stale.map(h => h.symbol).join("、"));
  const latestIsRebalance = isLatestScheduled(dates, input.config.rebalance, startIndex, input.nextTradingDate);
  const latestHoldings = bySymbol ? staticHoldings() : input.config.rotationRules?.enabled
    ? latestIsRebalance && !latestEvaluation.incomplete && !stale.length
      ? holdingsFromRows(latestEvaluation.rows, input.config, input.profiles, holdings)
      : holdings
    : latestEvaluation.rows.length > 0
      ? holdingsFromRows(latestEvaluation.rows, input.config, input.profiles)
      : latestEvaluation.incomplete || !latestIsRebalance ? holdings : holdingsFromRows([], input.config, input.profiles);
  const benchmark = useDynamicBenchmark
    ? buildDynamicUniverseBenchmark(
        closeLookup,
        input.profiles,
        dates,
        startIndex,
        input.config.risk.cashReturnAnnual,
        universeHistory
      )
    : staticBenchmarkBuild!.benchmark;
  const equityCurve = attachBenchmark(curve, benchmark);

  return {
    equityCurve,
    rebalances,
    metrics: calculateMetrics(equityCurve, rebalances, benchmark.equityCurve),
    benchmark,
    latestSignal: {
      date: latestDate,
      scheduled: latestIsRebalance,
      decision: stale.length || latestEvaluation.incomplete ? "DATA_INVALID" : !latestIsRebalance
        ? "NOT_SCHEDULED" : !bySymbol && !latestEvaluation.rows.length ? "VALID_NO_CANDIDATE" : "TARGET",
      simulatedHoldings: holdings,
      holdings: latestHoldings,
      rankings: latestEvaluation.rows,
      nextRebalanceHint: `${input.config.rotationRules?.enabled && !latestIsRebalance ? "今日非轮动日，保持实际持仓；" : ""}${nextRebalanceHint(input.config.rebalance)}；信号收盘后生成，下一交易日${execution.price === "next_close" ? "收盘" : "开盘"}成交`,
      universe: latestUniverse.record
    },
    universeHistory,
    warnings: warningsFrom(warnings)
  };
}

function normalizeComponents(config: CompositeStrategyConfig, strategyBook: StrategyConfig[]) {
  const book = new Map(strategyBook.map((strategy) => [strategy.id, strategy]));
  const components = config.components
    .map((component) => ({
      ...component,
      strategy: book.get(component.strategyId)
    }))
    .filter(
      (component): component is typeof component & { strategy: StrategyConfig } =>
        Boolean(component.strategy) && component.weight > 0
    )
    .filter((component) => !isCompositeStrategy(component.strategy) || component.strategy.id !== config.id);
  const totalWeight = components.reduce((total, component) => total + component.weight, 0);

  if (totalWeight <= 0) {
    return [];
  }

  return components.map((component) => ({
    ...component,
    normalizedWeight: component.weight / totalWeight
  }));
}

function aggregateHoldings(
  childResults: Array<{ weight: number; result: BacktestResult }>
): Holding[] {
  const holdings = new Map<string, Holding>();

  for (const child of childResults) {
    for (const holding of child.result.latestSignal.simulatedHoldings ?? []) {
      const current = holdings.get(holding.symbol) ?? {
        symbol: holding.symbol,
        name: holding.name,
        weight: 0
      };
      holdings.set(holding.symbol, {
        ...current,
        weight: current.weight + child.weight * holding.weight
      });
    }
  }

  return [...holdings.values()]
    .filter((holding) => holding.weight > 0.0001)
    .sort((left, right) => right.weight - left.weight);
}

function compositeRebalances(
  childResults: Array<{ weight: number; result: BacktestResult }>,
  costBps: number,
  slippageBps: number,
  weightsBefore: Map<string, number[]>
): RebalanceEvent[] {
  const rebalancesByDate = new Map<
    string,
    { turnover: number; signalDate?: string }
  >();

  for (const [i, child] of childResults.entries()) {
    for (const event of child.result.rebalances) {
      const weights = weightsBefore.get(event.date);
      if (!weights) continue;
      const current = rebalancesByDate.get(event.date) ?? { turnover: 0 };
      rebalancesByDate.set(event.date, {
        turnover: current.turnover + weights[i] * event.turnover,
        signalDate:
          event.signalDate && (!current.signalDate || event.signalDate > current.signalDate)
            ? event.signalDate
            : current.signalDate
      });
    }
  }

  return [...rebalancesByDate.entries()]
    .filter(([, event]) => event.turnover > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, event]) => ({
      date,
      signalDate: event.signalDate,
      tradeDate: date,
      holdings: [],
      rankings: [],
      turnover: event.turnover,
      tradedWeight: event.turnover * 2,
      costBps,
      slippageBps
    }));
}

function runCompositeBacktest(input: RunBacktestInput & { config: CompositeStrategyConfig }): BacktestResult {
  const components = normalizeComponents(input.config, input.strategyBook ?? []);
  if (components.length !== input.config.components.length ||
      new Set(components.map(c => c.strategyId)).size !== components.length ||
      components.some(c => c.strategy.kind !== "base" || !Number.isFinite(c.weight)))
    return emptyBacktestResult(["组合含无效、重复或嵌套子策略。"]);
  const warnings: string[] = [];

  if (components.length === 0) {
    warnings.push("组合策略至少需要一个有效的子策略和权重。");
    return {
      equityCurve: [],
      rebalances: [],
      metrics: calculateMetrics([], []),
      latestSignal: {
        date: "",
        holdings: [],
        rankings: [],
        nextRebalanceHint: "请先配置子策略"
      },
      universeHistory: [],
      warnings
    };
  }

  const childResults = components.map((component) => {
    const childConfig = {
      ...component.strategy,
      transactionCostBps: input.config.transactionCostBps,
      execution: { ...defaultExecution(component.strategy),
        initialCapital: defaultExecution(input.config).initialCapital * component.normalizedWeight,
        slippageBps: defaultExecution(input.config).slippageBps },
      backtestStartDate: input.config.backtestStartDate,
      backtestEndDate: input.config.backtestEndDate
    } as StrategyConfig;
    const result = runBacktest({
      bars: input.bars,
      profiles: input.profiles,
      config: childConfig,
      strategyBook: input.strategyBook,
      universeSnapshots: input.universeSnapshots,
      openingHalts: input.openingHalts
    });
    warnings.push(
      ...result.warnings.map((warning) => `${component.strategy.name}: ${warning}`)
    );
    return { weight: component.normalizedWeight, strategy: component.strategy, result };
  });
  const execution = defaultExecution(input.config);
  const commonDates = childResults
    .map(child => new Set(child.result.equityCurve.map(point => point.date)))
    .reduce<string[]>((dates, set, index) => index === 0 ? [...set] : dates.filter(date => set.has(date)), [])
    .sort();
  const curves = childResults.map(child => ({
    weight: child.weight,
    curve: new Map(child.result.equityCurve.map(point => [point.date, point.equity]))
  }));
  const firstDate = commonDates[0];
  if (!firstDate) return emptyBacktestResult([...warnings, "子策略没有共同可用区间。"]);
  const drift = (date: string) => {
    const values = curves.map(c => c.weight * c.curve.get(date)! / c.curve.get(firstDate)!);
    const total = values.reduce((s,n) => s+n,0);
    return values.map(n => n / total);
  };
  const weightsBefore = new Map(commonDates.slice(1).map((d,i) => [d,drift(commonDates[i])]));
  const rebalances = compositeRebalances(childResults, input.config.transactionCostBps, execution.slippageBps, weightsBefore);
  let previousEquity = 1;
  let peak = 1;
  const equityCurve: EquityPoint[] = commonDates.map(date => {
    const equity = curves.reduce((sum, child) =>
      sum + child.weight * (child.curve.get(date) ?? 1) / Math.max(1e-12, child.curve.get(firstDate) ?? 1), 0);
    peak = Math.max(peak, equity);
    const point = { date, equity, dailyReturn: equity / Math.max(1e-12, previousEquity) - 1,
      drawdown: drawdownAt(equity, peak) };
    previousEquity = equity;
    return point;
  });
  warnings.push("组合为独立子策略账本的研究汇总；组合费率仅在子账本扣除一次，无共享账户成交、成交率或可执行委托。");

  const finalWeights = drift(commonDates.at(-1)!);
  const latestHoldings = aggregateHoldings(childResults.map((c,i) => ({ ...c, weight: finalWeights[i] })));
  const rankings = latestHoldings.map((holding, index) => ({
    symbol: holding.symbol,
    name: holding.name,
    category: "组合持仓",
    score: holding.weight,
    passesFilters: true,
    factorScores: {},
    filterValues: {}
  }));

  const benchmarkUniverse = [
    ...new Set(
      components.flatMap((component) =>
        isBaseStrategy(component.strategy) ? component.strategy.universe : []
      )
    )
  ];
  const benchmarkBuild = buildBenchmark(
    groupBarsBySymbol(input.bars.filter(isTradedBar)),
    createCloseLookup(input.bars.filter(isTradedBar)),
    input.profiles,
    benchmarkUniverse.length > 0
      ? benchmarkUniverse
      : input.profiles.map((profile) => profile.symbol),
    commonDates,
    0,
    input.config.risk.cashReturnAnnual,
    input.config.benchmarkSymbol
  );
  if (benchmarkBuild.warning) {
    warnings.push(benchmarkBuild.warning);
  }
  const curveWithBenchmark = attachBenchmark(equityCurve, benchmarkBuild.benchmark);

  return {
    equityCurve: curveWithBenchmark,
    rebalances,
    metrics: calculateMetrics(
      curveWithBenchmark,
      rebalances,
      benchmarkBuild.benchmark.equityCurve
    ),
    benchmark: benchmarkBuild.benchmark,
    latestSignal: {
      date: equityCurve.at(-1)?.date ?? "",
      holdings: latestHoldings,
      rankings,
      nextRebalanceHint: "跟随子策略调仓"
    },
    universeHistory: [],
    warnings: [...new Set(warnings)]
  };
}

export function runBacktest(input: RunBacktestInput): BacktestResult {
  if (isCompositeStrategy(input.config)) {
    return runCompositeBacktest({ ...input, config: input.config });
  }

  return runBaseBacktest({ ...input, config: input.config });
}
