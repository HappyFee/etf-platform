export type FactorDirection = "asc" | "desc";

export type FactorCategory =
  | "momentum"
  | "trend"
  | "risk"
  | "liquidity"
  | "quality";

export type FilterOperator = ">" | ">=" | "<" | "<=" | "between";

export type RebalanceFrequency = "daily" | "weekly" | "monthly" | "interval";

export type WeightingMethod = "equal" | "score" | "fixed" | "symbol";

export type ExecutionPrice = "next_open" | "next_close";

export interface MarketBar {
  estimatedAmount?: boolean;
  unsafeTransition?: boolean;
  symbol: string;
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
}

export interface EtfProfile {
  symbol: string;
  name: string;
  exchange: "SH" | "SZ";
  category: string;
  trackingIndex: string;
  expenseRatio: number;
  listedDate?: string;
  assetSize?: number;
  discoveredAt?: string;
}

export type UniverseMode = "fixed" | "dynamic";

export interface DynamicUniverseConfig {
  mode: UniverseMode;
  minimumHistoryDays: number;
  coverageLookbackDays: number;
  minimumCoverageRatio: number;
  liquidityLookbackDays: number;
  minimumMedianAmount: number;
  maximumSymbols: number;
  maximumPerCategory: number;
  retentionBufferRatio: number;
  excludedCategories: string[];
}

export interface UniverseMembershipSnapshot {
  date: string;
  symbols: string[];
}

export type UniverseRejectionReason =
  | "excluded-category"
  | "unsupported-product"
  | "insufficient-history"
  | "insufficient-coverage"
  | "insufficient-liquidity"
  | "duplicate-exposure"
  | "category-cap"
  | "universe-cap";

export interface UniverseSelectionMember {
  symbol: string;
  name: string;
  category: string;
  trackingIndex: string;
  historyDays: number;
  coverageRatio: number;
  medianAmount: number;
  expenseRatio: number;
  retained: boolean;
  reason: string;
}

export interface UniverseSelectionRecord {
  date: string;
  selected: UniverseSelectionMember[];
  added: string[];
  removed: string[];
  eligibleCount: number;
  rejectedCounts: Partial<Record<UniverseRejectionReason, number>>;
  usedHistoricalMembershipFallback: boolean;
}

export type FactorParams = Record<string, number | string | boolean>;

export interface FactorSelection {
  key?: string;
  id: string;
  enabled: boolean;
  weight: number;
  direction: FactorDirection;
  params?: FactorParams;
}

export interface FilterRule {
  key?: string;
  factorId: string;
  operator: FilterOperator;
  value: number;
  value2?: number;
  params?: FactorParams;
}

export interface RebalanceConfig {
  frequency: RebalanceFrequency;
  intervalDays?: number;
  weeklyDay?: number;
  monthlyDay?: number;
}

export interface PortfolioConfig {
  topN: number;
  investedWeight?: number;
  weighting: WeightingMethod;
  fixedWeights?: number[];
  symbolWeights?: Record<string, number>;
}

export interface RotationRules {
  ranking?: "return" | "trend";
  enabled: boolean;
  window: number;
  buy: {
    rankFrom: number;
    rankTo: number;
    minReturn?: number;
    maxReturn?: number;
    maxNewPositions: number;
  };
  sell: {
    rankBelow?: number;
    returnBelow?: number;
    returnAbove?: number;
    match: "any" | "all";
  };
}

export interface RiskConfig {
  cashReturnAnnual: number;
  maxPositionWeight?: number;
  minCashWeight?: number;
  cashReplacementSymbol?: string;
}

export interface ExecutionConfig {
  price: ExecutionPrice;
  slippageBps: number;
  initialCapital?: number;
  minimumCommission?: number;
  rebalanceBand?: number;
  maxParticipationRate?: number;
  priceLimitThreshold?: number;
}

export interface BacktestSettings {
  benchmarkSymbol?: string;
  backtestStartDate?: string;
  backtestEndDate?: string;
}

export interface BaseStrategyConfig extends BacktestSettings {
  kind: "base";
  id: string;
  name: string;
  description: string;
  universe: string[];
  universeSelection?: DynamicUniverseConfig;
  rotationRules?: RotationRules;
  factors: FactorSelection[];
  filters: FilterRule[];
  rebalance: RebalanceConfig;
  portfolio: PortfolioConfig;
  transactionCostBps: number;
  execution?: ExecutionConfig;
  risk: RiskConfig;
}

export interface StrategyComponent {
  strategyId: string;
  weight: number;
}

export interface CompositeStrategyConfig extends BacktestSettings {
  kind: "composite";
  id: string;
  name: string;
  description: string;
  components: StrategyComponent[];
  transactionCostBps: number;
  execution?: ExecutionConfig;
  risk: RiskConfig;
}

export type StrategyConfig = BaseStrategyConfig | CompositeStrategyConfig;

export interface FactorContext {
  bars: MarketBar[];
  index: number;
  params: FactorParams;
}

