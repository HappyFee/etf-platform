import { describe, expect, test } from "vitest";
import { defaultStrategies } from "./defaultStrategy";
import type { BacktestSnapshot } from "./types";
import {
  accountFromSupabaseUser,
  loadSupabaseWorkspace,
  resolveSupabaseConfig,
  saveSupabaseWorkspace
} from "./supabaseAuth";

describe("supabase auth adapter", () => {
  test("enables auth only when both public Supabase env vars are present", () => {
    expect(resolveSupabaseConfig({}).mode).toBe("disabled");
    expect(
      resolveSupabaseConfig({
        VITE_SUPABASE_URL: "https://example.supabase.co"
      }).mode
    ).toBe("disabled");

    expect(
      resolveSupabaseConfig({
        VITE_SUPABASE_URL: " https://example.supabase.co ",
        VITE_SUPABASE_PUBLISHABLE_KEY: " publishable-key "
      })
    ).toEqual({
      mode: "enabled",
      url: "https://example.supabase.co",
      publishableKey: "publishable-key"
    });
  });

  test("maps a Supabase user to an account profile", () => {
    expect(
      accountFromSupabaseUser({
        id: "user-1",
        email: "owner@example.com",
        user_metadata: {
          full_name: "ETF Owner",
          avatar_url: "https://example.com/avatar.png"
        }
      })
    ).toEqual({
      id: "supabase-user-1",
      provider: "supabase",
      displayName: "ETF Owner",
      avatarUrl: "https://example.com/avatar.png"
    });
  });

  test("loads a cloud workspace and repairs an invalid active strategy id", async () => {
    const calls: string[] = [];
    const client = {
      from(table: string) {
        calls.push(`from:${table}`);
        return {
          select(columns: string) {
            calls.push(`select:${columns}`);
            return this;
          },
          eq(column: string, value: string) {
            calls.push(`eq:${column}:${value}`);
            return this;
          },
          maybeSingle: async () => ({
            data: {
              revision: 1,
              strategies: defaultStrategies,
              active_strategy_id: "missing"
            },
            error: null
          })
        };
      }
    };

    await expect(loadSupabaseWorkspace(client, "user-1")).resolves.toEqual({
      revision: 1,
      strategies: defaultStrategies,
      activeStrategyId: defaultStrategies[0].id,
      snapshots: []
    });
    expect(calls).toEqual([
      "from:strategy_workspaces",
      "select:strategies, active_strategy_id, revision",
      "eq:user_id:user-1"
    ]);
  });

  test("CAS never falls back to upsert on conflict", async () => {
    const workspace = { strategies: defaultStrategies, activeStrategyId: defaultStrategies[0].id, snapshots: [] };
    const client = { rpc: async (name: string, args: unknown) => {
      expect(name).toBe("save_workspace");
      expect(args).toMatchObject({ expected_revision: 2, owner_id: "user-1" });
      return { data: null, error: null };
    }};
    await expect(saveSupabaseWorkspace(client, "user-1", workspace, 2)).rejects.toThrow("版本冲突");
  });

  test.each([[], {}, { version: 2, strategies: defaultStrategies, snapshots: [{}] }])(
    "malformed rows are not missing workspaces: %j", async (strategies) => {
      const client = { from: () => ({ select: () => ({ eq: () => ({
        maybeSingle: async () => ({ data: { strategies, revision: 1, active_strategy_id: "" }, error: null })
      }) }) }) };
      await expect(loadSupabaseWorkspace(client, "a")).rejects.toThrow();
    }
  );

  test("loads versioned cloud snapshots from the existing JSONB column", async () => {
    const snapshot = {
      version: 1,
      id: "snapshot-1",
      strategyId: defaultStrategies[0].id,
      strategyName: defaultStrategies[0].name,
      createdAt: "2026-07-14T12:00:00.000Z",
      dataSource: "test",
      dataLatestDate: "2026-07-14",
      config: defaultStrategies[0],
      metrics: {
        totalReturn: 0,
        annualizedReturn: 0,
        annualizedVolatility: 0,
        maxDrawdown: 0,
        sharpe: 0,
        calmar: 0,
        winRate: 0,
        rebalanceCount: 0,
        averageTurnover: 0
      },
      equityCurve: [],
      warnings: []
    } as BacktestSnapshot;
    const client = {
      from() {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          maybeSingle: async () => ({
            data: {
              revision: 1,
              strategies: {
                version: 2,
                strategies: defaultStrategies,
                snapshots: [snapshot]
              },
              active_strategy_id: defaultStrategies[0].id
            },
            error: null
          })
        };
      }
    };

    await expect(loadSupabaseWorkspace(client, "user-1")).resolves.toMatchObject({
      activeStrategyId: defaultStrategies[0].id,
      snapshots: [{ id: "snapshot-1" }]
    });
  });
});
