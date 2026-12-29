import { calculateMetrics, runBacktest, warmupLength } from "./backtest";
import { groupBarsBySymbol } from "./sampleData";
import { isDynamicUniverse } from "./universeSelection";
import type {
  BacktestResult,
  BaseStrategyConfig,
  DataQualityReport,
  DataQualitySymbol,
  EtfProfile,
  MarketBar,
  RobustnessCase,
  RobustnessReport,
  StrategyConfig,
  UniverseMembershipSnapshot,
  ValidationCheck,
  ValidationReport,
  ValidationSegment
} from "./types";

function cloneStrategy<T extends StrategyConfig>(strategy: T): T {
  return JSON.parse(JSON.stringify(strategy)) as T;
}

function isBaseStrategy(config: StrategyConfig): config is BaseStrategyConfig {
  return config.kind === "base";
}

function amountLooksEstimated(bar: MarketBar): boolean {
  if (bar.estimatedAmount) return true;
  if (bar.volume <= 0 || bar.close <= 0 || bar.amount <= 0) {
    return false;
  }
  const estimated = bar.volume * bar.close;
  return Math.abs(bar.amount - estimated) / Math.max(1, estimated) < 0.001;
}

function symbolQuality(
  profile: EtfProfile,
  bars: MarketBar[],
  fullDates: string[]
): DataQualitySymbol {
  const dates = new Set(bars.map((bar) => bar.date));
  const amounts = bars.map((bar) => bar.amount).filter((amount) => amount > 0);
  const startDate = bars.at(0)?.date ?? "";
  const latestDate = bars.at(-1)?.date ?? "";
  const expectedDates = fullDates.filter((date) => date >= startDate && date <= latestDate);
  const missingDays = expectedDates.filter((date) => !dates.has(date)).length;
  const coverageRatio =
    expectedDates.length === 0 ? 0 : (expectedDates.length - missingDays) / expectedDates.length;
  const estimatedAmountCount = bars.filter(amountLooksEstimated).length;
  const warnings: string[] = [];

  if (bars.length === 0) {
    warnings.push("缺少行情数据");
  }
  if (coverageRatio < 0.98) {
    warnings.push("交易日覆盖率偏低");
  }
  if (estimatedAmountCount / Math.max(1, bars.length) > 0.8) {
    warnings.push("成交额疑似由收盘价和成交量估算");
  }

  return {
    symbol: profile.symbol,
    name: profile.name,
    startDate,
    latestDate,
    barCount: bars.length,
    missingDays,
    coverageRatio,
    averageAmount:
      amounts.length === 0
        ? 0
        : amounts.reduce((total, amount) => total + amount, 0) / amounts.length,
    warnings
  };
}

export function buildDataQualityReport(
  bars: MarketBar[],
  profiles: EtfProfile[],
  calendar?: string[]
): DataQualityReport {
  const barsBySymbol = groupBarsBySymbol(bars);
  const allDates = bars.map((bar) => bar.date).sort();
  const latestDate = allDates.at(-1) ?? "";
  const fullDates = calendar ?? [...new Set(allDates)];
  const symbols = profiles.map((profile) =>
    symbolQuality(profile, barsBySymbol.get(profile.symbol) ?? [], fullDates)
  );
  const latestDates = new Set(symbols.map((symbol) => symbol.latestDate).filter(Boolean));
  const staleSymbols = symbols
    .filter((symbol) => symbol.latestDate && symbol.latestDate !== latestDate)
    .map((symbol) => symbol.symbol);
  const estimatedAmountSymbols = symbols
    .filter((symbol) => symbol.warnings.includes("成交额疑似由收盘价和成交量估算"))
    .map((symbol) => symbol.symbol);
  const warnings: string[] = [];

  if (latestDates.size > 1) {
    warnings.push("ETF 最新日期不一致，需要检查数据源是否部分滞后");
  }
  if (staleSymbols.length > 0) {
    warnings.push(`${staleSymbols.length} 只 ETF 数据滞后`);
  }
  if (estimatedAmountSymbols.length > 0) {
    warnings.push(`${estimatedAmountSymbols.length} 只 ETF 成交额可能是估算值，流动性因子需谨慎解读`);
  }

  return {
    latestDate,
    earliestDate: allDates[0] ?? "",
    symbolCount: profiles.length,
    staleSymbols,
    estimatedAmountSymbols,
    symbols,
    warnings
  };
}

