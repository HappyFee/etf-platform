import type { MarketBar } from "./types";

// A price-only/NAV-shaped row is not a traded exchange bar.
export function isTradedBar(bar: MarketBar | null | undefined): bar is MarketBar {
  return Boolean(bar && [bar.open, bar.high, bar.low, bar.close, bar.volume, bar.amount]
    .every(value => Number.isFinite(value) && value > 0) &&
    bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close));
}
