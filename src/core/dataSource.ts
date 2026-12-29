import { etfProfiles, marketBars } from "./sampleData";
import { isTradedBar } from "./marketQuality";
import type {
  EtfProfile,
  MarketBar,
  UniverseMembershipSnapshot
} from "./types";

export interface MarketDataset {
  digest?: string;
  tradingDates?: string[];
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
  tradingDates?: unknown;
  estimatedAmountSymbols?: unknown;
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

let lastVerified: MarketDataset | undefined;
export async function loadPublishedDataset(fetcher: typeof fetch, base: string) {
  try {
    const response = await fetcher(base + "data/manifest.json", { cache: "no-cache" });
    if (!response.ok) return null;
    const manifest = await response.json();
    const digest = manifest.sha256;
    if (manifest.schema !== 1 || !/^[a-f0-9]{64}$/.test(digest) || manifest.priceAdjustment !== "qfq") return null;
    if (lastVerified?.digest === digest) return lastVerified;
    const data = await fetcher(base + "data/" + digest + ".json");
    if (!data.ok) return null;
    const bytes = await data.arrayBuffer();
    const actual = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      n => n.toString(16).padStart(2, "0")).join("");
    if (actual !== digest) return null;
    const parsed = await loadGeneratedDataset(async () => new Response(bytes));
    if (!parsed || parsed.latestDate !== manifest.latestDate || parsed.generatedAt !== manifest.generatedAt) return null;
    return lastVerified = { ...parsed, digest };
  } catch { return null; }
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

    const estimated = new Set(stringArray(payload.estimatedAmountSymbols));
    const previous = new Map<string, MarketBar>();
    const tradingDates = stringArray(payload.tradingDates);
    const seenDates = new Set<string>();
    for (const bar of parsedBars.sort((a,b) => a.date.localeCompare(b.date))) {
      const prior = previous.get(bar.symbol);
      if (prior?.date === bar.date) return null;
      if (estimated.has(bar.symbol)) bar.estimatedAmount = true;
      // Quarantine breaks; never infer a split ratio or silently repair history.
      if (prior && Math.abs(bar.close / prior.close - 1) > 0.30) bar.unsafeTransition = true;
      if (isTradedBar(bar)) {
        previous.set(bar.symbol, bar);
        seenDates.add(bar.date);
      }
    }
    if (tradingDates?.some((d,i) => !seenDates.has(d) || (i > 0 && d <= tradingDates[i-1]))) return null;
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
      tradingDates,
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

export const researchCodes = ["513500", "511260"] as const;

export interface ResearchDataset {
  source: string;
  generatedAt: string;
  startDate: string;
  latestDate: string;
  profiles: EtfProfile[];
  bars: MarketBar[];
  openingHalts: Record<string, string[]>;
  openingHaltLookup?: {from: string; through: string; statusBySymbol: Record<string, "checked" | "unavailable">};
}

function isOfficialHaltSource(source: unknown, symbol: string, date: string): boolean {
  if (typeof source !== "string") return false;
  try {
    const url = new URL(source);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    if (url.hostname === "query.sse.com.cn") {
      const day = date.replaceAll("-", "");
      return url.pathname === "/sseQuery/commonSoaQuery.do" &&
        url.searchParams.get("sqlId") === "SSE_PL_JYTS_TFPXX_JJ" &&
        url.searchParams.get("secCode") === symbol &&
        url.searchParams.get("startDate") === day && url.searchParams.get("endDate") === day;
    }
    if (url.hostname === "www.sse.com.cn") return url.pathname.startsWith("/disclosure/");
    return url.hostname === "dataclouds.cninfo.com.cn" &&
      /^\/sjother2\/fund\/\d{4}\/\d{8}\/[a-f0-9]{32}\.pdf$/i.test(url.pathname);
  } catch { return false; }
}

export async function loadResearchDataset(fetcher: typeof fetch, baseUrl: string): Promise<ResearchDataset | null> {
  try {
    const response = await fetcher(`${baseUrl.replace(/\/?$/, "/")}data/research-etf-bars.generated.json`, { cache: "no-cache" });
    if (!response.ok) return null;
    const raw = await response.json();
    const iso = (date: unknown): date is string => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date);
    if (raw?.schemaVersion !== 1 || typeof raw.source !== "string" || !Number.isFinite(Date.parse(raw.generatedAt)) ||
        !iso(raw.startDate) || !iso(raw.latestDate) || raw.startDate > raw.latestDate ||
        !Array.isArray(raw.bars) || !raw.bars.every(isMarketBar) ||
        !Array.isArray(raw.profiles) || !raw.profiles.every(isProfile) ||
        !Array.isArray(raw.openingHalts)) return null;
    const profiles: EtfProfile[] = raw.profiles;
    const bars: MarketBar[] = raw.bars;
    const known = new Set<string>(researchCodes);
    if (profiles.length !== known.size || !researchCodes.every(code => profiles.some(p => p.symbol === code))) return null;
    const days = new Map<string, Set<string>>(researchCodes.map(code => [code, new Set()]));
    for (const bar of bars) {
      const set = days.get(bar.symbol);
      if (!set || !iso(bar.date) || bar.date < raw.startDate || bar.date > raw.latestDate || set.has(bar.date) ||
          ![bar.open, bar.high, bar.low, bar.close].every(v => Number.isFinite(v) && v > 0) ||
          ![bar.volume, bar.amount].every(v => Number.isFinite(v) && v >= 0) ||
          bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close)) return null;
      set.add(bar.date);
    }
    if (!researchCodes.every(code => days.get(code)?.has(raw.startDate) &&
      bars.some(bar => bar.symbol === code && bar.date === raw.latestDate && isTradedBar(bar)))) return null;
    const openingHalts: Record<string, string[]> = {};
    const fullDay = new Map<string, Set<string>>(researchCodes.map(code => [code, new Set()]));
    for (const event of raw.openingHalts) {
      if (!event || !iso(event.date) || !known.has(event.symbol) ||
          event.date < raw.startDate || event.date > raw.latestDate ||
          days.get(event.symbol)?.has(event.date) === (event.fullDay === true) ||
          !isOfficialHaltSource(event.source, event.symbol, event.date)) return null;
      if (event.fullDay === true) fullDay.get(event.symbol)?.add(event.date);
      (openingHalts[event.date] ??= []).push(event.symbol);
    }
    const [a, b] = researchCodes.map(code => new Set([...days.get(code)!, ...fullDay.get(code)!]));
    if (a.size !== b.size || [...a].some(d => !b.has(d))) return null;
    const lookup = raw.openingHaltLookup;
    const openingHaltLookup = lookup && iso(lookup.from) && iso(lookup.through) &&
      lookup.from >= raw.startDate && lookup.through === raw.latestDate && lookup.from <= lookup.through &&
      researchCodes.every(code => ["checked", "unavailable"].includes(lookup.statusBySymbol?.[code]))
      ? {from: lookup.from, through: lookup.through, statusBySymbol: Object.fromEntries(
          researchCodes.map(code => [code, lookup.statusBySymbol[code]]))}
      : undefined;
    return { source: raw.source, generatedAt: raw.generatedAt, startDate: raw.startDate,
      latestDate: raw.latestDate, profiles, bars, openingHalts, openingHaltLookup };
  } catch {
    return null;
  }
}
