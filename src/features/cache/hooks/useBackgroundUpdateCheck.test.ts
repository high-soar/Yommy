import { renderHook, act, waitFor } from "@testing-library/react";
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as ServiceProviderModule from "../../../app/ServiceProvider";
import { ServiceContext } from "../../../app/ServiceProvider";
import type { ServiceContextValue } from "../../../app/ServiceProvider";
import type { CacheScheduler } from "../types";
import type { NovelRepository, NovelSummary } from "../../../storage/types";
import { UPDATE_CHECK_THRESHOLD_MS } from "../../../shared/constants/cache";
import { useBackgroundUpdateCheck } from "./useBackgroundUpdateCheck";

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    value: state,
    writable: true,
    configurable: true,
  });
}

function makeNovelSummary(
  id: string,
  lastCheckedAt: string | null,
): NovelSummary {
  const nowIso = new Date().toISOString();
  return {
    id,
    siteType: "kakuyomu",
    remoteWorkId: id.split(":")[1] ?? id,
    canonicalUrl: `https://kakuyomu.jp/works/${id}`,
    title: `作品-${id}`,
    author: "著者",
    totalChapters: 3,
    cachedChapters: 0,
    totalByteSize: 0,
    bookmarkChapterIndex: null,
    bookmarkScrollProgress: 0,
    isFavorite: false,
    hasNewUpdate: false,
    latestEpisodePublishedAt: null,
    lastCheckedAt,
    lastReadAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

describe("useBackgroundUpdateCheck", () => {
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
    (value: Partial<ServiceContextValue>) =>
    ({ children }: { children: React.ReactNode }) =>
      React.createElement(
        ServiceContext.Provider,
        { value: value as ServiceContextValue },
        children,
      );

  const createSchedulerMock = () =>
    ({
      enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
    }) as unknown as CacheScheduler;

  it("isReady 到達時に 1 時間以上経過した作品（および未確認・不正日付作品）のみを enqueueUpdateCheck({ force: false }) へ投入すること (AC-BS-17)", async () => {
    const now = Date.now();
    const staleDate = new Date(
      now - UPDATE_CHECK_THRESHOLD_MS - 1000,
    ).toISOString();
    const freshDate = new Date(now - 60_000).toISOString();

    const listNovels = vi
      .fn()
      .mockResolvedValue([
        makeNovelSummary("n-null", null),
        makeNovelSummary("n-stale", staleDate),
        makeNovelSummary("n-fresh", freshDate),
        makeNovelSummary("n-invalid", "not-a-date"),
      ]);
    const scheduler = createSchedulerMock();

    renderHook(() => useBackgroundUpdateCheck(), {
      wrapper: createWrapper({
        isReady: true,
        cacheScheduler: scheduler,
        novelRepository: { listNovels } as unknown as NovelRepository,
      }),
    });

    await waitFor(() => {
      expect(scheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(1);
    });
    expect(scheduler.enqueueUpdateCheck).toHaveBeenCalledWith(
      ["n-null", "n-stale", "n-invalid"],
      { force: false },
    );
  });

  it("visibilitychange で visible へ復帰するたびに（休止閾値なしで）再スキャンし、hidden では実行しないこと (AC-BS-17)", async () => {
    const now = Date.now();
    const staleDate = new Date(
      now - UPDATE_CHECK_THRESHOLD_MS - 1000,
    ).toISOString();
    const freshDate = new Date(now - 10_000).toISOString();

    const listNovels = vi
      .fn()
      .mockResolvedValueOnce([makeNovelSummary("n-1", staleDate)])
      .mockResolvedValueOnce([
        makeNovelSummary("n-1", freshDate),
        makeNovelSummary("n-2", null),
      ])
      .mockResolvedValueOnce([
        makeNovelSummary("n-1", freshDate),
        makeNovelSummary("n-2", freshDate),
      ]);
    const scheduler = createSchedulerMock();

    renderHook(() => useBackgroundUpdateCheck(), {
      wrapper: createWrapper({
        isReady: true,
        cacheScheduler: scheduler,
        novelRepository: { listNovels } as unknown as NovelRepository,
      }),
    });

    await waitFor(() => {
      expect(scheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(1);
    });
    expect(scheduler.enqueueUpdateCheck).toHaveBeenLastCalledWith(["n-1"], {
      force: false,
    });

    // hidden では発火しない
    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(listNovels).toHaveBeenCalledTimes(1);

    // visible 復帰（1回目: 経過時間閾値なしですぐ実行）
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(scheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(2);
    });
    expect(scheduler.enqueueUpdateCheck).toHaveBeenLastCalledWith(["n-2"], {
      force: false,
    });

    // visible 復帰（2回目: stale 0件時は enqueueUpdateCheck を呼ばない）
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(listNovels).toHaveBeenCalledTimes(3);
    });
    expect(scheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(2);
  });

  it("スキャン実行中の多重発火を isScanningRef で抑止し、完了後は再実行可能であること", async () => {
    let resolveList!: (rows: NovelSummary[]) => void;
    const firstListPromise = new Promise<NovelSummary[]>((resolve) => {
      resolveList = resolve;
    });
    const listNovels = vi
      .fn()
      .mockReturnValueOnce(firstListPromise)
      .mockResolvedValueOnce([makeNovelSummary("n-next", null)]);
    const scheduler = createSchedulerMock();

    renderHook(() => useBackgroundUpdateCheck(), {
      wrapper: createWrapper({
        isReady: true,
        cacheScheduler: scheduler,
        novelRepository: { listNovels } as unknown as NovelRepository,
      }),
    });

    expect(listNovels).toHaveBeenCalledTimes(1);

    // 1回目スキャン未完了中に visible 発火しても多重実行しない
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(listNovels).toHaveBeenCalledTimes(1);

    // 1回目完了
    await act(async () => {
      resolveList([makeNovelSummary("n-first", null)]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(scheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(1);
    });

    // 完了後は再度 visible 復帰で実行可能
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(scheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(2);
    });
    expect(scheduler.enqueueUpdateCheck).toHaveBeenLastCalledWith(["n-next"], {
      force: false,
    });
  });

  it("listNovels または enqueueUpdateCheck が失敗してもクラッシュせず isScanningRef が解放されること", async () => {
    const listNovels = vi
      .fn()
      .mockRejectedValueOnce(new Error("DB 取得失敗"))
      .mockResolvedValueOnce([makeNovelSummary("n-recover", null)]);
    const scheduler = createSchedulerMock();
    vi.mocked(scheduler.enqueueUpdateCheck)
      .mockRejectedValueOnce(new Error("キュー投入失敗"))
      .mockResolvedValueOnce(undefined);

    renderHook(() => useBackgroundUpdateCheck(), {
      wrapper: createWrapper({
        isReady: true,
        cacheScheduler: scheduler,
        novelRepository: { listNovels } as unknown as NovelRepository,
      }),
    });

    await waitFor(() => {
      expect(listNovels).toHaveBeenCalledTimes(1);
    });
    expect(scheduler.enqueueUpdateCheck).not.toHaveBeenCalled();

    // 失敗後も再スキャンできる
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(scheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(1);
    });
  });

  it("listNovels 待機中のアンマウント時は enqueueUpdateCheck を呼ばず、リスナーも解除されること", async () => {
    let resolveList!: (rows: NovelSummary[]) => void;
    const pendingList = new Promise<NovelSummary[]>((resolve) => {
      resolveList = resolve;
    });
    const listNovels = vi.fn().mockReturnValue(pendingList);
    const scheduler = createSchedulerMock();

    const { unmount } = renderHook(() => useBackgroundUpdateCheck(), {
      wrapper: createWrapper({
        isReady: true,
        cacheScheduler: scheduler,
        novelRepository: { listNovels } as unknown as NovelRepository,
      }),
    });

    expect(listNovels).toHaveBeenCalledTimes(1);
    unmount();

    await act(async () => {
      resolveList([makeNovelSummary("n-after-unmount", null)]);
      await Promise.resolve();
    });
    expect(scheduler.enqueueUpdateCheck).not.toHaveBeenCalled();

    // アンマウント後の visibilitychange でも実行されない
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(listNovels).toHaveBeenCalledTimes(1);
  });

  it("isReady が false、cacheScheduler 未注入、または novelRepository.listNovels 未提供時は安全に何もしないこと", () => {
    const listNovels = vi.fn();
    const scheduler = createSchedulerMock();

    const useServicesSpy = vi.spyOn(ServiceProviderModule, "useServices");

    useServicesSpy.mockReturnValue({
      isReady: false,
      cacheScheduler: scheduler,
      novelRepository: { listNovels } as unknown as NovelRepository,
    } as unknown as ServiceContextValue);
    renderHook(() => useBackgroundUpdateCheck());
    expect(listNovels).not.toHaveBeenCalled();

    useServicesSpy.mockReturnValue({
      isReady: true,
      cacheScheduler: undefined,
      novelRepository: { listNovels } as unknown as NovelRepository,
    } as unknown as ServiceContextValue);
    renderHook(() => useBackgroundUpdateCheck());
    expect(listNovels).not.toHaveBeenCalled();

    useServicesSpy.mockReturnValue({
      isReady: true,
      cacheScheduler: scheduler,
      novelRepository: {} as unknown as NovelRepository,
    } as unknown as ServiceContextValue);
    renderHook(() => useBackgroundUpdateCheck());
    expect(scheduler.enqueueUpdateCheck).not.toHaveBeenCalled();
  });
});
