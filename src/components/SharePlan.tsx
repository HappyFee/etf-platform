import { useState } from "react";
import { parseBrokerRows, sizeSharePlan } from "../core/sharePlan";
import type { Holding } from "../core/types";

export function SharePlan({ holdings }: { holdings: Holding[] }) {
  const [cash, setCash] = useState("");
  const [rate, setRate] = useState("");
  const [minimum, setMinimum] = useState("");
  const [rows, setRows] = useState("");
  const [enabled, setEnabled] = useState(false);
  let result: ReturnType<typeof sizeSharePlan> | undefined;
  let error = "";
  if (enabled) {
    try {
      if ([cash, rate, minimum].some(value => !value.trim())) throw new Error("三项资金及费率均须由券商账户确认后填写。");
      result = sizeSharePlan({ cash: Number(cash), feeBps: Number(rate), minimumCommission: Number(minimum),
        rows: parseBrokerRows(rows), targets: holdings });
    } catch (e) { error = e instanceof Error ? e.message : "输入无法核对。"; }
  }
  return (
    <details>
      <summary>手动核对份额（本页试算，不保存、不下单）</summary>
      <p>仅输入这套策略专用资金与相应持仓，勿填账号。价格用券商端不复权参考限价，并自行确认合法价格范围、当时交易状态及可卖份额。预计回款不属于已确认可用资金。</p>
      <label>可用现金（元） <input type="number" min="0" value={cash} onChange={e => setCash(e.target.value)} /></label>
      <label>佣金（bps） <input type="number" min="0" value={rate} onChange={e => setRate(e.target.value)} /></label>
      <label>最低佣金（元） <input type="number" min="0" value={minimum} onChange={e => setMinimum(e.target.value)} /></label>
      <label>每行：代码,持有份额,可卖份额,不复权限价,可交易或不可交易[,估值价,策略或忽略]
        <textarea rows={4} value={rows} placeholder={holdings.map(h => `${h.symbol},0,0,请填写,可交易`).join("\n")}
          onChange={e => setRows(e.target.value)} /></label>
      <label><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
        我核对过当前报价与券商可卖数量（不使用站内复权价）</label>
      {error && <p role="alert">{error}</p>}
      {result && <div className="table-wrap">
        <table>
          <thead><tr><th>代码</th><th>方向</th><th>目标差额（份）</th><th>确认可用（份）</th><th>假设卖成后（份）</th><th>原因</th></tr></thead>
          <tbody>{result.orders.map((o,i) => <tr key={`${o.symbol}-${o.direction}`}><td>{o.symbol}</td>
            <td>{o.direction}</td><td>{o.requested}</td><td>{o.quantity}</td><td>{result.projected.orders[i].quantity}</td><td>{o.note ?? "仅按手工输入估算"}</td></tr>)}</tbody>
        </table>
        <p>买入后预计剩余可用现金：{result.remainingCash.toFixed(2)} 元。不代表能够成交。</p>
      </div>}
    </details>
  );
}
