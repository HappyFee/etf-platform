import type { MarketDataset } from "./dataSource";
import { isTradedBar } from "./marketQuality";
import type { LatestSignal, StrategyConfig } from "./types";

export type SignalStatus = "blocked" | "observe" | "expired" | "paper";
export interface SignalReadiness {
  status: SignalStatus;
  label: string;
  reason: string;
  window?: string;
  availableSince?: string;
  missing: string[];
}

export function signalReadiness(
  dataset: MarketDataset, config: StrategyConfig, signal: LatestSignal,
  liveData: boolean, now = Date.now()
): SignalReadiness {
  const date = dataset.latestDate;
  const next = dataset.nextTradingDate;
  const result = (status: SignalStatus, label: string, reason: string,
    missing: string[] = [], window?: string): SignalReadiness =>
    ({ status, label, reason, window, missing, availableSince: dataset.generatedAt || undefined });
  const blocked = (reason: string, missing: string[] = []) =>
    result("blocked", "暂停生成调仓计划", reason, missing);
  if (!liveData || /demo/i.test(dataset.source)) return blocked("没有已加载的真实行情。");
  if (config.kind !== "base") return blocked("组合只用于研究，未建立共享账户成交账本。");
  if (config.portfolio.weighting === "symbol") return blocked("按标的固定配比目前仅用于研究回测。");
  if (!date || !next || next <= date || signal.date !== date || dataset.expectedLatestDate !== date)
    return blocked("交易日历、最新有效数据或信号日期未通过校验。");
  const executionStart = config.execution?.price === "next_open" ? "09:15" : "14:57";
  const cutoff = Date.parse(`${next}T${executionStart}:00+08:00`);
  const close = Date.parse(`${date}T15:00:00+08:00`);
  const published = Date.parse(dataset.generatedAt);
  const window = `${next} ${config.execution?.price === "next_open" ? "开盘" : "收盘"}（${executionStart} 前核对，北京时间）`;
  if (![cutoff, close, published, now].every(Number.isFinite) || published < close || published > now)
    return blocked("行情生成时间无法确认，不能作为当日收盘后的计划依据。");
  if (now >= cutoff || published >= cutoff)
    return result("expired", "交易窗口已过", "不会追单，也不会按过去的开盘或收盘价补算。", [], window);
  if (!signal.scheduled) return result("observe", "非调仓日", "候选排名仅供观察，不产生调仓计划。");
  if (config.universeSelection?.mode === "dynamic" && dataset.discoveryMode !== "live")
    return blocked("动态母池发现未验证为最新，缓存母池只用于研究。");
  const valid = new Set(dataset.bars.filter(bar => bar.date === date && isTradedBar(bar)).map(bar => bar.symbol));
  const declared = new Set(dataset.succeededSymbols ?? []);
  const required = new Set([
    ...(config.universeSelection?.mode === "dynamic"
      ? (dataset.requestedSymbols ?? []) : config.universe),
    ...signal.holdings.map(holding => holding.symbol),
    ...(signal.simulatedHoldings ?? []).map(holding => holding.symbol)
  ]);
  if (!required.size || (config.universeSelection?.mode === "dynamic" && !dataset.requestedSymbols?.length))
    return blocked("策略候选池不可核对。");
  const missing = [...required].filter(symbol => !valid.has(symbol) || !declared.has(symbol)).sort();
  if (missing.length) return blocked("候选或持仓缺少当日有效行情，排名可能受影响。", missing);
  if (signal.decision === "DATA_INVALID") return blocked("排名或持仓数据不完整。");
  if (signal.rankings.length === 0 && signal.decision !== "VALID_NO_CANDIDATE")
    return blocked("没有通过验证的排名，不能把缺数据或无候选解释成清仓。");
  return result("paper", "待执行模拟计划", "只展示目标权重，未接券商持仓、盘口及不复权可成交价格。", [], window);
}
