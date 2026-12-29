// Paired, local-only diagnostics. No optimization or parameter selection.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "vite";

const bytes = await readFile("public/data/a-share-etf-bars.generated.json");
const vite = await createServer({configFile:false,envFile:false,appType:"custom",
  server:{middlewareMode:true,hmr:false,watch:null}});
try {
  const {loadGeneratedDataset} = await vite.ssrLoadModule("/src/core/dataSource.ts");
  const {runBacktest} = await vite.ssrLoadModule("/src/core/backtest.ts");
  const {defaultStrategy} = await vite.ssrLoadModule("/src/core/defaultStrategy.ts");
  const {defaultRotationRules} = await vite.ssrLoadModule("/src/core/rotation.ts");
  const data = await loadGeneratedDataset(async () => new Response(bytes));
  if (!data) throw Error("Invalid local archive");
  const cases = [];
  for (const [cost,band] of [[1,0],[2,0],[1,0.01],[2,0.01]]) {
    for (const ranking of ["return","trend"]) {
      const config = {...defaultStrategy,filters:[],rotationRules:{...defaultRotationRules, ranking},
        transactionCostBps:defaultStrategy.transactionCostBps * cost,
        execution:{...defaultStrategy.execution,price:"next_open",rebalanceBand:band,
          slippageBps:defaultStrategy.execution.slippageBps * cost,
          minimumCommission:defaultStrategy.execution.minimumCommission * cost}};
      const {metrics,equityCurve,rebalances,warnings,latestSignal} = runBacktest({...data,config});
      if (!equityCurve.length || !rebalances.length || latestSignal.decision==="DATA_INVALID")
        throw Error("Cannot compare: "+warnings.slice(0,3).join("; "));
      if (rebalances.some(r => !r.signalDate || r.signalDate >= r.date)) throw Error("Invalid execution date");
      const orders = rebalances.flatMap(r => r.orders??[]);
      cases.push({ranking,cost,band,from:equityCurve[0].date,to:equityCurve.at(-1).date,
        annual:metrics.annualizedReturn,drawdown:metrics.maxDrawdown,sharpe:metrics.sharpe,
        turnover:metrics.averageTurnover,orders:orders.filter(o=>o.filledNotional>0).length,
        commission:orders.reduce((s,o)=>s+o.commission,0),skipped:warnings.filter(w=>w.includes("排名数据不完整")).length});
    }
  }
  console.log(JSON.stringify({sha256:createHash("sha256").update(bytes).digest("hex"),
    universe:defaultStrategy.universe,cases},null,2));
} finally {
  await vite.close();
}