function robustnessCase(name: string, result: BacktestResult): RobustnessCase {
  return {
    name,
    totalReturn: result.metrics.totalReturn,
    annualizedReturn: result.metrics.annualizedReturn,
    maxDrawdown: result.metrics.maxDrawdown,
    sharpe: result.metrics.sharpe
  };
}

function withExecutionStress(config: StrategyConfig): StrategyConfig {
  const next = cloneStrategy(config);
  next.transactionCostBps += 10;
  next.execution = {
    ...next.execution,
    price: next.execution?.price ?? "next_close",
    slippageBps: (next.execution?.slippageBps ?? 3) + 7
  };
  return next;
}

function withFirstWindow(config: BaseStrategyConfig, multiplier: number): BaseStrategyConfig {
  const next = cloneStrategy(config);
  if (next.rotationRules?.enabled) {
    next.rotationRules.window = Math.max(5, Math.round(next.rotationRules.window * multiplier));
    return next;
  }
  const firstWindowFactor = next.factors.find(
    (factor) => typeof factor.params?.window === "number"
  );

  if (firstWindowFactor?.params && typeof firstWindowFactor.params.window === "number") {
    firstWindowFactor.params.window = Math.max(
      5,
      Math.round(firstWindowFactor.params.window * multiplier)
    );
  }

  return next;
}

export function buildRobustnessReport({
  bars,
  profiles,
  config,
  strategyBook,
  universeSnapshots,
  openingHalts
}: {
  bars: MarketBar[];
  profiles: EtfProfile[];
  config: StrategyConfig;
  strategyBook: StrategyConfig[];
  universeSnapshots?: UniverseMembershipSnapshot[];
  openingHalts?: Readonly<Record<string, readonly string[]>>;
}): RobustnessReport {
  if (isBaseStrategy(config) && config.portfolio.weighting !== "symbol") {
    const dates = [...new Set(bars.map(b => b.date))].sort();
    const anchor = dates[warmupLength(withFirstWindow(config,1.25))];
    if (anchor && (!config.backtestStartDate || config.backtestStartDate < anchor))
      config = {...config,backtestStartDate:anchor};
  }
  const stressedCost = runBacktest({
    bars,
    profiles,
    config: withExecutionStress(config),
    strategyBook,
    universeSnapshots, openingHalts
  });
  const cases = [robustnessCase("成本+滑点压力", stressedCost)];

  if (isBaseStrategy(config) && config.portfolio.weighting !== "symbol") {
    const shorterWindow = runBacktest({
      bars,
      profiles,
      config: withFirstWindow(config, 0.75),
      strategyBook,
      universeSnapshots, openingHalts
    });
    const longerWindow = runBacktest({
      bars,
      profiles,
      config: withFirstWindow(config, 1.25),
      strategyBook,
      universeSnapshots, openingHalts
    });
    cases.push(
      robustnessCase("首个窗口缩短25%", shorterWindow),
      robustnessCase("首个窗口延长25%", longerWindow)
    );
  }

  const negativeCases = cases.filter((item) => item.totalReturn < 0).length;
  const summary =
    !stressedCost.equityCurve.length || cases.some(item => item.totalReturn === 0)
      ? "压力场景无有效收益或样本不足，不能判断稳定性。"
      : negativeCases === 0
      ? "本组压力场景收益为正，不代表样本外有效。"
      : `${negativeCases}/${cases.length} 个压力场景为负收益，建议降低参数依赖或扩大样本外验证。`;

  return { cases, summary };
}

