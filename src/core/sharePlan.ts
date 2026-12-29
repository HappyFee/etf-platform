import type { Holding } from "./types";

export interface BrokerRow {
  symbol: string;
  quantity: number;
  sellable: number;
  rawPrice: number;
  markPrice?: number;
  managed?: boolean;
  status: "可交易" | "不可交易";
}

export interface SharePlanInput {
  cash: number;
  feeBps: number;
  minimumCommission: number;
  rows: BrokerRow[];
  targets: Holding[];
}

export interface ShareEstimate {
  symbol: string;
  direction: "买" | "卖";
  requested: number;
  quantity: number;
  price: number;
  commission: number;
  note?: string;
}

export function parseBrokerRows(text: string): BrokerRow[] {
  return text.trim().split(/\r?\n/).filter(Boolean).map((line, index) => {
    const parts = line.trim().split(/[，,\t ]+/);
    const [symbol, quantity, sellable, rawPrice, status, markPrice, scope] = parts;
    if (parts.length < 5 || parts.length > 7 || (scope && !["策略","忽略"].includes(scope)) || (status !== "可交易" && status !== "不可交易"))
      throw new Error(`第 ${index + 1} 行应为：代码,持有份额,可卖份额,不复权限价,交易状态。`);
    return { symbol, quantity: Number(quantity), sellable: Number(sellable), rawPrice: Number(rawPrice), status,
      markPrice:markPrice ? Number(markPrice) : undefined, managed:scope!=="忽略" };
  });
}

function sizeScenario(input: SharePlanInput, includeProceeds: boolean) {
  const { cash, targets, feeBps, minimumCommission } = input;
  const rows = input.rows.filter(r => r.managed !== false);
  if (new Set(targets.map(t => t.symbol)).size !== targets.length ||
      targets.some(t => !Number.isFinite(t.weight) || t.weight < 0) ||
      targets.reduce((s,t) => s + t.weight, 0) > 1 + 1e-10) throw new Error("目标代码重复或权重无效");
  if (![cash, feeBps, minimumCommission].every(x => Number.isFinite(x) && x >= 0))
    throw new Error("请填写有效的现金、佣金费率和最低佣金。");
  const bySymbol = new Map<string, BrokerRow>();
  for (const row of rows) {
    if (!/^\d{6}$/.test(row.symbol) || bySymbol.has(row.symbol) ||
        !Number.isSafeInteger(row.quantity) || row.quantity < 0 ||
        !Number.isSafeInteger(row.sellable) || row.sellable < 0 || row.sellable > row.quantity ||
        (row.markPrice !== undefined && (!Number.isFinite(row.markPrice) || row.markPrice <= 0)) ||
        !Number.isFinite(row.rawPrice) || row.rawPrice <= 0 ||
        Math.abs(row.rawPrice * 1000 - Math.round(row.rawPrice * 1000)) > 1e-6)
      throw new Error(`${row.symbol} 的代码、份额、可卖份额或 0.001 元价格档位无效。`);
    bySymbol.set(row.symbol, row);
  }
  if (targets.some(t => !bySymbol.has(t.symbol))) throw new Error("每个计划标的都需要输入券商端原始价格和持仓。");
  const nav = cash + rows.reduce((total, row) => total + row.quantity * (row.markPrice ?? row.rawPrice), 0);
  if (!Number.isFinite(nav) || nav <= 0) throw new Error("策略专用资产金额必须大于零。");
  const targetMap = new Map(targets.map(target => [target.symbol, target.weight]));
  const desired = (row: BrokerRow) => Math.floor(
    nav * Math.max(0, targetMap.get(row.symbol) ?? 0) / row.rawPrice / 100
  ) * 100;
  const rate = feeBps / 1e4;
  const fee = (notional: number) => notional > 0 ? Math.ceil(Math.max(minimumCommission, notional * rate) * 100) / 100 : 0;
  const orders: ShareEstimate[] = [];
  for (const row of rows) {
    const requested = Math.max(0, row.quantity - desired(row));
    if (!requested) continue;
    const capped = Math.min(requested, row.sellable);
    // Conservative: only model whole lots; check odd-lot sale rules in the broker terminal.
    const fillable = row.status === "可交易" ? Math.floor(capped / 100) * 100 : 0;
    const quantity = fillable * row.rawPrice > fee(fillable * row.rawPrice) ? fillable : 0;
    orders.push({ symbol: row.symbol, direction: "卖", requested, quantity, price: row.rawPrice,
      commission: fee(quantity * row.rawPrice),
      note: quantity < requested ? "停牌、可卖份额、整手或最低费用限制" : "卖出回款未用于本次买入预算" });
  }
  const reserve = nav * Math.max(0,1-targets.reduce((s,h)=>s+h.weight,0));
  const proceeds = orders.reduce((sum,o)=>sum+o.price*o.quantity-o.commission,0);
  let remainingCash = cash + (includeProceeds ? proceeds : 0);
  for (const target of targets) {
    const row = bySymbol.get(target.symbol)!;
    const requested = Math.max(0, desired(row) - row.quantity);
    if (!requested) continue;
    let lotsLow = 0, lotsHigh = row.status === "可交易" ? Math.floor(requested / 100) : 0;
    while (lotsLow < lotsHigh) {
      const mid = Math.ceil((lotsLow + lotsHigh) / 2);
      const amount = mid * 100 * row.rawPrice;
      if (amount + fee(amount) <= remainingCash - reserve + 1e-8) lotsLow = mid;
      else lotsHigh = mid - 1;
    }
    const quantity = lotsLow * 100;
    const amount = quantity * row.rawPrice;
    const commission = fee(amount);
    remainingCash = Math.max(0, remainingCash - amount - commission);
    orders.push({ symbol: row.symbol, direction: "买", requested, quantity, price: row.rawPrice,
      commission, note: quantity < requested ? "停牌、整手或实际可用现金限制" : undefined });
  }
  return { nav, orders, remainingCash };
}
export function sizeSharePlan(input: SharePlanInput) {
  const confirmed = sizeScenario(input,false);
  const projected = sizeScenario(input,true);
  return {...confirmed, projected};
}
