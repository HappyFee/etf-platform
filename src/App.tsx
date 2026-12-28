import {
  AlertTriangle,
  BarChart3,
  BellRing,
  ChevronDown,
  Database,
  LibraryBig,
  LogOut,
  Mail,
  MessageCircle,
  SlidersHorizontal
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { BacktestCharts } from "./components/BacktestCharts";
import {
  BacktestArchive,
  type BacktestExportFormat
} from "./components/BacktestArchive";
import { Dashboard } from "./components/Dashboard";
import { FactorLibrary } from "./components/FactorLibrary";
import { SignalPanel } from "./components/SignalPanel";
import { signalReadiness } from "./core/signalReadiness";
import { StrategyLab } from "./components/StrategyLab";
import { StrategySwitcher } from "./components/StrategySwitcher";
import {
  buildDataQualityReport,
  buildRobustnessReport,
  buildValidationReport
} from "./core/analysis";
import { defaultStrategies, defaultStrategy, defaultCompositeStrategy } from "./core/defaultStrategy";
import { runBacktest } from "./core/backtest";
import {
  createBacktestSnapshot,
  prependBacktestSnapshot,
  serializeSnapshotCsv,
  serializeSnapshotJson,
  snapshotFileStem
} from "./core/backtestArchive";
import { loadGeneratedDataset, loadResearchDataset, sampleDataset, type ResearchDataset } from "./core/dataSource";
import { researchPresets, usesResearchSymbols } from "./core/researchStrategies";
import {
  clearActiveAccount,
  loadAccountWorkspace,
  loadActiveAccount,
  saveAccountWorkspace,
  saveActiveAccount,
  type AccountProfile,
  type StorageLike
} from "./core/accountStorage";
import {
  buildWeChatAuthorizeUrl,
  createMockWeChatAccount,
  createWeChatState,
  exchangeWeChatCode,
  resolveWeChatLoginConfig
} from "./core/wechatAuth";
import {
  accountFromSupabaseUser,
  createSupabaseBrowserClient,
  loadSupabaseWorkspace,
  resolveSupabaseConfig,
  saveSupabaseWorkspace,
  type SupabaseUserLike,
  type SupabaseWorkspaceLoadClient,
  type SupabaseWorkspaceSaveClient
} from "./core/supabaseAuth";
import type {
  BacktestSnapshot,
  BaseStrategyConfig,
  CompositeStrategyConfig,
  StrategyConfig
} from "./core/types";

type TabKey = "overview" | "lab" | "factors" | "signals";
type DataLoadStatus = "loading" | "loaded" | "failed";
type SupabaseStatus = "idle" | "sending" | "sent" | "syncing";
type WorkspaceSaveStatus = "saved" | "saving" | "error";

const localAccount: AccountProfile = {
  id: "local-default",
  provider: "local",
  displayName: "本地账号"
};
const weChatStateKey = "etf-platform:wechat-oauth-state";

const tabs: Array<{
  key: TabKey;
  label: string;
  icon: typeof BarChart3;
}> = [
  { key: "overview", label: "策略总览", icon: BarChart3 },
  { key: "lab", label: "策略实验室", icon: SlidersHorizontal },
  { key: "factors", label: "因子库", icon: LibraryBig },
  { key: "signals", label: "信号跟踪", icon: BellRing }
];

function cloneStrategy<T extends StrategyConfig>(strategy: T): T {
  return JSON.parse(JSON.stringify(strategy)) as T;
}

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function downloadSnapshotFile(
  snapshot: BacktestSnapshot,
  format: BacktestExportFormat
): void {
  if (typeof window === "undefined") {
    return;
  }

  const content =
    format === "json" ? serializeSnapshotJson(snapshot) : serializeSnapshotCsv(snapshot);
  const blob = new Blob([content], {
    type: format === "json" ? "application/json;charset=utf-8" : "text/csv;charset=utf-8"
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${snapshotFileStem(snapshot)}.${format}`;
  link.click();
  URL.revokeObjectURL(url);
}

function browserStorage(): StorageLike | null {
  if (typeof window === "undefined") {
    return null;
  }
  return window.localStorage;
}

function initialAccount(storage: StorageLike | null): AccountProfile {
  return storage ? loadActiveAccount(storage) ?? localAccount : localAccount;
}

function initialWorkspace(storage: StorageLike | null, account: AccountProfile) {
  return storage
    ? loadAccountWorkspace(storage, account.id)
    : {
        strategies: defaultStrategies.map(cloneStrategy),
        activeStrategyId: defaultStrategy.id,
        snapshots: []
      };
}

export function DataSourceNotice({
  generatedUrl,
  loadStatus,
  latestDate,
  nextTradingDate,
  failedSymbolCount = 0
}: {
  generatedUrl: string;
  loadStatus: DataLoadStatus;
  latestDate?: string;
  nextTradingDate?: string;
  failedSymbolCount?: number;
}) {
  const ageDays = latestDate
    ? (Date.now() - Date.parse(`${latestDate}T00:00:00+08:00`)) / 86_400_000
    : 0;
  const refreshDeadline = nextTradingDate ? Date.parse(`${nextTradingDate}T21:00:00+08:00`) : NaN;
  const stale = loadStatus === "loaded" && (Number.isFinite(refreshDeadline)
    ? Date.now() >= refreshDeadline : ageDays >= 7);
  const partialFailure = loadStatus === "loaded" && failedSymbolCount > 0;
  if (loadStatus !== "failed" && !stale && !partialFailure) {
    return null;
  }

  return (
    <div className="data-source-notice" data-testid="data-source-notice" role="status">
      <AlertTriangle size={16} />
      <span>
        {stale ? Number.isFinite(refreshDeadline)
          ? `行情截至 ${latestDate}，${nextTradingDate} 交易日的行情尚未更新。请勿将旧信号当作最新信号。`
          : `行情截至 ${latestDate}，已超过 7 天未更新。当前回测和信号使用的是历史行情。`
          : partialFailure
            ? `最新行情截至 ${latestDate}，但有 ${failedSymbolCount} 只 ETF 未更新，仍保留旧历史。请核对相关标的日期。`
            : "真实行情数据加载失败，模拟信号已暂停。"}
      </span>
      {loadStatus === "failed" && <a href={generatedUrl} target="_blank" rel="noreferrer">查看行情文件</a>}
    </div>
  );
}

export function AccountPanel({
  account,
  isOAuthConfigured,
  isSupabaseConfigured = false,
  onWeChatLogin,
  onLocalLogin,
  onLogout,
  onSupabaseEmailChange = () => undefined,
  onSupabaseLogin = () => undefined,
  supabaseEmail = "",
  supabaseStatus = "idle",
  workspaceSaveStatus = "saved"
}: {
  account: AccountProfile;
  isOAuthConfigured: boolean;
  isSupabaseConfigured?: boolean;
  onWeChatLogin: () => void;
  onLocalLogin: () => void;
  onLogout: () => void;
  onSupabaseEmailChange?: (email: string) => void;
  onSupabaseLogin?: () => void;
  supabaseEmail?: string;
  supabaseStatus?: SupabaseStatus;
  workspaceSaveStatus?: WorkspaceSaveStatus;
}) {
  const providerLabel =
    account.provider === "supabase"
      ? "Supabase 云端账号"
      : account.provider === "wechat"
        ? isOAuthConfigured
          ? "微信账号"
          : "微信模拟账号"
        : "本地账号";
  const avatarLabel =
    account.provider === "supabase" ? "云" : account.provider === "wechat" ? "微" : "本";
  const supabaseBusy = supabaseStatus === "sending" || supabaseStatus === "syncing";
  const supabaseButtonLabel =
    supabaseStatus === "sending"
      ? "发送中"
      : supabaseStatus === "sent"
        ? "已发送"
        : supabaseStatus === "syncing"
          ? "同步中"
          : "邮箱登录";
  const saveLabel =
    workspaceSaveStatus === "saving"
      ? "保存中..."
      : workspaceSaveStatus === "error"
        ? "保存失败"
        : account.provider === "supabase"
          ? "云端已保存"
          : "已保存到本机";

  return (
    <details className="account-panel" data-testid="account-panel">
      <summary className="account-panel__summary">
        <span className="account-panel__identity">
          <span className="account-avatar">{avatarLabel}</span>
          <span className="account-panel__name">
            <strong>{account.displayName}</strong>
            <small>
              {providerLabel} · {saveLabel}
            </small>
          </span>
        </span>
        <span className="account-panel__toggle">
          账号
          <ChevronDown size={16} />
        </span>
      </summary>
      <div className="account-panel__body">
        <div className="account-panel__actions">
          <button className="text-action" onClick={onWeChatLogin} type="button">
            <MessageCircle size={16} />
            微信登录
          </button>
          <button className="text-action" onClick={onLocalLogin} type="button">
            本地账号
          </button>
          <button className="icon-action" onClick={onLogout} title="退出当前账号" type="button">
            <LogOut size={16} />
          </button>
        </div>
        <form
          className="account-panel__auth"
          onSubmit={(event) => {
            event.preventDefault();
            onSupabaseLogin();
          }}
        >
          <label className="account-panel__email">
            <Mail size={15} />
            <input
              aria-label="邮箱地址"
              data-testid="supabase-email-input"
              disabled={!isSupabaseConfigured || supabaseBusy}
              onChange={(event) => onSupabaseEmailChange(event.target.value)}
              placeholder={isSupabaseConfigured ? "输入邮箱获取登录链接" : "未配置 Supabase"}
              type="email"
              value={supabaseEmail}
            />
          </label>
          <button
            className="text-action"
            data-testid="supabase-login-button"
            disabled={!isSupabaseConfigured || supabaseBusy}
            type="submit"
          >
            {supabaseButtonLabel}
          </button>
        </form>
      </div>
    </details>
  );
}

export function App() {
  const storage = useMemo(() => browserStorage(), []);
  const [account, setAccount] = useState<AccountProfile>(() => initialAccount(storage));
  const initial = useMemo(() => initialWorkspace(storage, account), [storage]);
  const [activeTab, setActiveTab] = useState<TabKey>("overview");
  const [strategies, setStrategies] = useState<StrategyConfig[]>(
    initial.strategies
  );
  const [activeStrategyId, setActiveStrategyId] = useState(initial.activeStrategyId);
  const [snapshots, setSnapshots] = useState<BacktestSnapshot[]>(initial.snapshots);
  const [primaryDataset, setDataset] = useState(sampleDataset);
  const [research, setResearch] = useState<ResearchDataset | null>(null);
  const [signalClock, setSignalClock] = useState(() => Date.now());
  useEffect(() => {
    const sync = () => setSignalClock(Date.now());
    const timer = window.setInterval(sync, 15_000);
    window.addEventListener("focus", sync);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", sync); };
  }, []);
  const [dataLoadStatus, setDataLoadStatus] = useState<DataLoadStatus>("loading");
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const [supabaseEmail, setSupabaseEmail] = useState("");
  const [supabaseStatus, setSupabaseStatus] = useState<SupabaseStatus>("idle");
  const [supabaseUserId, setSupabaseUserId] = useState<string | null>(null);
  const [cloudWorkspaceUserId, setCloudWorkspaceUserId] = useState<string | null>(null);
  const [workspaceSaveStatus, setWorkspaceSaveStatus] =
    useState<WorkspaceSaveStatus>("saved");
  const cloudSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const generatedUrl = `${import.meta.env.BASE_URL}data/a-share-etf-bars.generated.json`;
  const weChatConfig = useMemo(
    () =>
      resolveWeChatLoginConfig({
        VITE_WECHAT_APP_ID: import.meta.env.VITE_WECHAT_APP_ID,
        VITE_WECHAT_REDIRECT_URI: import.meta.env.VITE_WECHAT_REDIRECT_URI,
        VITE_WECHAT_LOGIN_API: import.meta.env.VITE_WECHAT_LOGIN_API
      }),
    []
  );
  const isWeChatOAuthConfigured = weChatConfig.mode === "oauth";
  const supabaseConfig = useMemo(
    () =>
      resolveSupabaseConfig({
        VITE_SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL,
        VITE_SUPABASE_PUBLISHABLE_KEY: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY
      }),
    []
  );
  const supabase = useMemo(
    () =>
      supabaseConfig.mode === "enabled"
        ? createSupabaseBrowserClient(supabaseConfig)
        : null,
    [supabaseConfig]
  );
  const isSupabaseConfigured = supabaseConfig.mode === "enabled";

  useEffect(() => {
    let cancelled = false;

    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const value = await loadGeneratedDataset(fetch, generatedUrl);
        if (cancelled) return;
        if (value) {
          setDataset(current => current.source === value.source && current.generatedAt &&
            current.generatedAt === value.generatedAt ? current : value);
          setDataLoadStatus("loaded");
        } else {
          setDataLoadStatus("failed");
        }
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 120_000);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [generatedUrl]);

  useEffect(() => {
    let cancelled = false;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const value = await loadResearchDataset(fetch, import.meta.env.BASE_URL);
        if (!cancelled && value) setResearch(current => current?.generatedAt === value.generatedAt ? current : value);
      } finally {
        pending = false;
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 120_000);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!supabase) {
      return;
    }

    let cancelled = false;
    setSupabaseStatus("syncing");

    supabase.auth
      .getSession()
      .then(({ data, error }) => {
        if (cancelled) {
          return;
        }

        if (error) {
          setSupabaseStatus("idle");
          setAccountNotice(error.message);
          return;
        }

        if (data.session?.user) {
          void activateSupabaseUser(data.session.user);
        } else {
          setSupabaseStatus("idle");
        }
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setSupabaseStatus("idle");
        setAccountNotice(error instanceof Error ? error.message : "Supabase session 初始化失败");
      });

    const {
      data: { subscription }
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (session?.user) {
        void activateSupabaseUser(session.user);
        return;
      }

      if (event === "SIGNED_OUT") {
        setSupabaseUserId(null);
        setCloudWorkspaceUserId(null);
        setSupabaseStatus("idle");
      }
    });

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [supabase]);

  useEffect(() => {
    if (typeof window === "undefined" || weChatConfig.mode !== "oauth") {
      return;
    }

    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const state = params.get("state") ?? "";

    if (!code) {
      return;
    }

    const expectedState = window.sessionStorage.getItem(weChatStateKey);
    if (!expectedState || expectedState !== state) {
      setAccountNotice("微信登录 state 校验失败，请重新发起登录。");
      return;
    }

    if (!weChatConfig.loginApi) {
      setAccountNotice("微信已返回授权 code，但未配置 VITE_WECHAT_LOGIN_API，无法安全完成登录。");
      return;
    }

    let cancelled = false;
    exchangeWeChatCode(fetch, weChatConfig.loginApi, code, state)
      .then((nextAccount) => {
        if (cancelled) {
          return;
        }
        switchAccount(nextAccount);
        window.sessionStorage.removeItem(weChatStateKey);
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete("code");
        cleanUrl.searchParams.delete("state");
        window.history.replaceState({}, "", cleanUrl.toString());
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setAccountNotice(error instanceof Error ? error.message : "微信登录失败");
      });

    return () => {
      cancelled = true;
    };
  }, [weChatConfig]);

  useEffect(() => {
    if (!storage) {
      return;
    }

    saveActiveAccount(storage, account);
    saveAccountWorkspace(storage, account.id, {
      strategies,
      activeStrategyId,
      snapshots
    });
    if (account.provider !== "supabase") {
      setWorkspaceSaveStatus("saved");
    }
  }, [account, activeStrategyId, snapshots, storage, strategies]);

  useEffect(() => {
    if (
      !supabase ||
      account.provider !== "supabase" ||
      !supabaseUserId ||
      cloudWorkspaceUserId !== supabaseUserId
    ) {
      return;
    }

    let cancelled = false;
    setWorkspaceSaveStatus("saving");
    const saveTimer = window.setTimeout(() => {
      cloudSaveQueue.current = cloudSaveQueue.current
        .catch(() => undefined)
        .then(() =>
          saveSupabaseWorkspace(
            supabase as unknown as SupabaseWorkspaceSaveClient,
            supabaseUserId,
            { strategies, activeStrategyId, snapshots }
          )
        );
      cloudSaveQueue.current
        .then(() => {
          if (!cancelled) {
            setWorkspaceSaveStatus("saved");
          }
        })
        .catch((error: unknown) => {
          if (cancelled) {
            return;
          }
          setWorkspaceSaveStatus("error");
          setAccountNotice(error instanceof Error ? error.message : "Supabase 策略保存失败");
        });
    }, 600);

    return () => {
      cancelled = true;
      window.clearTimeout(saveTimer);
    };
  }, [
    account.provider,
    activeStrategyId,
    cloudWorkspaceUserId,
    snapshots,
    strategies,
    supabase,
    supabaseUserId
  ]);

  const config = useMemo(
    () => strategies.find((strategy) => strategy.id === activeStrategyId) ?? strategies[0],
    [activeStrategyId, strategies]
  );

  const deferredConfig = useDeferredValue(config);
  const deferredStrategies = useDeferredValue(strategies);
  const researchSelected = usesResearchSymbols(deferredConfig, deferredStrategies);
  const researchAllowed = deferredConfig.kind === "base" && deferredConfig.universeSelection?.mode !== "dynamic";
  const researchBlocked = researchSelected && (!researchAllowed || !research || !primaryDataset.latestDate ||
    dataLoadStatus !== "loaded");
  const dataset = useMemo(() => {
    if (!researchSelected) return primaryDataset;
    if (researchBlocked || !research || !primaryDataset.latestDate)
      return { ...primaryDataset, bars: [] };
    const cutoff = research.latestDate < primaryDataset.latestDate ? research.latestDate : primaryDataset.latestDate;
    const researchSymbols = new Set(research.profiles.map(p => p.symbol));
    return {
      ...primaryDataset,
      source: `${primaryDataset.source} | 独立研究：${research.source}（截至 ${research.latestDate}）`,
      latestDate: cutoff,
      nextTradingDate: undefined,
      profiles: [...primaryDataset.profiles.filter(p => !researchSymbols.has(p.symbol)), ...research.profiles],
      bars: [...primaryDataset.bars.filter(b => !researchSymbols.has(b.symbol)), ...research.bars]
        .filter(b => b.date <= cutoff)
    };
  }, [primaryDataset, research, researchSelected, researchBlocked]);
  const openingHalts = researchSelected && !researchBlocked ? research?.openingHalts : undefined;
  const labProfiles = useMemo(() => {
    if (!research || config.kind !== "base" || config.universeSelection?.mode === "dynamic") return primaryDataset.profiles;
    const codes = new Set(research.profiles.map(p => p.symbol));
    return [...primaryDataset.profiles.filter(p => !codes.has(p.symbol)), ...research.profiles];
  }, [primaryDataset.profiles, research, config]);

  const result = useMemo(
    () =>
      runBacktest({
        bars: dataset.bars,
        profiles: dataset.profiles,
        config: deferredConfig,
        strategyBook: deferredStrategies,
        universeSnapshots: dataset.universeSnapshots,
        nextTradingDate: dataset.nextTradingDate, openingHalts
      }),
    [deferredConfig, dataset, deferredStrategies, openingHalts]
  );
  const calculationPending = config !== deferredConfig || strategies !== deferredStrategies;
  const resultsPending = calculationPending || dataLoadStatus === "loading";
  const dataLatestDate = dataset.latestDate ?? result.latestSignal.date;
  const signalResult = useMemo(() => {
    if (!deferredConfig.backtestEndDate && (deferredConfig.kind === "composite" ||
        deferredConfig.rebalance.frequency === "interval" || !deferredConfig.backtestStartDate)) return result;
    return runBacktest({
      bars: dataset.bars, profiles: dataset.profiles,
      config: { ...deferredConfig, backtestEndDate: undefined,
        backtestStartDate: deferredConfig.kind === "base" && deferredConfig.rebalance.frequency === "interval"
          ? deferredConfig.backtestStartDate : undefined },
      strategyBook: deferredStrategies, universeSnapshots: dataset.universeSnapshots,
      nextTradingDate: dataset.nextTradingDate, openingHalts
    });
  }, [dataset, deferredConfig, deferredStrategies, result, openingHalts]);
  const readiness = useMemo(() => researchSelected ? {
    status: "blocked" as const, label: "只用于研究回测",
    reason: "独立研究行情不参与模拟调仓计划。", missing: []
  } : signalReadiness(dataset, deferredConfig, signalResult.latestSignal,
    dataLoadStatus === "loaded" && !calculationPending, signalClock),
    [dataset, deferredConfig, signalResult, dataLoadStatus, calculationPending, signalClock, researchSelected]);
  const dataQuality = useMemo(
    () => buildDataQualityReport(dataset.bars, dataset.profiles),
    [dataset]
  );
  const showBacktestReport = activeTab === "overview";
  const robustness = useMemo(
    () => showBacktestReport ? buildRobustnessReport({
        bars: dataset.bars,
        profiles: dataset.profiles,
        config: deferredConfig,
        strategyBook: deferredStrategies,
        universeSnapshots: dataset.universeSnapshots, openingHalts
      }) : undefined,
    [showBacktestReport, dataset, deferredConfig, deferredStrategies, openingHalts]
  );
  const validation = useMemo(
    () => showBacktestReport ? buildValidationReport({
        bars: dataset.bars,
        profiles: dataset.profiles,
        config: deferredConfig,
        strategyBook: deferredStrategies,
        universeSnapshots: dataset.universeSnapshots, openingHalts,
        result
      }) : undefined,
    [showBacktestReport, result, dataset, deferredConfig, deferredStrategies, openingHalts]
  );
  const isDemoDataset = dataset.source.startsWith("demo");
  const symbolCoverage =
    dataset.requestedSymbols?.length && dataset.succeededSymbols !== undefined
      ? `${dataset.requestedSymbols.filter((symbol) =>
          dataset.succeededSymbols?.includes(symbol)
        ).length}/${dataset.requestedSymbols.length}`
      : `${dataset.profiles.length}`;

  async function activateSupabaseUser(user: SupabaseUserLike) {
    if (!supabase) {
      return;
    }

    const nextAccount = accountFromSupabaseUser(user);
    setSupabaseStatus("syncing");
    setWorkspaceSaveStatus("saving");
    setSupabaseUserId(user.id);
    setCloudWorkspaceUserId(null);
    if (user.email) {
      setSupabaseEmail(user.email);
    }

    let nextWorkspace = storage
      ? loadAccountWorkspace(storage, nextAccount.id)
      : initialWorkspace(storage, nextAccount);

    try {
      const cloudWorkspace = await loadSupabaseWorkspace(
        supabase as unknown as SupabaseWorkspaceLoadClient,
        user.id
      );
      if (cloudWorkspace) {
        nextWorkspace = cloudWorkspace;
      }
    } catch (error) {
      setAccountNotice(error instanceof Error ? error.message : "Supabase 策略加载失败");
    }

    setAccount(nextAccount);
    setStrategies(nextWorkspace.strategies);
    setActiveStrategyId(nextWorkspace.activeStrategyId);
    setSnapshots(nextWorkspace.snapshots);
    setActiveTab("lab");
    setCloudWorkspaceUserId(user.id);
    setSupabaseStatus("idle");

    if (storage) {
      saveActiveAccount(storage, nextAccount);
      saveAccountWorkspace(storage, nextAccount.id, nextWorkspace);
    }
  }

  function persistCurrentWorkspace() {
    if (!storage) {
      return;
    }

    saveAccountWorkspace(storage, account.id, {
      strategies,
      activeStrategyId,
      snapshots
    });
  }

  function switchAccount(nextAccount: AccountProfile) {
    persistCurrentWorkspace();

    const nextWorkspace = storage
      ? loadAccountWorkspace(storage, nextAccount.id)
      : initialWorkspace(storage, nextAccount);

    setAccount(nextAccount);
    setStrategies(nextWorkspace.strategies);
    setActiveStrategyId(nextWorkspace.activeStrategyId);
    setSnapshots(nextWorkspace.snapshots);
    setActiveTab("lab");
    setWorkspaceSaveStatus("saved");

    if (storage) {
      saveActiveAccount(storage, nextAccount);
    }
  }

  async function signOutSupabaseSession() {
    if (supabase && supabaseUserId) {
      await supabase.auth.signOut();
    }
    setSupabaseUserId(null);
    setCloudWorkspaceUserId(null);
    setSupabaseStatus("idle");
  }

  async function loginWithSupabaseEmail() {
    if (!supabase) {
      setAccountNotice("Supabase 尚未配置，无法发送登录链接。");
      return;
    }

    const email = supabaseEmail.trim();
    if (!email) {
      setAccountNotice("请输入邮箱地址。");
      return;
    }

    setSupabaseStatus("sending");
    const redirectTo =
      typeof window === "undefined"
        ? undefined
        : `${window.location.origin}${window.location.pathname}`;
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: redirectTo ? { emailRedirectTo: redirectTo } : undefined
    });

    if (error) {
      setSupabaseStatus("idle");
      setAccountNotice(error.message);
      return;
    }

    setSupabaseStatus("sent");
    setAccountNotice("登录链接已发送，请到邮箱中打开。");
  }

  function loginWithLocalAccount() {
    void signOutSupabaseSession();
    switchAccount(localAccount);
  }

  function logoutAccount() {
    persistCurrentWorkspace();
    if (storage) {
      clearActiveAccount(storage);
    }
    void signOutSupabaseSession();
    switchAccount(localAccount);
  }

  function loginWithWeChat() {
    if (weChatConfig.mode === "oauth") {
      const state = createWeChatState();
      window.sessionStorage.setItem(weChatStateKey, state);
      const url = buildWeChatAuthorizeUrl({
        appId: weChatConfig.appId,
        redirectUri: weChatConfig.redirectUri,
        state
      });

      window.location.assign(url.toString());
      return;
    }

    const label =
      window.prompt("输入一个微信账号标识，用于本地模拟多个微信账号", "demo") ??
      "demo";
    switchAccount(createMockWeChatAccount(label));
  }

  function updateActiveStrategy(next: StrategyConfig) {
    setStrategies((current) =>
      current.map((strategy) => (strategy.id === next.id ? next : strategy))
    );
  }

  function createBaseStrategy() {
    const next: BaseStrategyConfig = {
      ...cloneStrategy(defaultStrategy),
      id: uniqueId("base"),
      name: `新基础策略 ${strategies.length + 1}`,
      description: "自定义 ETF 池、因子参数和权重。"
    };
    setStrategies((current) => [...current, next]);
    setActiveStrategyId(next.id);
    setActiveTab("lab");
  }

  function createCompositeStrategy() {
    const next: CompositeStrategyConfig = {
      ...cloneStrategy(defaultCompositeStrategy),
      id: uniqueId("composite"),
      name: `新组合策略 ${strategies.length + 1}`,
      description: "按权重组合多个已有基础策略。",
      components: strategies
        .filter((strategy) => strategy.kind === "base")
        .slice(0, 2)
        .map((strategy, index) => ({
          strategyId: strategy.id,
          weight: index === 0 ? 0.6 : 0.4
        }))
    };
    setStrategies((current) => [...current, next]);
    setActiveStrategyId(next.id);
    setActiveTab("lab");
  }

  function openResearchPreset(index: number) {
    const preset = researchPresets[index];
    const existing = strategies.find(strategy => strategy.id === preset.id);
    if (!existing) setStrategies(current => [...current, cloneStrategy(preset)]);
    setActiveStrategyId(preset.id);
    navigateTo("overview");
  }

  function duplicateActiveStrategy() {
    const next = cloneStrategy(config);
    next.id = uniqueId(config.kind === "composite" ? "composite" : "base");
    next.name = `${config.name} 副本`;
    setStrategies((current) => [...current, next]);
    setActiveStrategyId(next.id);
  }

  function deleteActiveStrategy() {
    if (strategies.length <= 1 || strategies.some(strategy => strategy.kind === "composite" &&
      strategy.components.some(component => component.strategyId === config.id))) {
      return;
    }
    const remaining = strategies.filter((strategy) => strategy.id !== config.id);
    setStrategies(remaining);
    setActiveStrategyId(remaining[0].id);
  }

  function currentBacktestSnapshot(includeFillLedger = false): BacktestSnapshot {
    return createBacktestSnapshot({
      id: uniqueId("snapshot"),
      createdAt: new Date().toISOString(),
      config: deferredConfig,
      result,
      dataGeneratedAt: dataset.generatedAt,
      includeFillLedger,
      dataSource: dataset.source,
      dataLatestDate
    });
  }

  function saveCurrentBacktest() {
    const snapshot = currentBacktestSnapshot();
    setSnapshots((current) => prependBacktestSnapshot(current, snapshot));
  }

  function exportCurrentBacktest(format: BacktestExportFormat) {
    downloadSnapshotFile(currentBacktestSnapshot(format === "json"), format);
  }

  function exportSavedBacktest(
    snapshot: BacktestSnapshot,
    format: BacktestExportFormat
  ) {
    downloadSnapshotFile(snapshot, format);
  }

  function deleteBacktestSnapshot(snapshotId: string) {
    setSnapshots((current) => current.filter((snapshot) => snapshot.id !== snapshotId));
  }

  function navigateTo(tab: TabKey) {
    setActiveTab(tab);
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  return (
    <main className="app-shell">
      <header className="top-band">
        <div className="top-band__content">
          <div>
            <h1>ETF 策略平台</h1>
            <p className="subtitle">策略研究 · 回测 · 信号跟踪</p>
          </div>
          <div className="top-band__side">
            <div className="status-stack" aria-label="策略状态">
              <span className={isDemoDataset ? "status-chip status-chip--warn" : "status-chip"}>
                <Database size={16} />
                {dataLoadStatus === "loading" ? "加载行情中" : `数据截至 ${dataLatestDate}`}
              </span>
              <span className="status-chip status-chip--secondary">
                {isDemoDataset ? "演示数据" : "真实行情"}
              </span>
              <span className="status-chip status-chip--secondary">ETF {symbolCoverage}</span>
            </div>
            <AccountPanel
              account={account}
              isOAuthConfigured={isWeChatOAuthConfigured}
              isSupabaseConfigured={isSupabaseConfigured}
              onLocalLogin={loginWithLocalAccount}
              onLogout={logoutAccount}
              onSupabaseEmailChange={setSupabaseEmail}
              onSupabaseLogin={() => void loginWithSupabaseEmail()}
              onWeChatLogin={loginWithWeChat}
              supabaseEmail={supabaseEmail}
              supabaseStatus={supabaseStatus}
              workspaceSaveStatus={workspaceSaveStatus}
            />
          </div>
        </div>
      </header>

      {dataLoadStatus === "loaded" && dataset.discoveryMode === "cached" && (
        <div className="data-source-notice" role="status">动态母池沿用缓存；已有标的行情覆盖与候选发现是两回事。</div>
      )}
      <DataSourceNotice generatedUrl={generatedUrl} loadStatus={dataLoadStatus} latestDate={dataLatestDate}
        nextTradingDate={dataset.nextTradingDate} failedSymbolCount={Object.keys(dataset.failedSymbols ?? {}).length} />
      {accountNotice && (
        <div className="data-source-notice" role="status">
          <AlertTriangle size={16} />
          <span>{accountNotice}</span>
        </div>
      )}

      {researchSelected && (
        <div className="data-source-notice" role="status">
          {!researchAllowed ? "独立研究标的只支持基础策略的固定 ETF 池。"
            : researchBlocked ? "独立研究行情或主行情未加载，本次不生成回测。"
            : `仅用于历史研究：共同数据截至 ${dataLatestDate}。已录入的开盘停牌不模拟开盘成交；停牌记录并非完整历史。`}
          {!researchBlocked && research?.openingHaltLookup && <span>
            最近停牌查询（{research.openingHaltLookup.from} 至 {research.openingHaltLookup.through}）：
            {Object.entries(research.openingHaltLookup.statusBySymbol).map(([code, status]) =>
              `${code} ${status === "checked" ? "查询成功" : "未核实（保留已知记录）"}`).join("；")}。
            查询无记录不代表已验证开盘可交易。
          </span>}
          {!researchBlocked && <a href="https://www.sse.com.cn/disclosure/dealinstruc/suspension/fund/" target="_blank" rel="noreferrer">上交所停复牌</a>}
        </div>
      )}
      <div className="workspace-navigation">
        <StrategySwitcher strategies={strategies} config={config} onSelect={setActiveStrategyId}
          onEdit={() => navigateTo("lab")} onCreateBase={createBaseStrategy}
          onCreateComposite={createCompositeStrategy} onDuplicate={duplicateActiveStrategy}
          onDelete={deleteActiveStrategy} />
        <div className="tab-bar" aria-label="四资产研究范例">
          <button className="tab-button" type="button" onClick={() => openResearchPreset(0)}>全天候固定配置</button>
          <button className="tab-button" type="button" onClick={() => openResearchPreset(1)}>四资产动量轮动</button>
        </div>
        <nav className="tab-bar" aria-label="平台导航">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              className={activeTab === tab.key ? "tab-button active" : "tab-button"}
              aria-current={activeTab === tab.key ? "page" : undefined}
              key={tab.key}
              onClick={() => navigateTo(tab.key)}
              type="button"
            >
              <Icon size={18} />
              <span>{tab.label}</span>
            </button>
          );
        })}
        </nav>
      </div>

      <div className="workspace" aria-busy={resultsPending}>
        {resultsPending && <div className="calculation-notice" role="status">
          {dataLoadStatus === "loading" ? "正在加载行情数据…" : `正在更新「${config.name}」的回测与信号…`}
        </div>}
        <div className={resultsPending && activeTab !== "lab"
          ? "workspace-content workspace-content--pending" : "workspace-content"}>
        {showBacktestReport && robustness && validation && (
          <Dashboard
            archive={
              <BacktestArchive
                onDelete={deleteBacktestSnapshot}
                onExportCurrent={exportCurrentBacktest}
                onExportSnapshot={exportSavedBacktest}
                onSave={saveCurrentBacktest}
                currentUnavailable={result.equityCurve.length === 0}
                snapshots={snapshots}
              />
            }
            result={result}
            signalResult={signalResult}
            readiness={readiness}
            config={deferredConfig}
            dataQuality={dataQuality}
            robustness={robustness}
            validation={validation}
          >
            <BacktestCharts result={result} />
          </Dashboard>
        )}
        {activeTab === "lab" && (
          <StrategyLab
            config={config}
            result={result}
            profiles={labProfiles}
            strategies={strategies}
            onChange={updateActiveStrategy}
            onViewBacktest={() => navigateTo("overview")}
          />
        )}
        {activeTab === "factors" && <FactorLibrary config={config} />}
        {activeTab === "signals" && <SignalPanel result={signalResult} readiness={readiness} />}
        </div>
      </div>
    </main>
  );
}