function validationSegment(result: BacktestResult): ValidationSegment | undefined {
  const startDate = result.equityCurve[0]?.date;
  const endDate = result.equityCurve.at(-1)?.date;
  if (!startDate || !endDate) {
    return undefined;
  }

  return {
    startDate,
    endDate,
    filledRebalances: result.rebalances.filter(event => (event.tradedWeight ?? 0) > 0).length,
    totalReturn: result.metrics.totalReturn,
    annualizedReturn: result.metrics.annualizedReturn,
    maxDrawdown: result.metrics.maxDrawdown,
    sharpe: result.metrics.sharpe
  };
}

function causalityReplayCheck({
  bars,
  profiles,
  config,
  strategyBook,
  universeSnapshots,
  openingHalts,
  result
}: {
  bars: MarketBar[];
  profiles: EtfProfile[];
  config: StrategyConfig;
  strategyBook: StrategyConfig[];
  universeSnapshots?: UniverseMembershipSnapshot[];
  openingHalts?: Readonly<Record<string, readonly string[]>>;
  result: BacktestResult;
}): ValidationCheck {
  if (!isBaseStrategy(config)) {
    return {
      label: "历史截断重放",
      status: "warn",
      detail: "组合层请分别检查各基础子策略的截断重放结果"
    };
  }

  const candidates = result.rebalances.filter(
    (event) => event.signalDate && event.rankings.length > 0
  );
  if (candidates.length === 0) {
    return {
      label: "历史截断重放",
      status: "warn",
      detail: "当前区间没有可用于重放的历史调仓信号"
    };
  }

  const sampleIndexes = [
    0,
    Math.floor((candidates.length - 1) / 2),
    candidates.length - 1
  ];
  const samples = [...new Set(sampleIndexes)].map((index) => candidates[index]);
  let mismatches = 0;

  for (const event of samples) {
    const signalDate = event.signalDate!;
    const replayConfig = {
      ...cloneStrategy(config),
      backtestEndDate: signalDate
    } as StrategyConfig;
    const replay = runBacktest({
      bars: bars.filter((bar) => bar.date <= signalDate),
      profiles,
      config: replayConfig,
      strategyBook,
      universeSnapshots, openingHalts
    });
    const fillReplay = runBacktest({
      bars:bars.filter(b=>b.date<=event.date), profiles, strategyBook, universeSnapshots, openingHalts,
      config:{ ...config, backtestEndDate:event.date }
    });
    const fill = fillReplay.rebalances.find(r=>r.date===event.date);
    if (JSON.stringify(event.rankings) !== JSON.stringify(replay.latestSignal.rankings) ||
        JSON.stringify(fill) !== JSON.stringify(event)) {
      mismatches += 1;
    }
  }

  return {
    label: "历史截断重放",
    status: mismatches === 0 ? "pass" : "warn",
    detail:
      mismatches === 0
        ? `抽样 ${samples.length} 个信号，截断后全排名、分数与成交记录一致`
        : `${mismatches}/${samples.length} 个抽样信号在截断未来数据后发生变化`
  };
}

