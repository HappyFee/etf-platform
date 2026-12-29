import { AlertTriangle, CheckCircle2 } from "lucide-react";
import type { SignalReadiness } from "../core/signalReadiness";
import type { BacktestResult } from "../core/types";
import { SharePlan } from "./SharePlan";
import { EmptyState, formatPercent, Section, withCashHolding } from "./ui";

export function SignalPanel({
  result,
  readiness,
  compact = false
}: {
  result: BacktestResult;
  readiness: SignalReadiness;
  compact?: boolean;
}) {
  const topRankings = result.latestSignal.rankings.slice(0, compact ? 6 : 12);
  const trendRanking = topRankings[0]?.trendScore !== undefined;
  const displayHoldings = readiness.status === "paper" ? withCashHolding(result.latestSignal.holdings) : [];

  return (
    <Section
      title={compact ? "最新信号" : "信号跟踪"}
      action={<span className="section-note">{result.latestSignal.date}</span>}
    >
      <div className="signal-layout">
        <div className="holdings-panel">
          <h3>{readiness.label}</h3>
          <p data-testid="signal-readiness" data-status={readiness.status}>{readiness.reason}</p>
          {readiness.window && <small>{readiness.window}</small>}
          {readiness.availableSince && <small> · 行情生成 {new Date(readiness.availableSince).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}（北京时间）</small>}
          {readiness.missing.length > 0 && <p>缺少有效行情：{readiness.missing.join("、")}</p>}
          {displayHoldings.length === 0 ? (
            <EmptyState>当前没有可展示的模拟调仓目标。这不代表实盘空仓。</EmptyState>
          ) : (
            <div className="holding-list">
              {displayHoldings.map((holding) => (
                <div className="holding-row" key={holding.symbol}>
                  <span>
                    <strong>{holding.name}</strong>
                    <small>{holding.symbol}</small>
                  </span>
                  <b>{formatPercent(holding.weight, 0)}</b>
                </div>
              ))}
            </div>
          )}
          <div className="next-rebalance">
            <CheckCircle2 size={16} />
            {readiness.status === "paper" ? "仅供模拟，不是实盘委托" : "不生成交易指令"}
          </div>
          {!compact && readiness.status === "paper" && (
            <SharePlan key={`${result.latestSignal.date}-${readiness.availableSince}-${JSON.stringify(result.latestSignal.holdings)}`}
              holdings={result.latestSignal.holdings} />
          )}
          {!compact && result.latestSignal.simulatedHoldings && (
            <details><summary>查看回测模拟持仓（非券商账户）</summary>
              <ul>{withCashHolding(result.latestSignal.simulatedHoldings).map(h =>
                <li key={h.symbol}>{h.name} {formatPercent(h.weight, 1)}</li>)}</ul>
            </details>
          )}
        </div>

        <div className="ranking-panel">
          <h3>观察排名（非交易指令）</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>排名</th>
                  <th>ETF</th>
                  <th>{trendRanking ? "趋势分 / R²" : "类别"}</th>
                  <th>{topRankings.some(row => row.periodReturn !== undefined) ? "区间涨幅" : "得分"}</th>
                </tr>
              </thead>
              <tbody>
                {topRankings.map((row, index) => (
                  <tr key={row.symbol}>
                    <td>{index + 1}</td>
                    <td>
                      <strong>{row.name}</strong>
                      <small>{row.symbol}</small>
                    </td>
                    <td>{trendRanking ? <>{row.trendScore?.toFixed(3)}<small>R² {row.rSquared?.toFixed(3)}</small></> : row.category}</td>
                    <td>{row.periodReturn !== undefined ? formatPercent(row.periodReturn) : row.score.toFixed(3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {result.warnings.length > 0 && (
        <div className="warning-list">
          {result.warnings.slice(0, 4).map((warning) => (
            <span key={warning}>
              <AlertTriangle size={15} />
              {warning}
            </span>
          ))}
        </div>
      )}
    </Section>
  );
}