export interface FactorDefinition {
  id: string;
  name: string;
  category: FactorCategory;
  description: string;
  defaultDirection: FactorDirection;
  defaultParams: FactorParams;
  paramSchema?: Array<{
    key: string;
    label: string;
    min: number;
    max: number;
    step: number;
  }>;
  compute: (context: FactorContext) => number | null;
}

export interface FactorScoreDetail {
  raw: number | null;
  normalized: number;
  direction: FactorDirection;
  weight: number;
}

export interface EvaluationRow {
  periodReturn?: number;
  trendScore?: number;
  rSquared?: number;
  symbol: string;
  name: string;
  category: string;
  score: number;
  passesFilters: boolean;
  factorScores: Record<string, FactorScoreDetail>;
  filterValues: Record<string, number | null>;
}

export interface EvaluationResult {
  incomplete?: boolean;
  date: string;
  rows: EvaluationRow[];
  warnings: string[];
}

export interface Holding {
  symbol: string;
  name: string;
  weight: number;
}

export interface EquityPoint {
  date: string;
  equity: number;
  dailyReturn: number;
  drawdown: number;
  benchmarkEquity?: number;
  excessReturn?: number;
}

export interface SimulatedOrder {
  symbol: string;
  side: "buy" | "sell";
  requestedNotional: number;
  filledNotional: number;
  referencePrice?: number;
  commission: number;
  slippage: number;
  reason?: string;
}

export interface RebalanceEvent {
  orders?: SimulatedOrder[];
  cashAfter?: number;
  date: string;
  signalDate?: string;
  tradeDate?: string;
  holdings: Holding[];
  rankings: EvaluationRow[];
  turnover: number;
  tradedWeight?: number;
  costBps?: number;
  slippageBps?: number;
  costRate?: number;
  commissionAmount?: number;
  fillRate?: number;
  constraintCount?: number;
  universeSymbols?: string[];
}

export interface BacktestMetrics {
  totalReturn: number;
  annualizedReturn: number;
  annualizedVolatility: number;
  maxDrawdown: number;
  sharpe: number;
  calmar: number;
  winRate: number;
  rebalanceCount: number;
  averageTurnover: number;
  benchmarkTotalReturn?: number;
  excessAnnualizedReturn?: number;
  informationRatio?: number;
}

export interface BenchmarkResult {
  name: string;
  equityCurve: EquityPoint[];
  metrics: BacktestMetrics;
}

export interface DataQualitySymbol {
  symbol: string;
  name: string;
  startDate: string;
  latestDate: string;
  barCount: number;
  missingDays: number;
  coverageRatio: number;
  averageAmount: number;
  warnings: string[];
}

export interface DataQualityReport {
  latestDate: string;
  earliestDate: string;
  symbolCount: number;
  staleSymbols: string[];
  estimatedAmountSymbols: string[];
  symbols: DataQualitySymbol[];
  warnings: string[];
}

export interface RobustnessCase {
  name: string;
  totalReturn: number;
  annualizedReturn: number;
  maxDrawdown: number;
  sharpe: number;
}

export interface RobustnessReport {
  cases: RobustnessCase[];
  summary: string;
}

export interface ValidationSegment {
  filledRebalances?: number;
  startDate: string;
  endDate: string;
  totalReturn: number;
  annualizedReturn: number;
  maxDrawdown: number;
  sharpe: number;
}

export interface ValidationCheck {
  label: string;
  status: "pass" | "warn";
  detail: string;
}

export interface ValidationReport {
  splitDate: string;
  inSample?: ValidationSegment;
  outOfSample?: ValidationSegment;
  status: "stable" | "mixed" | "weak" | "unavailable";
  summary: string;
  checks: ValidationCheck[];
}

export interface LatestSignal {
  decision?: "DATA_INVALID" | "NOT_SCHEDULED" | "VALID_NO_CANDIDATE" | "TARGET";
  date: string;
  holdings: Holding[];
  rankings: EvaluationRow[];
  nextRebalanceHint: string;
  universe?: UniverseSelectionRecord;
  scheduled?: boolean;
  simulatedHoldings?: Holding[];
}

export interface BacktestResult {
  equityCurve: EquityPoint[];
  rebalances: RebalanceEvent[];
  metrics: BacktestMetrics;
  benchmark?: BenchmarkResult;
  latestSignal: LatestSignal;
  universeHistory?: UniverseSelectionRecord[];
  warnings: string[];
}

export interface BacktestSnapshot {
  version: 1;
  id: string;
  strategyId: string;
  strategyName: string;
  createdAt: string;
  dataSource: string;
  dataLatestDate: string;
  config: StrategyConfig;
  metrics: BacktestMetrics;
  equityCurve: EquityPoint[];
  benchmarkName?: string;
  engineVersion?: string;
  dataGeneratedAt?: string;
  fillLedger?: Array<{
    signalDate?: string;
    tradeDate?: string;
    cashAfter?: number;
    orders: SimulatedOrder[];
  }>;
  universeHistory?: UniverseSelectionRecord[];
  warnings: string[];
}
