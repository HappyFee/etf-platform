import { etfProfiles, marketBars } from "./sampleData";
import { isTradedBar } from "./marketQuality";
import type {
  EtfProfile,
  MarketBar,
  UniverseMembershipSnapshot
} from "./types";

export interface MarketDataset {
  source: string;
  generatedAt: string;
  latestDate?: string;
  nextTradingDate?: string;
  expectedLatestDate?: string;
  discoveryMode?: string;
  providers?: Record<string, string>;
  requestedSymbols?: string[];
  succeededSymbols?: string[];
  failedSymbols?: Record<string, string>;
  universeSnapshots?: UniverseMembershipSnapshot[];
  profiles: EtfProfile[];
  bars: MarketBar[];
}

interface GeneratedPayload {
  source?: unknown;
  generatedAt?: unknown;
  latestDate?: unknown;
  nextTradingDate?: unknown;
  expectedLatestDate?: unknown;
  discoveryMode?: unknown;
  providers?: unknown;
  requestedSymbols?: unknown;
  succeededSymbols?: unknown;
  failedSymbols?: unknown;
  universeSnapshots?: unknown;
  profiles?: unknown;
  bars?: unknown;
}

export const sampleDataset: MarketDataset = {
  source: "demo.generated",
  generatedAt: "2026-05-22T00:00:00Z",
  latestDate: "2026-05-22",
  requestedSymbols: etfProfiles.map((profile) => profile.symbol),
  succeededSymbols: etfProfiles.map((profile) => profile.symbol),
  failedSymbols: {},
  universeSnapshots: [
    {
      date: marketBars[0]?.date ?? "2021-01-04",
      symbols: etfProfiles.map((profile) => profile.symbol)
    }
  ],
  profiles: etfProfiles,
  bars: marketBars
};

export function generatedDatasetUrl(baseUrl = "/"): string {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return `${normalizedBase}data/a-share-etf-bars.generated.json`;
}

function isProfile(value: unknown): value is EtfProfile {
  const item = value as Partial<EtfProfile>;
  return (
    typeof item?.symbol === "string" &&
    typeof item.name === "string" &&
    (item.exchange === "SH" || item.exchange === "SZ") &&
    typeof item.category === "string" &&
    typeof item.trackingIndex === "string" &&
    typeof item.expenseRatio === "number" &&
    (item.listedDate === undefined || typeof item.listedDate === "string") &&
    (item.assetSize === undefined || typeof item.assetSize === "number") &&
    (item.discoveredAt === undefined || typeof item.discoveredAt === "string")
  );
}

function isMarketBar(value: unknown): value is MarketBar {
  const item = value as Partial<MarketBar>;
  return (
    typeof item?.symbol === "string" &&
    typeof item.date === "string" &&
    typeof item.open === "number" &&
    typeof item.high === "number" &&
    typeof item.low === "number" &&
    typeof item.close === "number" &&
    typeof item.volume === "number" &&
    typeof item.amount === "number"
  );
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.filter((item): item is string => typeof item === "string");
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] =>
        typeof entry[0] === "string" && typeof entry[1] === "string"
    )
  );
}

function membershipSnapshots(value: unknown): UniverseMembershipSnapshot[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const snapshots = value.filter((item): item is UniverseMembershipSnapshot => {
    const snapshot = item as Partial<UniverseMembershipSnapshot>;
    return (
      typeof snapshot?.date === "string" &&
      Array.isArray(snapshot.symbols) &&
      snapshot.symbols.every((symbol) => typeof symbol === "string")
    );
  });

  return snapshots.length > 0
    ? snapshots.sort((left, right) => left.date.localeCompare(right.date))
    : undefined;
}

export async function loadGeneratedDataset(
  fetcher: typeof fetch = fetch,
  url = generatedDatasetUrl()
): Promise<MarketDataset | null> {
  try {
    const response = await fetcher(url, {
      cache: "no-cache"
    });

    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as GeneratedPayload;
    if (!Array.isArray(payload.profiles) || !Array.isArray(payload.bars)) {
      return null;
    }

    const parsedProfiles = payload.profiles.filter(isProfile);
    const parsedBars = payload.bars.filter(isMarketBar);

    if (parsedProfiles.length === 0 || parsedBars.length === 0) {
      return null;
    }

    const latestDate = typeof payload.latestDate === "string" ? payload.latestDate : undefined;
    const requestedSymbols = stringArray(payload.requestedSymbols);
    const reportedSucceeded = stringArray(payload.succeededSymbols);
    const current = new Set(parsedBars.filter(bar => bar.date === latestDate && isTradedBar(bar)).map(bar => bar.symbol));
    const succeededSymbols = (requestedSymbols ?? reportedSucceeded)?.filter(symbol =>
      current.has(symbol) && (!reportedSucceeded || reportedSucceeded.includes(symbol)));
    const failedSymbols = { ...stringRecord(payload.failedSymbols) };
    for (const symbol of requestedSymbols ?? reportedSucceeded ?? []) {
      if (!current.has(symbol)) failedSymbols[symbol] ??= "缺少当日有成交的有效行情";
    }

    return {
      source: typeof payload.source === "string" ? payload.source : "generated",
      generatedAt:
        typeof payload.generatedAt === "string" ? payload.generatedAt : "",
      latestDate,
      nextTradingDate: typeof payload.nextTradingDate === "string" ? payload.nextTradingDate : undefined,
      expectedLatestDate: typeof payload.expectedLatestDate === "string" ? payload.expectedLatestDate : undefined,
      discoveryMode: typeof payload.discoveryMode === "string" ? payload.discoveryMode : undefined,
      providers: stringRecord(payload.providers),
      requestedSymbols,
      succeededSymbols,
      failedSymbols,
      universeSnapshots: membershipSnapshots(payload.universeSnapshots),
      profiles: parsedProfiles,
      bars: parsedBars
    };
  } catch {
    return null;
  }
}
