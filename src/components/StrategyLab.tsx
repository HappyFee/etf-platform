import { ArrowRight, Copy, ListChecks, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { RotationRulesEditor } from "./RotationRulesEditor";
import {
  defaultBenchmarkSymbol,
  universeEqualWeightBenchmark
} from "../core/defaultStrategy";
import { factorCatalog, getFactorDisplayName } from "../core/factors";
import { defaultDynamicUniverseConfig } from "../core/universeSelection";
import type {
  BacktestResult,
  BaseStrategyConfig,
  CompositeStrategyConfig,
  DynamicUniverseConfig,
  EtfProfile,
  ExecutionConfig,
  FactorDirection,
  FactorSelection,
  FilterOperator,
  FilterRule,
  RebalanceFrequency,
  StrategyConfig,
  WeightingMethod
} from "../core/types";
import { formatPercent, Section } from "./ui";

function boundedNumber(
  value: number,
  fallback: number,
  min: number,
  max: number
): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function formatAmount(value: number): string {
  return `${(value / 100_000_000).toFixed(value >= 100_000_000 ? 1 : 2)} 亿`;
}

function BacktestSettingsControls({
  config,
  profiles,
  onChange
}: {
  config: StrategyConfig;
  profiles: EtfProfile[];
  onChange: (config: StrategyConfig) => void;
}) {
  const benchmarkSymbol = config.benchmarkSymbol ?? defaultBenchmarkSymbol;

  return (
    <>
      <label>
        对比基准
        <select
          data-testid="benchmark-select"
          value={benchmarkSymbol}
          onChange={(event) =>
            onChange({ ...config, benchmarkSymbol: event.target.value })
          }
        >
          <option value={universeEqualWeightBenchmark}>ETF 池等权</option>
          {profiles.map((profile) => (
            <option key={profile.symbol} value={profile.symbol}>
              {profile.symbol} · {profile.name}
            </option>
          ))}
          {benchmarkSymbol !== universeEqualWeightBenchmark &&
            !profiles.some((profile) => profile.symbol === benchmarkSymbol) && (
              <option value={benchmarkSymbol}>{benchmarkSymbol}</option>
            )}
        </select>
      </label>
      <label>
        回测开始
        <input
          data-testid="backtest-start-date"
          max={config.backtestEndDate}
          type="date"
          value={config.backtestStartDate ?? ""}
          onChange={(event) =>
            onChange({
              ...config,
              backtestStartDate: event.target.value || undefined
            })
          }
        />
      </label>
      <label>
        回测结束
        <input
          data-testid="backtest-end-date"
          min={config.backtestStartDate}
          type="date"
          value={config.backtestEndDate ?? ""}
          onChange={(event) =>
            onChange({
              ...config,
              backtestEndDate: event.target.value || undefined
            })
          }
        />
      </label>
    </>
  );
}

function ExecutionSettingsControls({
  config,
  onChange
}: {
  config: StrategyConfig;
  onChange: (config: StrategyConfig) => void;
}) {
  const execution: ExecutionConfig = {
    price: config.execution?.price ?? "next_close",
    slippageBps: config.execution?.slippageBps ?? 3,
    initialCapital: config.execution?.initialCapital ?? 100_000,
    minimumCommission:
      config.execution?.minimumCommission ?? (config.kind === "composite" ? 0 : 5),
    rebalanceBand: config.execution?.rebalanceBand ?? 0,
    maxParticipationRate: config.execution?.maxParticipationRate ?? 0.1,
    priceLimitThreshold: config.execution?.priceLimitThreshold ?? 0.1
  };

  function updateExecution(patch: Partial<ExecutionConfig>) {
    onChange({
      ...config,
      execution: {
        ...execution,
        ...patch
      }
    });
  }

  return (
    <div className="control-grid execution-grid">
      <label>
        交易成本 bps
        <input
          max={50}
          min={0}
          type="number"
          value={config.transactionCostBps}
          onChange={(event) =>
            onChange({
              ...config,
              transactionCostBps: boundedNumber(
                Number(event.target.value),
                config.transactionCostBps,
                0,
                50
              )
            })
          }
        />
      </label>
      <label>
        成交时点
        <select
          data-testid="execution-price-select"
          value={execution.price}
          onChange={(event) =>
            updateExecution({ price: event.target.value as ExecutionConfig["price"] })
          }
        >
          <option value="next_close">下一交易日收盘</option>
          <option value="next_open">下一交易日开盘</option>
        </select>
      </label>
      <label>
        滑点 bps
        <input
          data-testid="slippage-input"
          max={100}
          min={0}
          step={1}
          type="number"
          value={execution.slippageBps}
          onChange={(event) =>
            updateExecution({
              slippageBps: boundedNumber(
                Number(event.target.value),
                execution.slippageBps,
                0,
                100
              )
            })
          }
        />
      </label>
      <label>
        初始资金（万元）
        <input
          data-testid="initial-capital-input"
          max={100_000}
          min={0.1}
          step={1}
          type="number"
          value={(execution.initialCapital ?? 100_000) / 10_000}
          onChange={(event) =>
            updateExecution({
              initialCapital:
                boundedNumber(
                  Number(event.target.value),
                  (execution.initialCapital ?? 100_000) / 10_000,
                  0.1,
                  100_000
                ) * 10_000
            })
          }
        />
      </label>
      <label>
        单笔最低佣金（元）
        <input
          data-testid="minimum-commission-input"
          max={1_000}
          min={0}
          step={1}
          type="number"
          value={execution.minimumCommission ?? 0}
          onChange={(event) =>
            updateExecution({
              minimumCommission: boundedNumber(
                Number(event.target.value),
                execution.minimumCommission ?? 0,
                0,
                1_000
              )
            })
          }
        />
      </label>
      {config.kind === "base" && <label>
        同名单免调偏差（百分点）
        <input data-testid="rebalance-band-input" type="number" min={0} max={100} step={0.1}
          value={Number(((execution.rebalanceBand ?? 0) * 100).toFixed(6))}
          onChange={event => updateExecution({
            rebalanceBand: boundedNumber(Number(event.target.value), 0, 0, 100) / 100
          })} />
      </label>}
      <label>
        最大成交占比（%）
        <input
          data-testid="participation-rate-input"
          max={100}
          min={0}
          step={1}
          type="number"
          value={(execution.maxParticipationRate ?? 0.1) * 100}
          onChange={(event) =>
            updateExecution({
              maxParticipationRate:
                boundedNumber(
                  Number(event.target.value),
                  (execution.maxParticipationRate ?? 0.1) * 100,
                  0,
                  100
                ) / 100
            })
          }
        />
      </label>
      <label>
        涨跌停阈值（%）
        <input
          data-testid="price-limit-input"
          max={100}
          min={0}
          step={0.5}
          type="number"
          value={(execution.priceLimitThreshold ?? 0.1) * 100}
          onChange={(event) =>
            updateExecution({
              priceLimitThreshold:
                boundedNumber(
                  Number(event.target.value),
                  (execution.priceLimitThreshold ?? 0.1) * 100,
                  0,
                  100
                ) / 100
            })
          }
        />
      </label>
    </div>
  );
}

function updateFactor(
  config: BaseStrategyConfig,
  key: string,
  patch: Partial<FactorSelection>
): BaseStrategyConfig {
  return {
    ...config,
    factors: config.factors.map((factor) =>
      (factor.key ?? factor.id) === key ? { ...factor, ...patch } : factor
    )
  };
}

function updateFactorParam(
  config: BaseStrategyConfig,
  key: string,
  paramKey: string,
  value: number
): BaseStrategyConfig {
  return {
    ...config,
    factors: config.factors.map((factor) =>
      (factor.key ?? factor.id) === key
        ? {
            ...factor,
            params: {
              ...(factor.params ?? {}),
              [paramKey]: value
            }
          }
        : factor
    )
  };
}

function createFactorSelection(factorId: string, index: number): FactorSelection {
  const definition = factorCatalog.find((factor) => factor.id === factorId) ?? factorCatalog[0];
  return {
    key: `${definition.id}-${Date.now()}-${index}`,
    id: definition.id,
    enabled: true,
    weight: 0.1,
    direction: definition.defaultDirection,
    params: { ...definition.defaultParams }
  };
}

function addFactor(config: BaseStrategyConfig, factorId: string): BaseStrategyConfig {
  return {
    ...config,
    factors: [...config.factors, createFactorSelection(factorId, config.factors.length)]
  };
}

function duplicateFactor(config: BaseStrategyConfig, factor: FactorSelection): BaseStrategyConfig {
  return {
    ...config,
    factors: [
      ...config.factors,
      {
        ...factor,
        key: `${factor.id}-${Date.now()}-${config.factors.length}`,
        params: { ...(factor.params ?? {}) }
      }
    ]
  };
}

function removeFactor(config: BaseStrategyConfig, key: string): BaseStrategyConfig {
  return {
    ...config,
    factors: config.factors.filter((factor) => (factor.key ?? factor.id) !== key)
  };
}

function updateLiquidityFilter(config: BaseStrategyConfig, value: number): BaseStrategyConfig {
  const nextFilter: FilterRule = {
    key: "liquidity-filter",
    factorId: "amount_ma",
    operator: ">=",
    value,
    params: { window: 20 }
  };

  const otherFilters = config.filters.filter((filter) => filter.factorId !== "amount_ma");
  return { ...config, filters: [nextFilter, ...otherFilters] };
}

function createFilterRule(index: number): FilterRule {
  return {
    key: `filter-${Date.now()}-${index}`,
    factorId: "amount_ma",
    operator: ">=",
    value: 100_000_000,
    params: { window: 20 }
  };
}

function updateFilter(
  config: BaseStrategyConfig,
  key: string,
  patch: Partial<FilterRule>
): BaseStrategyConfig {
  return {
    ...config,
    filters: config.filters.map((filter, index) =>
      (filter.key ?? `${filter.factorId}-${index}`) === key
        ? { ...filter, ...patch }
        : filter
    )
  };
}

function updateFilterParam(
  config: BaseStrategyConfig,
  key: string,
  paramKey: string,
  value: number
): BaseStrategyConfig {
  return {
    ...config,
    filters: config.filters.map((filter, index) =>
      (filter.key ?? `${filter.factorId}-${index}`) === key
        ? {
            ...filter,
            params: {
              ...(filter.params ?? {}),
              [paramKey]: value
            }
          }
        : filter
    )
  };
}

function removeFilter(config: BaseStrategyConfig, key: string): BaseStrategyConfig {
  return {
    ...config,
    filters: config.filters.filter(
      (filter, index) => (filter.key ?? `${filter.factorId}-${index}`) !== key
    )
  };
}

function normalizeFixedWeights(weights: number[], count: number): number[] {
  const next = Array.from({ length: count }, (_, index) => weights[index] ?? 0);
  const total = next.reduce((sum, weight) => sum + Math.max(0, weight), 0);

  if (total <= 0) {
    return next.map(() => Number((1 / Math.max(1, count)).toFixed(4)));
  }

  return next.map((weight) => Number((Math.max(0, weight) / total).toFixed(4)));
}

function updateFixedWeight(
  config: BaseStrategyConfig,
  rankIndex: number,
  weight: number
): BaseStrategyConfig {
  const fixedWeights = Array.from(
    { length: config.portfolio.topN },
    (_, index) => config.portfolio.fixedWeights?.[index] ?? 0
  );
  fixedWeights[rankIndex] = weight;

  return {
    ...config,
    portfolio: {
      ...config.portfolio,
      fixedWeights: normalizeFixedWeights(fixedWeights, config.portfolio.topN)
    }
  };
}

function baseStrategies(strategies: StrategyConfig[]): BaseStrategyConfig[] {
  return strategies.filter((strategy): strategy is BaseStrategyConfig => strategy.kind === "base");
}

function upsertComponent(
  config: CompositeStrategyConfig,
  strategyId: string,
  checked: boolean
): CompositeStrategyConfig {
  if (!checked) {
    return {
      ...config,
      components: config.components.filter((component) => component.strategyId !== strategyId)
    };
  }

  if (config.components.some((component) => component.strategyId === strategyId)) {
    return config;
  }

  return {
    ...config,
    components: [...config.components, { strategyId, weight: 0.5 }]
  };
}

function updateComponentWeight(
  config: CompositeStrategyConfig,
  strategyId: string,
  weight: number
): CompositeStrategyConfig {
  return {
    ...config,
    components: config.components.map((component) =>
      component.strategyId === strategyId ? { ...component, weight } : component
    )
  };
}

type SettingsView = "rules" | "universe" | "factors" | "backtest";

function SettingsPanel({ id, active, children }: {
  id: SettingsView;
  active: SettingsView;
  children: ReactNode;
}) {
  return (
    <div className="settings-panel" id={`settings-${id}`} hidden={id !== active}
      role="region" aria-labelledby={`settings-button-${id}`}>
      {children}
    </div>
  );
}

function BaseStrategyEditor({
  view,
  config,
  result,
  profiles,
  onChange
}: {
  view: SettingsView;
  config: BaseStrategyConfig;
  result: BacktestResult;
  profiles: EtfProfile[];
  onChange: (config: StrategyConfig) => void;
}) {
  const factorById = new Map(factorCatalog.map((factor) => [factor.id, factor]));
  const liquidityFilter = config.filters.find((filter) => filter.factorId === "amount_ma");
  const [etfQuery, setEtfQuery] = useState("");
  const [factorToAdd, setFactorToAdd] = useState(factorCatalog[0]?.id ?? "return");
  const fixedWeights = normalizeFixedWeights(
    config.portfolio.fixedWeights ?? [],
    config.portfolio.topN
  );
  const dynamicUniverse: DynamicUniverseConfig = {
    ...defaultDynamicUniverseConfig,
    ...config.universeSelection,
    mode: config.universeSelection?.mode ?? "fixed"
  };
  const dynamicMode = dynamicUniverse.mode === "dynamic";
  const symbolWeighting = config.portfolio.weighting === "symbol";
  const symbolWeights = config.portfolio.symbolWeights ?? {};
  const symbolTotal = config.universe.reduce((sum, symbol) => sum + (symbolWeights[symbol] ?? 0), 0);
  const profileBySymbol = new Map(profiles.map(profile => [profile.symbol, profile]));
  const latestUniverse = result.latestSignal.universe;
  const recentUniverseHistory = [...(result.universeHistory ?? [])].slice(-6).reverse();

  function updateDynamicUniverse(patch: Partial<DynamicUniverseConfig>) {
    onChange({
      ...config,
      universeSelection: {
        ...dynamicUniverse,
        ...patch
      }
    });
  }
  const etfMatches = useMemo(() => {
    const query = etfQuery.trim().toLowerCase();

    if (!query) {
      return profiles;
    }

    return profiles.filter(
      (profile) =>
        profile.symbol.toLowerCase().includes(query) ||
        profile.name.toLowerCase().includes(query) ||
        profile.category.toLowerCase().includes(query) ||
        profile.trackingIndex.toLowerCase().includes(query)
    );
  }, [etfQuery, profiles]);

  const rules = (
    <>
      <Section title="调仓与仓位">
        <div className="control-grid">
          <label>
            策略名称
            <input
              value={config.name}
              onChange={(event) => onChange({ ...config, name: event.target.value })}
            />
          </label>
          <label>
            调仓频率
            <select
              data-testid="rebalance-frequency"
              value={config.rebalance.frequency}
              onChange={(event) =>
                onChange({
                  ...config,
                  rebalance: {
                    ...config.rebalance,
                    frequency: event.target.value as RebalanceFrequency
                  }
                })
              }
            >
              <option value="daily">每日</option>
              <option value="weekly">每周</option>
              <option value="monthly">每月</option>
              <option value="interval">每 N 个交易日</option>
            </select>
          </label>
          {config.rebalance.frequency === "interval" && (
            <label>轮动间隔（交易日）
              <input data-testid="rebalance-interval" type="number" min={1} max={250}
                value={config.rebalance.intervalDays ?? 5}
                onChange={event => onChange({ ...config, rebalance: { ...config.rebalance,
                  intervalDays: Math.round(boundedNumber(Number(event.target.value), 5, 1, 250)) } })} />
            </label>
          )}
          {config.rebalance.frequency === "weekly" && (
            <label>
              调仓周几
              <select
                value={config.rebalance.weeklyDay ?? 1}
                onChange={(event) =>
                  onChange({
                    ...config,
                    rebalance: {
                      ...config.rebalance,
                      weeklyDay: Math.round(
                        boundedNumber(Number(event.target.value), config.rebalance.weeklyDay ?? 1, 1, 5)
                      )
                    }
                  })
                }
              >
                <option value={1}>周一</option>
                <option value={2}>周二</option>
                <option value={3}>周三</option>
                <option value={4}>周四</option>
                <option value={5}>周五</option>
              </select>
            </label>
          )}
          {config.rebalance.frequency === "monthly" && (
            <label>
              调仓日期
              <input
                max={31}
                min={1}
                type="number"
                value={config.rebalance.monthlyDay ?? 1}
                onChange={(event) =>
                  onChange({
                    ...config,
                    rebalance: {
                      ...config.rebalance,
                      monthlyDay: Math.round(
                        boundedNumber(Number(event.target.value), config.rebalance.monthlyDay ?? 1, 1, 31)
                      )
                    }
                  })
                }
              />
            </label>
          )}
          <label>
            最大持仓数量（只）
            <input
              data-testid="maximum-positions"
              disabled={symbolWeighting}
              max={100}
              min={1}
              type="number"
              value={config.portfolio.topN}
              onChange={(event) =>
                {
                  const topN = Math.round(
                    boundedNumber(Number(event.target.value), config.portfolio.topN, 1, 100)
                  );

                  onChange({
                    ...config,
                    portfolio: {
                      ...config.portfolio,
                      topN,
                      fixedWeights: normalizeFixedWeights(
                        config.portfolio.fixedWeights ?? [],
                        topN
                      )
                    }
                  });
                }
              }
            />
          </label>
          <label>目标持仓比例（%）
            <input data-testid="invested-weight" type="number" min={0} max={100} step={1}
              value={Number(((config.portfolio.investedWeight ?? 1) * 100).toFixed(4))}
              onChange={event => onChange({ ...config, portfolio: { ...config.portfolio,
                investedWeight: boundedNumber(Number(event.target.value), 100, 0, 100) / 100 } })} />
          </label>
          <label>
            仓位方式
            <select
              data-testid="weighting-method"
              value={config.portfolio.weighting}
              onChange={(event) => {
                const weighting = event.target.value as WeightingMethod;
                onChange({
                  ...config,
                  universeSelection: weighting === "symbol" ? { ...dynamicUniverse, mode: "fixed" } : config.universeSelection,
                  rotationRules: weighting === "symbol" && config.rotationRules
                    ? { ...config.rotationRules, enabled: false } : config.rotationRules,
                  portfolio: {
                    ...config.portfolio,
                    weighting,
                    fixedWeights: normalizeFixedWeights(
                      config.portfolio.fixedWeights ?? [],
                      config.portfolio.topN
                    )
                  }
                });
              }}
            >
              <option value="equal">等权</option>
              <option value="score">{config.rotationRules?.enabled ? "按排名" : "按得分"}</option>
              <option value="fixed">按排名固定比例</option>
              <option value="symbol">按 ETF 代码固定配比</option>
            </select>
          </label>
          <label>
            最大单仓
            <input
              data-testid="max-position-input"
              max={1}
              min={0}
              step={0.01}
              type="number"
              value={config.risk.maxPositionWeight ?? 1}
              onChange={(event) =>
                onChange({
                  ...config,
                  risk: {
                    ...config.risk,
                    maxPositionWeight: boundedNumber(
                      Number(event.target.value),
                      config.risk.maxPositionWeight ?? 1,
                      0,
                      1
                    )
                  }
                })
              }
            />
          </label>
          <label>
            最低现金
            <input
              data-testid="min-cash-input"
              max={1}
              min={0}
              step={0.01}
              type="number"
              value={config.risk.minCashWeight ?? 0}
              onChange={(event) =>
                onChange({
                  ...config,
                  risk: {
                    ...config.risk,
                    minCashWeight: boundedNumber(
                      Number(event.target.value),
                      config.risk.minCashWeight ?? 0,
                      0,
                      1
                    )
                  }
                })
              }
            />
          </label>
          <label>
            成交额过滤
            <input
              max={1_000_000_000}
              min={0}
              step={10_000_000}
              type="range"
              value={liquidityFilter?.value ?? 0}
              onChange={(event) =>
                onChange(
                  updateLiquidityFilter(
                    config,
                    boundedNumber(
                      Number(event.target.value),
                      liquidityFilter?.value ?? 0,
                      0,
                      1_000_000_000
                    )
                  )
                )
              }
            />
            <small>{((liquidityFilter?.value ?? 0) / 100_000_000).toFixed(1)} 亿</small>
          </label>
          <label>
            空仓替代
            <select
              data-testid="cash-replacement-select"
              value={config.risk.cashReplacementSymbol ?? ""}
              onChange={(event) =>
                onChange({
                  ...config,
                  risk: {
                    ...config.risk,
                    cashReplacementSymbol: event.target.value || undefined
                  }
                })
              }
            >
              <option value="">保持现金</option>
              {profiles.map((profile) => (
                <option key={profile.symbol} value={profile.symbol}>
                  {profile.symbol} · {profile.name}
                </option>
              ))}
              {config.risk.cashReplacementSymbol &&
                !profiles.some(
                  (profile) => profile.symbol === config.risk.cashReplacementSymbol
                ) && (
                  <option value={config.risk.cashReplacementSymbol}>
                    {config.risk.cashReplacementSymbol}
                  </option>
                )}
            </select>
          </label>
        </div>
        {symbolWeighting && (
          <div>
            <p>仅用于研究。按固定池 ETF 代码配比，不经因子排名或轮动规则；目标配比需合计 100%。</p>
            <div className="fixed-weight-list">
              {config.universe.map(symbol => <label key={symbol}>
                {profileBySymbol.get(symbol)?.name ?? symbol}（{symbol}）%
                <input type="number" min={0} max={100} step={0.01}
                  data-testid={`symbol-weight-${symbol}`}
                  value={Number(((symbolWeights[symbol] ?? 0) * 100).toFixed(4))}
                  onChange={event => onChange({ ...config, portfolio: { ...config.portfolio,
                    symbolWeights: { ...symbolWeights, [symbol]: boundedNumber(Number(event.target.value), 0, 0, 100) / 100 }
                  } })} />
              </label>)}
            </div>
            <small data-testid="symbol-weight-total">合计 {Number((symbolTotal * 100).toFixed(4))}%</small>
          </div>
        )}
        {config.portfolio.weighting === "fixed" && (
          <div className="fixed-weight-list">
            {fixedWeights.map((weight, index) => (
              <label key={index}>
                {`第${index + 1}名比例`}
                <input
                  max={1}
                  min={0}
                  step={0.01}
                  type="number"
                  value={weight}
                  onChange={(event) =>
                    onChange(
                      updateFixedWeight(
                        config,
                        index,
                        boundedNumber(Number(event.target.value), weight, 0, 1)
                      )
                    )
                  }
                />
                <small>{(weight * 100).toFixed(0)}%</small>
              </label>
            ))}
          </div>
        )}
      </Section>

      {!symbolWeighting && <RotationRulesEditor config={config} onChange={onChange} />}
    </>
  );
  const universe = (
    <>
      <Section
        title="ETF 池"
        action={
          <span className="section-note">
            {dynamicMode ? latestUniverse?.selected.length ?? 0 : config.universe.length} 个已选
          </span>
        }
      >
        <div className="segmented-control" aria-label="ETF 池模式" role="group">
          <button
            className={!dynamicMode ? "active" : ""}
            data-testid="fixed-universe-mode"
            onClick={() => updateDynamicUniverse({ mode: "fixed" })}
            type="button"
          >
            <ListChecks size={16} />
            固定池
          </button>
          <button
            className={dynamicMode ? "active" : ""}
            data-testid="dynamic-universe-mode"
            disabled={symbolWeighting}
            onClick={() => updateDynamicUniverse({ mode: "dynamic" })}
            type="button"
          >
            <RefreshCw size={16} />
            动态池
          </button>
        </div>

        {!dynamicMode && (
          <>
            <label className="etf-search">
              <Search size={16} />
              <input
                aria-label="搜索 ETF"
                placeholder="输入 ETF 名称、代码、分类或跟踪指数"
                value={etfQuery}
                onChange={(event) => setEtfQuery(event.target.value)}
              />
            </label>
            <div className="universe-grid">
              {etfMatches.map((profile) => {
                const checked = config.universe.includes(profile.symbol);
                return (
                  <label
                    className={checked ? "etf-option checked" : "etf-option"}
                    key={profile.symbol}
                  >
                    <input
                      checked={checked}
                      onChange={() => {
                        const universe = checked
                          ? config.universe.filter((symbol) => symbol !== profile.symbol)
                          : [...config.universe, profile.symbol];
                        onChange({ ...config, universe });
                      }}
                      type="checkbox"
                    />
                    <span>
                      <strong>{profile.name}</strong>
                      <small>
                        {profile.symbol} · {profile.category}
                      </small>
                    </span>
                  </label>
                );
              })}
            </div>
            {etfMatches.length === 0 && <div className="empty-state">没有匹配的 ETF</div>}
          </>
        )}

        {dynamicMode && (
          <div className="dynamic-universe-panel">
            <div className="control-grid dynamic-universe-controls">
              <label>
                最短历史天数
                <input
                  data-testid="universe-min-history"
                  min={20}
                  step={10}
                  type="number"
                  value={dynamicUniverse.minimumHistoryDays}
                  onChange={(event) =>
                    updateDynamicUniverse({
                      minimumHistoryDays: boundedNumber(
                        Number(event.target.value),
                        dynamicUniverse.minimumHistoryDays,
                        20,
                        1000
                      )
                    })
                  }
                />
              </label>
              <label>
                完整性窗口
                <input
                  min={20}
                  step={10}
                  type="number"
                  value={dynamicUniverse.coverageLookbackDays}
                  onChange={(event) =>
                    updateDynamicUniverse({
                      coverageLookbackDays: boundedNumber(
                        Number(event.target.value),
                        dynamicUniverse.coverageLookbackDays,
                        20,
                        1000
                      )
                    })
                  }
                />
              </label>
              <label>
                最低完整率
                <input
                  max={100}
                  min={50}
                  step={1}
                  type="number"
                  value={Math.round(dynamicUniverse.minimumCoverageRatio * 100)}
                  onChange={(event) =>
                    updateDynamicUniverse({
                      minimumCoverageRatio:
                        boundedNumber(
                          Number(event.target.value),
                          dynamicUniverse.minimumCoverageRatio * 100,
                          50,
                          100
                        ) / 100
                    })
                  }
                />
              </label>
              <label>
                流动性窗口
                <input
                  min={5}
                  step={5}
                  type="number"
                  value={dynamicUniverse.liquidityLookbackDays}
                  onChange={(event) =>
                    updateDynamicUniverse({
                      liquidityLookbackDays: boundedNumber(
                        Number(event.target.value),
                        dynamicUniverse.liquidityLookbackDays,
                        5,
                        250
                      )
                    })
                  }
                />
              </label>
              <label>
                最低成交额（亿）
                <input
                  data-testid="universe-min-amount"
                  min={0}
                  step={0.1}
                  type="number"
                  value={dynamicUniverse.minimumMedianAmount / 100_000_000}
                  onChange={(event) =>
                    updateDynamicUniverse({
                      minimumMedianAmount:
                        boundedNumber(
                          Number(event.target.value),
                          dynamicUniverse.minimumMedianAmount / 100_000_000,
                          0,
                          1000
                        ) * 100_000_000
                    })
                  }
                />
              </label>
              <label>
                池子上限
                <input
                  max={100}
                  min={1}
                  step={1}
                  type="number"
                  value={dynamicUniverse.maximumSymbols}
                  onChange={(event) =>
                    updateDynamicUniverse({
                      maximumSymbols: boundedNumber(
                        Number(event.target.value),
                        dynamicUniverse.maximumSymbols,
                        1,
                        100
                      )
                    })
                  }
                />
              </label>
              <label>
                单类上限
                <input
                  max={20}
                  min={1}
                  step={1}
                  type="number"
                  value={dynamicUniverse.maximumPerCategory}
                  onChange={(event) =>
                    updateDynamicUniverse({
                      maximumPerCategory: boundedNumber(
                        Number(event.target.value),
                        dynamicUniverse.maximumPerCategory,
                        1,
                        20
                      )
                    })
                  }
                />
              </label>
              <label>
                替换优势（%）
                <input
                  max={200}
                  min={0}
                  step={5}
                  type="number"
                  value={Math.round(dynamicUniverse.retentionBufferRatio * 100)}
                  onChange={(event) =>
                    updateDynamicUniverse({
                      retentionBufferRatio:
                        boundedNumber(
                          Number(event.target.value),
                          dynamicUniverse.retentionBufferRatio * 100,
                          0,
                          200
                        ) / 100
                    })
                  }
                />
              </label>
            </div>

            {latestUniverse && latestUniverse.selected.length > 0 ? (
              <div className="table-wrap dynamic-universe-table">
                <table>
                  <thead>
                    <tr>
                      <th>ETF</th>
                      <th>分类 / 跟踪标的</th>
                      <th>成交额中位数</th>
                      <th>数据完整率</th>
                      <th>入池原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {latestUniverse.selected.map((member) => (
                      <tr key={member.symbol}>
                        <td>
                          <strong>{member.name}</strong>
                          <small>{member.symbol}</small>
                        </td>
                        <td>
                          <strong>{member.category}</strong>
                          <small>{member.trackingIndex}</small>
                        </td>
                        <td>{formatAmount(member.medianAmount)}</td>
                        <td>{formatPercent(member.coverageRatio)}</td>
                        <td>{member.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty-state">当前没有符合条件的 ETF</div>
            )}

            {recentUniverseHistory.length > 0 && (
              <div className="table-wrap universe-history-table">
                <table>
                  <thead>
                    <tr>
                      <th>选池日期</th>
                      <th>数量</th>
                      <th>新增</th>
                      <th>移除</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentUniverseHistory.map((record) => (
                      <tr key={record.date}>
                        <td>{record.date}</td>
                        <td>{record.selected.length}</td>
                        <td>{record.added.join("、") || "-"}</td>
                        <td>{record.removed.join("、") || "-"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Section>
    </>
  );
  const factors = symbolWeighting ? <Section title="因子与筛选">
    按 ETF 代码配比不使用因子与筛选。
  </Section> : (
    <>
      {!config.rotationRules?.enabled && <Section
        title="因子权重与参数"
        action={
          <div className="inline-actions">
            <select value={factorToAdd} onChange={(event) => setFactorToAdd(event.target.value)}>
              {factorCatalog.map((factor) => (
                <option key={factor.id} value={factor.id}>
                  {factor.name}
                </option>
              ))}
            </select>
            <button
              className="text-action"
              data-testid="add-factor-button"
              onClick={() => onChange(addFactor(config, factorToAdd))}
              type="button"
            >
              <Plus size={16} />
              添加因子
            </button>
          </div>
        }
      >
        <div className="factor-controls factor-controls--parametric">
          {config.factors.map((factor) => {
            const definition = factorById.get(factor.id);
            const factorKey = factor.key ?? factor.id;
            return (
              <div className="factor-control factor-control--parametric" key={factorKey}>
                <label className="factor-toggle">
                  <input
                    checked={factor.enabled}
                    onChange={(event) =>
                      onChange(updateFactor(config, factorKey, { enabled: event.target.checked }))
                    }
                    type="checkbox"
                  />
                  <span>
                    <strong>{getFactorDisplayName(factor)}</strong>
                    <small>{factor.direction === "desc" ? "高优先" : "低优先"}</small>
                  </span>
                </label>
                <div className="inline-actions inline-actions--compact">
                  <label>
                    方向
                    <select
                      value={factor.direction}
                      onChange={(event) =>
                        onChange(
                          updateFactor(config, factorKey, {
                            direction: event.target.value as FactorDirection
                          })
                        )
                      }
                    >
                      <option value="desc">高优先</option>
                      <option value="asc">低优先</option>
                    </select>
                  </label>
                  <button
                    className="icon-action"
                    onClick={() => onChange(duplicateFactor(config, factor))}
                    title="复制因子"
                    type="button"
                  >
                    <Copy size={16} />
                  </button>
                  <button
                    className="icon-action danger"
                    disabled={config.factors.length <= 1}
                    onClick={() => onChange(removeFactor(config, factorKey))}
                    title="删除因子"
                    type="button"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
                <label>
                  权重
                  <input
                    max={1}
                    min={0}
                    step={0.01}
                    type="range"
                    value={factor.weight}
                    onChange={(event) =>
                      onChange(
                        updateFactor(config, factorKey, {
                          weight: boundedNumber(
                            Number(event.target.value),
                            factor.weight,
                            0,
                            1
                          )
                        })
                      )
                    }
                  />
                  <small>{(factor.weight * 100).toFixed(0)}%</small>
                </label>
                {definition?.paramSchema?.map((param) => {
                  const currentValue =
                    typeof factor.params?.[param.key] === "number"
                      ? (factor.params[param.key] as number)
                      : Number(definition.defaultParams[param.key]);
                  return (
                    <label key={param.key}>
                      {param.label}
                      <input
                        max={param.max}
                        min={param.min}
                        step={param.step}
                        type="number"
                        value={currentValue}
                        onChange={(event) =>
                          onChange(
                            updateFactorParam(
                              config,
                              factorKey,
                              param.key,
                              boundedNumber(
                                Number(event.target.value),
                                currentValue,
                                param.min,
                                param.max
                              )
                            )
                          )
                        }
                      />
                    </label>
                  );
                })}
              </div>
            );
          })}
        </div>
      </Section>}

      <Section
        title="筛选条件"
        action={
          <button
            className="text-action"
            data-testid="add-filter-button"
            onClick={() =>
              onChange({ ...config, filters: [...config.filters, createFilterRule(config.filters.length)] })
            }
            type="button"
          >
            <Plus size={16} />
            添加条件
          </button>
        }
      >
        <div className="filter-list">
          {config.filters.map((filter, index) => {
            const filterKey = filter.key ?? `${filter.factorId}-${index}`;
            const definition = factorById.get(filter.factorId);
            const currentWindow =
              typeof filter.params?.window === "number"
                ? (filter.params.window as number)
                : Number(definition?.defaultParams.window ?? 20);

            return (
              <div className="filter-row" key={filterKey}>
                <label>
                  因子
                  <select
                    value={filter.factorId}
                    onChange={(event) => {
                      const nextDefinition = factorById.get(event.target.value);
                      onChange(
                        updateFilter(config, filterKey, {
                          factorId: event.target.value,
                          params: { ...(nextDefinition?.defaultParams ?? {}) }
                        })
                      );
                    }}
                  >
                    {factorCatalog.map((factor) => (
                      <option key={factor.id} value={factor.id}>
                        {factor.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  条件
                  <select
                    value={filter.operator}
                    onChange={(event) =>
                      onChange(
                        updateFilter(config, filterKey, {
                          operator: event.target.value as FilterOperator
                        })
                      )
                    }
                  >
                    <option value=">=">大于等于</option>
                    <option value=">">大于</option>
                    <option value="<=">小于等于</option>
                    <option value="<">小于</option>
                    <option value="between">区间</option>
                  </select>
                </label>
                <label>
                  数值
                  <input
                    step={0.01}
                    type="number"
                    value={filter.value}
                    onChange={(event) =>
                      onChange(
                        updateFilter(config, filterKey, {
                          value: Number(event.target.value)
                        })
                      )
                    }
                  />
                </label>
                {filter.operator === "between" && (
                  <label>
                    上限
                    <input
                      step={0.01}
                      type="number"
                      value={filter.value2 ?? filter.value}
                      onChange={(event) =>
                        onChange(
                          updateFilter(config, filterKey, {
                            value2: Number(event.target.value)
                          })
                        )
                      }
                    />
                  </label>
                )}
                {definition?.paramSchema?.map((param) => (
                  <label key={param.key}>
                    {param.label}
                    <input
                      max={param.max}
                      min={param.min}
                      step={param.step}
                      type="number"
                      value={currentWindow}
                      onChange={(event) =>
                        onChange(
                          updateFilterParam(
                            config,
                            filterKey,
                            param.key,
                            boundedNumber(
                              Number(event.target.value),
                              currentWindow,
                              param.min,
                              param.max
                            )
                          )
                        )
                      }
                    />
                  </label>
                ))}
                <button
                  className="icon-action danger"
                  onClick={() => onChange(removeFilter(config, filterKey))}
                  title="删除条件"
                  type="button"
                >
                  <Trash2 size={16} />
                </button>
              </div>
            );
          })}
        </div>
      </Section>
    </>
  );

  return (
    <>
      <SettingsPanel id="rules" active={view}>{rules}</SettingsPanel>
      <SettingsPanel id="universe" active={view}>{universe}</SettingsPanel>
      <SettingsPanel id="factors" active={view}>{factors}</SettingsPanel>
    </>
  );
}

function CompositeStrategyEditor({
  config,
  strategies,
  result,
  onChange
}: {
  config: CompositeStrategyConfig;
  strategies: StrategyConfig[];
  result: BacktestResult;
  onChange: (config: StrategyConfig) => void;
}) {
  const bases = baseStrategies(strategies);

  return (
    <>
      <Section
        title="组合策略"
        action={<span className="section-note">累计收益 {formatPercent(result.metrics.totalReturn)}</span>}
      >
        <div className="control-grid">
          <label>
            策略名称
            <input
              value={config.name}
              onChange={(event) => onChange({ ...config, name: event.target.value })}
            />
          </label>
        </div>
      </Section>

      <Section
        title="子策略权重"
        action={<span className="section-note">{config.components.length} 个已组合</span>}
      >
        <div className="component-list">
          {bases.map((strategy) => {
            const component = config.components.find(
              (item) => item.strategyId === strategy.id
            );
            return (
              <div className="component-row" key={strategy.id}>
                <label className="factor-toggle">
                  <input
                    checked={Boolean(component)}
                    onChange={(event) =>
                      onChange(upsertComponent(config, strategy.id, event.target.checked))
                    }
                    type="checkbox"
                  />
                  <span>
                    <strong>{strategy.name}</strong>
                    <small>{strategy.description}</small>
                  </span>
                </label>
                <label className="component-weight-control">
                  权重
                  <input
                    disabled={!component}
                    max={1}
                    min={0}
                    step={0.01}
                    type="range"
                    value={component?.weight ?? 0}
                    onChange={(event) =>
                      onChange(
                        updateComponentWeight(
                          config,
                          strategy.id,
                          boundedNumber(Number(event.target.value), component?.weight ?? 0, 0, 1)
                        )
                      )
                    }
                  />
                  <input
                    disabled={!component}
                    max={1}
                    min={0}
                    step={0.01}
                    type="number"
                    value={component?.weight ?? 0}
                    onChange={(event) =>
                      onChange(
                        updateComponentWeight(
                          config,
                          strategy.id,
                          boundedNumber(Number(event.target.value), component?.weight ?? 0, 0, 1)
                        )
                      )
                    }
                  />
                  <small>{((component?.weight ?? 0) * 100).toFixed(0)}%</small>
                </label>
              </div>
            );
          })}
        </div>
      </Section>
    </>
  );
}

const baseViews: { id: SettingsView; label: string }[] = [
  { id: "rules", label: "策略规则" },
  { id: "universe", label: "ETF 池" },
  { id: "factors", label: "因子与筛选" },
  { id: "backtest", label: "回测设置" }
];

export function StrategyLab({
  config,
  result,
  profiles,
  strategies,
  onChange,
  onViewBacktest
}: {
  config: StrategyConfig;
  result: BacktestResult;
  profiles: EtfProfile[];
  strategies: StrategyConfig[];
  onChange: (config: StrategyConfig) => void;
  onViewBacktest?: () => void;
}) {
  const [view, setView] = useState<SettingsView>("rules");
  const isComposite = config.kind === "composite";
  const views = isComposite
    ? [{ id: "rules" as const, label: "组合配置" }, baseViews[3]]
    : baseViews;
  const activeView = views.some(({ id }) => view === id) ? view : "rules";

  return (
    <div className="lab-grid">
      <div className="settings-toolbar">
        <nav className="settings-nav" aria-label="策略配置分区">
          {views.map(({ id, label }) => (
            <button
              aria-controls={`settings-${id}`}
              aria-current={activeView === id ? "true" : undefined}
              className="settings-nav__button"
              id={`settings-button-${id}`}
              key={id}
              onClick={() => setView(id)}
              type="button"
            >
              {label}
            </button>
          ))}
        </nav>
        {onViewBacktest && (
          <button className="settings-backtest-action" onClick={onViewBacktest} type="button">
            查看回测结果 <ArrowRight size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      {isComposite ? (
        <SettingsPanel id="rules" active={activeView}>
          <CompositeStrategyEditor
            config={config}
            onChange={onChange}
            result={result}
            strategies={strategies}
          />
        </SettingsPanel>
      ) : (
        <BaseStrategyEditor
          config={config}
          onChange={onChange}
          profiles={profiles}
          result={result}
          view={activeView}
        />
      )}
      <SettingsPanel id="backtest" active={activeView}>
        <Section title="区间与基准">
          <div className="control-grid">
            <BacktestSettingsControls config={config} onChange={onChange} profiles={profiles} />
          </div>
        </Section>
        <Section title="资金与成交">
          <ExecutionSettingsControls config={config} onChange={onChange} />
        </Section>
      </SettingsPanel>
    </div>
  );
}