export function buildValidationReport({
  bars,
  profiles,
  config,
  strategyBook,
  universeSnapshots,
  openingHalts,
  result
}: {
  bars: MarketBar[];
  profiles: EtfProfile[];
  config: StrategyConfig;
  strategyBook: StrategyConfig[];
  universeSnapshots?: UniverseMembershipSnapshot[];
  openingHalts?: Readonly<Record<string, readonly string[]>>;
  result?: BacktestResult;
}): ValidationReport {
  const dates = [...new Set(bars.map((bar) => bar.date))]
    .sort()
    .filter(
      (date) =>
        (!config.backtestStartDate || date >= config.backtestStartDate) &&
        (!config.backtestEndDate || date <= config.backtestEndDate)
    );
  const fullResult =
    result ?? runBacktest({ bars, profiles, config, strategyBook, universeSnapshots, openingHalts });
  const signalViolations = fullResult.rebalances.filter(
    (event) =>
      !event.signalDate || !event.tradeDate || event.signalDate >= event.tradeDate
  ).length;
  const checks: ValidationReport["checks"] = [
    {
      label: "信号与成交分离",
      status: signalViolations === 0 ? "pass" : "warn",
      detail:
        signalViolations === 0
          ? "全部调仓均使用下一交易日成交"
          : `${signalViolations} 次调仓未满足 T+1 成交`
    }
  ];
  checks.push(
    causalityReplayCheck({
      bars,
      profiles,
      config,
      strategyBook,
      universeSnapshots, openingHalts,
      result: fullResult
    }),
    {
      label: "ETF 池历史成分",
      status:
        isDynamicUniverse(config.kind === "base" ? config.universeSelection : undefined) &&
        universeSnapshots?.some((snapshot) => snapshot.date <= (dates[0] ?? ""))
          ? "pass"
          : "warn",
      detail:
        isDynamicUniverse(config.kind === "base" ? config.universeSelection : undefined) &&
        universeSnapshots?.some((snapshot) => snapshot.date <= (dates[0] ?? ""))
          ? "动态母池使用对应日期可见的成员快照"
          : "缺少完整的历史成员快照，仍需警惕幸存者偏差"
    }
  );

  if (dates.length < 120) {
    return {
      splitDate: "",
      status: "unavailable",
      summary: "有效区间不足 120 个交易日，暂不生成样本外判断。",
      checks
    };
  }

  const splitIndex = Math.min(
    dates.length - 60,
    Math.max(60, Math.floor(dates.length * 0.7))
  );
  const splitDate = dates[splitIndex];
  const inSampleEndDate = dates[splitIndex - 1];
  // Slice a continuous account, preserving interval phase and yesterday's pending orders.
  const segment = (start:string,end:string) => {
    const points = fullResult.equityCurve.filter(p=>p.date>=start && p.date<=end);
    if (!points.length) return undefined;
    const prior = fullResult.equityCurve.filter(p=>p.date<start).at(-1);
    const base = prior?.equity ?? points[0].equity;
    const normalized = (prior ? [prior,...points] : points).map(p=>({...p,equity:p.equity/base}));
    const rebalances = fullResult.rebalances.filter(r=>r.date>=start && r.date<=end);
    return validationSegment({...fullResult,equityCurve:points,rebalances,metrics:calculateMetrics(normalized,rebalances)});
  };
  const inSample = segment(dates[0],inSampleEndDate);
  const outOfSample = segment(splitDate,dates.at(-1)!);

  if (!inSample || !outOfSample) {
    return {
      splitDate,
      inSample,
      outOfSample,
      status: "unavailable",
      summary: "切分后的有效回测数据不足，暂不生成样本外判断。",
      checks
    };
  }

  if ((inSample.filledRebalances ?? 0) < 5 || (outOfSample.filledRebalances ?? 0) < 5) {
    return { splitDate, inSample, outOfSample, status: "unavailable",
      summary: "样本内或样本外不足 5 次有成交的模拟调仓，证据不足；切段不等于冻结参数后的独立验证。", checks };
  }
  const weakSignals = [
    outOfSample.annualizedReturn <= 0,
    outOfSample.sharpe <= 0,
    outOfSample.maxDrawdown > Math.max(0.1, inSample.maxDrawdown * 1.5),
    inSample.annualizedReturn * outOfSample.annualizedReturn <= 0
  ].filter(Boolean).length;
  const status = weakSignals === 0 ? "stable" : weakSignals === 1 ? "mixed" : "weak";
  const summary =
    status === "stable"
      ? "切分后的收益和风险指标保持为正；仍需预先冻结参数并独立验证。"
      : status === "mixed"
        ? "样本内外有一项关键指标不一致或转弱，建议缩小仓位或继续观察。"
        : "样本外收益或风险明显恶化，不建议仅凭全区间结果使用。";

  return {
    splitDate,
    inSample,
    outOfSample,
    status,
    summary,
    checks
  };
}
