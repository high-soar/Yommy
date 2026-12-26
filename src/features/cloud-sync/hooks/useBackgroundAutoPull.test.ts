import { renderHook, act, waitFor } from "@testing-library/react";
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as ServiceProviderModule from "../../../app/ServiceProvider";
import { ServiceProvider } from "../../../app/ServiceProvider";
import type { CloudSyncBridge } from "../../../bridges/cloud-sync/types";
import type { SyncEngine } from "../services/syncEngine";
import {
  useBackgroundAutoPull,
  AUTO_PULL_COOLDOWN_MS,
  BACKGROUND_SYNC_THRESHOLD_MS,
} from "./useBackgroundAutoPull";

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    value: state,
    writable: true,
    configurable: true,
  });
}

describe("useBackgroundAutoPull (Issue #342, #418)", () => {
  const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(
    document,
    "visibilityState",
  );

  beforeEach(() => {
    vi.clearAllMocks();
    setVisibilityState("visible");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalVisibilityDescriptor) {
      Object.defineProperty(
        document,
        "visibilityState",
        originalVisibilityDescriptor,
      );
    }
  });

  const createWrapper =
    (services?: React.ComponentProps<typeof ServiceProvider>["services"]) =>
    ({ children }: { children: React.ReactNode }) =>
      React.createElement(ServiceProvider, { services }, children);

  const createConnectedBridge = (): CloudSyncBridge => ({
    getAuthState: vi.fn().mockResolvedValue({
      status: "connected",
      email: "reader@example.com",
    }),
    signIn: vi.fn(),
    signOut: vi.fn(),
    pullFile: vi.fn(),
    pushFile: vi.fn(),
  });

  const createMockSyncEngine = (
    overrides?: Partial<Record<string, unknown>>,
  ) => {
    let lastPullCompletedAt: number | null = null;
    const engine = {
      pullAndMerge: vi.fn(async () => {
        lastPullCompletedAt = Date.now();
        return { pulled: true, mergedNovels: 1 };
      }),
      getLastPullCompletedAt: vi.fn(() => lastPullCompletedAt),
      flushDebouncedPush: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
    return {
      engine: engine as unknown as SyncEngine,
      mocks: engine,
      setLastPullAt: (val: number | null) => {
        lastPullCompletedAt = val;
      },
    };
  };

  it("定数 AUTO_PULL_COOLDOWN_MS および後方互換 BACKGROUND_SYNC_THRESHOLD_MS が 60秒（60,000ms）であること", () => {
    expect(AUTO_PULL_COOLDOWN_MS).toBe(60_000);
    expect(BACKGROUND_SYNC_THRESHOLD_MS).toBe(AUTO_PULL_COOLDOWN_MS);
  });

  it("isReady === true 到達時に連携済みなら起動時 Pull が 1 回のみ実行されること (AC-BS-13, Issue #418)", async () => {
    const { engine, mocks } = createMockSyncEngine();
    const bridge = createConnectedBridge();

    const { rerender } = renderHook(() => useBackgroundAutoPull(), {
      wrapper: createWrapper({
        syncEngine: engine,
        cloudSyncBridge: bridge,
      }),
    });

    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);
    });

    rerender();
    await Promise.resolve();
    expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);
  });

  it("visible 復帰時に lastPullCompletedAt 基準で 60秒未満はスキップ・60秒以上/null/後方時刻ズレは pullAndMerge を実行すること", async () => {
    const baseTime = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseTime);
    const { engine, mocks, setLastPullAt } = createMockSyncEngine();
    const bridge = createConnectedBridge();

    renderHook(() => useBackgroundAutoPull(), {
      wrapper: createWrapper({
        syncEngine: engine,
        cloudSyncBridge: bridge,
      }),
    });

    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);
    });

    // 59,999ms 経過 → スキップ
    nowSpy.mockReturnValue(baseTime + AUTO_PULL_COOLDOWN_MS - 1);
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);

    // 60,000ms 経過 → 実行
    nowSpy.mockReturnValue(baseTime + AUTO_PULL_COOLDOWN_MS);
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(2);
    });

    // lastPullAt === null → 実行
    setLastPullAt(null);
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(3);
    });

    // 時計後方ズレ（Date.now() < lastPullAt）→ 永久凍結せず実行
    setLastPullAt(baseTime + 999_999);
    nowSpy.mockReturnValue(baseTime + AUTO_PULL_COOLDOWN_MS + 100);
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(4);
    });
  });

  it("hidden 移行時に flushDebouncedPush() を呼び出し、失敗してもクラッシュしないこと (Issue #418)", async () => {
    const { engine, mocks } = createMockSyncEngine({
      flushDebouncedPush: vi.fn().mockRejectedValue(new Error("offline")),
    });
    const bridge = createConnectedBridge();

    renderHook(() => useBackgroundAutoPull(), {
      wrapper: createWrapper({
        syncEngine: engine,
        cloudSyncBridge: bridge,
      }),
    });

    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);
    });

    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(mocks.flushDebouncedPush).toHaveBeenCalledTimes(1);
  });

  it("hidden/visible 以外の状態では Pull / Flush のどちらも呼ばれないこと", async () => {
    const { engine, mocks } = createMockSyncEngine();
    const bridge = createConnectedBridge();

    renderHook(() => useBackgroundAutoPull(), {
      wrapper: createWrapper({
        syncEngine: engine,
        cloudSyncBridge: bridge,
      }),
    });

    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);
    });

    act(() => {
      setVisibilityState("prerender" as DocumentVisibilityState);
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);
    expect(mocks.flushDebouncedPush).not.toHaveBeenCalled();
  });

  it("未連携（unlinked）状態の場合は起動時も visible 復帰時も pullAndMerge が実行されないこと", async () => {
    const { engine, mocks } = createMockSyncEngine();
    const unlinkedBridge: CloudSyncBridge = {
      getAuthState: vi
        .fn()
        .mockResolvedValue({ status: "unlinked", email: null }),
      signIn: vi.fn(),
      signOut: vi.fn(),
      pullFile: vi.fn(),
      pushFile: vi.fn(),
    };

    renderHook(() => useBackgroundAutoPull(), {
      wrapper: createWrapper({
        syncEngine: engine,
        cloudSyncBridge: unlinkedBridge,
      }),
    });

    await waitFor(() => {
      expect(unlinkedBridge.getAuthState).toHaveBeenCalledTimes(1);
    });
    expect(mocks.pullAndMerge).not.toHaveBeenCalled();

    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(() => {
      expect(unlinkedBridge.getAuthState).toHaveBeenCalledTimes(2);
    });
    expect(mocks.pullAndMerge).not.toHaveBeenCalled();
  });

  it("pullAndMerge 実行中の多重起動を防ぎ、失敗してもクラッシュせず次回復帰で再実行できること", async () => {
    let rejectFirst: ((err: Error) => void) | null = null;
    const pullAndMerge = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce({ pulled: true, mergedNovels: 2 });
    const { engine, mocks } = createMockSyncEngine({ pullAndMerge });
    const bridge = createConnectedBridge();

    renderHook(() => useBackgroundAutoPull(), {
      wrapper: createWrapper({
        syncEngine: engine,
        cloudSyncBridge: bridge,
      }),
    });

    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);
    });

    // 実行中に visible になっても多重起動しない
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);

    // 1回目がエラーで終了してもクラッシュせず isPullingRef が解放される
    await act(async () => {
      rejectFirst?.(new Error("Network error"));
      await Promise.resolve();
    });

    // 次回復帰時は再実行できる（lastPullCompletedAt が null のままなので即時実行）
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(2);
    });
  });

  it("cloudSyncBridge が未提供でも syncEngine があれば pullAndMerge を実行し、アンマウント解除・syncEngine 未提供スキップが安全に機能すること", async () => {
    const { engine, mocks } = createMockSyncEngine();

    const useServicesSpy = vi
      .spyOn(ServiceProviderModule, "useServices")
      .mockReturnValue({
        syncEngine: engine,
        cloudSyncBridge: undefined,
        isReady: true,
      } as unknown as ReturnType<typeof ServiceProviderModule.useServices>);

    const { unmount } = renderHook(() => useBackgroundAutoPull());

    await waitFor(() => {
      expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);
    });

    // アンマウント後はイベントを解除していること
    unmount();
    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.flushDebouncedPush).not.toHaveBeenCalled();
    expect(mocks.pullAndMerge).toHaveBeenCalledTimes(1);

    // syncEngine 未提供時も安全にスキップされること
    useServicesSpy.mockReturnValue({
      syncEngine: undefined,
      cloudSyncBridge: undefined,
      isReady: true,
    } as unknown as ReturnType<typeof ServiceProviderModule.useServices>);

    renderHook(() => useBackgroundAutoPull());
    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
  });
});
