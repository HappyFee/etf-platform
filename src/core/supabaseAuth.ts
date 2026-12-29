import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { AccountProfile, AccountWorkspace } from "./accountStorage";
import { isBacktestSnapshotList } from "./backtestArchive";
import type { BacktestSnapshot, StrategyConfig } from "./types";

const workspaceTable = "strategy_workspaces";

export interface SupabaseEnv {
  VITE_SUPABASE_URL?: string;
  VITE_SUPABASE_PUBLISHABLE_KEY?: string;
}

export type SupabaseLoginConfig =
  | {
      mode: "enabled";
      url: string;
      publishableKey: string;
    }
  | {
      mode: "disabled";
    };

export interface SupabaseUserLike {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
}

interface WorkspaceRow {
  revision: number;
  strategies: unknown;
  active_strategy_id: unknown;
}

interface SaveArgs {
  owner_id: string;
  expected_revision: number;
  strategies: {
    version: 2;
    strategies: StrategyConfig[];
    snapshots: BacktestSnapshot[];
  };
  active_strategy_id: string;
}

interface QueryResult<T> {
  data: T | null;
  error: unknown;
}

export interface SupabaseWorkspaceLoadClient {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string): {
        maybeSingle(): Promise<QueryResult<WorkspaceRow>>;
      };
    };
  };
}

export interface SupabaseWorkspaceSaveClient {
  rpc(name: string, args: SaveArgs): PromiseLike<QueryResult<number>>;
}

export function resolveSupabaseConfig(env: SupabaseEnv): SupabaseLoginConfig {
  const url = env.VITE_SUPABASE_URL?.trim();
  const publishableKey = env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();

  if (!url || !publishableKey) {
    return { mode: "disabled" };
  }

  return {
    mode: "enabled",
    url,
    publishableKey
  };
}

export function createSupabaseBrowserClient(
  config: Extract<SupabaseLoginConfig, { mode: "enabled" }>
): SupabaseClient {
  return createClient(config.url, config.publishableKey);
}

function stringMetadataValue(
  metadata: Record<string, unknown> | undefined,
  key: string
): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function accountFromSupabaseUser(user: SupabaseUserLike): AccountProfile {
  const displayName =
    stringMetadataValue(user.user_metadata, "full_name") ??
    stringMetadataValue(user.user_metadata, "name") ??
    user.email ??
    "Supabase 用户";
  const avatarUrl = stringMetadataValue(user.user_metadata, "avatar_url") ?? undefined;

  return {
    id: `supabase-${user.id}`,
    provider: "supabase",
    displayName,
    avatarUrl
  };
}

function isStrategyList(value: unknown): value is StrategyConfig[] {
  return Array.isArray(value) && value.length > 0 && new Set(value.map(s => s?.id)).size === value.length && value.every((item) => {
    const strategy = item as Partial<StrategyConfig>;
    return (
      typeof strategy?.id === "string" &&
      typeof strategy.name === "string" &&
      strategy.id.trim() && strategy.risk &&
      ((strategy.kind === "base" && strategy.portfolio && strategy.rebalance &&
        Array.isArray(strategy.universe) && Array.isArray(strategy.factors) && Array.isArray(strategy.filters)) ||
        (strategy.kind === "composite" && Array.isArray(strategy.components)))
    );
  });
}

function workspacePayload(value: unknown): {
  strategies: StrategyConfig[];
  snapshots: BacktestSnapshot[];
} | null {
  if (isStrategyList(value)) {
    return { strategies: value, snapshots: [] };
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const payload = value as {
    version?: unknown;
    strategies?: unknown;
    snapshots?: unknown;
  };
  if (payload.version !== 2 || !isStrategyList(payload.strategies) || !isBacktestSnapshotList(payload.snapshots)) {
    return null;
  }

  return {
    strategies: payload.strategies,
    snapshots: payload.snapshots
  };
}

function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") {
      return new Error(message);
    }
  }

  return new Error("Supabase request failed");
}

export async function loadSupabaseWorkspace(
  client: SupabaseWorkspaceLoadClient,
  userId: string
): Promise<(AccountWorkspace & { revision: number }) | null> {
  const { data, error } = await client
    .from(workspaceTable)
    .select("strategies, active_strategy_id, revision")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw toError(error);
  }

  if (!data) return null;
  const payload = workspacePayload(data.strategies);
  if (!payload || !Number.isSafeInteger(data.revision) || data.revision < 1) {
    throw new Error("云工作区结构异常，已禁止自动写回");
  }

  const activeStrategyId =
    typeof data.active_strategy_id === "string" &&
    payload.strategies.some((strategy) => strategy.id === data.active_strategy_id)
      ? data.active_strategy_id
      : payload.strategies[0]?.id;

  return {
    revision: data.revision,
    strategies: payload.strategies,
    activeStrategyId,
    snapshots: payload.snapshots
  };
}

export async function saveSupabaseWorkspace(
  client: SupabaseWorkspaceSaveClient,
  userId: string,
  workspace: AccountWorkspace,
  expectedRevision: number
): Promise<number> {
  const { error, data } = await client.rpc("save_workspace", {
    owner_id: userId,
    expected_revision: expectedRevision,
    strategies: {
      version: 2,
      strategies: workspace.strategies,
      snapshots: workspace.snapshots
    },
    active_strategy_id: workspace.activeStrategyId
  });

  if (error) {
    throw toError(error);
  }
  if (data !== expectedRevision + 1) throw new Error("版本冲突，云端未覆盖");
  return data;
}
