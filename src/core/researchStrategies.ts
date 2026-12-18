import type { BaseStrategyConfig, StrategyConfig } from "./types";
import { researchCodes } from "./dataSource";

export const researchPresets: BaseStrategyConfig[] = [
  {
    "kind": "base",
    "id": "research-fixed",
    "name": "全天候固定配比（研究）",
    "description": "四资产月末调仓：沪深300、标普500、十年国债、黄金，固定配比 20/20/40/20。",
    "universe": [
      "510300",
      "513500",
      "511260",
      "518880"
    ],
    "factors": [],
    "filters": [],
    "rebalance": {
      "frequency": "monthly",
      "monthlyDay": 31
    },
    "portfolio": {
      "weighting": "symbol",
      "topN": 4,
      "symbolWeights": {
        "510300": 0.2,
        "511260": 0.4,
        "513500": 0.2,
        "518880": 0.2
      }
    },
    "transactionCostBps": 15,
    "execution": {
      "price": "next_open",
      "slippageBps": 0,
      "minimumCommission": 0,
      "priceLimitThreshold": 0,
      "maxParticipationRate": 0,
      "initialCapital": 100000
    },
    "benchmarkSymbol": "510300",
    "risk": {
      "cashReturnAnnual": 0
    },
    "backtestStartDate": "2021-08-02"
  },
  {
    "kind": "base",
    "id": "research-rotation",
    "name": "四资产动量（研究）",
    "description": "在同一四资产池按 126 个交易日动量月末排序，持有前两只正动量资产。",
    "universe": [
      "510300",
      "513500",
      "511260",
      "518880"
    ],
    "factors": [],
    "filters": [],
    "rebalance": {
      "frequency": "monthly",
      "monthlyDay": 31
    },
    "portfolio": {
      "weighting": "equal",
      "topN": 2
    },
    "transactionCostBps": 15,
    "execution": {
      "price": "next_open",
      "slippageBps": 0,
      "minimumCommission": 0,
      "priceLimitThreshold": 0,
      "maxParticipationRate": 0,
      "initialCapital": 100000
    },
    "benchmarkSymbol": "510300",
    "risk": {
      "cashReturnAnnual": 0,
      "maxPositionWeight": 0.5
    },
    "backtestStartDate": "2021-08-02",
    "rotationRules": {
      "enabled": true,
      "window": 126,
      "buy": {
        "rankFrom": 1,
        "rankTo": 2,
        "minReturn": 1e-08,
        "maxNewPositions": 2
      },
      "sell": {
        "rankBelow": 2,
        "returnBelow": 1e-08,
        "match": "any"
      }
    }
  }
];

export function usesResearchSymbols(config: StrategyConfig, book: StrategyConfig[], seen = new Set<string>()): boolean {
  if (seen.has(config.id)) return false;
  seen.add(config.id);
  if (config.kind === "base") return researchCodes.some(code =>
    config.universe.includes(code) || config.benchmarkSymbol === code || config.risk.cashReplacementSymbol === code);
  return config.components.some(({ strategyId }) => {
    const child = book.find(s => s.id === strategyId);
    return child ? usesResearchSymbols(child, book, seen) : false;
  });
}
