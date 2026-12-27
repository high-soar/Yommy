import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createCacheScheduler } from "./cacheScheduler";
import type {
  CacheNovelProgress,
  NovelUpdatedEvent,
  UpdateCheckProgress,
} from "../types";
import { resetTestDb } from "../../../storage/adapter/inMemoryDb";
import { SqlNovelRepository } from "../../../storage/repositories/novelRepository";
import { SqlChapterRepository } from "../../../storage/repositories/chapterRepository";
import { SqlQueueRepository } from "../../../storage/repositories/queueRepository";
import { MockHttpClient } from "../../../bridges/http/mockHttpClient";
import type { HttpClientBridge } from "../../../bridges/http/types";
import { createDefaultParserRegistry } from "../../../parsers/parserRegistry";
import { DEFAULT_TOC_PAGE_INTERVAL_MS } from "../../../parsers/fetchFullNovelIndex";
import type { ParsedNovelIndex } from "../../../parsers/types";
import {
  CACHE_TTL_MS,
  PREFETCH_INTERVAL_MS,
  SHORT_TIMEOUT_MS,
  STANDARD_TIMEOUT_MS,
  UPDATE_CHECK_THRESHOLD_MS,
} from "../../../shared/constants/cache";
import narouIndexPage1Html from "../../../parsers/narou/__fixtures__/work_index_serialized.html?raw";
import narouIndexPage2Html from "../../../parsers/narou/__fixtures__/work_index_page2.html?raw";

const WORK_ID = "1177354054881162325";
const episodeUrl = (idx: number) =>
  `https://kakuyomu.jp/works/${WORK_ID}/episodes/ep-${idx}`;
const episodeHtml = (idx: number) =>
  `<html><body><div class='widget-episodeBody'><p>第${idx}話の本文</p></div></body></html>`;

async function seedNovel(
  novelRepo: SqlNovelRepository,
  chapterRepo: SqlChapterRepository,
  options: {
    workId?: string;
    chapterCount: number;
    cachedIndexes?: number[];
    downloadedAtByIndex?: (idx: number) => string;
  },
) {
  const workId = options.workId ?? WORK_ID;
  const novel = await novelRepo.upsertNovelWithToc(
    {
      siteType: "kakuyomu",
      remoteWorkId: workId,
      canonicalUrl: `https://kakuyomu.jp/works/${workId}`,
      title: `テスト作品-${workId}`,
      author: "テスト著者",
      synopsis: "あらすじ",
      chapters: Array.from({ length: options.chapterCount }, (_, i) => ({
        chapterIndex: i + 1,
        remoteChapterId: `ep-${i + 1}`,
        partTitle: "第一章",
        title: `第${i + 1}話`,
        url: `https://kakuyomu.jp/works/${workId}/episodes/ep-${i + 1}`,
        publishedAt: "2026-01-01T00:00:00Z",
      })),
      nextTocPageUrl: null,
    },
    "2026-01-01T00:00:00Z",
  );

  const cachedSet = new Set(options.cachedIndexes ?? []);
  for (const idx of cachedSet) {
    const downloadedAt = options.downloadedAtByIndex
      ? options.downloadedAtByIndex(idx)
      : new Date().toISOString();
    await chapterRepo.saveChapterBody(
      novel.id,
      idx,
      {
        remoteChapterId: `ep-${idx}`,
        title: `第${idx}話`,
        bodyHtml: `<p>既存本文${idx}</p>`,
        byteSize: 20,
        prevChapterUrl: null,
        nextChapterUrl: null,
      },
      downloadedAt,
    );
  }

  return novel;
}

describe("createCacheScheduler", () => {
  let novelRepo: SqlNovelRepository;
  let chapterRepo: SqlChapterRepository;
  let queueRepo: SqlQueueRepository;

  beforeEach(async () => {
    const db = await resetTestDb();
    novelRepo = new SqlNovelRepository(db);
    chapterRepo = new SqlChapterRepository(db);
    queueRepo = new SqlQueueRepository(db);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("優先度調停・同時接続数1・割り込み再開", () => {
    it("high > medium > low の優先順で最大同時 HTTP リクエスト数を 1 に制限して実行すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 5,
      });

      let inFlight = 0;
      let maxInFlight = 0;
      const callOrder: string[] = [];

      let releaseFirstLow!: () => void;
      const firstLowGate = new Promise<void>((r) => {
        releaseFirstLow = r;
      });
      let firstLowStarted!: () => void;
      const onFirstLowStarted = new Promise<void>((r) => {
        firstLowStarted = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const epMatch = /ep-(\d+)/.exec(opts.url);
          const epNum = Number(epMatch?.[1] ?? "0");
          callOrder.push(`ep-${epNum}`);

          try {
            if (epNum === 4 && callOrder.length === 1) {
              firstLowStarted();
              await new Promise<void>((resolve, reject) => {
                if (opts.signal?.aborted) {
                  reject(opts.signal.reason);
                  return;
                }
                opts.signal?.addEventListener(
                  "abort",
                  () => reject(opts.signal?.reason),
                  { once: true },
                );
                void firstLowGate.then(resolve);
              });
            }
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(epNum),
            };
          } finally {
            inFlight -= 1;
          }
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 10,
      });

      const statuses: CacheNovelProgress[] = [];
      scheduler.subscribeProgress(novel.id, (p) => {
        statuses.push(p);
      });

      await scheduler.enqueueBatchCache(novel.id, [4, 5]);
      await onFirstLowStarted;

      // low 実行中（ch 4 ダウンロード中）に medium と high を同時投入する
      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2],
        priority: "medium",
      });
      const highPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "high",
      });

      await highPromise;
      await mediumPromise;

      // 上位完了後、low が自動再開して ch 4, ch 5 を完走すること
      releaseFirstLow();
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });

      expect(maxInFlight).toBe(1);
      // 最初に low(4) が開始 -> high(1) が即時割り込み -> medium(2) -> low(4, 5) 自動再開
      expect(callOrder).toEqual(["ep-4", "ep-1", "ep-2", "ep-4", "ep-5"]);

      // low が preempted -> running -> completed と遷移していること
      expect(
        statuses.some(
          (s) => s.status === "preempted" && s.pausedReason === "preempted",
        ),
      ).toBe(true);
      expect(
        statuses.some(
          (s) => s.status === "running" && s.pausedReason === "none",
        ),
      ).toBe(true);
      expect(scheduler.getNovelProgress(novel.id)?.isBatchCaching).toBe(false);

      scheduler.dispose();
    });

    it("high 割り込みで中断された low の downloading 行は retryCount を増加させず pending に戻り先頭へ再キューされること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 3,
      });

      let ch1AbortedCount = 0;
      let releaseHigh!: () => void;
      const highGate = new Promise<void>((r) => {
        releaseHigh = r;
      });
      let notifyLowStarted!: () => void;
      const lowStarted = new Promise<void>((r) => {
        notifyLowStarted = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("ep-1")) {
            notifyLowStarted();
            return await new Promise((_, reject) => {
              opts.signal?.addEventListener(
                "abort",
                () => {
                  ch1AbortedCount += 1;
                  reject(new DOMException("Aborted", "AbortError"));
                },
                { once: true },
              );
            });
          }
          await highGate;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(3),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 10,
      });

      await scheduler.enqueueBatchCache(novel.id, [1, 2]);
      await lowStarted;

      const highPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [3],
        priority: "high",
      });

      await vi.waitFor(async () => {
        const items = await queueRepo.listByNovelId(novel.id);
        const ch1 = items.find((q) => q.chapterIndex === 1);
        expect(ch1?.status).toBe("pending");
        expect(ch1?.retryCount).toBe(0);
      });

      expect(ch1AbortedCount).toBe(1);
      expect(scheduler.getNovelProgress(novel.id)).toMatchObject({
        status: "preempted",
        pausedReason: "preempted",
        isBatchCaching: true,
      });

      await scheduler.pauseNovelTasks(novel.id);
      releaseHigh();
      await highPromise;
      scheduler.dispose();
    });

    it("medium スリープ中に high が割り込んだ場合、medium を即中断して high を 0ms 実行し、後に残 medium を再開すること", async () => {
      vi.useFakeTimers();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 4,
      });

      const httpClient = new MockHttpClient();
      for (let i = 1; i <= 4; i++) {
        httpClient.setResponse(episodeUrl(i), { html: episodeHtml(i) });
      }
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
      });

      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2, 3],
        priority: "medium",
      });

      // medium の初期インターバル 1500ms 待機中（まだ HTTP 未発火）に high を投入
      await vi.advanceTimersByTimeAsync(500);
      expect(getHtmlSpy).not.toHaveBeenCalled();

      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "high",
      });
      // high は 0ms で即時取得完了
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      expect(getHtmlSpy.mock.calls[0]?.[0].url).toBe(episodeUrl(1));

      // 残り medium(2, 3) が自動再開・完了すること
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 2);
      await mediumPromise;

      expect(getHtmlSpy).toHaveBeenCalledTimes(3);
      const ch3 = await chapterRepo.getChapter(novel.id, 3);
      expect(ch3?.bodyHtml).toContain("第3話の本文");

      scheduler.dispose();
    });
  });

  describe("high 優先度の TTL・タイムアウト・エラー処理", () => {
    it("7日以内キャッシュ済みの話は HTTP 通信を行わず即 resolve し、空配列や事前 abort 時も通信しないこと", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedIndexes: [1],
      });
      const httpClient = new MockHttpClient();
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
      });

      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [],
        priority: "high",
      });
      const preAborted = new AbortController();
      preAborted.abort();
      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2],
        priority: "medium",
        signal: preAborted.signal,
      });
      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "high",
      });

      expect(getHtmlSpy).not.toHaveBeenCalled();
      scheduler.dispose();
    });

    it("7日経過した古いキャッシュの high 取得は SHORT_TIMEOUT_MS を使用し、失敗時は既存キャッシュを維持して resolve すること", async () => {
      const eightDaysAgo = new Date(
        Date.now() - (CACHE_TTL_MS + 24 * 60 * 60 * 1000),
      ).toISOString();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 1,
        cachedIndexes: [1],
        downloadedAtByIndex: () => eightDaysAgo,
      });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const httpClient = new MockHttpClient();
      httpClient.setResponse(episodeUrl(1), () => {
        throw new Error("timeout");
      });
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
      });

      await expect(
        scheduler.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [1],
          priority: "high",
        }),
      ).resolves.toBeUndefined();

      expect(getHtmlSpy).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: SHORT_TIMEOUT_MS }),
      );
      expect(warnSpy).toHaveBeenCalled();
      const ch1 = await chapterRepo.getChapter(novel.id, 1);
      expect(ch1?.bodyHtml).toBe("<p>既存本文1</p>");
      scheduler.dispose();
    });

    it("未キャッシュ話の high 取得は STANDARD_TIMEOUT_MS を使用し、通信エラー・HTTPエラー・パースエラー時に reject すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 3,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(episodeUrl(1), () => {
        throw new Error("network down");
      });
      httpClient.setResponse(episodeUrl(2), { status: 404, html: "not found" });
      httpClient.setResponse(episodeUrl(3), {
        status: 200,
        html: "<html><body></body></html>",
      });
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const parserRegistry = createDefaultParserRegistry();
      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry,
      });

      await expect(
        scheduler.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [1],
          priority: "high",
        }),
      ).rejects.toThrow("network down");
      expect(getHtmlSpy).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: STANDARD_TIMEOUT_MS }),
      );

      await expect(
        scheduler.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [2],
          priority: "high",
        }),
      ).rejects.toThrow("HTTP 404");

      const parser = parserRegistry.requireParser(episodeUrl(3));
      vi.spyOn(parser, "parseChapterContent").mockImplementationOnce(() => {
        throw new Error("parse error");
      });
      await expect(
        scheduler.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [3],
          priority: "high",
        }),
      ).rejects.toThrow("parse error");

      scheduler.dispose();
    });
  });

  describe("medium 優先度のレート制限・エラー耐性・caller abort 分離", () => {
    it("初回および連続リクエスト間で prefetchIntervalMs 待機し、通信直前鮮度チェック・エラー時非 reject・バッチ進捗同期を行うこと", async () => {
      vi.useFakeTimers();
      const eightDaysAgo = new Date(
        Date.now() - (CACHE_TTL_MS + 86400000),
      ).toISOString();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 5,
        cachedIndexes: [2, 3],
        downloadedAtByIndex: (idx) =>
          idx === 3 ? eightDaysAgo : new Date().toISOString(),
      });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const httpClient = new MockHttpClient();
      httpClient.setResponse(episodeUrl(1), { html: episodeHtml(1) });
      httpClient.setResponse(episodeUrl(3), { html: episodeHtml(3) });
      httpClient.setResponse(episodeUrl(4), { status: 500, html: "error" });
      httpClient.setResponse(episodeUrl(5), { html: episodeHtml(5) });
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
      });

      // バッチ（1, 3, 5）を登録後、1 は進行する前に medium が [2(新鮮), 3(期限切れ), 4(失敗), 5(未取得)] を先読み
      await scheduler.enqueueBatchCache(novel.id, [1, 3, 5]);

      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2, 3, 4, 5],
        priority: "medium",
      });

      // medium の初期待機終了後に第3話が取得開始される
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
      const ch3 = await chapterRepo.getChapter(novel.id, 3);
      expect(ch3?.bodyHtml).toContain("第3話の本文");

      // 第4話（500警告）→ 第5話取得完了（rejectしない）
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 2);
      await expect(mediumPromise).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalled();

      // 第2話は新鮮スキップのため通信していないこと
      expect(
        getHtmlSpy.mock.calls.some((c) => c[0].url === episodeUrl(2)),
      ).toBe(false);

      // バッチ残りの第1話も自動再開して完走すること
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 2);
      expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      scheduler.dispose();
    });

    it("medium の caller signal が abort された場合、medium のみ停止して待機中 low タスクが自動再開すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 3,
      });

      let onMediumStarted!: () => void;
      const mediumStarted = new Promise<void>((r) => {
        onMediumStarted = r;
      });
      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("ep-2")) {
            onMediumStarted();
            return await new Promise((_, reject) => {
              opts.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      const controller = new AbortController();
      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2, 3],
        priority: "medium",
        signal: controller.signal,
      });

      await scheduler.enqueueBatchCache(novel.id, [1]);
      await mediumStarted;

      controller.abort();
      await expect(mediumPromise).resolves.toBeUndefined();

      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });
      const ch1 = await chapterRepo.getChapter(novel.id, 1);
      expect(ch1?.bodyHtml).toContain("第1話の本文");
      scheduler.dispose();
    });
  });

  describe("low 一括キャッシュ（キュー登録・リトライ上限・失敗保持・制御API）", () => {
    it("enqueueBatchCache が interrupted 回復・新鮮除外・明示的 maxRetryCount 除外・enqueueChapters 登録完了時点で即時 resolve し、重複起動を抑止すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 4,
        cachedIndexes: [1],
      });

      // ch 2 を interrupted downloading、ch 4 を retryCount=3 (maxRetryCount 到達) として準備
      await queueRepo.enqueueChapters(novel.id, [
        { chapterIndex: 1, targetUrl: episodeUrl(1) },
        { chapterIndex: 2, targetUrl: episodeUrl(2) },
        { chapterIndex: 3, targetUrl: episodeUrl(3) },
        { chapterIndex: 4, targetUrl: episodeUrl(4) },
      ]);
      await queueRepo.updateStatus(novel.id, 2, "downloading");
      for (let i = 0; i < 3; i++) {
        await queueRepo.updateStatus(novel.id, 4, "failed", {
          lastError: "err",
          incrementRetry: true,
        });
      }

      const httpClient = new MockHttpClient();
      httpClient.setResponse(episodeUrl(2), { html: episodeHtml(2) });
      httpClient.setResponse(episodeUrl(3), () => {
        throw new Error("503 Unavailable");
      });

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        maxRetryCount: 3,
        prefetchIntervalMs: 5,
      });

      // 全話取得を待つ前に即時 resolve すること（対象外 failed ch 4 も total / failedCount に保持）
      await scheduler.enqueueBatchCache(novel.id, [1, 2, 3, 4]);
      expect(scheduler.isNovelBatchCaching(novel.id)).toBe(true);
      expect(scheduler.getNovelProgress(novel.id)).toMatchObject({
        total: 3,
        failedCount: 1,
        failedChapterIndexes: [4],
      });

      // 重複起動時は追加キュー登録されないこと
      const enqueueSpy = vi.spyOn(queueRepo, "enqueueChapters");
      await scheduler.enqueueBatchCache(novel.id, [1, 2, 3, 4]);
      expect(enqueueSpy).not.toHaveBeenCalled();

      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });

      // ch 3 失敗が failedChapterIndexes に追加記録され、ch 4 は maxRetryCount 到達で対象外のまま保持されること
      expect(scheduler.getNovelProgress(novel.id)).toMatchObject({
        status: "completed",
        isBatchCaching: false,
        current: 2,
        total: 3,
        failedCount: 2,
        failedChapterIndexes: [3, 4],
      });
      const items = await queueRepo.listByNovelId(novel.id);
      const q3 = items.find((q) => q.chapterIndex === 3);
      const q4 = items.find((q) => q.chapterIndex === 4);
      expect(q3?.status).toBe("failed");
      expect(q3?.retryCount).toBe(1);
      expect(q3?.lastError).toBe("503 Unavailable");
      expect(q4?.retryCount).toBe(3);

      scheduler.dispose();
    });

    it("対象話が 0 件の場合（全話キャッシュ済みまたは maxRetryCount 到達）は即座に completed を通知すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedIndexes: [1, 2],
      });
      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: new MockHttpClient(),
        parserRegistry: createDefaultParserRegistry(),
      });

      const events: CacheNovelProgress[] = [];
      scheduler.subscribeProgress(novel.id, (p) => events.push(p));

      await scheduler.enqueueBatchCache(novel.id, [1, 2]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        status: "completed",
        isBatchCaching: false,
        current: 0,
        total: 0,
        failedCount: 0,
      });
      expect(scheduler.isNovelBatchCaching(novel.id)).toBe(false);
      scheduler.dispose();
    });

    it("low で7日経過キャッシュの取得が失敗した場合は既存キャッシュを保持し completed 扱いとして継続すること", async () => {
      const eightDaysAgo = new Date(
        Date.now() - (CACHE_TTL_MS + 86400000),
      ).toISOString();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        chapterCount: 1,
        cachedIndexes: [1],
        downloadedAtByIndex: () => eightDaysAgo,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(episodeUrl(1), () => {
        throw new Error("offline");
      });
      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      await scheduler.enqueueBatchCache(novel.id, [1]);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });
      expect(scheduler.getNovelProgress(novel.id)?.failedCount).toBe(0);
      scheduler.dispose();
    });

    it("pauseNovelTasks / cancelNovelTasks(clearQueue有無) / cancelAllTasks(clearQueue有無) / syncNovelProgress / subscribeProgress / dispose が仕様通り動作すること", async () => {
      const novelA = await seedNovel(novelRepo, chapterRepo, {
        workId: "work-a",
        chapterCount: 3,
      });
      const novelB = await seedNovel(novelRepo, chapterRepo, {
        workId: "work-b",
        chapterCount: 2,
      });

      let allowResolveB1!: () => void;
      let notifyA2Started!: () => void;
      const a2Started = new Promise<void>((r) => {
        notifyA2Started = r;
      });
      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("work-a") && opts.url.endsWith("ep-2")) {
            notifyA2Started();
            return await new Promise((_, reject) => {
              opts.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          if (opts.url.includes("work-b") && opts.url.endsWith("ep-1")) {
            await new Promise<void>((r, reject) => {
              allowResolveB1 = r;
              opts.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          const epNum = /ep-(\d+)/.exec(opts.url)?.[1] ?? "1";
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(Number(epNum)),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      expect(scheduler.getNovelProgress("non-existent")).toBeNull();

      const aStatuses: CacheNovelProgress["status"][] = [];
      const unsubscribeA = scheduler.subscribeProgress(novelA.id, (p) => {
        aStatuses.push(p.status);
      });

      await scheduler.enqueueBatchCache(novelA.id, [1, 2, 3]);
      await a2Started;

      // pauseNovelTasks: ep-2 の downloading を pending に戻し paused を通知
      await scheduler.pauseNovelTasks(novelA.id);
      expect(aStatuses.at(-1)).toBe("paused");
      expect(scheduler.isNovelBatchCaching(novelA.id)).toBe(false);
      const pausedQueueA = await queueRepo.listByNovelId(novelA.id);
      expect(pausedQueueA.map((q) => [q.chapterIndex, q.status])).toEqual([
        [2, "pending"],
        [3, "pending"],
      ]);

      // 購読解除後は通知されないが同期は安全に動作すること
      unsubscribeA();
      await chapterRepo.saveChapterBody(
        novelA.id,
        2,
        {
          remoteChapterId: "ep-2",
          title: "第2話",
          bodyHtml: "<p>WebView取得</p>",
          byteSize: 15,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );
      await queueRepo.deleteByNovelAndChapters(novelA.id, [2]);
      await scheduler.syncNovelProgress(novelA.id);
      await scheduler.syncNovelProgress("unknown-novel");

      // cancelNovelTasks(clearQueue: false) でキューを保持したまま cancelled になること
      await scheduler.enqueueBatchCache(novelA.id, [3]);
      await scheduler.cancelNovelTasks(novelA.id, { clearQueue: false });
      expect(scheduler.getNovelProgress(novelA.id)?.status).toBe("cancelled");
      expect((await queueRepo.listByNovelId(novelA.id)).length).toBe(1);

      // cancelNovelTasks(デフォルト clearQueue: true) でキューがクリアされること
      await scheduler.cancelNovelTasks(novelA.id);
      expect((await queueRepo.listByNovelId(novelA.id)).length).toBe(0);

      // cancelAllTasks(clearQueue: false) -> cancelAllTasks(true)
      await scheduler.enqueueBatchCache(novelB.id, [1, 2]);
      await scheduler.cancelAllTasks({ clearQueue: false });
      expect(scheduler.getNovelProgress(novelB.id)?.status).toBe("cancelled");
      expect((await queueRepo.listByNovelId(novelB.id)).length).toBe(2);

      await scheduler.cancelAllTasks();
      expect((await queueRepo.listByNovelId(novelB.id)).length).toBe(0);

      void allowResolveB1;
      scheduler.dispose();
      // 二重 dispose も安全であること
      scheduler.dispose();
    });
  });

  describe("Tombstone / 並行削除保護 (getChapter !== null)", () => {
    it("HTTP 通信直前または直後に getChapter が null を返した場合、残タスクを破棄して cancelled に遷移し保存・失敗更新を行わないこと", async () => {
      const novelPre = await seedNovel(novelRepo, chapterRepo, {
        workId: "tomb-pre",
        chapterCount: 2,
      });
      const novelPost = await seedNovel(novelRepo, chapterRepo, {
        workId: "tomb-post",
        chapterCount: 2,
      });

      const saveSpy = vi.spyOn(chapterRepo, "saveChapterBody");
      const updateStatusSpy = vi.spyOn(queueRepo, "updateStatus");

      // 通信前 Tombstone: 開始直後に novelPre を削除
      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("tomb-post")) {
            await novelRepo.deleteNovel(novelPost.id);
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      await novelRepo.deleteNovel(novelPre.id);
      // getChapter が null のため high も書き込みを行わず終了
      await scheduler.enqueuePrefetch({
        novelId: novelPre.id,
        chapterIndexes: [1],
        priority: "high",
      });

      // 通信後 Tombstone: getHtml 中に novelPost を削除 -> low 残タスク破棄 & cancelled
      await scheduler.enqueueBatchCache(novelPost.id, [1, 2]);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novelPost.id)?.status).toBe(
          "cancelled",
        );
      });

      expect(saveSpy).not.toHaveBeenCalled();
      expect(
        updateStatusSpy.mock.calls.some(([, , st]) => st === "failed"),
      ).toBe(false);

      scheduler.dispose();
    });

    it("low の通信前・失敗時 Tombstone および high/medium の通信後・失敗時 Tombstone でも安全中断し書き込みを行わないこと", async () => {
      const novelLowPre = await seedNovel(novelRepo, chapterRepo, {
        workId: "tomb-low-pre",
        chapterCount: 2,
      });
      const novelLowErr = await seedNovel(novelRepo, chapterRepo, {
        workId: "tomb-low-err",
        chapterCount: 1,
      });
      const novelHighPost = await seedNovel(novelRepo, chapterRepo, {
        workId: "tomb-high-post",
        chapterCount: 1,
      });
      const novelHighErr = await seedNovel(novelRepo, chapterRepo, {
        workId: "tomb-high-err",
        chapterCount: 1,
      });

      const saveSpy = vi.spyOn(chapterRepo, "saveChapterBody");
      const updateStatusSpy = vi.spyOn(queueRepo, "updateStatus");

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("tomb-low-err")) {
            await novelRepo.deleteNovel(novelLowErr.id);
            throw new Error("net fail after delete");
          }
          if (opts.url.includes("tomb-high-post")) {
            await novelRepo.deleteNovel(novelHighPost.id);
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(1),
            };
          }
          if (opts.url.includes("tomb-high-err")) {
            await novelRepo.deleteNovel(novelHighErr.id);
            throw new Error("high fail after delete");
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      // low pre-HTTP Tombstone: enqueueBatchCache 後に DB 削除された状態でステップ開始
      await scheduler.enqueueBatchCache(novelLowPre.id, [1, 2]);
      await novelRepo.deleteNovel(novelLowPre.id);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novelLowPre.id)?.status).toBe(
          "cancelled",
        );
      });

      // low error-path Tombstone
      await scheduler.enqueueBatchCache(novelLowErr.id, [1]);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novelLowErr.id)?.status).toBe(
          "cancelled",
        );
      });

      // high post-HTTP & error-path Tombstone (reject せず書き込みも行わず終了)
      await expect(
        scheduler.enqueuePrefetch({
          novelId: novelHighPost.id,
          chapterIndexes: [1],
          priority: "high",
        }),
      ).resolves.toBeUndefined();
      await expect(
        scheduler.enqueuePrefetch({
          novelId: novelHighErr.id,
          chapterIndexes: [1],
          priority: "high",
        }),
      ).resolves.toBeUndefined();

      expect(saveSpy).not.toHaveBeenCalled();
      expect(
        updateStatusSpy.mock.calls.some(([, , st]) => st === "failed"),
      ).toBe(false);

      scheduler.dispose();
    });
  });

  describe("追加境界分岐（再同期・maxRetry上限・abort保護・dispose後防御）", () => {
    it("アクティブ/一時停止バッチに対する syncNovelProgress が外部保存を検知し、失敗解除・完了遷移（およびクリア）を行うこと", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "sync-active",
        chapterCount: 3,
      });

      let releaseCh1!: () => void;
      const ch1Gate = new Promise<void>((r) => {
        releaseCh1 = r;
      });
      let notifyCh1Started!: () => void;
      const ch1Started = new Promise<void>((r) => {
        notifyCh1Started = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("ep-1")) {
            notifyCh1Started();
            await ch1Gate;
          }
          if (opts.url.endsWith("ep-2")) {
            throw new Error("temp fail");
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(3),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      await scheduler.enqueueBatchCache(novel.id, [1, 2, 3]);
      await ch1Started;

      // ch1 待機中に ch3 が外部（WebView等）でキャッシュ保存 & キュー削除されたと仮定
      await chapterRepo.saveChapterBody(
        novel.id,
        3,
        {
          remoteChapterId: "ep-3",
          title: "第3話",
          bodyHtml: "<p>外部取得</p>",
          byteSize: 12,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );
      await queueRepo.deleteByNovelAndChapters(novel.id, [3]);
      await scheduler.syncNovelProgress(novel.id);
      expect(scheduler.getNovelProgress(novel.id)?.current).toBe(1);

      releaseCh1();
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });
      // ep-2 が失敗として残っていること
      expect(
        scheduler.getNovelProgress(novel.id)?.failedChapterIndexes,
      ).toEqual([2]);

      // 失敗話 ep-2 を外部取得で救済し syncNovelProgress -> failedChapterIndexes から消えること
      await chapterRepo.saveChapterBody(
        novel.id,
        2,
        {
          remoteChapterId: "ep-2",
          title: "第2話",
          bodyHtml: "<p>外部救済</p>",
          byteSize: 12,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );
      await queueRepo.deleteByNovelAndChapters(novel.id, [2]);
      await scheduler.syncNovelProgress(novel.id);
      expect(
        scheduler.getNovelProgress(novel.id)?.failedChapterIndexes,
      ).toEqual([]);

      // paused 状態から全残話を外部保存して syncNovelProgress -> completed 遷移すること
      const novelPaused = await seedNovel(novelRepo, chapterRepo, {
        workId: "sync-paused",
        chapterCount: 2,
      });
      await scheduler.enqueueBatchCache(novelPaused.id, [1, 2]);
      await scheduler.pauseNovelTasks(novelPaused.id);
      await chapterRepo.saveChapterBody(
        novelPaused.id,
        1,
        {
          remoteChapterId: "ep-1",
          title: "第1話",
          bodyHtml: "<p>ext1</p>",
          byteSize: 10,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );
      await chapterRepo.saveChapterBody(
        novelPaused.id,
        2,
        {
          remoteChapterId: "ep-2",
          title: "第2話",
          bodyHtml: "<p>ext2</p>",
          byteSize: 10,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );
      await queueRepo.deleteByNovelAndChapters(novelPaused.id, [1, 2]);
      await scheduler.syncNovelProgress(novelPaused.id);
      expect(scheduler.getNovelProgress(novelPaused.id)?.status).toBe(
        "completed",
      );

      scheduler.dispose();
    });

    it("signal を無視して解決する通信中の中断・cancelNovelTasks の高/中優先度中断・待機キュー内 signal abort・maxRetryCount 到達 0件・dispose 後ガードが安全に動作すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "edge-all",
        chapterCount: 4,
      });
      const novelQueued = await seedNovel(novelRepo, chapterRepo, {
        workId: "edge-queued",
        chapterCount: 2,
      });

      // retryCount = maxRetryCount (3) 到達済みキューを作成し 0 targets 時の failed 保持を確認
      await queueRepo.enqueueChapters(novelQueued.id, [
        {
          chapterIndex: 1,
          targetUrl: `https://kakuyomu.jp/works/edge-queued/episodes/ep-1`,
        },
      ]);
      for (let i = 0; i < 3; i++) {
        await queueRepo.updateStatus(novelQueued.id, 1, "failed", {
          lastError: "fail",
          incrementRetry: true,
        });
      }

      let releaseIgnoredHttp!: () => void;
      const ignoredHttpGate = new Promise<void>((r) => {
        releaseIgnoredHttp = r;
      });
      let notifyIgnoredStarted!: () => void;
      const ignoredStarted = new Promise<void>((r) => {
        notifyIgnoredStarted = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("edge-all") && opts.url.endsWith("ep-1")) {
            notifyIgnoredStarted();
            // signal.aborted を無視して遅れて resolve するモック（abort後書き込み防止確認）
            await ignoredHttpGate;
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const saveSpy = vi.spyOn(chapterRepo, "saveChapterBody");
      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        maxRetryCount: 3,
        prefetchIntervalMs: 10,
      });

      // unsubscribe 二重呼び出し安全確認
      const unsub = scheduler.subscribeProgress(novel.id, () => {});
      unsub();
      unsub();

      // targets=0 でも maxRetryCount 到達 failed 行があれば clearNovelQueue されず failedChapterIndexes に残ること
      await scheduler.enqueueBatchCache(novelQueued.id, [1]);
      expect(
        scheduler.getNovelProgress(novelQueued.id)?.failedChapterIndexes,
      ).toEqual([1]);

      // high 実行中（signal 無視して遅れて解決）にキュー積み込み -> queued signal abort + cancelNovelTasks 検証
      const highActivePromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await ignoredStarted;

      const queuedController = new AbortController();
      const queuedMediumPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2],
        priority: "medium",
        signal: queuedController.signal,
      });
      // キュー待機中に caller signal を abort -> キューから除去され即 resolve
      queuedController.abort();
      await expect(queuedMediumPromise).resolves.toBeUndefined();

      // 待機中の別タスクを積んで cancelNovelTasks でアクティブ+待機を両方キャンセル
      const cancelPending = scheduler.cancelNovelTasks(novel.id);
      releaseIgnoredHttp();
      await highActivePromise;
      await cancelPending;
      expect(saveSpy).not.toHaveBeenCalled();

      // low 実行中（signal 無視して解決）に pauseNovelTasks -> downloadAndPersistChapter の aborted 戻り確認
      let releaseLowIgnored!: () => void;
      const lowIgnoredGate = new Promise<void>((r) => {
        releaseLowIgnored = r;
      });
      let notifyLowIgnoredStarted!: () => void;
      const lowIgnoredStarted = new Promise<void>((r) => {
        notifyLowIgnoredStarted = r;
      });
      vi.spyOn(httpClient, "getHtml").mockImplementationOnce(async (opts) => {
        notifyLowIgnoredStarted();
        await lowIgnoredGate;
        return {
          status: 200,
          url: opts.url,
          headers: {},
          html: episodeHtml(2),
        };
      });

      await scheduler.enqueueBatchCache(novel.id, [2]);
      await lowIgnoredStarted;
      const pausePromise = scheduler.pauseNovelTasks(novel.id);
      releaseLowIgnored();
      await pausePromise;

      // dispose 後の enqueuePrefetch / enqueueBatchCache は何もしないこと
      scheduler.dispose();
      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [3],
        priority: "high",
      });
      await scheduler.enqueueBatchCache(novel.id, [3]);
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it("medium が通信中に high で割り込まれた場合、残りの話数を保持して high 完了後に再開すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "med-preempt-http",
        chapterCount: 3,
      });

      let notifyCh2Started!: () => void;
      const ch2Started = new Promise<void>((r) => {
        notifyCh2Started = r;
      });
      let ch2Attempt = 0;

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("ep-2") && ch2Attempt === 0) {
            ch2Attempt += 1;
            notifyCh2Started();
            return await new Promise((_, reject) => {
              opts.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Preempted", "AbortError")),
                { once: true },
              );
            });
          }
          const epNum = /ep-(\d+)/.exec(opts.url)?.[1] ?? "1";
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(Number(epNum)),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2, 3],
        priority: "medium",
      });
      await ch2Started;

      // medium の ep-2 通信中に high(ep-1) で割り込み
      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await mediumPromise;

      const ch1 = await chapterRepo.getChapter(novel.id, 1);
      const ch2 = await chapterRepo.getChapter(novel.id, 2);
      const ch3 = await chapterRepo.getChapter(novel.id, 3);
      expect(ch1?.bodyHtml).toContain("第1話の本文");
      expect(ch2?.bodyHtml).toContain("第2話の本文");
      expect(ch3?.bodyHtml).toContain("第3話の本文");
      scheduler.dispose();
    });

    it("待機中 high の caller signal 中断・cancelQueuedPrefetches の他作品除外・low 実行直前の Tombstone / 既新鮮スキップが正しく動作すること", async () => {
      const novelBlocker = await seedNovel(novelRepo, chapterRepo, {
        workId: "blocker",
        chapterCount: 2,
      });
      const novelPreDel = await seedNovel(novelRepo, chapterRepo, {
        workId: "pre-del-low",
        chapterCount: 2,
      });
      const novelFreshSkip = await seedNovel(novelRepo, chapterRepo, {
        workId: "fresh-skip-low",
        chapterCount: 2,
      });

      let releaseBlocker!: () => void;
      const blockerGate = new Promise<void>((r) => {
        releaseBlocker = r;
      });
      let notifyBlockerStarted!: () => void;
      const blockerStarted = new Promise<void>((r) => {
        notifyBlockerStarted = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("blocker") && opts.url.endsWith("ep-1")) {
            notifyBlockerStarted();
            await blockerGate;
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      // 1. ブロッカー high(ep-1) を起動して後続をキュー待機させる
      const blockerPromise = scheduler.enqueuePrefetch({
        novelId: novelBlocker.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await blockerStarted;

      // 2. 待機中 high の caller signal abort
      const queuedHighCtrl = new AbortController();
      const queuedHighPromise = scheduler.enqueuePrefetch({
        novelId: novelBlocker.id,
        chapterIndexes: [2],
        priority: "high",
        signal: queuedHighCtrl.signal,
      });
      queuedHighCtrl.abort();
      await expect(queuedHighPromise).resolves.toBeUndefined();

      // 3. 待機キューに他作品タスクと対象作品タスクを両方積み、novelPreDel のみ cancelNovelTasks で除去
      const otherMediumPromise = scheduler.enqueuePrefetch({
        novelId: novelFreshSkip.id,
        chapterIndexes: [2],
        priority: "medium",
      });
      const targetMediumPromise = scheduler.enqueuePrefetch({
        novelId: novelPreDel.id,
        chapterIndexes: [2],
        priority: "medium",
      });

      // 4. high/medium 待機中に low バッチを登録（preempted で開始）し、low 実行前に DB 更新・削除を行う
      await scheduler.enqueueBatchCache(novelPreDel.id, [1]);
      await scheduler.enqueueBatchCache(novelFreshSkip.id, [1]);
      await novelRepo.deleteNovel(novelPreDel.id);
      await chapterRepo.saveChapterBody(
        novelFreshSkip.id,
        1,
        {
          remoteChapterId: "ep-1",
          title: "第1話",
          bodyHtml: "<p>既キャッシュ</p>",
          byteSize: 10,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );

      // novelPreDel のみキャンセル（novelFreshSkip の medium はキューに残る）
      await scheduler.cancelNovelTasks(novelPreDel.id);
      await expect(targetMediumPromise).resolves.toBeUndefined();

      // ブロッカー解除 -> pre-del(Tombstoneスキップ済み) / fresh-skip(既新鮮でHTTPなし完了) / otherMedium が完了
      releaseBlocker();
      await blockerPromise;
      await otherMediumPromise;

      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novelFreshSkip.id)?.status).toBe(
          "completed",
        );
      });

      // high 実行前の low 事前 Tombstone (runLowStep 内の chapter === null) を個別検証
      const novelPreStep = await seedNovel(novelRepo, chapterRepo, {
        workId: "pre-step-tomb",
        chapterCount: 1,
      });
      let releaseHold!: () => void;
      const holdGate = new Promise<void>((r) => {
        releaseHold = r;
      });
      let notifyHoldStarted!: () => void;
      const holdStarted = new Promise<void>((r) => {
        notifyHoldStarted = r;
      });
      vi.spyOn(httpClient, "getHtml").mockImplementationOnce(async (opts) => {
        notifyHoldStarted();
        await holdGate;
        return {
          status: 200,
          url: opts.url,
          headers: {},
          html: episodeHtml(2),
        };
      });
      const holdPromise = scheduler.enqueuePrefetch({
        novelId: novelBlocker.id,
        chapterIndexes: [2],
        priority: "high",
      });
      await holdStarted;
      await scheduler.enqueueBatchCache(novelPreStep.id, [1]);
      await novelRepo.deleteNovel(novelPreStep.id);
      releaseHold();
      await holdPromise;
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novelPreStep.id)?.status).toBe(
          "cancelled",
        );
      });

      scheduler.dispose();
    });

    it("low が 1.5s スリープ中に medium または high が割り込むとスリープが即時中断され上位優先度が先に実行されること", async () => {
      vi.useFakeTimers();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "low-sleep-preempt",
        chapterCount: 3,
      });

      const httpClient = new MockHttpClient();
      for (let i = 1; i <= 3; i++) {
        httpClient.setResponse(
          `https://kakuyomu.jp/works/low-sleep-preempt/episodes/ep-${i}`,
          { html: episodeHtml(i) },
        );
      }

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
      });

      await scheduler.enqueueBatchCache(novel.id, [1, 2]);
      // ep-1 完了後、ep-2 の前の 1500ms スリープに入った状態まで少し進める
      await vi.advanceTimersByTimeAsync(100);
      expect(scheduler.getNovelProgress(novel.id)?.current).toBe(1);

      // low スリープ中に medium を投入 -> low スリープを即中断し preempted に遷移
      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [3],
        priority: "medium",
      });
      expect(scheduler.getNovelProgress(novel.id)?.status).toBe("preempted");

      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 2);
      await mediumPromise;

      // medium 完了後、low が ep-2 を取得して完了すること
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 2);
      expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      scheduler.dispose();
    });
  });

  describe("独立レビュー Round 1 指摘事項の境界・競合耐性", () => {
    it("enqueueBatchCache（targets > 0）でリトライ上限の既存 failed 行が clearNovelQueue で消去されず完了行のみ削除されること", async () => {
      const eightDaysAgo = new Date(
        Date.now() - (CACHE_TTL_MS + 86400000),
      ).toISOString();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "preserve-failed-row",
        chapterCount: 3,
        cachedIndexes: [3],
        downloadedAtByIndex: () => eightDaysAgo,
      });

      // 第1話は retryCount = 3 (failed) で上限到達、第2話は未取得、第3話は古いキャッシュで失敗->completed行残存
      await queueRepo.enqueueChapters(novel.id, [
        { chapterIndex: 1, targetUrl: episodeUrl(1) },
      ]);
      for (let i = 0; i < 3; i++) {
        await queueRepo.updateStatus(novel.id, 1, "failed", {
          lastError: "前回エラー",
          incrementRetry: true,
        });
      }

      const clearSpy = vi.spyOn(queueRepo, "clearNovelQueue");
      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        `https://kakuyomu.jp/works/preserve-failed-row/episodes/ep-2`,
        { html: episodeHtml(2) },
      );
      httpClient.setResponse(
        `https://kakuyomu.jp/works/preserve-failed-row/episodes/ep-3`,
        () => {
          throw new Error("stale refresh network error");
        },
      );

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        maxRetryCount: 3,
        prefetchIntervalMs: 0,
      });

      await scheduler.enqueueBatchCache(novel.id, [1, 2, 3]);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });

      expect(clearSpy).not.toHaveBeenCalled();

      const remainingQueue = await queueRepo.listByNovelId(novel.id);
      expect(remainingQueue.map((item) => item.chapterIndex)).toEqual([1]);
      expect(remainingQueue[0].status).toBe("failed");
      expect(remainingQueue[0].retryCount).toBe(3);

      scheduler.dispose();
    });

    it("downloadAndPersistChapter / runPrefetchTask / runLowStep の各 await 境界で AbortSignal 中断時に DB 更新や後続通信を抑止すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "await-abort-guards",
        chapterCount: 4,
        cachedIndexes: [3],
      });

      // 1. downloadAndPersistChapter の getChapter 後（HTTP 完了直後の Tombstone チェック）での abort
      const httpClient1 = new MockHttpClient();
      httpClient1.setResponse(
        `https://kakuyomu.jp/works/await-abort-guards/episodes/ep-1`,
        { html: episodeHtml(1) },
      );
      const scheduler1 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpClient1,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const controller1 = new AbortController();
      const saveSpy1 = vi.spyOn(chapterRepo, "saveChapterBody");
      const origGetChapter = chapterRepo.getChapter.bind(chapterRepo);
      let getCallCount1 = 0;
      const getSpy1 = vi
        .spyOn(chapterRepo, "getChapter")
        .mockImplementation(async (nId, chIdx) => {
          getCallCount1 += 1;
          const res = await origGetChapter(nId, chIdx);
          if (getCallCount1 === 2) {
            controller1.abort();
          }
          return res;
        });

      await scheduler1.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "medium",
        signal: controller1.signal,
      });
      expect(saveSpy1).not.toHaveBeenCalled();
      expect(scheduler1.getNovelProgress(novel.id)).toBeNull();
      getSpy1.mockRestore();
      saveSpy1.mockRestore();
      scheduler1.dispose();

      // 2. downloadAndPersistChapter の saveChapterBody 中の abort -> 保存完了後は queue 削除を実行（R1-22）
      const httpClient2 = new MockHttpClient();
      httpClient2.setResponse(
        `https://kakuyomu.jp/works/await-abort-guards/episodes/ep-1`,
        { html: episodeHtml(1) },
      );
      const scheduler2 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpClient2,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      let releaseSave2!: () => void;
      const saveGate2 = new Promise<void>((r) => {
        releaseSave2 = r;
      });
      let notifySaveStarted2!: () => void;
      const onSaveStarted2 = new Promise<void>((r) => {
        notifySaveStarted2 = r;
      });
      const origSave2 = chapterRepo.saveChapterBody.bind(chapterRepo);
      const saveSpy2 = vi
        .spyOn(chapterRepo, "saveChapterBody")
        .mockImplementationOnce(async (...args) => {
          notifySaveStarted2();
          await saveGate2;
          return await origSave2(...args);
        });
      const deleteQueueSpy2 = vi.spyOn(queueRepo, "deleteByNovelAndChapters");

      const controller2 = new AbortController();
      const p2 = scheduler2.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "medium",
        signal: controller2.signal,
      });
      await onSaveStarted2;
      controller2.abort();
      releaseSave2();
      await p2;
      expect(deleteQueueSpy2).toHaveBeenCalledWith(novel.id, [1]);
      saveSpy2.mockRestore();
      deleteQueueSpy2.mockRestore();
      scheduler2.dispose();

      // 3. runPrefetchTask の pre-HTTP getChapter 中の abort -> httpClient.getHtml 未呼出
      const httpClient3 = new MockHttpClient();
      const getHtmlSpy3 = vi.spyOn(httpClient3, "getHtml");
      const scheduler3 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpClient3,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      const controller3 = new AbortController();
      const getSpy3 = vi
        .spyOn(chapterRepo, "getChapter")
        .mockImplementationOnce(async (nId, chIdx) => {
          const res = await origGetChapter(nId, chIdx);
          controller3.abort();
          return res;
        });

      await scheduler3.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2],
        priority: "medium",
        signal: controller3.signal,
      });
      expect(getHtmlSpy3).not.toHaveBeenCalled();
      getSpy3.mockRestore();
      getHtmlSpy3.mockRestore();
      scheduler3.dispose();

      // 4. runLowStep の pre-HTTP getChapter 中の pause -> fresh 章でも deleteByNovelAndChapters / updateStatus 未実行
      const httpClient4 = new MockHttpClient();
      const scheduler4 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpClient4,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      let notifyLowGetStarted!: () => void;
      const onLowGetStarted = new Promise<void>((r) => {
        notifyLowGetStarted = r;
      });
      let releaseLowGet!: () => void;
      const lowGetGate = new Promise<void>((r) => {
        releaseLowGet = r;
      });
      const getSpy4 = vi
        .spyOn(chapterRepo, "getChapter")
        .mockImplementationOnce(async (nId, chIdx) => {
          notifyLowGetStarted();
          await lowGetGate;
          // 待機中に外部保存されて新鮮になった場合でも、pause 後なら deleteByNovelAndChapters は呼ばれない
          await chapterRepo.saveChapterBody(
            nId,
            chIdx,
            {
              remoteChapterId: "ep-4",
              title: "第4話",
              bodyHtml: "<p>外部保存</p>",
              byteSize: 16,
              prevChapterUrl: null,
              nextChapterUrl: null,
            },
            new Date().toISOString(),
          );
          return await origGetChapter(nId, chIdx);
        });
      const updateStatusSpy4 = vi.spyOn(queueRepo, "updateStatus");

      await scheduler4.enqueueBatchCache(novel.id, [4]);
      const deleteQueueSpy4 = vi.spyOn(queueRepo, "deleteByNovelAndChapters");
      await onLowGetStarted;
      const pausePromise4 = scheduler4.pauseNovelTasks(novel.id);
      releaseLowGet();
      await pausePromise4;

      expect(deleteQueueSpy4).not.toHaveBeenCalled();
      expect(updateStatusSpy4).not.toHaveBeenCalled();
      expect(scheduler4.getNovelProgress(novel.id)?.status).toBe("paused");
      getSpy4.mockRestore();
      deleteQueueSpy4.mockRestore();
      updateStatusSpy4.mockRestore();
      scheduler4.dispose();

      // 5. runLowStep の updateStatus("downloading") 中の abort -> resetInterruptedToPending で pending 復帰し HTTP 未実行
      const novel5 = await seedNovel(novelRepo, chapterRepo, {
        workId: "await-abort-downloading-status",
        chapterCount: 1,
      });
      const httpClient5 = new MockHttpClient();
      const getHtmlSpy5 = vi.spyOn(httpClient5, "getHtml");
      const scheduler5 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpClient5,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      let notifyDlUpdate!: () => void;
      const onDlUpdate = new Promise<void>((r) => {
        notifyDlUpdate = r;
      });
      let releaseDlUpdate!: () => void;
      const dlUpdateGate = new Promise<void>((r) => {
        releaseDlUpdate = r;
      });
      const origUpdate5 = queueRepo.updateStatus.bind(queueRepo);
      const updateSpy5 = vi
        .spyOn(queueRepo, "updateStatus")
        .mockImplementationOnce(async (nId, chIdx, st, opts) => {
          await origUpdate5(nId, chIdx, st, opts);
          notifyDlUpdate();
          await dlUpdateGate;
        });
      await scheduler5.enqueueBatchCache(novel5.id, [1]);
      await onDlUpdate;
      const pausePromise5 = scheduler5.pauseNovelTasks(novel5.id);
      releaseDlUpdate();
      await pausePromise5;
      expect(getHtmlSpy5).not.toHaveBeenCalled();
      const q5 = await queueRepo.listByNovelId(novel5.id);
      expect(q5[0].status).toBe("pending");
      updateSpy5.mockRestore();
      getHtmlSpy5.mockRestore();
      scheduler5.dispose();
    });

    it("enqueueBatchCache の各 await 境界で dispose() された場合は後続リポジトリ操作やキュー起動を行わず終了すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "batch-dispose-guards",
        chapterCount: 2,
        cachedIndexes: [1],
      });

      const runDisposeBoundary = async (
        intercept: "reset" | "list" | "delete" | "clear" | "enqueue",
        indexes: number[],
      ) => {
        const httpClient = new MockHttpClient();
        const scheduler = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient,
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 0,
        });

        const origReset = queueRepo.resetInterruptedToPending.bind(queueRepo);
        const origListChapters =
          chapterRepo.listChaptersByNovelId.bind(chapterRepo);
        const origDelete = queueRepo.deleteByNovelAndChapters.bind(queueRepo);
        const origClear = queueRepo.clearNovelQueue.bind(queueRepo);
        const origEnqueue = queueRepo.enqueueChapters.bind(queueRepo);

        if (intercept === "reset") {
          vi.spyOn(
            queueRepo,
            "resetInterruptedToPending",
          ).mockImplementationOnce(async (nId) => {
            await origReset(nId);
            scheduler.dispose();
          });
        } else if (intercept === "list") {
          vi.spyOn(chapterRepo, "listChaptersByNovelId").mockImplementationOnce(
            async (nId) => {
              const res = await origListChapters(nId);
              scheduler.dispose();
              return res;
            },
          );
        } else if (intercept === "delete") {
          vi.spyOn(
            queueRepo,
            "deleteByNovelAndChapters",
          ).mockImplementationOnce(async (nId, chs) => {
            await origDelete(nId, chs);
            scheduler.dispose();
          });
        } else if (intercept === "clear") {
          vi.spyOn(queueRepo, "clearNovelQueue").mockImplementationOnce(
            async (nId) => {
              await origClear(nId);
              scheduler.dispose();
            },
          );
        } else {
          vi.spyOn(queueRepo, "enqueueChapters").mockImplementationOnce(
            async (nId, items) => {
              await origEnqueue(nId, items);
              scheduler.dispose();
            },
          );
        }

        await scheduler.enqueueBatchCache(novel.id, indexes);
        expect(scheduler.getNovelProgress(novel.id)).toBeNull();
        expect(scheduler.isNovelBatchCaching(novel.id)).toBe(false);
        vi.restoreAllMocks();
      };

      await runDisposeBoundary("reset", [1, 2]);
      await runDisposeBoundary("list", [1, 2]);
      await runDisposeBoundary("delete", [1, 2]);
      await runDisposeBoundary("clear", [1]);
      await runDisposeBoundary("enqueue", [2]);
    });

    it("cancelNovelTasks 待機中に別作品 high が到着してもキャンセル済み medium の中断理由が preempted に上書きされず再投入されないこと", async () => {
      const novel1 = await seedNovel(novelRepo, chapterRepo, {
        workId: "cancel-vs-preempt-1",
        chapterCount: 2,
      });
      const novel2 = await seedNovel(novelRepo, chapterRepo, {
        workId: "cancel-vs-preempt-2",
        chapterCount: 1,
      });

      let ep1FetchCount = 0;
      let notifyEp1Started!: () => void;
      const onEp1Started = new Promise<void>((r) => {
        notifyEp1Started = r;
      });
      let releaseEp1CancelWait!: () => void;
      const ep1CancelWait = new Promise<void>((r) => {
        releaseEp1CancelWait = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("cancel-vs-preempt-1")) {
            ep1FetchCount += 1;
            if (ep1FetchCount === 1) {
              notifyEp1Started();
              // abort 後も cleanup のため少し遅れて reject する
              await new Promise<void>((_, reject) => {
                opts.signal?.addEventListener(
                  "abort",
                  () => {
                    void ep1CancelWait.then(() =>
                      reject(opts.signal?.reason ?? new Error("aborted")),
                    );
                  },
                  { once: true },
                );
              });
            }
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(1),
            };
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: novel1.id,
        chapterIndexes: [1, 2],
        priority: "medium",
      });
      await onEp1Started;

      const cancelPromise = scheduler.cancelNovelTasks(novel1.id);
      const highPromise = scheduler.enqueuePrefetch({
        novelId: novel2.id,
        chapterIndexes: [1],
        priority: "high",
      });

      releaseEp1CancelWait();
      await Promise.all([cancelPromise, mediumPromise, highPromise]);

      // novel1 の medium タスクは再キュー・再取得されず完了していること
      expect(ep1FetchCount).toBe(1);
      scheduler.dispose();
    });

    it("medium が最終話完了直後に high にプリエンプトされても空配列タスクが mediumQueue へ再投入されないこと", async () => {
      vi.useFakeTimers();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "medium-empty-requeue",
        chapterCount: 3,
      });

      const httpClient = new MockHttpClient();
      for (let i = 1; i <= 3; i++) {
        httpClient.setResponse(
          `https://kakuyomu.jp/works/medium-empty-requeue/episodes/ep-${i}`,
          { html: episodeHtml(i) },
        );
      }
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 1500,
      });

      // medium [1] を先に投入し、待機中に low [3] を登録。ep-1 の deleteByNovelAndChapters 中に high [2] を投入
      let triggeredHigh = false;
      const origDel = queueRepo.deleteByNovelAndChapters.bind(queueRepo);
      vi.spyOn(queueRepo, "deleteByNovelAndChapters").mockImplementation(
        async (nId, chs) => {
          await origDel(nId, chs);
          if (!triggeredHigh && chs.includes(1)) {
            triggeredHigh = true;
            void scheduler.enqueuePrefetch({
              novelId: novel.id,
              chapterIndexes: [2],
              priority: "high",
            });
          }
        },
      );

      let mediumDone = false;
      const mediumPromise = scheduler
        .enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [1],
          priority: "medium",
        })
        .then(() => {
          mediumDone = true;
        });
      await scheduler.enqueueBatchCache(novel.id, [3]);

      // medium 最初の 1500ms 待機を進めると medium [1] 完了＋high [2] 即時完了し、
      // high [2] の HTTP 完了から 1500ms 未満のため low [3] はまだ待機中（空タスク再投入の追加待ちなし）
      await vi.advanceTimersByTimeAsync(1600);
      expect(mediumDone).toBe(true);
      await mediumPromise;
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);

      // さらに 1500ms 経過後に low [3] が実行されて完了する
      await vi.advanceTimersByTimeAsync(1500);
      expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      expect(getHtmlSpy).toHaveBeenCalledTimes(3);
      scheduler.dispose();
    });

    it("runLowStep の失敗 catch 処理中に syncNovelProgress が当該話数を外部完了同期した場合、後続話数が誤削除・二重カウントされないこと", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "low-catch-sync-race",
        chapterCount: 2,
      });

      let rejectEp1Http!: (err: unknown) => void;
      let notifyEp1HttpStarted!: () => void;
      const onEp1HttpStarted = new Promise<void>((r) => {
        notifyEp1HttpStarted = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("ep-1")) {
            notifyEp1HttpStarted();
            return await new Promise((_, reject) => {
              rejectEp1Http = reject;
            });
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(2),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      await scheduler.enqueueBatchCache(novel.id, [1, 2]);
      await onEp1HttpStarted;

      // HTTP 失敗確定前に第1話が外部手段で取得完了・キュー削除・syncNovelProgress された状態を作る
      await chapterRepo.saveChapterBody(
        novel.id,
        1,
        {
          remoteChapterId: "ep-1",
          title: "第1話",
          bodyHtml: "<p>WebView取得</p>",
          byteSize: 20,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );
      await queueRepo.deleteByNovelAndChapters(novel.id, [1]);
      await scheduler.syncNovelProgress(novel.id);
      expect(scheduler.getNovelProgress(novel.id)?.current).toBe(1);

      // その直後に第1話の HTTP がネットワークエラー（getChapter !== null -> failed 記録）で失敗しても第2話はスキップされず取得完了すること
      rejectEp1Http(new Error("timeout"));

      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });

      const progress = scheduler.getNovelProgress(novel.id);
      expect(progress?.current).toBe(2);
      expect(progress?.total).toBe(2);
      const ch2 = await chapterRepo.getChapter(novel.id, 2);
      expect(ch2?.bodyHtml).toContain("第2話の本文");
      scheduler.dispose();
    });

    it("onSignalAbort がキュー取り出し直後・実行開始前（idx === -1）の abort で後続タスクを誤削除せず即座に早期完了すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "signal-abort-idx-minus-1",
        chapterCount: 3,
      });
      const novel2 = await seedNovel(novelRepo, chapterRepo, {
        workId: "signal-abort-idx-minus-1-extra",
        chapterCount: 2,
      });

      const calledUrls: string[] = [];
      let releaseHighBlocker!: () => void;
      const highBlockerGate = new Promise<void>((r) => {
        releaseHighBlocker = r;
      });
      let notifyHighStarted!: () => void;
      const onHighStarted = new Promise<void>((r) => {
        notifyHighStarted = r;
      });

      const httpWithGate: HttpClientBridge = {
        getHtml: async (opts) => {
          calledUrls.push(opts.url);
          if (opts.url.includes("extra") && opts.url.includes("ep-2")) {
            notifyHighStarted();
            await highBlockerGate;
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpWithGate,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const blockerHigh = scheduler.enqueuePrefetch({
        novelId: novel2.id,
        chapterIndexes: [2],
        priority: "high",
      });
      await onHighStarted;

      // high 実行中に 2 作品分のバッチを登録 (ともに status = "preempted")
      await scheduler.enqueueBatchCache(novel.id, [1]);
      await scheduler.enqueueBatchCache(novel2.id, [1]);

      const controllerAbortTarget = new AbortController();
      let enqueuedPair = false;
      let aSettled = false;
      let bSettled = false;

      scheduler.subscribeProgress(novel.id, (progress) => {
        // syncActiveBatchesStatus(false) 1周目で novel が running になった瞬間に medium A/B を投入する
        // （enqueuePrefetch 内の syncActiveBatchesStatus(true) が novel を preempted へ戻した後、
        //   外側の syncActiveBatchesStatus(false) ループが 2周目で novel2 を running へ遷移させる）
        if (progress.status === "running" && !enqueuedPair) {
          enqueuedPair = true;
          void scheduler
            .enqueuePrefetch({
              novelId: novel.id,
              chapterIndexes: [2],
              priority: "medium",
              signal: controllerAbortTarget.signal,
            })
            .then(() => {
              aSettled = true;
            });
          void scheduler
            .enqueuePrefetch({
              novelId: novel.id,
              chapterIndexes: [3],
              priority: "medium",
            })
            .then(() => {
              bSettled = true;
            });
        }
      });

      scheduler.subscribeProgress(novel2.id, (progress) => {
        // 次ループで kickWorker が mediumQueue.shift() で A を取り出した直後・runPrefetchTask(A) 前に
        // syncActiveBatchesStatus(true) が novel2 を running -> preempted へ遷移させる瞬間に A を abort
        if (
          enqueuedPair &&
          progress.status === "preempted" &&
          !controllerAbortTarget.signal.aborted
        ) {
          controllerAbortTarget.abort();
        }
      });

      releaseHighBlocker();
      await blockerHigh;

      // kickWorker が A を取り出した直後の syncActiveBatchesStatus(true) で abort() 発火後にセンチネル投入
      await vi.waitFor(() => {
        expect(controllerAbortTarget.signal.aborted).toBe(true);
      });
      await scheduler.enqueuePrefetch({
        novelId: novel2.id,
        chapterIndexes: [1],
        priority: "medium",
      });

      expect(aSettled).toBe(true);
      expect(bSettled).toBe(true);
      expect(
        calledUrls.some(
          (u) => u.includes("signal-abort-idx-minus-1/") && u.includes("ep-2"),
        ),
      ).toBe(false);
      expect(
        calledUrls.some(
          (u) => u.includes("signal-abort-idx-minus-1/") && u.includes("ep-3"),
        ),
      ).toBe(true);
      scheduler.dispose();
    });

    it("pauseNovelTasks / cancelNovelTasks / cancelAllTasks 実行中に完了や失敗が重なっても completed 誤発火やキュー誤消去が起きないこと", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "cancel-pause-finalize-guard",
        chapterCount: 2,
      });

      // Case A: cancelNovelTasks({ clearQueue: false }) 待機中に別処理で保存・markChapterCompletedInBatch が走っても cancelled 維持・キュー非消去
      const httpA = new MockHttpClient();
      httpA.setResponse(
        `https://kakuyomu.jp/works/cancel-pause-finalize-guard/episodes/ep-1`,
        { html: episodeHtml(1) },
      );
      const schedulerA = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpA,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      let notifySaveA!: () => void;
      const onSaveA = new Promise<void>((r) => {
        notifySaveA = r;
      });
      let releaseSaveA!: () => void;
      const saveGateA = new Promise<void>((r) => {
        releaseSaveA = r;
      });
      const origSaveA = chapterRepo.saveChapterBody.bind(chapterRepo);
      const saveSpyA = vi
        .spyOn(chapterRepo, "saveChapterBody")
        .mockImplementationOnce(async (...args) => {
          notifySaveA();
          await saveGateA;
          return await origSaveA(...args);
        });
      const clearSpyA = vi.spyOn(queueRepo, "clearNovelQueue");
      const statusesA: string[] = [];
      schedulerA.subscribeProgress(novel.id, (p) => statusesA.push(p.status));

      await schedulerA.enqueueBatchCache(novel.id, [1]);
      await onSaveA;
      const cancelPromiseA = schedulerA.cancelNovelTasks(novel.id, {
        clearQueue: false,
      });
      // cancelNovelTasks が activeWorkPromise 待機中に、save 完了と外部 syncNovelProgress が競合
      releaseSaveA();
      await cancelPromiseA;

      expect(statusesA).not.toContain("completed");
      expect(schedulerA.getNovelProgress(novel.id)?.status).toBe("cancelled");
      expect(clearSpyA).not.toHaveBeenCalled();
      saveSpyA.mockRestore();
      clearSpyA.mockRestore();
      schedulerA.dispose();

      // Case B: cancelAllTasks({ clearQueue: false }) でも同様に completed 誤発火しないこと
      const novelB = await seedNovel(novelRepo, chapterRepo, {
        workId: "cancel-all-finalize-guard",
        chapterCount: 1,
      });
      const httpB = new MockHttpClient();
      httpB.setResponse(
        `https://kakuyomu.jp/works/cancel-all-finalize-guard/episodes/ep-1`,
        { html: episodeHtml(1) },
      );
      const schedulerB = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpB,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      let notifyDelB!: () => void;
      const onDelB = new Promise<void>((r) => {
        notifyDelB = r;
      });
      let releaseDelB!: () => void;
      const delGateB = new Promise<void>((r) => {
        releaseDelB = r;
      });
      const origDelB = queueRepo.deleteByNovelAndChapters.bind(queueRepo);
      const delSpyB = vi
        .spyOn(queueRepo, "deleteByNovelAndChapters")
        .mockImplementationOnce(async (nId, chs) => {
          notifyDelB();
          await delGateB;
          return await origDelB(nId, chs);
        });
      const statusesB: string[] = [];
      schedulerB.subscribeProgress(novelB.id, (p) => statusesB.push(p.status));

      await schedulerB.enqueueBatchCache(novelB.id, [1]);
      await onDelB;
      const cancelAllPromiseB = schedulerB.cancelAllTasks({
        clearQueue: false,
      });
      releaseDelB();
      await cancelAllPromiseB;

      expect(statusesB).not.toContain("completed");
      expect(schedulerB.getNovelProgress(novelB.id)?.status).toBe("cancelled");
      delSpyB.mockRestore();
      schedulerB.dispose();

      // Case C: pauseNovelTasks 待機中に runLowStep catch 側の updateStatus("failed") が走っても completed 誤発火や clearNovelQueue が起きないこと
      const novelC = await seedNovel(novelRepo, chapterRepo, {
        workId: "pause-catch-finalize-guard",
        chapterCount: 1,
      });
      const httpC: HttpClientBridge = {
        getHtml: async () => {
          throw new Error("network down");
        },
      };
      const schedulerC = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpC,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      let notifyFailUpdateC!: () => void;
      const onFailUpdateC = new Promise<void>((r) => {
        notifyFailUpdateC = r;
      });
      let releaseFailUpdateC!: () => void;
      const failUpdateGateC = new Promise<void>((r) => {
        releaseFailUpdateC = r;
      });
      const origUpdateStatusC = queueRepo.updateStatus.bind(queueRepo);
      const updateSpyC = vi
        .spyOn(queueRepo, "updateStatus")
        .mockImplementation(async (nId, chIdx, status, opts) => {
          if (status === "failed") {
            notifyFailUpdateC();
            await failUpdateGateC;
          }
          return await origUpdateStatusC(nId, chIdx, status, opts);
        });
      const clearSpyC = vi.spyOn(queueRepo, "clearNovelQueue");
      const statusesC: string[] = [];
      schedulerC.subscribeProgress(novelC.id, (p) => statusesC.push(p.status));

      await schedulerC.enqueueBatchCache(novelC.id, [1]);
      await onFailUpdateC;
      const pausePromiseC = schedulerC.pauseNovelTasks(novelC.id);
      releaseFailUpdateC();
      await pausePromiseC;

      expect(statusesC).not.toContain("completed");
      expect(schedulerC.getNovelProgress(novelC.id)?.status).toBe("paused");
      expect(clearSpyC).not.toHaveBeenCalled();
      updateSpyC.mockRestore();
      clearSpyC.mockRestore();
      schedulerC.dispose();
    });

    it("cancelAllTasks および dispose が実行中プリフェッチの aborted フラグを立てて再投入を防ぎ安全終了すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "cancel-all-and-dispose-prefetch",
        chapterCount: 2,
      });

      const runWithActivePrefetch = async (mode: "cancelAll" | "dispose") => {
        let fetchCount = 0;
        let notifyStarted!: () => void;
        const onStarted = new Promise<void>((r) => {
          notifyStarted = r;
        });
        let releaseGate!: () => void;
        const gate = new Promise<void>((r) => {
          releaseGate = r;
        });
        const http: HttpClientBridge = {
          getHtml: async (opts) => {
            fetchCount += 1;
            notifyStarted();
            await gate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(1),
            };
          },
        };
        const scheduler = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient: http,
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 0,
        });
        const p = scheduler.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [1, 2],
          priority: "medium",
        });
        await onStarted;
        if (mode === "cancelAll") {
          const cancelP = scheduler.cancelAllTasks();
          releaseGate();
          await Promise.all([cancelP, p]);
          scheduler.dispose();
        } else {
          scheduler.dispose();
          releaseGate();
          await p;
        }
        expect(fetchCount).toBe(1);
      };

      await runWithActivePrefetch("cancelAll");
      await runWithActivePrefetch("dispose");
    });
  });

  describe("R1-16: スケジューラ全体 1.5 秒レート制限", () => {
    it("high リクエスト完了直後に low バッチを開始した場合、前回 HTTP 完了時刻から 1500ms 経過するまで low リクエストを発行しないこと", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-16-high-to-low",
        chapterCount: 2,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-high-to-low/episodes/ep-1",
        { html: episodeHtml(1) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-high-to-low/episodes/ep-2",
        { html: episodeHtml(2) },
      );
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: PREFETCH_INTERVAL_MS,
      });

      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "high",
      });
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      await scheduler.enqueueBatchCache(novel.id, [2]);
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS - 100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);
      expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      scheduler.dispose();
    });

    it("medium リクエスト完了直後に low バッチを実行した場合も、前回 HTTP 完了時刻から 1500ms 経過するまで low リクエストを発行しないこと", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-16-medium-to-low",
        chapterCount: 2,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-medium-to-low/episodes/ep-1",
        { html: episodeHtml(1) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-medium-to-low/episodes/ep-2",
        { html: episodeHtml(2) },
      );
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: PREFETCH_INTERVAL_MS,
      });

      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "medium",
      });
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
      await mediumPromise;
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      await scheduler.enqueueBatchCache(novel.id, [2]);
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS - 100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);
      expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      scheduler.dispose();
    });

    it("異なる小説の low リクエスト間および pause 後の再投入でも 1500ms 間隔を維持し、1500ms 経過済みや high 失敗時も完了時刻基準で制御すること", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const novelA = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-16-novel-a",
        chapterCount: 2,
      });
      const novelB = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-16-novel-b",
        chapterCount: 3,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-novel-a/episodes/ep-1",
        { html: episodeHtml(1) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-novel-a/episodes/ep-2",
        () => {
          throw new Error("HTTP 500");
        },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-novel-b/episodes/ep-1",
        { html: episodeHtml(1) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-novel-b/episodes/ep-2",
        { html: episodeHtml(2) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-16-novel-b/episodes/ep-3",
        { html: episodeHtml(3) },
      );
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: PREFETCH_INTERVAL_MS,
      });

      // 1. novelA の low [1] 完了直後に novelB の low [1] を投入しても 1500ms 待機する
      await scheduler.enqueueBatchCache(novelA.id, [1]);
      await vi.advanceTimersByTimeAsync(0);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      await scheduler.enqueueBatchCache(novelB.id, [1]);
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS - 100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);

      // 2. high が HTTP エラーで終了した場合も完了時刻が更新され、直後の low は 1500ms 待機する
      await expect(
        scheduler.enqueuePrefetch({
          novelId: novelA.id,
          chapterIndexes: [2],
          priority: "high",
        }),
      ).rejects.toThrow("HTTP 500");
      expect(getHtmlSpy).toHaveBeenCalledTimes(3);

      // 1600ms 以上経過していれば次の low は追加待機なしで即時開始する（remainingMs <= 0）
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS + 100);
      await scheduler.enqueueBatchCache(novelB.id, [2]);
      await vi.advanceTimersByTimeAsync(0);
      expect(getHtmlSpy).toHaveBeenCalledTimes(4);
      expect(scheduler.getNovelProgress(novelB.id)?.status).toBe("completed");

      // 3. pause 後に即時再投入しても前回完了時刻から 1500ms 待機する
      await scheduler.enqueueBatchCache(novelB.id, [3]);
      await scheduler.pauseNovelTasks(novelB.id);
      await scheduler.enqueueBatchCache(novelB.id, [3]);
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS - 100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(5);
      expect(scheduler.getNovelProgress(novelB.id)?.status).toBe("completed");
      scheduler.dispose();
    });

    it("low の 1500ms レート制限スリープ中に high が割り込んだ場合は即時割り込み実行し、high 完了後に再度 1500ms 待って low を実行すること", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-16-sleep-interrupt",
        chapterCount: 3,
      });

      const httpClient = new MockHttpClient();
      for (let i = 1; i <= 3; i++) {
        httpClient.setResponse(
          `https://kakuyomu.jp/works/r1-16-sleep-interrupt/episodes/ep-${i}`,
          { html: episodeHtml(i) },
        );
      }
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: PREFETCH_INTERVAL_MS,
      });

      // ep-1 (high) 直後に low [2] を投入して 1500ms 待機状態にする
      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await scheduler.enqueueBatchCache(novel.id, [2]);
      await vi.advanceTimersByTimeAsync(500);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      // low 待機中に high [3] を投入すると即座に実行される
      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [3],
        priority: "high",
      });
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);
      expect(getHtmlSpy.mock.calls[1]?.[0].url).toContain("ep-3");

      // high [3] 完了から 1400ms ではまだ low [2] は開始せず、1500ms 到達で実行される
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS - 100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(100);
      expect(getHtmlSpy).toHaveBeenCalledTimes(3);
      expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      scheduler.dispose();
    });
  });

  describe("R1-22: saveChapterBody 成功後のキュー削除・バッチ進捗確定と非アクティブ時失敗解除", () => {
    it("low 最終話の saveChapterBody 実行中に high が割り込んで signal が abort されても queue 削除と completed 遷移が完了すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-22-abort-during-save",
        chapterCount: 2,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-22-abort-during-save/episodes/ep-1",
        { html: episodeHtml(1) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-22-abort-during-save/episodes/ep-2",
        { html: episodeHtml(2) },
      );
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      let notifySaveStarted!: () => void;
      const onSaveStarted = new Promise<void>((r) => {
        notifySaveStarted = r;
      });
      let releaseSave!: () => void;
      const saveGate = new Promise<void>((r) => {
        releaseSave = r;
      });
      const origSave = chapterRepo.saveChapterBody.bind(chapterRepo);
      vi.spyOn(chapterRepo, "saveChapterBody").mockImplementationOnce(
        async (...args) => {
          notifySaveStarted();
          await saveGate;
          return await origSave(...args);
        },
      );
      const deleteQueueSpy = vi.spyOn(queueRepo, "deleteByNovelAndChapters");

      const progressEvents: CacheNovelProgress[] = [];
      scheduler.subscribeProgress(novel.id, (p) => progressEvents.push(p));

      await scheduler.enqueueBatchCache(novel.id, [1]);
      await onSaveStarted;

      // saveChapterBody 中に high [2] が割り込み、low の signal を abort する
      const highPromise = scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2],
        priority: "high",
      });
      releaseSave();
      await highPromise;

      expect(deleteQueueSpy).toHaveBeenCalledWith(novel.id, [1]);
      expect(await queueRepo.listByNovelId(novel.id)).toEqual([]);
      const progress = scheduler.getNovelProgress(novel.id);
      expect(progress?.status).toBe("completed");
      expect(progress?.current).toBe(1);
      expect(progress?.total).toBe(1);
      expect(progressEvents.some((p) => p.status === "completed")).toBe(true);
      // ep-1 の再取得が走っていないこと（ep-1 と ep-2 の計 2 回のみ）
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);
      scheduler.dispose();
    });

    it("paused または失敗付き completed 状態のバッチでも high/medium で失敗話を保存したら failedChapterIndexes が解除・通知され、非失敗話では不要通知しないこと", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-22-clear-failed-when-inactive",
        chapterCount: 3,
      });

      const httpClient = new MockHttpClient();
      let failEp1 = true;
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-22-clear-failed-when-inactive/episodes/ep-1",
        () => {
          if (failEp1) {
            throw new Error("一時エラー");
          }
          return { html: episodeHtml(1) };
        },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-22-clear-failed-when-inactive/episodes/ep-2",
        { html: episodeHtml(2) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-22-clear-failed-when-inactive/episodes/ep-3",
        { html: episodeHtml(3) },
      );

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const events: CacheNovelProgress[] = [];
      scheduler.subscribeProgress(novel.id, (p) => events.push(p));

      // まず ep-1 のみバッチ実行して failed 付きの completed 状態（isBatchCaching=false）にする
      await scheduler.enqueueBatchCache(novel.id, [1]);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });
      expect(
        scheduler.getNovelProgress(novel.id)?.failedChapterIndexes,
      ).toEqual([1]);

      // 非失敗話 ep-2 を high で取得しても failedChapterIndexes は変化せず不要な通知もしない
      const eventCountBeforeNonFailed = events.length;
      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [2],
        priority: "high",
      });
      expect(events.length).toBe(eventCountBeforeNonFailed);
      expect(
        scheduler.getNovelProgress(novel.id)?.failedChapterIndexes,
      ).toEqual([1]);

      // high で失敗話 ep-1 を保存すると failedChapterIndexes から削除され通知される
      failEp1 = false;
      await scheduler.enqueuePrefetch({
        novelId: novel.id,
        chapterIndexes: [1],
        priority: "high",
      });
      expect(events.length).toBe(eventCountBeforeNonFailed + 1);
      expect(
        scheduler.getNovelProgress(novel.id)?.failedChapterIndexes,
      ).toEqual([]);

      // paused 状態でも同様に別作品で ep-1 失敗後に pause し、failed 付き paused 状態で medium 保存する
      const novel2 = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-22-paused-failed",
        chapterCount: 2,
      });
      let failN2Ep1 = true;
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-22-paused-failed/episodes/ep-1",
        () => {
          if (failN2Ep1) {
            throw new Error("失敗1");
          }
          return { html: episodeHtml(1) };
        },
      );
      let notifyEp2Http!: () => void;
      const onEp2Http = new Promise<void>((r) => {
        notifyEp2Http = r;
      });
      let releaseEp2Http!: () => void;
      const ep2HttpGate = new Promise<void>((r) => {
        releaseEp2Http = r;
      });
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-22-paused-failed/episodes/ep-2",
        async () => {
          notifyEp2Http();
          await ep2HttpGate;
          return { html: episodeHtml(2) };
        },
      );

      const pausedEvents: CacheNovelProgress[] = [];
      scheduler.subscribeProgress(novel2.id, (p) => pausedEvents.push(p));

      await scheduler.enqueueBatchCache(novel2.id, [1, 2]);
      await onEp2Http;
      const pausePromise = scheduler.pauseNovelTasks(novel2.id);
      releaseEp2Http();
      await pausePromise;

      expect(scheduler.getNovelProgress(novel2.id)?.status).toBe("paused");
      expect(
        scheduler.getNovelProgress(novel2.id)?.failedChapterIndexes,
      ).toEqual([1]);

      failN2Ep1 = false;
      const countBeforeMedium = pausedEvents.length;
      await scheduler.enqueuePrefetch({
        novelId: novel2.id,
        chapterIndexes: [1],
        priority: "medium",
      });
      expect(pausedEvents.length).toBe(countBeforeMedium + 1);
      expect(
        scheduler.getNovelProgress(novel2.id)?.failedChapterIndexes,
      ).toEqual([]);
      expect(scheduler.getNovelProgress(novel2.id)?.status).toBe("paused");
      scheduler.dispose();
    });
  });

  describe("R1-15: 失敗あり完了時の完了済み・非failedキュー行クリーンアップ", () => {
    it("failedChapterIndexes が残るバッチ完了時でも古いキャッシュ失敗行や既存の完了/待機行が削除され、failed 行のみ残ること", async () => {
      const eightDaysAgo = new Date(
        Date.now() - (CACHE_TTL_MS + 86400000),
      ).toISOString();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-15-finalize-cleanup",
        chapterCount: 4,
        cachedIndexes: [3, 4],
        downloadedAtByIndex: (idx) =>
          idx === 3 ? eightDaysAgo : new Date().toISOString(),
      });

      // ch 4 は新鮮キャッシュ済みだが古い completed 行がキューに残っている状態を再現
      await queueRepo.enqueueChapters(novel.id, [
        { chapterIndex: 4, targetUrl: episodeUrl(4) },
      ]);
      await queueRepo.updateStatus(novel.id, 4, "completed");

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-15-finalize-cleanup/episodes/ep-1",
        () => {
          throw new Error("未キャッシュ取得失敗");
        },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-15-finalize-cleanup/episodes/ep-2",
        { html: episodeHtml(2) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-15-finalize-cleanup/episodes/ep-3",
        () => {
          throw new Error("古いキャッシュ再取得失敗");
        },
      );

      const updateStatusSpy = vi.spyOn(queueRepo, "updateStatus");
      const deleteSpy = vi.spyOn(queueRepo, "deleteByNovelAndChapters");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      // ch 4 を対象外にした状態で [1, 2, 3] を実行 -> ch 1 failed (failedChapterIndexes.size > 0), ch 2 saved, ch 3 stale fallback
      await scheduler.enqueueBatchCache(novel.id, [1, 2, 3]);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });

      expect(updateStatusSpy).not.toHaveBeenCalledWith(
        novel.id,
        3,
        "completed",
      );
      expect(deleteSpy).toHaveBeenCalledWith(novel.id, [3]);

      const remaining = await queueRepo.listByNovelId(novel.id);
      expect(remaining.map((r) => r.chapterIndex)).toEqual([1]);
      expect(remaining[0].status).toBe("failed");
      scheduler.dispose();
    });

    it("enqueueBatchCache の targets.length === 0 高速パスでも remainingFailed がある場合に非 failed 行が削除され failed 行のみ保持されること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-15-empty-targets-cleanup",
        chapterCount: 3,
        cachedIndexes: [2],
      });

      // ch 1 は retryCount=1 の failed（maxRetryCount: 1 で除外対象）、ch 3 は対象外の完了済み行として残存
      await queueRepo.enqueueChapters(novel.id, [
        { chapterIndex: 1, targetUrl: episodeUrl(1) },
        { chapterIndex: 3, targetUrl: episodeUrl(3) },
      ]);
      await queueRepo.updateStatus(novel.id, 1, "failed", {
        lastError: "前回失敗",
        incrementRetry: true,
      });
      await queueRepo.updateStatus(novel.id, 3, "completed");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: new MockHttpClient(),
        parserRegistry: createDefaultParserRegistry(),
        maxRetryCount: 1,
        prefetchIntervalMs: 0,
      });

      await scheduler.enqueueBatchCache(novel.id, [1, 2]);
      expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      expect(
        scheduler.getNovelProgress(novel.id)?.failedChapterIndexes,
      ).toEqual([1]);

      const remaining = await queueRepo.listByNovelId(novel.id);
      expect(remaining.map((r) => r.chapterIndex)).toEqual([1]);
      expect(remaining[0].status).toBe("failed");
      scheduler.dispose();
    });
  });

  describe("R1-11: デフォルト再試行上限撤廃と対象外未取得 failed 保持", () => {
    it("maxRetryCount 未指定のデフォルトスケジューラでは retryCount >= 3 の failed 話も再試行対象となり保存・キュー削除されること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-11-no-default-retry-cap",
        chapterCount: 2,
      });

      await queueRepo.enqueueChapters(novel.id, [
        { chapterIndex: 1, targetUrl: episodeUrl(1) },
        { chapterIndex: 2, targetUrl: episodeUrl(2) },
      ]);
      for (let i = 0; i < 4; i++) {
        await queueRepo.updateStatus(novel.id, 1, "failed", {
          lastError: "前回エラー",
          incrementRetry: true,
        });
      }

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-11-no-default-retry-cap/episodes/ep-1",
        { html: episodeHtml(1) },
      );
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-11-no-default-retry-cap/episodes/ep-2",
        { html: episodeHtml(2) },
      );

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      await scheduler.enqueueBatchCache(novel.id, [1, 2]);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });

      const progress = scheduler.getNovelProgress(novel.id);
      expect(progress?.total).toBe(2);
      expect(progress?.current).toBe(2);
      expect(progress?.failedCount).toBe(0);
      expect(progress?.failedChapterIndexes).toEqual([]);
      expect(await queueRepo.listByNovelId(novel.id)).toEqual([]);
      expect(
        (await chapterRepo.getChapter(novel.id, 1))?.downloadedAt,
      ).not.toBeNull();
      scheduler.dispose();
    });

    it("enqueueBatchCache の対象外に未取得の failed 行が残存する場合（targets > 0 / targets === 0）は total と failedChapterIndexes に保持して完了時 failedCount=0 を誤通知せず、既キャッシュ済み failed 行は保持対象から除外すること", async () => {
      const eightDaysAgo = new Date(
        Date.now() - (CACHE_TTL_MS + 86400000),
      ).toISOString();
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-11-retain-uncached-failed",
        chapterCount: 4,
        cachedIndexes: [2],
        downloadedAtByIndex: () => eightDaysAgo,
      });

      // ch 1: 未取得 failed（refreshToc 自動再開時のように対象外）、ch 2: 既キャッシュだが古い failed 行あり（downloadedAt !== null のため保持対象外）
      await queueRepo.enqueueChapters(novel.id, [
        { chapterIndex: 1, targetUrl: episodeUrl(1) },
        { chapterIndex: 2, targetUrl: episodeUrl(2) },
      ]);
      await queueRepo.updateStatus(novel.id, 1, "failed", {
        lastError: "通信失敗",
        incrementRetry: true,
      });
      await queueRepo.updateStatus(novel.id, 2, "failed", {
        lastError: "旧失敗",
        incrementRetry: true,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        "https://kakuyomu.jp/works/r1-11-retain-uncached-failed/episodes/ep-3",
        { html: episodeHtml(3) },
      );

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const events: CacheNovelProgress[] = [];
      scheduler.subscribeProgress(novel.id, (p) => events.push(p));

      // Case A: targets > 0（ch 3 のみ投入し ch 1 は対象外）
      await scheduler.enqueueBatchCache(novel.id, [3]);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });

      const completedEventA = events[events.length - 1];
      expect(completedEventA).toMatchObject({
        status: "completed",
        total: 2,
        current: 1,
        failedCount: 1,
        failedChapterIndexes: [1],
      });

      // Case B: targets === 0（既キャッシュ ch 4 を対象にした空バッチでも ch 1 failed を保持）
      await chapterRepo.saveChapterBody(
        novel.id,
        4,
        {
          remoteChapterId: "ep-4",
          title: "第4話",
          bodyHtml: "<p>4</p>",
          byteSize: 10,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );
      await scheduler.enqueueBatchCache(novel.id, [4]);
      const completedEventB = events[events.length - 1];
      expect(completedEventB).toMatchObject({
        status: "completed",
        total: 1,
        current: 0,
        failedCount: 1,
        failedChapterIndexes: [1],
      });
      scheduler.dispose();
    });
  });

  describe("R1-12: enqueueBatchCache 直列化と世代管理による中断後遅延確定防止", () => {
    it("同一 novelId への重複 enqueueBatchCache 呼び出しが直列化され、先行失敗後でも後続が正常に開始すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-12-serialize",
        chapterCount: 2,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(/r1-12-serialize\/episodes\/ep-/, {
        html: episodeHtml(1),
      });

      let releaseReset!: () => void;
      const resetGate = new Promise<void>((r) => {
        releaseReset = r;
      });
      let resetCalls = 0;
      const resetSpy = vi
        .spyOn(queueRepo, "resetInterruptedToPending")
        .mockImplementation(async (id) => {
          resetCalls += 1;
          if (resetCalls === 1) {
            await resetGate;
          }
          return SqlQueueRepository.prototype.resetInterruptedToPending.call(
            queueRepo,
            id,
          );
        });
      const enqueueSpy = vi.spyOn(queueRepo, "enqueueChapters");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      // 先行・後続を同時呼び出し -> 先行のみ enqueueChapters して後続は直列化後に isBatchCaching で抜ける
      const p1 = scheduler.enqueueBatchCache(novel.id, [1]);
      await vi.waitFor(() => expect(resetCalls).toBe(1));
      const p2 = scheduler.enqueueBatchCache(novel.id, [1, 2]);
      releaseReset();
      await Promise.all([p1, p2]);

      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel.id)?.status).toBe("completed");
      });

      // 先行失敗時も Promise.allSettled で後続が停止せず継続すること
      const novel2 = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-12-serialize-reject",
        chapterCount: 1,
      });
      httpClient.setResponse(/r1-12-serialize-reject\/episodes\/ep-/, {
        html: episodeHtml(1),
      });
      let releaseFailList!: () => void;
      const failListGate = new Promise<void>((r) => {
        releaseFailList = r;
      });
      let listStarted = false;
      vi.spyOn(chapterRepo, "listChaptersByNovelId").mockImplementationOnce(
        async () => {
          listStarted = true;
          await failListGate;
          throw new Error("一時DBエラー");
        },
      );
      const q1 = scheduler.enqueueBatchCache(novel2.id, [1]);
      await vi.waitFor(() => expect(listStarted).toBe(true));
      const q2 = scheduler.enqueueBatchCache(novel2.id, [1]);
      releaseFailList();

      await expect(q1).rejects.toThrow("一時DBエラー");
      await expect(q2).resolves.toBeUndefined();
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(novel2.id)?.status).toBe("completed");
      });
      scheduler.dispose();
    });

    it("resetInterruptedToPending / enqueueChapters 待機中に pauseNovelTasks / cancelNovelTasks が割り込んだ場合、pendingEnqueues 待機後に中断し batches へ登録しないこと", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-12-pause-cancel-init",
        chapterCount: 2,
      });
      const httpClient = new MockHttpClient();
      const fetchSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      const events: CacheNovelProgress[] = [];
      scheduler.subscribeProgress(novel.id, (p) => events.push(p));

      // Case 1: resetInterruptedToPending 待機中に重複 enqueue + pauseNovelTasks
      let releaseReset!: () => void;
      const resetGate = new Promise<void>((r) => {
        releaseReset = r;
      });
      vi.spyOn(queueRepo, "resetInterruptedToPending").mockImplementationOnce(
        async () => {
          await resetGate;
        },
      );
      const listSpy = vi.spyOn(chapterRepo, "listChaptersByNovelId");
      const order: string[] = [];

      const init1 = scheduler.enqueueBatchCache(novel.id, [1]);
      const init2 = scheduler.enqueueBatchCache(novel.id, [2]);
      const pausePromise = scheduler.pauseNovelTasks(novel.id).then(() => {
        order.push("pauseResolved");
      });

      // pauseNovelTasks は pendingEnqueue 完了を待ってから resetInterruptedToPending を呼ぶ
      await Promise.resolve();
      expect(listSpy).not.toHaveBeenCalled();

      order.push("releaseInit");
      releaseReset();
      await Promise.all([init1, init2, pausePromise]);

      expect(order).toEqual(["releaseInit", "pauseResolved"]);
      expect(listSpy).not.toHaveBeenCalled();
      expect(scheduler.isNovelBatchCaching(novel.id)).toBe(false);
      expect(scheduler.getNovelProgress(novel.id)).toBeNull();
      expect(events).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Case 2: enqueueChapters 待機中に cancelNovelTasks -> DB 挿入完了後に clearNovelQueue が走り batches 未登録
      let releaseEnqueue!: () => void;
      const enqueueGate = new Promise<void>((r) => {
        releaseEnqueue = r;
      });
      let enqueueEntered = false;
      vi.spyOn(queueRepo, "enqueueChapters").mockImplementationOnce(
        async (id, items) => {
          enqueueEntered = true;
          await enqueueGate;
          await SqlQueueRepository.prototype.enqueueChapters.call(
            queueRepo,
            id,
            items,
          );
        },
      );

      const init3 = scheduler.enqueueBatchCache(novel.id, [1, 2]);
      await vi.waitFor(() => expect(enqueueEntered).toBe(true));
      const cancelPromise = scheduler.cancelNovelTasks(novel.id);
      releaseEnqueue();
      await Promise.all([init3, cancelPromise]);

      expect(scheduler.isNovelBatchCaching(novel.id)).toBe(false);
      expect(scheduler.getNovelProgress(novel.id)).toBeNull();
      expect(await queueRepo.listByNovelId(novel.id)).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
      scheduler.dispose();
    });

    it("各 await 境界（list・deleteFresh・clearCompleted・dispose・cancelAll・tombstone）で世代無効化を検知して早期中断すること", async () => {
      const httpClient = new MockHttpClient();
      const fetchSpy = vi.spyOn(httpClient, "getHtml");

      // Case 1: Promise.all([listChapters, listQueue]) 境界 + dispose()
      const novel1 = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-12-list-dispose",
        chapterCount: 2,
      });
      const scheduler1 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      let releaseList1!: () => void;
      const listGate1 = new Promise<void>((r) => {
        releaseList1 = r;
      });
      let list1Started = false;
      vi.spyOn(chapterRepo, "listChaptersByNovelId").mockImplementationOnce(
        async (id) => {
          list1Started = true;
          await listGate1;
          return SqlChapterRepository.prototype.listChaptersByNovelId.call(
            chapterRepo,
            id,
          );
        },
      );
      const p1 = scheduler1.enqueueBatchCache(novel1.id, [1]);
      await vi.waitFor(() => expect(list1Started).toBe(true));
      scheduler1.dispose();
      releaseList1();
      await p1;
      expect(scheduler1.getNovelProgress(novel1.id)).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Case 2: deleteByNovelAndChapters（fresh 削除）境界 + handleTombstoneDeletion
      const novel2 = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-12-fresh-tombstone",
        chapterCount: 2,
        cachedIndexes: [1],
      });
      const scheduler2 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      httpClient.setResponse(/r1-12-fresh-tombstone\/episodes\/ep-2/, {
        html: episodeHtml(2),
      });
      let releaseFreshDelete!: () => void;
      const freshDeleteGate = new Promise<void>((r) => {
        releaseFreshDelete = r;
      });
      let freshDeleteEntered = false;
      vi.spyOn(queueRepo, "deleteByNovelAndChapters").mockImplementationOnce(
        async () => {
          freshDeleteEntered = true;
          await freshDeleteGate;
        },
      );
      const p2 = scheduler2.enqueueBatchCache(novel2.id, [2]);
      await vi.waitFor(() => expect(freshDeleteEntered).toBe(true));

      // prefetch 実行中に作品が削除され handleTombstoneDeletion が発火
      vi.spyOn(chapterRepo, "getChapter").mockResolvedValueOnce(null);
      await scheduler2.enqueuePrefetch({
        priority: "high",
        novelId: novel2.id,
        chapterIndexes: [2],
      });
      releaseFreshDelete();
      await p2;
      expect(scheduler2.isNovelBatchCaching(novel2.id)).toBe(false);
      expect(scheduler2.getNovelProgress(novel2.id)).toBeNull();
      scheduler2.dispose();

      // Case 3: targets === 0 の clearCompletedQueueRows 境界 + cancelAllTasks({ clearQueue: true })
      const novel3 = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-12-empty-cancelall",
        chapterCount: 1,
        cachedIndexes: [1],
      });
      const scheduler3 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      let releaseClearCompleted!: () => void;
      const clearCompletedGate = new Promise<void>((r) => {
        releaseClearCompleted = r;
      });
      let clearCompletedEntered = false;
      vi.spyOn(queueRepo, "clearNovelQueue").mockImplementationOnce(
        async () => {
          clearCompletedEntered = true;
          await clearCompletedGate;
        },
      );
      const p3 = scheduler3.enqueueBatchCache(novel3.id, [1]);
      await vi.waitFor(() => expect(clearCompletedEntered).toBe(true));
      const cancelAll3 = scheduler3.cancelAllTasks({ clearQueue: true });
      releaseClearCompleted();
      await Promise.all([p3, cancelAll3]);
      expect(scheduler3.getNovelProgress(novel3.id)).toBeNull();
      scheduler3.dispose();

      // Case 4: cancelAllTasks({ clearQueue: false }) が初期化中 novelId も resetInterruptedToPending 対象に含めること
      const novel4 = await seedNovel(novelRepo, chapterRepo, {
        workId: "r1-12-cancelall-keepqueue",
        chapterCount: 1,
      });
      const scheduler4 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      let releaseEnqueue4!: () => void;
      const enqueueGate4 = new Promise<void>((r) => {
        releaseEnqueue4 = r;
      });
      let enqueue4Entered = false;
      vi.spyOn(queueRepo, "enqueueChapters").mockImplementationOnce(
        async (id, items) => {
          enqueue4Entered = true;
          await enqueueGate4;
          await SqlQueueRepository.prototype.enqueueChapters.call(
            queueRepo,
            id,
            items,
          );
        },
      );
      const p4 = scheduler4.enqueueBatchCache(novel4.id, [1]);
      await vi.waitFor(() => expect(enqueue4Entered).toBe(true));
      const cancelAllKeep = scheduler4.cancelAllTasks({ clearQueue: false });
      releaseEnqueue4();
      await Promise.all([p4, cancelAllKeep]);
      expect(scheduler4.getNovelProgress(novel4.id)).toBeNull();
      expect(await queueRepo.listByNovelId(novel4.id)).toHaveLength(1);
      scheduler4.dispose();
    });
  });

  describe("4段階優先度更新キュー（update / refreshNovelIndex）(Issue #395)", () => {
    const buildKakuyomuIndexHtml = (
      workId: string,
      chapterCount: number,
      title: string = `テスト作品-${workId}`,
    ): string => {
      const episodes = Array.from({ length: chapterCount }, (_, idx) => {
        const epId = `${workId}0${idx + 1}`;
        return `<div class="widget-toc-episode"><a href="/works/${workId}/episodes/${epId}"><span>第${idx + 1}話</span></a><time datetime="2026-01-01T00:00:00Z">2026年1月1日</time></div>`;
      }).join("\n");
      return `<!doctype html><html><body>
        <h1 id="workTitle"><a href="/works/${workId}">${title}</a></h1>
        <h2 id="workAuthor-activityName"><a href="/users/test">テスト著者</a></h2>
        <div id="introduction">あらすじ</div>
        <div class="widget-toc-main">${episodes}</div>
      </body></html>`;
    };

    const seedStaleKakuyomuNovel = async (
      workId: string,
      options?: {
        chapterCount?: number;
        lastCheckedAt?: string | null;
        cachedIndexes?: number[];
      },
    ) => {
      const chapterCount = options?.chapterCount ?? 2;
      const defaultStale = new Date(
        Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000,
      ).toISOString();
      const fetchedAt =
        options?.lastCheckedAt === undefined
          ? defaultStale
          : (options.lastCheckedAt ??
            new Date(
              Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000,
            ).toISOString());

      const novel = await novelRepo.upsertNovelWithToc(
        {
          siteType: "kakuyomu",
          remoteWorkId: workId,
          canonicalUrl: `https://kakuyomu.jp/works/${workId}`,
          title: `テスト作品-${workId}`,
          author: "テスト著者",
          synopsis: "あらすじ",
          chapters: Array.from({ length: chapterCount }, (_, i) => ({
            chapterIndex: i + 1,
            remoteChapterId: `${workId}0${i + 1}`,
            partTitle: null,
            title: `第${i + 1}話`,
            url: `https://kakuyomu.jp/works/${workId}/episodes/${workId}0${i + 1}`,
            publishedAt: "2026-01-01T00:00:00Z",
          })),
          nextTocPageUrl: null,
        },
        fetchedAt,
      );

      if (options?.lastCheckedAt === null) {
        await novelRepo.updateLastCheckedAt(
          novel.id,
          null as unknown as string,
        );
      }

      for (const idx of options?.cachedIndexes ?? []) {
        await chapterRepo.saveChapterBody(
          novel.id,
          idx,
          {
            remoteChapterId: `${workId}0${idx}`,
            title: `第${idx}話`,
            bodyHtml: `<p>既存本文${idx}</p>`,
            byteSize: 20,
            prevChapterUrl: null,
            nextChapterUrl: null,
          },
          new Date().toISOString(),
        );
      }
      return (await novelRepo.getNovelById(novel.id))!;
    };

    it("4段階優先度（high > medium > update > low）の順序と highQueue 内 FIFO 調停を守ること", async () => {
      const lowNovel = await seedStaleKakuyomuNovel("100001", {
        chapterCount: 3,
      });
      const updateNovel = await seedStaleKakuyomuNovel("100002", {
        chapterCount: 1,
      });
      const refreshNovel = await seedStaleKakuyomuNovel("100003", {
        chapterCount: 1,
      });

      const callOrder: string[] = [];
      let lowStarted!: () => void;
      const onLowStarted = new Promise<void>((r) => {
        lowStarted = r;
      });
      let releaseLowBlock!: () => void;
      const lowGate = new Promise<void>((r) => {
        releaseLowBlock = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("/episodes/10000103")) {
            callOrder.push("low-ep3");
            if (callOrder.length === 1) {
              lowStarted();
              await new Promise<void>((resolve, reject) => {
                opts.signal?.addEventListener(
                  "abort",
                  () => reject(opts.signal?.reason),
                  { once: true },
                );
                void lowGate.then(resolve);
              });
            }
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(3),
            };
          }
          if (opts.url.endsWith("/episodes/10000101")) {
            callOrder.push("high-ep1");
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(1),
            };
          }
          if (opts.url.endsWith("/episodes/10000102")) {
            callOrder.push("medium-ep2");
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(2),
            };
          }
          if (opts.url === "https://kakuyomu.jp/works/100003") {
            callOrder.push("high-refresh-100003");
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("100003", 2),
            };
          }
          if (opts.url === "https://kakuyomu.jp/works/100002") {
            callOrder.push("update-100002");
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("100002", 2),
            };
          }
          throw new Error(`Unexpected URL: ${opts.url}`);
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5,
      });

      await scheduler.enqueueBatchCache(lowNovel.id, [3]);
      await onLowStarted;

      // low 実行中に update, medium, high(prefetch), high(refreshNovelIndex) を投入
      // highQueue 内の投入順（FIFO）: prefetch -> refreshNovelIndex
      await scheduler.enqueueUpdateCheck([updateNovel.id]);
      const mediumPromise = scheduler.enqueuePrefetch({
        novelId: lowNovel.id,
        chapterIndexes: [2],
        priority: "medium",
      });
      const highPrefetchPromise = scheduler.enqueuePrefetch({
        novelId: lowNovel.id,
        chapterIndexes: [1],
        priority: "high",
      });
      const refreshPromise = scheduler.refreshNovelIndex(refreshNovel.id);

      await highPrefetchPromise;
      const refreshed = await refreshPromise;
      expect(refreshed?.chapters).toHaveLength(2);
      await mediumPromise;

      releaseLowBlock();
      await vi.waitFor(() => {
        expect(scheduler.getNovelProgress(lowNovel.id)?.status).toBe(
          "completed",
        );
        expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      });

      expect(callOrder).toEqual([
        "low-ep3",
        "high-ep1",
        "high-refresh-100003",
        "medium-ep2",
        "update-100002",
        "low-ep3",
      ]);

      // 逆順の high FIFO (refreshNovelIndex -> prefetch) も検証
      const callOrder2: string[] = [];
      let blockStart!: () => void;
      const onBlockStarted = new Promise<void>((r) => {
        blockStart = r;
      });
      let releaseBlock!: () => void;
      const blockGate = new Promise<void>((r) => {
        releaseBlock = r;
      });

      const httpClient2: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("/episodes/10000102")) {
            callOrder2.push("medium-ep2");
            blockStart();
            await new Promise<void>((resolve, reject) => {
              opts.signal?.addEventListener(
                "abort",
                () => reject(opts.signal?.reason),
                { once: true },
              );
              void blockGate.then(resolve);
            });
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(2),
            };
          }
          if (opts.url === "https://kakuyomu.jp/works/100003") {
            callOrder2.push("high-refresh-100003");
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("100003", 2),
            };
          }
          callOrder2.push("high-ep1");
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler2 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpClient2,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      const n4 = await seedStaleKakuyomuNovel("100004", { chapterCount: 3 });
      await chapterRepo.deleteCachedBodies(lowNovel.id);
      const medBlock = scheduler2.enqueuePrefetch({
        novelId: lowNovel.id,
        chapterIndexes: [2],
        priority: "medium",
      });
      await onBlockStarted;
      const r2 = scheduler2.refreshNovelIndex(refreshNovel.id);
      const h2 = scheduler2.enqueuePrefetch({
        novelId: n4.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await Promise.all([r2, h2]);
      releaseBlock();
      await medBlock;
      expect(callOrder2.slice(0, 3)).toEqual([
        "medium-ep2",
        "high-refresh-100003",
        "high-ep1",
      ]);

      scheduler.dispose();
      scheduler2.dispose();
    });

    it("update 実行中の high 割り込みで 0ms 中断・先頭再配置・current 非加算・preempted 通知され、high 完了後に自動再開すること", async () => {
      const n1 = await seedStaleKakuyomuNovel("200001", { chapterCount: 1 });
      const n2 = await seedStaleKakuyomuNovel("200002", { chapterCount: 1 });
      const nHigh = await seedStaleKakuyomuNovel("200003", { chapterCount: 2 });

      let n1Attempts = 0;
      let n1Started!: () => void;
      const onN1Started = new Promise<void>((r) => {
        n1Started = r;
      });
      let n1Aborted = false;

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/200001") {
            n1Attempts += 1;
            if (n1Attempts === 1) {
              n1Started();
              return await new Promise((_, reject) => {
                opts.signal?.addEventListener(
                  "abort",
                  () => {
                    n1Aborted = true;
                    reject(new DOMException("Aborted", "AbortError"));
                  },
                  { once: true },
                );
              });
            }
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("200001", 2),
            };
          }
          if (opts.url === "https://kakuyomu.jp/works/200002") {
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("200002", 2),
            };
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const progressHistory: UpdateCheckProgress[] = [];
      const unsubscribe = scheduler.subscribeUpdateCheckProgress((p) => {
        progressHistory.push(p);
      });

      expect(scheduler.getUpdateCheckProgress()).toEqual({
        isCheckingUpdates: false,
        status: "idle",
        current: 0,
        total: 0,
        pausedReason: "none",
      });

      await scheduler.enqueueUpdateCheck([n1.id, n2.id]);
      await onN1Started;

      // high 割り込み
      await scheduler.enqueuePrefetch({
        novelId: nHigh.id,
        chapterIndexes: [1],
        priority: "high",
      });

      expect(n1Aborted).toBe(true);
      await vi.waitFor(() => {
        expect(scheduler.getUpdateCheckProgress()).toEqual({
          isCheckingUpdates: false,
          status: "completed",
          current: 2,
          total: 2,
          pausedReason: "none",
        });
      });

      expect(n1Attempts).toBe(2);
      expect(
        progressHistory.some(
          (p) =>
            p.status === "preempted" &&
            p.pausedReason === "preempted" &&
            p.isCheckingUpdates === true &&
            p.current === 0 &&
            p.total === 2,
        ),
      ).toBe(true);
      expect(
        progressHistory.some(
          (p) =>
            p.status === "running" &&
            p.pausedReason === "none" &&
            p.isCheckingUpdates === true,
        ),
      ).toBe(true);

      // getUpdateCheckProgress は浅いコピーを返し外部変更で内部状態が壊れないこと (No. 554)
      const snapshot = scheduler.getUpdateCheckProgress();
      snapshot.status = "idle";
      snapshot.isCheckingUpdates = true;
      expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      expect(scheduler.getUpdateCheckProgress().isCheckingUpdates).toBe(false);

      unsubscribe();
      scheduler.dispose();
    });

    it("medium 割り込み時、update スリープ中は即退避・先頭再配置し、通信中は現作品完了後に優先実行すること", async () => {
      vi.useFakeTimers();
      const n1 = await seedStaleKakuyomuNovel("210001", { chapterCount: 1 });
      const n2 = await seedStaleKakuyomuNovel("210002", { chapterCount: 1 });
      const nMed = await seedStaleKakuyomuNovel("210003", { chapterCount: 3 });

      const callOrder: string[] = [];
      let releaseN1Http!: () => void;
      const n1HttpGate = new Promise<void>((r) => {
        releaseN1Http = r;
      });
      let notifyN1HttpEntered!: () => void;
      const onN1HttpEntered = new Promise<void>((r) => {
        notifyN1HttpEntered = r;
      });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          callOrder.push(opts.url);
          if (opts.url === "https://kakuyomu.jp/works/210001") {
            notifyN1HttpEntered();
            await n1HttpGate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("210001", 2),
            };
          }
          if (opts.url === "https://kakuyomu.jp/works/210002") {
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("210002", 1),
            };
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
      });

      // 1. n1 通信中（activeUpdateSleeping === false）に medium を投入 -> n1 完了後に medium
      await scheduler.enqueueUpdateCheck([n1.id, n2.id]);
      await onN1HttpEntered;

      const med1 = scheduler.enqueuePrefetch({
        novelId: nMed.id,
        chapterIndexes: [1],
        priority: "medium",
      });
      // まだ n1 通信中なので medium は開始されない
      expect(callOrder).toEqual(["https://kakuyomu.jp/works/210001"]);

      releaseN1Http();
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
      await med1;

      // medium が n2 より先に実行されたこと
      expect(callOrder).toEqual([
        "https://kakuyomu.jp/works/210001",
        "https://kakuyomu.jp/works/210003/episodes/21000301",
      ]);

      // 2. 今度は n2 が 1500ms スリープ中（activeUpdateSleeping === true）に別 medium を投入
      await vi.advanceTimersByTimeAsync(100);
      const med2 = scheduler.enqueuePrefetch({
        novelId: nMed.id,
        chapterIndexes: [2],
        priority: "medium",
      });
      expect(scheduler.getUpdateCheckProgress()).toMatchObject({
        status: "preempted",
        pausedReason: "preempted",
        isCheckingUpdates: true,
      });

      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 2);
      await med2;
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);

      expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      expect(callOrder).toEqual([
        "https://kakuyomu.jp/works/210001",
        "https://kakuyomu.jp/works/210003/episodes/21000301",
        "https://kakuyomu.jp/works/210003/episodes/21000302",
        "https://kakuyomu.jp/works/210002",
      ]);

      scheduler.dispose();
    });

    it("update 通信中に待機中だった medium の caller signal が abort された場合、update が正常に進行すること", async () => {
      const n1 = await seedStaleKakuyomuNovel("215001", { chapterCount: 1 });
      const nMed = await seedStaleKakuyomuNovel("215002", { chapterCount: 2 });

      let releaseN1!: () => void;
      const n1Gate = new Promise<void>((r) => {
        releaseN1 = r;
      });
      let n1Started = false;
      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/215001") {
            n1Started = true;
            await n1Gate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("215001", 2),
            };
          }
          throw new Error("Should not fetch aborted medium");
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      await scheduler.enqueueUpdateCheck([n1.id]);
      await vi.waitFor(() => expect(n1Started).toBe(true));

      const medController = new AbortController();
      const medPromise = scheduler.enqueuePrefetch({
        novelId: nMed.id,
        chapterIndexes: [1],
        priority: "medium",
        signal: medController.signal,
      });
      // n1 通信中に medium をキャンセル
      medController.abort();
      await medPromise;

      expect(scheduler.getUpdateCheckProgress().status).toBe("running");

      releaseN1();
      await vi.waitFor(() => {
        expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      });
      scheduler.dispose();
    });

    it("enqueueUpdateCheck により実行中・スリープ中 low を preempted に退避させ、update 完了後に low を再開すること", async () => {
      vi.useFakeTimers();
      const lowNovel = await seedStaleKakuyomuNovel("220001", {
        chapterCount: 2,
      });
      const updNovel = await seedStaleKakuyomuNovel("220002", {
        chapterCount: 1,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        `https://kakuyomu.jp/works/220001/episodes/22000101`,
        { html: episodeHtml(1) },
      );
      httpClient.setResponse(
        `https://kakuyomu.jp/works/220001/episodes/22000102`,
        { html: episodeHtml(2) },
      );
      httpClient.setResponse(`https://kakuyomu.jp/works/220002`, {
        html: buildKakuyomuIndexHtml("220002", 2),
      });

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
      });

      await scheduler.enqueueBatchCache(lowNovel.id, [1, 2]);
      // ep1 完了後、ep2 前の 1500ms スリープ中に update 投入
      await vi.advanceTimersByTimeAsync(100);
      expect(scheduler.getNovelProgress(lowNovel.id)?.current).toBe(1);

      await scheduler.enqueueUpdateCheck([updNovel.id]);
      expect(scheduler.getNovelProgress(lowNovel.id)).toMatchObject({
        status: "preempted",
        pausedReason: "preempted",
        isBatchCaching: true,
      });

      // update 完了後に low が再開・完了すること
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 3);
      expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      expect(scheduler.getNovelProgress(lowNovel.id)?.status).toBe("completed");

      vi.useRealTimers();

      // update 実行中に新規 low を投入すると preempted で開始し update 完了後に進むことも確認
      const upd2 = await seedStaleKakuyomuNovel("220003", { chapterCount: 1 });
      const low2 = await seedStaleKakuyomuNovel("220004", { chapterCount: 1 });
      let releaseUpd2!: () => void;
      const upd2Gate = new Promise<void>((r) => {
        releaseUpd2 = r;
      });
      let upd2Started = false;
      const http2: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/220003") {
            upd2Started = true;
            await upd2Gate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("220003", 1),
            };
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };
      const scheduler2 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http2,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      await scheduler2.enqueueUpdateCheck([upd2.id]);
      await vi.waitFor(() => expect(upd2Started).toBe(true));
      await scheduler2.enqueueBatchCache(low2.id, [1]);
      expect(scheduler2.getNovelProgress(low2.id)?.status).toBe("preempted");
      releaseUpd2();
      await vi.waitFor(() => {
        expect(scheduler2.getNovelProgress(low2.id)?.status).toBe("completed");
      });

      scheduler.dispose();
      scheduler2.dispose();
    });

    it("スケジューラ横断 lastNetworkRequestCompletedAt 1.5s レート制限と複数ページ目次 500ms 間隔を維持すること", async () => {
      vi.useFakeTimers();
      const narouNovel = await novelRepo.upsertNovelWithToc(
        {
          siteType: "narou",
          remoteWorkId: "n9669bk",
          canonicalUrl: "https://ncode.syosetu.com/n9669bk/",
          title: "無職転生",
          author: "理不尽な孫の手",
          synopsis: "あらすじ",
          chapters: [
            {
              chapterIndex: 1,
              remoteChapterId: "1",
              partTitle: "第1章",
              title: "プロローグ",
              url: "https://ncode.syosetu.com/n9669bk/1/",
              publishedAt: "2012-11-22T08:00:00Z",
            },
          ],
          nextTocPageUrl: null,
        },
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      const kakuNovel = await seedStaleKakuyomuNovel("230001", {
        chapterCount: 1,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse("https://ncode.syosetu.com/n9669bk/", {
        html: narouIndexPage1Html,
      });
      httpClient.setResponse("https://ncode.syosetu.com/n9669bk/?p=2", {
        html: narouIndexPage2Html,
      });
      httpClient.setResponse("https://kakuyomu.jp/works/230001", {
        html: buildKakuyomuIndexHtml("230001", 2),
      });
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
      });

      // 1. refreshNovelIndex（複数ページ目次）実行 -> ページ間 500ms 維持
      const refreshPromise = scheduler.refreshNovelIndex(narouNovel.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(DEFAULT_TOC_PAGE_INTERVAL_MS - 1);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      const refreshed = await refreshPromise;
      expect(refreshed?.chapters).toHaveLength(5);
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);

      // 2. 直後に update を投入しても 1500ms 経過するまで開始しない
      await scheduler.enqueueUpdateCheck([kakuNovel.id]);
      await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS - 1);
      expect(getHtmlSpy).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      expect(getHtmlSpy).toHaveBeenCalledTimes(3);
      expect(scheduler.getUpdateCheckProgress().status).toBe("completed");

      vi.useRealTimers();

      // 3. カスタム fetchFullNovelIndex 注入時も正常に使用されること
      const customFetch = vi.fn().mockResolvedValue({
        siteType: "kakuyomu",
        remoteWorkId: "230001",
        canonicalUrl: "https://kakuyomu.jp/works/230001",
        title: "カスタム目次",
        author: "著者",
        synopsis: "あらすじ",
        chapters: [],
        nextTocPageUrl: null,
      } satisfies ParsedNovelIndex);
      const schedulerCustom = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        fetchFullNovelIndex: customFetch,
      });
      const customResult = await schedulerCustom.refreshNovelIndex(
        kakuNovel.id,
      );
      expect(customFetch).toHaveBeenCalledTimes(1);
      expect(customResult?.title).toBe("カスタム目次");

      scheduler.dispose();
      schedulerCustom.dispose();
    });

    it("enqueueUpdateCheck の重複排除・DB 再判定・force 昇格・動的 total 加算・即時 resolve・エポック競合ガード", async () => {
      const stale1 = await seedStaleKakuyomuNovel("240001", {
        chapterCount: 1,
        lastCheckedAt: null,
      });
      const stale2 = await seedStaleKakuyomuNovel("240002", {
        chapterCount: 1,
      });
      const stale3 = await seedStaleKakuyomuNovel("240003", {
        chapterCount: 1,
      });
      const fresh1 = await seedStaleKakuyomuNovel("240004", {
        chapterCount: 1,
        lastCheckedAt: new Date(Date.now() - 60_000).toISOString(),
      });

      const fetchedUrls: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      let firstEntered = false;

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          fetchedUrls.push(opts.url);
          if (opts.url === "https://kakuyomu.jp/works/240001") {
            firstEntered = true;
            await firstGate;
          }
          const id = opts.url.split("/").pop()!;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml(id, 2),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      // 空配列や全て対象外（fresh + 未登録）は idle 維持で即時 resolve
      await scheduler.enqueueUpdateCheck([]);
      await scheduler.enqueueUpdateCheck([fresh1.id, "nonexistent:999"]);
      expect(scheduler.getUpdateCheckProgress().status).toBe("idle");

      // 重複入力除去＋fresh 除外＋動的加算＋即時 resolve（通信完了を待たない）
      await scheduler.enqueueUpdateCheck([
        stale1.id,
        stale1.id,
        stale2.id,
        fresh1.id,
      ]);
      await vi.waitFor(() => expect(firstEntered).toBe(true));
      expect(scheduler.getUpdateCheckProgress()).toMatchObject({
        isCheckingUpdates: true,
        status: "running",
        current: 0,
        total: 2,
      });

      // 実行中に active (stale1), queued (stale2 with force=true 昇格), fresh1 (force=false で除外), stale3 (新規追加) を投入
      await scheduler.enqueueUpdateCheck(
        [stale1.id, stale2.id, fresh1.id, stale3.id],
        { force: false },
      );
      expect(scheduler.getUpdateCheckProgress().total).toBe(3);

      // 待機中 stale2 を force: true へ昇格させ、その後 force: false を投入しても降格しないこと
      await novelRepo.updateLastCheckedAt(stale2.id, new Date().toISOString());
      await novelRepo.updateLastCheckedAt(stale3.id, new Date().toISOString());
      await scheduler.enqueueUpdateCheck([stale2.id], { force: true });
      await scheduler.enqueueUpdateCheck([stale2.id], { force: false });
      expect(scheduler.getUpdateCheckProgress().total).toBe(3);

      releaseFirst();
      await vi.waitFor(() => {
        expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      });

      // stale2 は force: true に昇格したため通信実行され、stale3 は force: false で最新 DB 再判定スキップされたため通信しないこと
      expect(fetchedUrls).toEqual([
        "https://kakuyomu.jp/works/240001",
        "https://kakuyomu.jp/works/240002",
      ]);
      expect(scheduler.getUpdateCheckProgress()).toMatchObject({
        current: 3,
        total: 3,
        isCheckingUpdates: false,
      });

      // force: true での新規投入（1時間未満作品含む・存在しない作品は除外）
      await scheduler.enqueueUpdateCheck([fresh1.id, "missing:1"], {
        force: true,
      });
      await vi.waitFor(() => {
        expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      });
      expect(fetchedUrls).toContain("https://kakuyomu.jp/works/240004");

      // pendingUpdateEnqueue 中のエラー後続継続・cancel/refresh 競合・dispose 後無視
      let releaseGetNovel!: () => void;
      const getNovelGate = new Promise<void>((r) => {
        releaseGetNovel = r;
      });
      let getNovelCalls = 0;
      vi.spyOn(novelRepo, "getNovelById").mockImplementation(async (id, db) => {
        getNovelCalls += 1;
        if (getNovelCalls === 1) {
          await getNovelGate;
          throw new Error("DB 一時エラー");
        }
        return SqlNovelRepository.prototype.getNovelById.call(
          novelRepo,
          id,
          db,
        );
      });

      const failEnqueue = scheduler.enqueueUpdateCheck([stale1.id]);
      await vi.waitFor(() => expect(getNovelCalls).toBe(1));
      const nextEnqueue = scheduler.enqueueUpdateCheck([stale1.id], {
        force: true,
      });
      releaseGetNovel();
      await expect(failEnqueue).rejects.toThrow("DB 一時エラー");
      await nextEnqueue;
      await vi.waitFor(() => {
        expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      });

      // getNovelById 待機中に cancelNovelTasks / refreshNovelIndex / cancelAllTasks が割り込んだ場合の遮断
      const stale4 = await seedStaleKakuyomuNovel("240005", {
        chapterCount: 1,
      });
      let releaseSlowLookup!: () => void;
      const slowLookupGate = new Promise<void>((r) => {
        releaseSlowLookup = r;
      });
      let lookupEntered = false;
      vi.spyOn(novelRepo, "getNovelById").mockImplementation(async (id, db) => {
        if (id === stale4.id && !lookupEntered) {
          lookupEntered = true;
          await slowLookupGate;
        }
        return SqlNovelRepository.prototype.getNovelById.call(
          novelRepo,
          id,
          db,
        );
      });

      const beforeFetchedCount = fetchedUrls.length;
      const staleEnqueueP = scheduler.enqueueUpdateCheck([
        stale4.id,
        stale1.id,
      ]);
      await vi.waitFor(() => expect(lookupEntered).toBe(true));
      const cancelP = scheduler.cancelNovelTasks(stale4.id);
      releaseSlowLookup();
      await Promise.all([staleEnqueueP, cancelP]);
      await vi.waitFor(() => {
        expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      });
      expect(
        fetchedUrls.slice(beforeFetchedCount).some((u) => u.includes("240005")),
      ).toBe(false);

      // cancelAllTasks 競合と dispose 後の無視
      lookupEntered = false;
      let releaseSlow2!: () => void;
      const slow2Gate = new Promise<void>((r) => {
        releaseSlow2 = r;
      });
      vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
        async (id, db) => {
          lookupEntered = true;
          await slow2Gate;
          return SqlNovelRepository.prototype.getNovelById.call(
            novelRepo,
            id,
            db,
          );
        },
      );
      const enq2 = scheduler.enqueueUpdateCheck([stale1.id]);
      await vi.waitFor(() => expect(lookupEntered).toBe(true));
      const cancelAllP = scheduler.cancelAllTasks();
      releaseSlow2();
      await Promise.all([enq2, cancelAllP]);
      expect(scheduler.getUpdateCheckProgress().status).toBe("cancelled");

      scheduler.dispose();
      await scheduler.enqueueUpdateCheck([stale1.id]);
      expect(await scheduler.refreshNovelIndex(stale1.id)).toBeNull();
    });

    it("refreshNovelIndex の重複除去・補正・Tombstone・エラー・イベント・caller AbortSignal・スケジューラ中断契約", async () => {
      const n1 = await seedStaleKakuyomuNovel("250001", { chapterCount: 1 });
      const n2 = await seedStaleKakuyomuNovel("250002", { chapterCount: 1 });

      const updatedEvents: NovelUpdatedEvent[] = [];

      let releaseN1!: () => void;
      const n1Gate = new Promise<void>((r) => {
        releaseN1 = r;
      });
      let n1Started = false;
      const fetchedUrls: string[] = [];

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          fetchedUrls.push(opts.url);
          if (opts.url === "https://kakuyomu.jp/works/250001" && !n1Started) {
            n1Started = true;
            await new Promise<void>((resolve, reject) => {
              opts.signal?.addEventListener(
                "abort",
                () => reject(opts.signal?.reason),
                { once: true },
              );
              void n1Gate.then(resolve);
            });
          }
          const id = opts.url.split("/").pop()!;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml(id, 3),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const unsub = scheduler.subscribeNovelUpdated((ev) => {
        updatedEvents.push(ev);
      });
      const progressEvents: UpdateCheckProgress[] = [];
      scheduler.subscribeUpdateCheckProgress((p) => {
        progressEvents.push(p);
      });

      // 1. activeUpdateNovelId === n1（唯一の作品）に refreshNovelIndex(n1) が割り込んだ場合:
      //    先頭再配置せず除去し、total=0, status="completed", isCheckingUpdates=false へ即遷移すること
      await scheduler.enqueueUpdateCheck([n1.id]);
      await vi.waitFor(() => expect(n1Started).toBe(true));

      const refreshed1 = await scheduler.refreshNovelIndex(n1.id);
      expect(refreshed1?.chapters).toHaveLength(3);
      expect(scheduler.getUpdateCheckProgress()).toEqual({
        isCheckingUpdates: false,
        status: "completed",
        current: 0,
        total: 0,
        pausedReason: "none",
      });
      expect(updatedEvents).toEqual([
        {
          novelId: n1.id,
          totalChapters: 3,
          hasNewUpdate: true,
          source: "manual_refresh",
        },
      ]);
      // n1 の update 再実行は発生しない（1回目の aborted + refresh の 1 回のみ）
      expect(
        fetchedUrls.filter((u) => u === "https://kakuyomu.jp/works/250001"),
      ).toHaveLength(2);

      // 2. 複数作品 (n1, n2) で n2 が updateQueue 待機中に refreshNovelIndex(n2) を呼ぶと
      //    n2 は updateQueue から除去・total=1 となり、n1 のみ完了すること
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      await novelRepo.updateLastCheckedAt(
        n2.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      n1Started = false;
      await scheduler.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(n1Started).toBe(true));
      const refreshed2 = await scheduler.refreshNovelIndex(n2.id);
      expect(refreshed2?.chapters).toHaveLength(3);
      expect(scheduler.getUpdateCheckProgress().total).toBe(1);

      releaseN1();
      await vi.waitFor(() => {
        expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      });
      expect(scheduler.getUpdateCheckProgress()).toMatchObject({
        current: 1,
        total: 1,
      });

      // 3. preempted 中に updateQueue 最後の 1 件を refreshNovelIndex が除去すると completed 遷移
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseHighHold!: () => void;
      const highHoldGate = new Promise<void>((r) => {
        releaseHighHold = r;
      });
      let highHoldEntered = false;
      const holdHttp: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("/episodes/25000101")) {
            highHoldEntered = true;
            await highHoldGate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(1),
            };
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml("250001", 3),
          };
        },
      };
      const holdScheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: holdHttp,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      const holdHighP = holdScheduler.enqueuePrefetch({
        novelId: n1.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await vi.waitFor(() => expect(highHoldEntered).toBe(true));
      await holdScheduler.enqueueUpdateCheck([n1.id]);
      expect(holdScheduler.getUpdateCheckProgress().status).toBe("preempted");

      const refreshDuringPreempt = holdScheduler.refreshNovelIndex(n1.id);
      expect(holdScheduler.getUpdateCheckProgress()).toMatchObject({
        status: "completed",
        isCheckingUpdates: false,
        total: 0,
      });
      releaseHighHold();
      await Promise.all([holdHighP, refreshDuringPreempt]);
      holdScheduler.dispose();

      // 4. 事前 abort (reason あり / null フォールバック) および 待機中 abort
      const preAbortCtrl = new AbortController();
      preAbortCtrl.abort(new DOMException("Pre-aborted", "AbortError"));
      await expect(
        scheduler.refreshNovelIndex(n1.id, { signal: preAbortCtrl.signal }),
      ).rejects.toThrow("Pre-aborted");

      await expect(
        scheduler.refreshNovelIndex(n1.id, {
          signal: {
            aborted: true,
            reason: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          } as unknown as AbortSignal,
        }),
      ).rejects.toThrow(/abort/i);

      // highQueue 待機中に callerSignal abort
      const n3 = await seedStaleKakuyomuNovel("250003", { chapterCount: 1 });
      let releaseBlocker!: () => void;
      const blockerGate = new Promise<void>((r) => {
        releaseBlocker = r;
      });
      let blockerEntered = false;
      const waitHttp: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/250001") {
            blockerEntered = true;
            await blockerGate;
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml("250001", 3),
          };
        },
      };
      const waitScheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: waitHttp,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      const firstRefresh = waitScheduler.refreshNovelIndex(n1.id);
      await vi.waitFor(() => expect(blockerEntered).toBe(true));

      const queuedCtrl = new AbortController();
      const queuedRefresh = waitScheduler.refreshNovelIndex(n3.id, {
        signal: queuedCtrl.signal,
      });
      queuedCtrl.abort();
      await expect(queuedRefresh).rejects.toThrow(/abort/i);

      // 5. 実行中に callerSignal abort
      const activeCtrl = new AbortController();
      releaseBlocker();
      await firstRefresh;
      blockerEntered = false;
      let releaseBlock2!: () => void;
      const gate2 = new Promise<void>((r) => {
        releaseBlock2 = r;
      });
      vi.spyOn(waitHttp, "getHtml").mockImplementationOnce(async (opts) => {
        blockerEntered = true;
        return await new Promise((_, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => reject(opts.signal?.reason),
            { once: true },
          );
          void gate2;
        });
      });
      const activeRefresh = waitScheduler.refreshNovelIndex(n1.id, {
        signal: activeCtrl.signal,
      });
      await vi.waitFor(() => expect(blockerEntered).toBe(true));
      activeCtrl.abort();
      await expect(activeRefresh).rejects.toThrow(/abort/i);
      releaseBlock2();

      // 6. Tombstone 経路 (通信前 null / 通信後 null / upsert updateOnly null)
      expect(
        await waitScheduler.refreshNovelIndex("kakuyomu:missing"),
      ).toBeNull();

      vi.spyOn(novelRepo, "getNovelById")
        .mockResolvedValueOnce(n1)
        .mockResolvedValueOnce(null);
      expect(await waitScheduler.refreshNovelIndex(n1.id)).toBeNull();

      vi.spyOn(novelRepo, "upsertNovelWithToc").mockResolvedValueOnce(null);
      expect(await waitScheduler.refreshNovelIndex(n1.id)).toBeNull();

      // 7. 通信・DB エラー時の reject とワーカー継続
      vi.spyOn(waitHttp, "getHtml").mockRejectedValueOnce(
        new Error("ネットワーク障害"),
      );
      await expect(waitScheduler.refreshNovelIndex(n1.id)).rejects.toThrow(
        "ネットワーク障害",
      );
      // 次の refreshNovelIndex が正常動作すること
      const recovered = await waitScheduler.refreshNovelIndex(n1.id);
      expect(recovered?.chapters).toHaveLength(3);

      // 8. 待機中・実行中の cancelNovelTasks / cancelAllTasks による null 返却
      let releaseSlow3!: () => void;
      const slow3Gate = new Promise<void>((r) => {
        releaseSlow3 = r;
      });
      let slow3Entered = false;
      vi.spyOn(waitHttp, "getHtml").mockImplementation(async (opts) => {
        slow3Entered = true;
        return await new Promise((_, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => reject(opts.signal?.reason),
            { once: true },
          );
          void slow3Gate;
        });
      });
      const rActiveCancel = waitScheduler.refreshNovelIndex(n1.id);
      const rQueuedCancel = waitScheduler.refreshNovelIndex(n3.id);
      await vi.waitFor(() => expect(slow3Entered).toBe(true));
      await waitScheduler.cancelNovelTasks(n3.id);
      await waitScheduler.cancelNovelTasks(n1.id);
      expect(await rQueuedCancel).toBeNull();
      expect(await rActiveCancel).toBeNull();
      releaseSlow3();

      // subscribeNovelUpdated 解除後は通知されない
      unsub();
      const countBeforeUnsub = updatedEvents.length;
      await scheduler.refreshNovelIndex(n1.id);
      expect(updatedEvents.length).toBe(countBeforeUnsub);
      expect(
        progressEvents.some((p) => p.status === "completed" && p.total === 0),
      ).toBe(true);

      waitScheduler.dispose();
      scheduler.dispose();
    });

    it("update の失敗時スキップ継続・通信前後 Tombstone 保護・他優先度での updateQueue Tombstone 除去", async () => {
      const nFail = await seedStaleKakuyomuNovel("260001", { chapterCount: 1 });
      const nOk = await seedStaleKakuyomuNovel("260002", { chapterCount: 1 });
      const nPostDel = await seedStaleKakuyomuNovel("260003", {
        chapterCount: 1,
      });
      const nUpsertNull = await seedStaleKakuyomuNovel("260004", {
        chapterCount: 1,
      });
      const nPreDel = await seedStaleKakuyomuNovel("260005", {
        chapterCount: 1,
      });

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/260001") {
            throw new Error("通信失敗");
          }
          if (opts.url === "https://kakuyomu.jp/works/260003") {
            // 通信中に別処理が DB から削除した状況を模擬
            await novelRepo.deleteNovel(nPostDel.id);
          }
          const id = opts.url.split("/").pop()!;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml(id, 3),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const events: NovelUpdatedEvent[] = [];
      scheduler.subscribeNovelUpdated((e) => events.push(e));

      // upsertNovelWithToc が 260004 のときだけ null を返すようにする
      const origUpsert = novelRepo.upsertNovelWithToc.bind(novelRepo);
      vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementation(
        async (index, fetchedAt, opts) => {
          if (index.remoteWorkId === "260004") {
            return null;
          }
          return origUpsert(index, fetchedAt, opts);
        },
      );

      // 260005 は 1 作品目処理中に削除
      await scheduler.enqueueUpdateCheck([
        nFail.id,
        nOk.id,
        nPostDel.id,
        nUpsertNull.id,
        nPreDel.id,
      ]);
      await novelRepo.deleteNovel(nPreDel.id);

      await vi.waitFor(() => {
        expect(scheduler.getUpdateCheckProgress().status).toBe("completed");
      });

      expect(errorSpy).toHaveBeenCalled();
      expect(events).toEqual([
        {
          novelId: nOk.id,
          totalChapters: 3,
          hasNewUpdate: true,
          source: "background_update",
        },
      ]);
      // 削除済み作品は復活していないこと
      expect(await novelRepo.getNovelById(nPostDel.id)).toBeNull();
      expect(await novelRepo.getNovelById(nPreDel.id)).toBeNull();
      // 失敗(1) + 成功(1) -> current=2, Tombstone 3件分 total 減算で total=2
      expect(scheduler.getUpdateCheckProgress()).toMatchObject({
        current: 2,
        total: 2,
        isCheckingUpdates: false,
      });

      // high 割り込み内で Tombstone 検知した際に updateQueue 待機中の同一作品も除去されること
      const nTombHigh = await seedStaleKakuyomuNovel("260006", {
        chapterCount: 2,
      });
      let releaseHighBlock!: () => void;
      const highBlockGate = new Promise<void>((r) => {
        releaseHighBlock = r;
      });
      let highEntered = false;
      const http2: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("/episodes/26000601")) {
            highEntered = true;
            await highBlockGate;
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };
      const scheduler2 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http2,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      const highP = scheduler2.enqueuePrefetch({
        novelId: nTombHigh.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await vi.waitFor(() => expect(highEntered).toBe(true));
      await scheduler2.enqueueUpdateCheck([nTombHigh.id]);
      await novelRepo.deleteNovel(nTombHigh.id);
      releaseHighBlock();
      await highP;
      await vi.waitFor(() => {
        expect(scheduler2.getUpdateCheckProgress()).toMatchObject({
          status: "completed",
          total: 0,
          isCheckingUpdates: false,
        });
      });

      scheduler.dispose();
      scheduler2.dispose();
    });

    it("pauseNovelTasks / cancelNovelTasks / cancelAllTasks / dispose の停止範囲と上書き防止を遵守すること", async () => {
      const n1 = await seedStaleKakuyomuNovel("270001", { chapterCount: 2 });
      const n2 = await seedStaleKakuyomuNovel("270002", { chapterCount: 2 });

      let releaseUpd1!: () => void;
      const upd1Gate = new Promise<void>((r) => {
        releaseUpd1 = r;
      });
      let upd1Entered = false;
      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/270001" && !upd1Entered) {
            upd1Entered = true;
            return await new Promise((resolve, reject) => {
              opts.signal?.addEventListener(
                "abort",
                () => reject(opts.signal?.reason),
                { once: true },
              );
              void upd1Gate.then(() =>
                resolve({
                  status: 200,
                  url: opts.url,
                  headers: {},
                  html: buildKakuyomuIndexHtml("270001", 3),
                }),
              );
            });
          }
          const id = opts.url.split("/").pop()!;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml(id, 2),
          };
        },
      };

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      // 1. pauseNovelTasks(n1) は low のみ停止し、update は停止しないこと
      await scheduler.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(upd1Entered).toBe(true));
      await scheduler.pauseNovelTasks(n1.id);
      expect(scheduler.getUpdateCheckProgress().isCheckingUpdates).toBe(true);

      // 2. cancelNovelTasks(n2) は待機中 n2 を除去しつつ n1 は継続すること
      await scheduler.cancelNovelTasks(n2.id);
      expect(scheduler.getUpdateCheckProgress()).toMatchObject({
        isCheckingUpdates: true,
        total: 1,
      });

      // 3. cancelNovelTasks(n1) は実行中 n1 を中断・除去し、残り 0 件のため isCheckingUpdates: false となること
      await scheduler.cancelNovelTasks(n1.id);
      expect(scheduler.getUpdateCheckProgress()).toMatchObject({
        isCheckingUpdates: false,
        status: "cancelled",
        total: 0,
      });
      releaseUpd1();

      // 4. upsertNovelWithToc 完了直前に cancelAllTasks() が走っても completed で上書きされないこと
      let releaseUpsert!: () => void;
      const upsertGate = new Promise<void>((r) => {
        releaseUpsert = r;
      });
      let upsertEntered = false;
      const origUpsert = novelRepo.upsertNovelWithToc.bind(novelRepo);
      vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementationOnce(
        async (idx, fetchedAt, opts) => {
          upsertEntered = true;
          await upsertGate;
          return origUpsert(idx, fetchedAt, opts);
        },
      );
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      upd1Entered = true;
      await scheduler.enqueueUpdateCheck([n1.id]);
      await vi.waitFor(() => expect(upsertEntered).toBe(true));

      const cancelAllP = scheduler.cancelAllTasks();
      releaseUpsert();
      await cancelAllP;
      expect(scheduler.getUpdateCheckProgress()).toMatchObject({
        isCheckingUpdates: false,
        status: "cancelled",
        pausedReason: "none",
      });

      // 5. cancelNovelTasks 待機中に cancelAllTasks が競合した場合
      let releaseSlowUpsert!: () => void;
      const slowUpsertGate = new Promise<void>((r) => {
        releaseSlowUpsert = r;
      });
      let slowUpsertEntered = false;
      vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementationOnce(
        async (idx, fetchedAt, opts) => {
          slowUpsertEntered = true;
          await slowUpsertGate;
          return origUpsert(idx, fetchedAt, opts);
        },
      );
      await scheduler.enqueueUpdateCheck([n1.id], { force: true });
      await vi.waitFor(() => expect(slowUpsertEntered).toBe(true));
      const cNovelP = scheduler.cancelNovelTasks(n1.id);
      const cAllP = scheduler.cancelAllTasks();
      releaseSlowUpsert();
      await Promise.all([cNovelP, cAllP]);
      expect(scheduler.getUpdateCheckProgress().status).toBe("cancelled");

      // 6. highQueue 待機中の enqueuePrefetch (priority: "high") callerSignal abort も安全に解決すること
      let releaseFirstHigh!: () => void;
      const firstHighGate = new Promise<void>((r) => {
        releaseFirstHigh = r;
      });
      let firstHighEntered = false;
      const httpHigh: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.endsWith("/episodes/27000101")) {
            firstHighEntered = true;
            await firstHighGate;
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(2),
          };
        },
      };
      const schedulerHigh = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpHigh,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      const h1 = schedulerHigh.enqueuePrefetch({
        novelId: n1.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await vi.waitFor(() => expect(firstHighEntered).toBe(true));
      const h2Ctrl = new AbortController();
      const h2 = schedulerHigh.enqueuePrefetch({
        novelId: n2.id,
        chapterIndexes: [2],
        priority: "high",
        signal: h2Ctrl.signal,
      });
      h2Ctrl.abort();
      await expect(h2).resolves.toBeUndefined();
      releaseFirstHigh();
      await h1;

      schedulerHigh.dispose();
      scheduler.dispose();
    });

    it("各 await 境界・リスナー発火時・直列化待機中の中断と進行中 refreshNovelIndex 重複排除をすべて安全に処理すること", async () => {
      const n1 = await seedStaleKakuyomuNovel("280001", { chapterCount: 2 });
      const n2 = await seedStaleKakuyomuNovel("280002", { chapterCount: 2 });

      // 1. 進行中 refreshNovelIndex への enqueueUpdateCheck 重複排除 + highQueue 待機中 high prefetch の cancelNovelTasks 解除
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((r) => {
        releaseRefresh = r;
      });
      let refreshEntered = false;
      const http1: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/280001") {
            refreshEntered = true;
            await refreshGate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("280001", 2),
            };
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: episodeHtml(1),
          };
        },
      };
      const sched1 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http1,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      const r1 = sched1.refreshNovelIndex(n1.id);
      const queuedHighP = sched1.enqueuePrefetch({
        novelId: n2.id,
        chapterIndexes: [1],
        priority: "high",
      });
      await vi.waitFor(() => expect(refreshEntered).toBe(true));

      // refreshNovelIndex 実行中の n1 は enqueueUpdateCheck から除外されること
      await sched1.enqueueUpdateCheck([n1.id]);
      expect(sched1.getUpdateCheckProgress().status).toBe("idle");

      // highQueue に待機中の high prefetch は cancelNovelTasks で即解決されること
      await sched1.cancelNovelTasks(n2.id);
      await expect(queuedHighP).resolves.toBeUndefined();

      releaseRefresh();
      await r1;
      sched1.dispose();

      // 2. enqueueUpdateCheck 直列化待機中 (previousUpdateEnqueue 待機中) の cancelAllTasks 遮断
      const sched2 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: new MockHttpClient(),
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      let releaseLookup1!: () => void;
      const lookupGate1 = new Promise<void>((r) => {
        releaseLookup1 = r;
      });
      let lookup1Entered = false;
      const getSpy = vi
        .spyOn(novelRepo, "getNovelById")
        .mockImplementationOnce(async (id, db) => {
          lookup1Entered = true;
          await lookupGate1;
          return SqlNovelRepository.prototype.getNovelById.call(
            novelRepo,
            id,
            db,
          );
        });
      const firstQ = sched2.enqueueUpdateCheck([n1.id]);
      await vi.waitFor(() => expect(lookup1Entered).toBe(true));
      const secondQ = sched2.enqueueUpdateCheck([n2.id]);
      const cancelAll2 = sched2.cancelAllTasks();
      releaseLookup1();
      await Promise.all([firstQ, secondQ, cancelAll2]);
      expect(getSpy).toHaveBeenCalledTimes(1);
      getSpy.mockRestore();
      sched2.dispose();

      // 3. refreshNovelIndex の preNovel / fetchFullNovelIndex(無視解決) / postNovel / upsertNovelWithToc の各 await 境界中断
      const mockHttp3 = new MockHttpClient();
      mockHttp3.setResponse("https://kakuyomu.jp/works/280001", {
        html: buildKakuyomuIndexHtml("280001", 2),
      });
      mockHttp3.setResponse("https://kakuyomu.jp/works/280002", {
        html: buildKakuyomuIndexHtml("280002", 2),
      });
      const sched3 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: mockHttp3,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      // refreshNovelIndex の preNovel / fetchFullNovelIndex(無視解決) / postNovel / upsertNovelWithToc の各 await 境界中断
      const runRefreshBoundary = async (
        stage: "pre" | "fetch" | "post" | "upsert",
      ) => {
        let releaseStage!: () => void;
        const stageGate = new Promise<void>((r) => {
          releaseStage = r;
        });
        let stageEntered = false;

        if (stage === "pre") {
          vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
            async (id, db) => {
              stageEntered = true;
              await stageGate;
              return SqlNovelRepository.prototype.getNovelById.call(
                novelRepo,
                id,
                db,
              );
            },
          );
        } else if (stage === "fetch") {
          vi.spyOn(mockHttp3, "getHtml").mockImplementationOnce(async () => {
            stageEntered = true;
            await stageGate;
            return {
              status: 200,
              url: "https://kakuyomu.jp/works/280001",
              headers: {},
              html: buildKakuyomuIndexHtml("280001", 2),
            };
          });
        } else if (stage === "post") {
          vi.spyOn(novelRepo, "getNovelById")
            .mockImplementationOnce((id, db) =>
              SqlNovelRepository.prototype.getNovelById.call(novelRepo, id, db),
            )
            .mockImplementationOnce(async (id, db) => {
              stageEntered = true;
              await stageGate;
              return SqlNovelRepository.prototype.getNovelById.call(
                novelRepo,
                id,
                db,
              );
            });
        } else {
          vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementationOnce(
            async (idx, fetchedAt, opts) => {
              stageEntered = true;
              await stageGate;
              return SqlNovelRepository.prototype.upsertNovelWithToc.call(
                novelRepo,
                idx,
                fetchedAt,
                opts,
              );
            },
          );
        }

        const p = sched3.refreshNovelIndex(n1.id);
        await vi.waitFor(() => expect(stageEntered).toBe(true));
        const cancelP = sched3.cancelNovelTasks(n1.id);
        releaseStage();
        expect(await p).toBeNull();
        await cancelP;
        vi.restoreAllMocks();
      };

      await runRefreshBoundary("pre");
      await runRefreshBoundary("fetch");
      await runRefreshBoundary("post");
      await runRefreshBoundary("upsert");
      sched3.dispose();

      // 3b: カスタム fetchFullNovelIndex が signal 中断を無視して正常解決した場合のポスト await ガード
      let releaseIgnoredFetch!: () => void;
      const ignoredFetchGate = new Promise<void>((r) => {
        releaseIgnoredFetch = r;
      });
      let ignoredFetchEntered = false;
      const upsertShouldNotRun = vi.spyOn(novelRepo, "upsertNovelWithToc");
      const sched3b = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: mockHttp3,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
        fetchFullNovelIndex: async (_client, _parser, normalizedUrl) => {
          ignoredFetchEntered = true;
          await ignoredFetchGate;
          return {
            siteType: "kakuyomu",
            remoteWorkId: "280001",
            canonicalUrl: normalizedUrl,
            title: "Ignored Signal Refresh",
            author: "Tester",
            synopsis: "",
            nextTocPageUrl: null,
            chapters: [
              {
                chapterIndex: 1,
                remoteChapterId: "28000101",
                partTitle: null,
                title: "第1話",
                url: `${normalizedUrl}/episodes/28000101`,
                publishedAt: null,
              },
              {
                chapterIndex: 2,
                remoteChapterId: "28000102",
                partTitle: null,
                title: "第2話",
                url: `${normalizedUrl}/episodes/28000102`,
                publishedAt: null,
              },
            ],
          };
        },
      });
      const ignoredRefreshPromise = sched3b.refreshNovelIndex(n1.id);
      await vi.waitFor(() => expect(ignoredFetchEntered).toBe(true));
      const ignoredCancelPromise = sched3b.cancelNovelTasks(n1.id);
      releaseIgnoredFetch();
      expect(await ignoredRefreshPromise).toBeNull();
      await ignoredCancelPromise;
      expect(upsertShouldNotRun).not.toHaveBeenCalled();
      sched3b.dispose();
      vi.restoreAllMocks();

      // 4. runUpdateStep の syncUpdateStatus(false) リスナー中断および preNovel / postNovel 境界中断
      const sched4 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: mockHttp3,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      // 4a: preempted -> running 復帰時の syncUpdateStatus(false) リスナーで cancelNovelTasks
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseHighHold4!: () => void;
      const highHoldGate4 = new Promise<void>((r) => {
        releaseHighHold4 = r;
      });
      let highHold4Entered = false;
      vi.spyOn(mockHttp3, "getHtml").mockImplementationOnce(async () => {
        highHold4Entered = true;
        await highHoldGate4;
        return {
          status: 200,
          url: "https://kakuyomu.jp/works/280002",
          headers: {},
          html: buildKakuyomuIndexHtml("280002", 2),
        };
      });
      const holdRefresh4 = sched4.refreshNovelIndex(n2.id);
      await vi.waitFor(() => expect(highHold4Entered).toBe(true));
      await sched4.enqueueUpdateCheck([n1.id]);
      expect(sched4.getUpdateCheckProgress().status).toBe("preempted");

      let didCancelUpdateOnResume = false;
      const unsubUpdRun = sched4.subscribeUpdateCheckProgress((p) => {
        if (p.status === "running" && !didCancelUpdateOnResume) {
          didCancelUpdateOnResume = true;
          void sched4.cancelNovelTasks(n1.id);
        }
      });
      releaseHighHold4();
      await holdRefresh4;
      await vi.waitFor(() => {
        expect(didCancelUpdateOnResume).toBe(true);
        expect(sched4.getUpdateCheckProgress().status).toBe("cancelled");
      });
      unsubUpdRun();
      vi.restoreAllMocks();

      // 4b: preNovel 待機中と postNovel 待機中の cancelNovelTasks
      for (const stage of ["pre", "post"] as const) {
        await novelRepo.updateLastCheckedAt(
          n1.id,
          new Date(
            Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000,
          ).toISOString(),
        );
        let releaseGate!: () => void;
        const gate = new Promise<void>((r) => {
          releaseGate = r;
        });
        let entered = false;
        if (stage === "pre") {
          vi.spyOn(novelRepo, "getNovelById")
            .mockImplementationOnce((id, db) =>
              SqlNovelRepository.prototype.getNovelById.call(novelRepo, id, db),
            )
            .mockImplementationOnce(async (id, db) => {
              entered = true;
              await gate;
              return SqlNovelRepository.prototype.getNovelById.call(
                novelRepo,
                id,
                db,
              );
            });
        } else {
          vi.spyOn(novelRepo, "getNovelById")
            .mockImplementationOnce((id, db) =>
              SqlNovelRepository.prototype.getNovelById.call(novelRepo, id, db),
            )
            .mockImplementationOnce((id, db) =>
              SqlNovelRepository.prototype.getNovelById.call(novelRepo, id, db),
            )
            .mockImplementationOnce(async (id, db) => {
              entered = true;
              await gate;
              return SqlNovelRepository.prototype.getNovelById.call(
                novelRepo,
                id,
                db,
              );
            });
        }
        await sched4.enqueueUpdateCheck([n1.id]);
        await vi.waitFor(() => expect(entered).toBe(true));
        const cancelP = sched4.cancelNovelTasks(n1.id);
        releaseGate();
        await cancelP;
        expect(sched4.getUpdateCheckProgress().status).toBe("cancelled");
        vi.restoreAllMocks();
      }

      sched4.dispose();
    });

    it("PR #405 Round 1: cancelNovelTasks の update 残余判定・superseded 二重減算防止・preempted 解除を正しく処理すること", async () => {
      const n1 = await seedStaleKakuyomuNovel("290001", { chapterCount: 1 });
      const n2 = await seedStaleKakuyomuNovel("290002", { chapterCount: 1 });
      const nMed1 = await seedStaleKakuyomuNovel("290003", { chapterCount: 2 });
      const nMed2 = await seedStaleKakuyomuNovel("290004", { chapterCount: 2 });

      // 1a: n1 実行中・n2 待機中に cancelNovelTasks(n1) しても total=1 / status="running" で n2 が完走すること
      let releaseN1!: () => void;
      const n1Gate = new Promise<void>((r) => {
        releaseN1 = r;
      });
      let n1Entered = false;
      let releaseN2!: () => void;
      const n2Gate = new Promise<void>((r) => {
        releaseN2 = r;
      });
      let n2Entered = false;

      const http1: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/290001") {
            n1Entered = true;
            await n1Gate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("290001", 2),
            };
          }
          if (opts.url === "https://kakuyomu.jp/works/290002") {
            n2Entered = true;
            await n2Gate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("290002", 2),
            };
          }
          throw new Error(`Unexpected URL: ${opts.url}`);
        },
      };

      const sched1 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http1,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      await sched1.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(n1Entered).toBe(true));

      const cancelN1P = sched1.cancelNovelTasks(n1.id);
      releaseN1();
      await cancelN1P;
      await vi.waitFor(() => expect(n2Entered).toBe(true));

      expect(sched1.getUpdateCheckProgress()).toMatchObject({
        status: "running",
        isCheckingUpdates: true,
        current: 0,
        total: 1,
      });

      releaseN2();
      await vi.waitFor(() => {
        expect(sched1.getUpdateCheckProgress()).toMatchObject({
          status: "completed",
          isCheckingUpdates: false,
          current: 1,
          total: 1,
        });
      });
      sched1.dispose();

      // 1b: refreshNovelIndex(n1) 直後（finally 前）の cancelNovelTasks(n1) で total 二重減算されないこと
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      await novelRepo.updateLastCheckedAt(
        n2.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseSlowFetch!: () => void;
      const slowFetchGate = new Promise<void>((r) => {
        releaseSlowFetch = r;
      });
      let slowFetchEntered = false;
      const http2: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/290001") {
            if (!slowFetchEntered) {
              slowFetchEntered = true;
              await slowFetchGate;
            }
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("290001", 3),
            };
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml("290002", 3),
          };
        },
      };
      const sched2 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http2,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      await sched2.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(slowFetchEntered).toBe(true));

      const refreshN1P = sched2.refreshNovelIndex(n1.id);
      const cancelN1AfterRefreshP = sched2.cancelNovelTasks(n1.id);
      releaseSlowFetch();
      expect(await refreshN1P).toBeNull();
      await cancelN1AfterRefreshP;

      await vi.waitFor(() => {
        expect(sched2.getUpdateCheckProgress()).toMatchObject({
          status: "completed",
          current: 1,
          total: 1,
          isCheckingUpdates: false,
        });
      });
      sched2.dispose();

      // 1c: refreshNovelIndex(n1) 直後に残る n2 を cancelNovelTasks(n2) した際 total=0・status="cancelled" になること
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      await novelRepo.updateLastCheckedAt(
        n2.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseHold1c!: () => void;
      const holdGate1c = new Promise<void>((r) => {
        releaseHold1c = r;
      });
      let entered1c = false;
      const http3: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/290001") {
            if (!entered1c) {
              entered1c = true;
              await holdGate1c;
            }
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("290001", 4),
            };
          }
          throw new Error("n2 should be cancelled");
        },
      };
      const sched3 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http3,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      await sched3.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(entered1c).toBe(true));

      const refresh1c = sched3.refreshNovelIndex(n1.id);
      const cancelN2P = sched3.cancelNovelTasks(n2.id);
      await cancelN2P;

      expect(sched3.getUpdateCheckProgress()).toMatchObject({
        status: "cancelled",
        current: 0,
        total: 0,
        isCheckingUpdates: false,
      });

      releaseHold1c();
      const refreshed1c = await refresh1c;
      expect(refreshed1c?.chapters).toHaveLength(4);
      expect(sched3.getUpdateCheckProgress()).toMatchObject({
        status: "cancelled",
        current: 0,
        total: 0,
        isCheckingUpdates: false,
      });
      sched3.dispose();

      // 1d: refreshNovelIndex(n1) 直後に残る n2 も refreshNovelIndex(n2) した場合も completed に遷移すること
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      await novelRepo.updateLastCheckedAt(
        n2.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseHold1d!: () => void;
      const holdGate1d = new Promise<void>((r) => {
        releaseHold1d = r;
      });
      let entered1d = false;
      const http3b: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/290001") {
            if (!entered1d) {
              entered1d = true;
              await holdGate1d;
            }
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("290001", 4),
            };
          }
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml("290002", 4),
          };
        },
      };
      const sched3b = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http3b,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });
      await sched3b.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(entered1d).toBe(true));

      const r1d = sched3b.refreshNovelIndex(n1.id);
      const r2d = sched3b.refreshNovelIndex(n2.id);
      expect(sched3b.getUpdateCheckProgress()).toMatchObject({
        status: "completed",
        current: 0,
        total: 0,
        isCheckingUpdates: false,
      });
      releaseHold1d();
      expect((await r1d)?.chapters).toHaveLength(4);
      expect((await r2d)?.chapters).toHaveLength(4);
      sched3b.dispose();

      // 1e: update HTTP 実行中に別作品の待機 medium を cancelNovelTasks で削除すると他高/中優先が無ければ running へ復帰すること
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseUpdHttp!: () => void;
      const updHttpGate = new Promise<void>((r) => {
        releaseUpdHttp = r;
      });
      let updHttpEntered = false;
      const http4: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url === "https://kakuyomu.jp/works/290001") {
            updHttpEntered = true;
            await updHttpGate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml("290001", 5),
            };
          }
          throw new Error(`Cancelled medium should not fetch: ${opts.url}`);
        },
      };
      const sched4 = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http4,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      await sched4.enqueueUpdateCheck([n1.id]);
      await vi.waitFor(() => expect(updHttpEntered).toBe(true));

      const med1P = sched4.enqueuePrefetch({
        novelId: nMed1.id,
        chapterIndexes: [1],
        priority: "medium",
      });
      const med2P = sched4.enqueuePrefetch({
        novelId: nMed2.id,
        chapterIndexes: [1],
        priority: "medium",
      });
      expect(sched4.getUpdateCheckProgress().status).toBe("preempted");

      // 1件目の待機 medium 削除時は他方が残るため preempted を維持
      await sched4.cancelNovelTasks(nMed1.id);
      await med1P;
      expect(sched4.getUpdateCheckProgress().status).toBe("preempted");

      // 最後の待機 medium を削除すると running へ復帰
      await sched4.cancelNovelTasks(nMed2.id);
      await med2P;
      expect(sched4.getUpdateCheckProgress()).toMatchObject({
        status: "running",
        pausedReason: "none",
        isCheckingUpdates: true,
      });

      releaseUpdHttp();
      await vi.waitFor(() => {
        expect(sched4.getUpdateCheckProgress().status).toBe("completed");
      });
      sched4.dispose();
    });

    it("PR #405 Round 1: enqueueUpdateCheck / runUpdateStep のリスナー再入耐性と preempted 中 refreshNovelIndex 通知漏れを防止すること", async () => {
      const n1 = await seedStaleKakuyomuNovel("295001", { chapterCount: 1 });
      const n2 = await seedStaleKakuyomuNovel("295002", { chapterCount: 1 });
      const lowNovel = await seedStaleKakuyomuNovel("295003", {
        chapterCount: 2,
      });
      const medNovel = await seedStaleKakuyomuNovel("295004", {
        chapterCount: 2,
      });

      // 2a: enqueueUpdateCheck 内 syncActiveBatchesStatus(true) リスナーからの cancelAllTasks / dispose / cancelNovelTasks(n1)
      for (const action of [
        "cancelAllTasks",
        "dispose",
        "cancelAddedNovel",
      ] as const) {
        await novelRepo.updateLastCheckedAt(
          n1.id,
          new Date(
            Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000,
          ).toISOString(),
        );
        let releaseLowHttp!: () => void;
        const lowHttpGate = new Promise<void>((r) => {
          releaseLowHttp = r;
        });
        let lowHttpEntered = false;
        const httpBatch: HttpClientBridge = {
          getHtml: async (opts) => {
            if (opts.url.includes("295003")) {
              lowHttpEntered = true;
              await lowHttpGate;
              return {
                status: 200,
                url: opts.url,
                headers: {},
                html: episodeHtml(1),
              };
            }
            throw new Error(
              `Update should not fetch after ${action}: ${opts.url}`,
            );
          },
        };
        const sched = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient: httpBatch,
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 0,
        });
        await sched.enqueueBatchCache(lowNovel.id, [1]);
        await vi.waitFor(() => expect(lowHttpEntered).toBe(true));

        let listenerFired = false;
        let pendingAction: Promise<void> | null = null;
        const unsubBatch = sched.subscribeProgress(lowNovel.id, (p) => {
          if (p.status === "preempted" && !listenerFired) {
            listenerFired = true;
            if (action === "cancelAllTasks") {
              pendingAction = sched.cancelAllTasks();
            } else if (action === "dispose") {
              sched.dispose();
            } else {
              pendingAction = sched.cancelNovelTasks(n1.id);
            }
          }
        });

        await sched.enqueueUpdateCheck([n1.id]);
        releaseLowHttp();
        if (pendingAction) {
          await pendingAction;
        }
        unsubBatch();

        expect(listenerFired).toBe(true);
        expect(sched.getUpdateCheckProgress()).toMatchObject({
          status: "cancelled",
          isCheckingUpdates: false,
        });
        await sched.cancelAllTasks();
        sched.dispose();
      }

      // 2b: runUpdateStep 内 subscribeNovelUpdated リスナーからの cancelAllTasks / dispose / cancelNovelTasks(n1)
      for (const action of [
        "cancelAllTasks",
        "cancelNovelTasks_twoNovels",
        "dispose",
      ] as const) {
        await novelRepo.updateLastCheckedAt(
          n1.id,
          new Date(
            Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000,
          ).toISOString(),
        );
        await novelRepo.updateLastCheckedAt(
          n2.id,
          new Date(
            Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000,
          ).toISOString(),
        );
        let releaseN2!: () => void;
        const n2Gate = new Promise<void>((r) => {
          releaseN2 = r;
        });
        let n2Started = false;
        const httpReentry: HttpClientBridge = {
          getHtml: async (opts) => {
            if (opts.url === "https://kakuyomu.jp/works/295002") {
              n2Started = true;
              await n2Gate;
            }
            const id = opts.url.split("/").pop()!;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml(id, 3),
            };
          },
        };
        const sched = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient: httpReentry,
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 0,
        });

        let listenerCalled = false;
        let pendingCancel: Promise<void> | null = null;
        const statuses: UpdateCheckProgress[] = [];
        sched.subscribeUpdateCheckProgress((p) => statuses.push(p));
        const unsubUpdated = sched.subscribeNovelUpdated((ev) => {
          if (ev.source === "background_update" && ev.novelId === n1.id) {
            listenerCalled = true;
            if (action === "cancelAllTasks") {
              pendingCancel = sched.cancelAllTasks();
            } else if (action === "dispose") {
              sched.dispose();
            } else {
              pendingCancel = sched.cancelNovelTasks(n1.id);
            }
          }
        });

        if (action === "cancelNovelTasks_twoNovels") {
          await sched.enqueueUpdateCheck([n1.id, n2.id]);
          await vi.waitFor(() => expect(pendingCancel).not.toBeNull());
          await pendingCancel;
          // n1 cancelled 後も current=0, total=1, status="running" を維持し n2 完了前に completed にならないこと
          expect(statuses.some((s) => s.status === "completed")).toBe(false);
          await vi.waitFor(() => expect(n2Started).toBe(true));
          expect(sched.getUpdateCheckProgress()).toMatchObject({
            status: "running",
            current: 0,
            total: 1,
          });
          releaseN2();
          await vi.waitFor(() => {
            expect(sched.getUpdateCheckProgress()).toMatchObject({
              status: "completed",
              current: 1,
              total: 1,
            });
          });
        } else {
          await sched.enqueueUpdateCheck([n1.id]);
          await vi.waitFor(() => expect(listenerCalled).toBe(true));
          if (pendingCancel) {
            await pendingCancel;
          } else {
            // dispose() 後も非同期マイクロタスクの完了まで待機して上書きされないことを検証
            await Promise.resolve();
            await Promise.resolve();
          }
          expect(sched.getUpdateCheckProgress()).toMatchObject({
            status: "cancelled",
            current: 0,
            isCheckingUpdates: false,
          });
          expect(statuses.some((s) => s.status === "completed")).toBe(false);
        }

        unsubUpdated();
        sched.dispose();
      }

      // 2c: runUpdateStep 内 subscribeNovelUpdated リスナーからの refreshNovelIndex(n1)（単独キュー & 2件キュー）
      for (const mode of ["single", "two"] as const) {
        await novelRepo.updateLastCheckedAt(
          n1.id,
          new Date(
            Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000,
          ).toISOString(),
        );
        await novelRepo.updateLastCheckedAt(
          n2.id,
          new Date(
            Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000,
          ).toISOString(),
        );
        let releaseN2Mode!: () => void;
        const n2ModeGate = new Promise<void>((r) => {
          releaseN2Mode = r;
        });
        let n2ModeEntered = false;
        const httpRefreshMode: HttpClientBridge = {
          getHtml: async (opts) => {
            if (
              mode === "two" &&
              opts.url === "https://kakuyomu.jp/works/295002"
            ) {
              n2ModeEntered = true;
              await n2ModeGate;
            }
            const id = opts.url.split("/").pop()!;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: buildKakuyomuIndexHtml(id, 4),
            };
          },
        };
        const sched = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient: httpRefreshMode,
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 0,
        });

        const progressLog: UpdateCheckProgress[] = [];
        sched.subscribeUpdateCheckProgress((p) => progressLog.push(p));
        let refreshP: Promise<unknown> | null = null;
        sched.subscribeNovelUpdated((ev) => {
          if (
            ev.source === "background_update" &&
            ev.novelId === n1.id &&
            refreshP === null
          ) {
            refreshP = sched.refreshNovelIndex(n1.id);
          }
        });

        await sched.enqueueUpdateCheck(
          mode === "single" ? [n1.id] : [n1.id, n2.id],
        );
        await vi.waitFor(() => expect(refreshP).not.toBeNull());
        await refreshP;

        if (mode === "single") {
          const completedEvents = progressLog.filter(
            (p) => p.status === "completed",
          );
          expect(completedEvents).toHaveLength(1);
          expect(completedEvents[0]).toMatchObject({
            current: 0,
            total: 0,
            status: "completed",
            isCheckingUpdates: false,
          });
        } else {
          await vi.waitFor(() => expect(n2ModeEntered).toBe(true));
          expect(progressLog.some((p) => p.status === "completed")).toBe(false);
          expect(sched.getUpdateCheckProgress()).toMatchObject({
            status: "running",
            current: 0,
            total: 1,
          });
          releaseN2Mode();
          await vi.waitFor(() => {
            expect(sched.getUpdateCheckProgress()).toMatchObject({
              status: "completed",
              current: 1,
              total: 1,
            });
          });
        }

        sched.dispose();
      }

      // 2d: preempted 状態の更新キュー（2件）に対して refreshNovelIndex(n1) すると total 減少が通知されること
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      await novelRepo.updateLastCheckedAt(
        n2.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseMedGate!: () => void;
      const medGate = new Promise<void>((r) => {
        releaseMedGate = r;
      });
      let medEntered = false;
      const httpPreempted: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("295004")) {
            medEntered = true;
            await medGate;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(1),
            };
          }
          const id = opts.url.split("/").pop()!;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml(id, 5),
          };
        },
      };
      const schedPre = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: httpPreempted,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const medHoldP = schedPre.enqueuePrefetch({
        novelId: medNovel.id,
        chapterIndexes: [1],
        priority: "medium",
      });
      await vi.waitFor(() => expect(medEntered).toBe(true));

      await schedPre.enqueueUpdateCheck([n1.id, n2.id]);
      expect(schedPre.getUpdateCheckProgress()).toMatchObject({
        status: "preempted",
        total: 2,
        current: 0,
      });

      const preemptedSnapshots: UpdateCheckProgress[] = [];
      const unsubPre = schedPre.subscribeUpdateCheckProgress((p) => {
        preemptedSnapshots.push(p);
      });
      const rPre = schedPre.refreshNovelIndex(n1.id);
      unsubPre();

      expect(preemptedSnapshots).toEqual([
        {
          status: "preempted",
          pausedReason: "preempted",
          current: 0,
          total: 1,
          isCheckingUpdates: true,
        },
      ]);

      releaseMedGate();
      await medHoldP;
      await rPre;
      await vi.waitFor(() => {
        expect(schedPre.getUpdateCheckProgress()).toMatchObject({
          status: "completed",
          current: 1,
          total: 1,
          isCheckingUpdates: false,
        });
      });
      schedPre.dispose();
    });

    it("R1-01: getNovelById / upsertNovelWithToc が reject しても次作品へ継続し、kickWorker の未捕捉例外でワーカーループが停止しないこと", async () => {
      const n1 = await seedStaleKakuyomuNovel("296001", { chapterCount: 1 });
      const n2 = await seedStaleKakuyomuNovel("296002", { chapterCount: 1 });
      const nLow = await seedStaleKakuyomuNovel("296003", { chapterCount: 2 });

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("/episodes/")) {
            const ep = opts.url.endsWith("01") ? 1 : 2;
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(ep),
            };
          }
          const id = opts.url.split("/").pop()!;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml(id, 3),
          };
        },
      };

      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const sched = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const updatedEvents: NovelUpdatedEvent[] = [];
      sched.subscribeNovelUpdated((ev) => updatedEvents.push(ev));

      // 1. preNovel 取得 (getNovelById) が 1 作品目で reject しても 2 作品目へ継続し completed に収束すること
      const origGetNovel = novelRepo.getNovelById.bind(novelRepo);
      vi.spyOn(novelRepo, "getNovelById")
        .mockImplementationOnce((id, db) => origGetNovel(id, db)) // enqueueUpdateCheck: n1
        .mockImplementationOnce((id, db) => origGetNovel(id, db)) // enqueueUpdateCheck: n2
        .mockImplementationOnce(async () => {
          throw new Error("DB getNovelById failed");
        });

      await sched.enqueueUpdateCheck([n1.id, n2.id], { force: true });
      await vi.waitFor(() => {
        expect(sched.getUpdateCheckProgress()).toEqual({
          isCheckingUpdates: false,
          status: "completed",
          current: 2,
          total: 2,
          pausedReason: "none",
        });
      });
      expect(updatedEvents.map((e) => e.novelId)).toEqual([n2.id]);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `[CacheScheduler] Update check failed for ${n1.id}:`,
        ),
        expect.any(Error),
      );

      // 2. postNovel 取得 (getNovelById) および upsertNovelWithToc が reject しても次作品へ継続すること
      updatedEvents.length = 0;
      consoleErrorSpy.mockClear();
      vi.restoreAllMocks();
      const consoleErrorSpy2 = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      vi.spyOn(novelRepo, "getNovelById")
        .mockImplementationOnce((id, db) => origGetNovel(id, db)) // enqueueUpdateCheck: n1
        .mockImplementationOnce((id, db) => origGetNovel(id, db)) // enqueueUpdateCheck: n2
        .mockImplementationOnce((id, db) => origGetNovel(id, db)) // runUpdateStep preNovel: n1
        .mockImplementationOnce(async () => {
          throw new Error("DB postNovel failed");
        });
      await sched.enqueueUpdateCheck([n1.id, n2.id], { force: true });
      await vi.waitFor(() => {
        expect(sched.getUpdateCheckProgress()).toEqual({
          isCheckingUpdates: false,
          status: "completed",
          current: 2,
          total: 2,
          pausedReason: "none",
        });
      });
      expect(updatedEvents.map((e) => e.novelId)).toEqual([n2.id]);
      expect(consoleErrorSpy2).toHaveBeenCalledWith(
        expect.stringContaining(
          `[CacheScheduler] Update check failed for ${n1.id}:`,
        ),
        expect.any(Error),
      );

      updatedEvents.length = 0;
      consoleErrorSpy2.mockClear();
      vi.spyOn(novelRepo, "upsertNovelWithToc").mockRejectedValueOnce(
        new Error("DB upsertNovelWithToc failed"),
      );
      await sched.enqueueUpdateCheck([n1.id, n2.id], { force: true });
      await vi.waitFor(() => {
        expect(sched.getUpdateCheckProgress()).toEqual({
          isCheckingUpdates: false,
          status: "completed",
          current: 2,
          total: 2,
          pausedReason: "none",
        });
      });
      expect(updatedEvents.map((e) => e.novelId)).toEqual([n2.id]);
      expect(consoleErrorSpy2).toHaveBeenCalledWith(
        expect.stringContaining(
          `[CacheScheduler] Update check failed for ${n1.id}:`,
        ),
        expect.any(Error),
      );

      // 3. kickWorker 内の step で未捕捉例外が発生してもワーカーループが停止せず次ステップを継続すること
      consoleErrorSpy2.mockClear();
      vi.spyOn(chapterRepo, "getChapter").mockRejectedValueOnce(
        new Error("Unexpected low step DB error"),
      );
      await sched.enqueueBatchCache(nLow.id, [1, 2]);
      await vi.waitFor(() => {
        expect(sched.getNovelProgress(nLow.id)).toMatchObject({
          status: "completed",
          isBatchCaching: false,
          current: 2,
          total: 2,
        });
      });
      expect(consoleErrorSpy2).toHaveBeenCalledWith(
        expect.stringContaining(
          "[CacheScheduler] Worker step failed unexpectedly:",
        ),
        expect.any(Error),
      );

      sched.dispose();
    });

    it("R1-02: upsertNovelWithToc 待機中に high が割り込んでも NovelUpdatedEvent が 1 回発火し、再投入されず current が加算されること", async () => {
      const n1 = await seedStaleKakuyomuNovel("297001", { chapterCount: 1 });
      const n2 = await seedStaleKakuyomuNovel("297002", { chapterCount: 1 });
      const nHigh = await seedStaleKakuyomuNovel("297003", { chapterCount: 1 });

      const fetchedWorkUrls: string[] = [];
      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          if (opts.url.includes("/episodes/")) {
            return {
              status: 200,
              url: opts.url,
              headers: {},
              html: episodeHtml(1),
            };
          }
          fetchedWorkUrls.push(opts.url);
          const id = opts.url.split("/").pop()!;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml(id, 3),
          };
        },
      };

      const sched = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const updatedEvents: NovelUpdatedEvent[] = [];
      sched.subscribeNovelUpdated((ev) => updatedEvents.push(ev));

      // Case 1: 単一作品キューで upsertNovelWithToc 待機中に high 割り込み
      let releaseUpsert1!: () => void;
      const upsertGate1 = new Promise<void>((r) => {
        releaseUpsert1 = r;
      });
      let upsertEntered1 = false;
      const origUpsert = novelRepo.upsertNovelWithToc.bind(novelRepo);
      vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementationOnce(
        async (idx, fetchedAt, opts) => {
          upsertEntered1 = true;
          await upsertGate1;
          return origUpsert(idx, fetchedAt, opts);
        },
      );

      await sched.enqueueUpdateCheck([n1.id]);
      await vi.waitFor(() => expect(upsertEntered1).toBe(true));

      const highPromise1 = sched.enqueuePrefetch({
        novelId: nHigh.id,
        chapterIndexes: [1],
        priority: "high",
      });

      releaseUpsert1();
      await highPromise1;
      await vi.waitFor(() => {
        expect(sched.getUpdateCheckProgress()).toEqual({
          isCheckingUpdates: false,
          status: "completed",
          current: 1,
          total: 1,
          pausedReason: "none",
        });
      });

      expect(updatedEvents).toEqual([
        {
          novelId: n1.id,
          totalChapters: 3,
          hasNewUpdate: true,
          source: "background_update",
        },
      ]);
      expect(
        fetchedWorkUrls.filter((u) => u === "https://kakuyomu.jp/works/297001"),
      ).toHaveLength(1);

      // Case 2: 2作品キュー [n1, n2] で n1 の upsertNovelWithToc 待機中に high 割り込み -> n1 は再投入されず n2 が完走すること
      updatedEvents.length = 0;
      fetchedWorkUrls.length = 0;
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseUpsert2!: () => void;
      const upsertGate2 = new Promise<void>((r) => {
        releaseUpsert2 = r;
      });
      let upsertEntered2 = false;
      vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementationOnce(
        async (idx, fetchedAt, opts) => {
          upsertEntered2 = true;
          await upsertGate2;
          return origUpsert(idx, fetchedAt, opts);
        },
      );

      await sched.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(upsertEntered2).toBe(true));

      const highPromise2 = sched.enqueuePrefetch({
        novelId: nHigh.id,
        chapterIndexes: [1],
        priority: "high",
      });

      releaseUpsert2();
      await highPromise2;
      await vi.waitFor(() => {
        expect(sched.getUpdateCheckProgress()).toEqual({
          isCheckingUpdates: false,
          status: "completed",
          current: 2,
          total: 2,
          pausedReason: "none",
        });
      });

      expect(updatedEvents.map((e) => e.novelId)).toEqual([n1.id, n2.id]);
      expect(
        fetchedWorkUrls.filter((u) => u === "https://kakuyomu.jp/works/297001"),
      ).toHaveLength(1);
      expect(
        fetchedWorkUrls.filter((u) => u === "https://kakuyomu.jp/works/297002"),
      ).toHaveLength(1);

      sched.dispose();
    });

    it("upsertNovelWithToc 待機中に同一作品の refreshNovelIndex が割り込んだ場合は background_update 通知・Tombstone total 二重減算を行わず打ち切ること", async () => {
      const n1 = await seedStaleKakuyomuNovel("298001");
      const n2 = await seedStaleKakuyomuNovel("298002");

      const httpClient: HttpClientBridge = {
        getHtml: async (opts) => {
          const id = opts.url.split("/").pop()!;
          return {
            status: 200,
            url: opts.url,
            headers: {},
            html: buildKakuyomuIndexHtml(id, 3),
          };
        },
      };

      const sched = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const updatedEvents: NovelUpdatedEvent[] = [];
      sched.subscribeNovelUpdated((ev) => updatedEvents.push(ev));

      // Case A: upsertNovelWithToc 待機中に refreshNovelIndex(n1) が割り込み、null（Tombstone相当）で解決しても total 二重減算されないこと
      let releaseUpsertA!: () => void;
      const upsertGateA = new Promise<void>((r) => {
        releaseUpsertA = r;
      });
      let upsertEnteredA = false;
      vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementationOnce(
        async () => {
          upsertEnteredA = true;
          await upsertGateA;
          return null;
        },
      );

      await sched.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(upsertEnteredA).toBe(true));

      const refreshA = sched.refreshNovelIndex(n1.id);
      expect(sched.getUpdateCheckProgress().total).toBe(1);

      releaseUpsertA();
      await refreshA;
      await vi.waitFor(() => {
        expect(sched.getUpdateCheckProgress()).toEqual({
          isCheckingUpdates: false,
          status: "completed",
          current: 1,
          total: 1,
          pausedReason: "none",
        });
      });

      expect(updatedEvents.filter((e) => e.novelId === n1.id)).toEqual([
        {
          novelId: n1.id,
          totalChapters: 3,
          hasNewUpdate: true,
          source: "manual_refresh",
        },
      ]);

      // Case B: upsertNovelWithToc 待機中に refreshNovelIndex(n1) が割り込み、非nullで解決しても background_update が重複発火しないこと
      updatedEvents.length = 0;
      await novelRepo.updateLastCheckedAt(
        n1.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      await novelRepo.updateLastCheckedAt(
        n2.id,
        new Date(Date.now() - UPDATE_CHECK_THRESHOLD_MS - 60_000).toISOString(),
      );
      let releaseUpsertB!: () => void;
      const upsertGateB = new Promise<void>((r) => {
        releaseUpsertB = r;
      });
      let upsertEnteredB = false;
      const origUpsert = novelRepo.upsertNovelWithToc.bind(novelRepo);
      vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementationOnce(
        async (idx, fetchedAt, opts) => {
          upsertEnteredB = true;
          await upsertGateB;
          return origUpsert(idx, fetchedAt, opts);
        },
      );

      await sched.enqueueUpdateCheck([n1.id, n2.id]);
      await vi.waitFor(() => expect(upsertEnteredB).toBe(true));

      const refreshB = sched.refreshNovelIndex(n1.id);
      releaseUpsertB();
      await refreshB;
      await vi.waitFor(() => {
        expect(sched.getUpdateCheckProgress()).toEqual({
          isCheckingUpdates: false,
          status: "completed",
          current: 1,
          total: 1,
          pausedReason: "none",
        });
      });

      expect(updatedEvents.filter((e) => e.novelId === n1.id)).toEqual([
        {
          novelId: n1.id,
          totalChapters: 3,
          hasNewUpdate: true,
          source: "manual_refresh",
        },
      ]);

      sched.dispose();
    });
  });

  describe("runRateLimitedTask (Issue #418)", () => {
    const buildIndexHtml = (workId: string, chapterCount: number): string => {
      const episodes = Array.from({ length: chapterCount }, (_, idx) => {
        const epId = `${workId}0${idx + 1}`;
        return `<div class="widget-toc-episode"><a href="/works/${workId}/episodes/${epId}"><span>第${idx + 1}話</span></a><time datetime="2026-01-01T00:00:00Z">2026年1月1日</time></div>`;
      }).join("\n");
      return `<!doctype html><html><body>
        <h1 id="workTitle"><a href="/works/${workId}">テスト作品-${workId}</a></h1>
        <h2 id="workAuthor-activityName"><a href="/users/test">テスト著者</a></h2>
        <div id="introduction">あらすじ</div>
        <div class="widget-toc-main">${episodes}</div>
      </body></html>`;
    };

    it("UpdateCheckProgress を変更せず独立キューで実行し、updateQueue と到着順 FIFO で直列化されること", async () => {
      const workId1 = "16817330658027219001";
      const workId2 = "16817330658027219002";
      const n1 = await seedNovel(novelRepo, chapterRepo, {
        workId: workId1,
        chapterCount: 2,
      });
      const n2 = await seedNovel(novelRepo, chapterRepo, {
        workId: workId2,
        chapterCount: 2,
      });
      const order: string[] = [];
      const http = new MockHttpClient();
      http.setResponse(`https://kakuyomu.jp/works/${workId1}`, async () => {
        order.push("update:n1");
        return {
          status: 200,
          url: `https://kakuyomu.jp/works/${workId1}`,
          headers: {},
          html: buildIndexHtml(workId1, 2),
        };
      });
      http.setResponse(`https://kakuyomu.jp/works/${workId2}`, async () => {
        order.push("update:n2");
        return {
          status: 200,
          url: `https://kakuyomu.jp/works/${workId2}`,
          headers: {},
          html: buildIndexHtml(workId2, 2),
        };
      });
      const sched = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const progressEvents: unknown[] = [];
      sched.subscribeUpdateCheckProgress((p) => progressEvents.push(p));

      // 1) 単発実行で UpdateCheckProgress を一切変更しない
      const single = await sched.runRateLimitedTask(async (signal) => {
        expect(signal.aborted).toBe(false);
        return "ok";
      });
      expect(single).toBe("ok");
      expect(sched.getUpdateCheckProgress()).toEqual({
        isCheckingUpdates: false,
        status: "idle",
        current: 0,
        total: 0,
        pausedReason: "none",
      });
      expect(progressEvents).toHaveLength(0);

      // 2) updateQueue と到着順 FIFO で調停（先行 rateLimited → update:n1 → 後続 rateLimited → update:n2）
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const p1 = sched.runRateLimitedTask(async () => {
        order.push("rl:1");
        await firstGate;
        return 1;
      });
      await sched.enqueueUpdateCheck([n1.id], { force: true });
      const p2 = sched.runRateLimitedTask(async () => {
        order.push("rl:2");
        return 2;
      });
      await sched.enqueueUpdateCheck([n2.id], { force: true });

      releaseFirst();
      expect(await p1).toBe(1);
      expect(await p2).toBe(2);
      await vi.waitFor(() => {
        expect(order).toEqual(["rl:1", "update:n1", "rl:2", "update:n2"]);
      });

      sched.dispose();
    });

    it("共有 lastNetworkRequestCompletedAt により直近完了から prefetchIntervalMs 待機し、非 Abort 失敗のみタイムスタンプ更新＆reject 伝播すること", async () => {
      vi.useFakeTimers();
      try {
        const baseNow = Date.now();
        vi.setSystemTime(baseNow);
        const sched = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient: new MockHttpClient(),
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 1500,
        });

        const timestamps: number[] = [];
        const r1 = await sched.runRateLimitedTask(async () => {
          timestamps.push(Date.now());
          return "first";
        });
        expect(r1).toBe("first");

        // 2 回目はエラーを投げるが 1500ms スリープ後に実行され、呼び出し元へ reject 伝播する
        const p2 = sched
          .runRateLimitedTask(async () => {
            timestamps.push(Date.now());
            throw new Error("boom");
          })
          .catch((e: Error) => e);

        await vi.advanceTimersByTimeAsync(1499);
        expect(timestamps).toEqual([baseNow]);
        await vi.advanceTimersByTimeAsync(1);
        const caught = await p2;
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe("boom");
        expect(timestamps).toEqual([baseNow, baseNow + 1500]);

        // 3 回目は失敗完了時刻からさらに 1500ms 待機すること
        const p3 = sched.runRateLimitedTask(async () => {
          timestamps.push(Date.now());
          return "third";
        });
        await vi.advanceTimersByTimeAsync(1499);
        expect(timestamps).toEqual([baseNow, baseNow + 1500]);
        await vi.advanceTimersByTimeAsync(1);
        expect(await p3).toBe("third");
        expect(timestamps).toEqual([baseNow, baseNow + 1500, baseNow + 3000]);

        sched.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("high 割り込み時は AbortSignal(reason: 'preempted') で中断し先頭再投入して自動再試行すること（呼び出し元 Promise は pending 維持・null 非返却・タイムスタンプ非更新）", async () => {
      vi.useFakeTimers();
      try {
        const baseNow = Date.now();
        vi.setSystemTime(baseNow);

        // 第1話はフレッシュキャッシュ済み（high 実行時に HTTP 発生せず lastNetworkRequestCompletedAt 非更新）、
        // 第2話は未キャッシュ（high 実行時に HTTP 発生し high 完了時刻で lastNetworkRequestCompletedAt 更新）
        const novel = await seedNovel(novelRepo, chapterRepo, {
          workId: "rl-high-preempt",
          chapterCount: 2,
          cachedIndexes: [1],
          downloadedAtByIndex: () => new Date(baseNow).toISOString(),
        });

        // 検証 1: high が HTTP 通信を行わない（フレッシュキャッシュ済み）場合、
        // Task A の中断（attemptSignal.aborted === true）で lastNetworkRequestCompletedAt が更新されず、
        // prefetchIntervalMs: 1500 設定下でも不要な 1500ms 待機なしで Task B より先に先頭再投入・再試行されること
        const http1 = new MockHttpClient();
        const sched1 = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient: http1,
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 1500,
        });

        const events1: string[] = [];
        const timestamps1: Record<string, number> = {};
        const reasons1: unknown[] = [];
        let attemptA = 0;
        let notifyAStarted!: () => void;
        const onAStarted = new Promise<void>((r) => {
          notifyAStarted = r;
        });
        let resolvedA = false;

        const taskAPromise = sched1
          .runRateLimitedTask(
            async (signal) => {
              attemptA += 1;
              const currentAttempt = attemptA;
              events1.push(`A:start:${currentAttempt}`);
              timestamps1[`A:start:${currentAttempt}`] = Date.now();
              if (currentAttempt === 1) {
                return await new Promise<string>((_resolve, reject) => {
                  signal.addEventListener(
                    "abort",
                    () => {
                      reasons1.push(signal.reason);
                      events1.push("A:abort:1");
                      reject(signal.reason);
                    },
                    { once: true },
                  );
                  notifyAStarted();
                });
              }
              events1.push("A:done:2");
              return "retried-ok";
            },
            { novelId: novel.id },
          )
          .then((v) => {
            resolvedA = true;
            return v;
          });

        await onAStarted;
        // 500ms 経過時点で high 割り込み（この時点で lastNetworkRequestCompletedAt === null）
        await vi.advanceTimersByTimeAsync(500);

        const highFreshPromise = sched1.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [1],
          priority: "high",
        });

        // 中断直後は呼び出し元 Promise が pending のままで、直後に後続 Task B を投入する
        expect(resolvedA).toBe(false);
        const taskBPromise = sched1.runRateLimitedTask(
          async () => {
            events1.push("B:start");
            timestamps1["B:start"] = Date.now();
            events1.push("B:done");
            return "b-ok";
          },
          { novelId: novel.id },
        );

        // high（キャッシュヒット）完了後、lastNetworkRequestCompletedAt は未更新のままなので
        // 1500ms 待機なしで Task A が即座（baseNow + 500）に先頭再投入・再試行されること
        await highFreshPromise;
        await vi.advanceTimersByTimeAsync(0);
        expect(resolvedA).toBe(true);
        const finalA = await taskAPromise;
        expect(finalA).toBe("retried-ok");
        expect(attemptA).toBe(2);
        expect(reasons1).toEqual(["preempted"]);
        expect(timestamps1["A:start:1"]).toBe(baseNow);
        expect(timestamps1["A:start:2"]).toBe(baseNow + 500);
        // Task A 再試行完了時点では Task B は 1500ms 待機中のため未開始であること
        expect(events1).toEqual([
          "A:start:1",
          "A:abort:1",
          "A:start:2",
          "A:done:2",
        ]);

        // Task A の正常完了時刻（baseNow + 500）を基準に 1499ms では Task B 未開始、+1ms（1500ms）で開始すること
        await vi.advanceTimersByTimeAsync(1499);
        expect(events1).not.toContain("B:start");
        await vi.advanceTimersByTimeAsync(1);
        expect(await taskBPromise).toBe("b-ok");
        expect(timestamps1["B:start"]).toBe(baseNow + 2000);
        expect(events1).toEqual([
          "A:start:1",
          "A:abort:1",
          "A:start:2",
          "A:done:2",
          "B:start",
          "B:done",
        ]);

        sched1.dispose();

        // 検証 2: high が実 HTTP 通信を行う（未キャッシュ第2話）場合、
        // 中断中に投入された Task D より Task C が先頭再投入で先に再試行され、
        // 再試行タイミングは中断時刻ではなく high 完了時刻 + prefetchIntervalMs(1500ms) 基準となること
        const t0 = Date.now();
        const events2: string[] = [];
        const timestamps2: Record<string, number> = {};
        let notifyHighHttpStarted!: () => void;
        const onHighHttpStarted = new Promise<void>((r) => {
          notifyHighHttpStarted = r;
        });
        let releaseHighHttp!: () => void;
        const highHttpGate = new Promise<void>((r) => {
          releaseHighHttp = r;
        });

        const http2 = new MockHttpClient();
        http2.setResponse(
          `https://kakuyomu.jp/works/rl-high-preempt/episodes/ep-2`,
          async () => {
            events2.push("high:ep2:start");
            notifyHighHttpStarted();
            await highHttpGate;
            events2.push("high:ep2:done");
            return {
              status: 200,
              url: "https://kakuyomu.jp/works/rl-high-preempt/episodes/ep-2",
              headers: {},
              html: episodeHtml(2),
            };
          },
        );

        const sched2 = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient: http2,
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 1500,
        });

        let attemptC = 0;
        let resolvedC = false;
        let notifyCStarted!: () => void;
        const onCStarted = new Promise<void>((r) => {
          notifyCStarted = r;
        });

        const taskCPromise = sched2
          .runRateLimitedTask(
            async (signal) => {
              attemptC += 1;
              const currentAttempt = attemptC;
              events2.push(`C:start:${currentAttempt}`);
              timestamps2[`C:start:${currentAttempt}`] = Date.now();
              if (currentAttempt === 1) {
                return await new Promise<string>((_resolve, reject) => {
                  signal.addEventListener(
                    "abort",
                    () => {
                      events2.push("C:abort:1");
                      reject(signal.reason);
                    },
                    { once: true },
                  );
                  notifyCStarted();
                });
              }
              events2.push("C:done:2");
              return "c-retried-ok";
            },
            { novelId: novel.id },
          )
          .then((v) => {
            resolvedC = true;
            return v;
          });

        await onCStarted;
        // t0 時点で high 割り込みを発行し、high が HTTP 実行中になるまで待機
        const highNetPromise = sched2.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [2],
          priority: "high",
        });
        await onHighHttpStarted;
        expect(resolvedC).toBe(false);

        // high 割り込み実行中に後続 Task D を投入
        const taskDPromise = sched2.runRateLimitedTask(
          async () => {
            events2.push("D:start");
            timestamps2["D:start"] = Date.now();
            events2.push("D:done");
            return "d-ok";
          },
          { novelId: novel.id },
        );

        // high の HTTP 応答が 400ms かかって t0 + 400 で完了するシナリオ
        await vi.advanceTimersByTimeAsync(400);
        releaseHighHttp();
        await highNetPromise;

        // high 完了時刻（t0 + 400）基準で 1499ms（t0 + 1899）時点では Task C も Task D も未開始
        await vi.advanceTimersByTimeAsync(1499);
        expect(events2).toEqual([
          "C:start:1",
          "C:abort:1",
          "high:ep2:start",
          "high:ep2:done",
        ]);
        expect(resolvedC).toBe(false);

        // +1ms（t0 + 1900 = high 完了 + 1500ms）で先頭再投入された Task C が Task D より先に再試行される
        await vi.advanceTimersByTimeAsync(1);
        expect(await taskCPromise).toBe("c-retried-ok");
        expect(resolvedC).toBe(true);
        expect(timestamps2["C:start:2"]).toBe(t0 + 1900);
        expect(events2).toEqual([
          "C:start:1",
          "C:abort:1",
          "high:ep2:start",
          "high:ep2:done",
          "C:start:2",
          "C:done:2",
        ]);

        // Task C 再試行完了（t0 + 1900）から 1499ms では Task D 未開始、+1ms（t0 + 3400）で開始
        await vi.advanceTimersByTimeAsync(1499);
        expect(events2).not.toContain("D:start");
        await vi.advanceTimersByTimeAsync(1);
        expect(await taskDPromise).toBe("d-ok");
        expect(timestamps2["D:start"]).toBe(t0 + 3400);
        expect(events2).toEqual([
          "C:start:1",
          "C:abort:1",
          "high:ep2:start",
          "high:ep2:done",
          "C:start:2",
          "C:done:2",
          "D:start",
          "D:done",
        ]);

        sched2.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("medium 割り込み時はスリープ中のみ退避・先頭再配置し、fn(signal) 実行開始後は現試行完了を待つこと", async () => {
      vi.useFakeTimers();
      try {
        const novel = await seedNovel(novelRepo, chapterRepo, {
          workId: "rl-medium-preempt",
          chapterCount: 2,
        });
        const events: string[] = [];
        const http = new MockHttpClient();
        http.setResponse(
          `https://kakuyomu.jp/works/rl-medium-preempt/episodes/ep-1`,
          async () => {
            events.push("medium:ep1");
            return {
              status: 200,
              url: "https://kakuyomu.jp/works/rl-medium-preempt/episodes/ep-1",
              headers: {},
              html: episodeHtml(1),
            };
          },
        );
        http.setResponse(
          `https://kakuyomu.jp/works/rl-medium-preempt/episodes/ep-2`,
          async () => {
            events.push("medium:ep2");
            return {
              status: 200,
              url: "https://kakuyomu.jp/works/rl-medium-preempt/episodes/ep-2",
              headers: {},
              html: episodeHtml(2),
            };
          },
        );

        const sched = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient: http,
          parserRegistry: createDefaultParserRegistry(),
          prefetchIntervalMs: 1500,
        });

        // Case A: スリープ中に medium 割り込み → 退避して medium 完了後に自動再実行
        await sched.runRateLimitedTask(async () => "prime");
        const pSleep = sched.runRateLimitedTask(async () => {
          events.push("rl:after-sleep");
          return "ok-a";
        });
        await vi.advanceTimersByTimeAsync(100);
        const medA = sched.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [1],
          priority: "medium",
        });
        await vi.advanceTimersByTimeAsync(1500);
        await medA;
        await vi.advanceTimersByTimeAsync(1500);
        expect(await pSleep).toBe("ok-a");
        expect(events).toEqual(["medium:ep1", "rl:after-sleep"]);

        // Case B: fn(signal) 実行開始後に medium 割り込み → 現試行完了を待つ
        events.length = 0;
        let releaseActive!: () => void;
        const activeGate = new Promise<void>((r) => {
          releaseActive = r;
        });
        let signalAborted = false;
        const pActive = sched.runRateLimitedTask(async (signal) => {
          events.push("rl:active:start");
          signal.addEventListener("abort", () => {
            signalAborted = true;
          });
          await activeGate;
          events.push("rl:active:end");
          return "ok-b";
        });
        await vi.advanceTimersByTimeAsync(1500);
        expect(events).toEqual(["rl:active:start"]);
        const medB = sched.enqueuePrefetch({
          novelId: novel.id,
          chapterIndexes: [2],
          priority: "medium",
        });
        await vi.advanceTimersByTimeAsync(100);
        expect(signalAborted).toBe(false);
        releaseActive();
        expect(await pActive).toBe("ok-b");
        await vi.advanceTimersByTimeAsync(1500);
        await medB;
        expect(events).toEqual([
          "rl:active:start",
          "rl:active:end",
          "medium:ep2",
        ]);

        sched.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it("cancelNovelTasks / cancelAllTasks / dispose のみ null を返し、未一致・novelId 未指定タスクは保持され、実行完了を待機すること", async () => {
      const sched = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: new MockHttpClient(),
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      const order: string[] = [];
      let releaseA!: () => void;
      const gateA = new Promise<void>((r) => {
        releaseA = r;
      });
      let notifyAStarted!: () => void;
      const onAStarted = new Promise<void>((r) => {
        notifyAStarted = r;
      });

      const pA = sched.runRateLimitedTask(
        async (signal) => {
          notifyAStarted();
          await gateA;
          order.push(`A:done:aborted=${signal.aborted}`);
          return "a-val";
        },
        { novelId: "novel-a" },
      );
      const pAQueued = sched.runRateLimitedTask(async () => "a-queued", {
        novelId: "novel-a",
      });
      const pB = sched.runRateLimitedTask(async () => "b-val", {
        novelId: "novel-b",
      });
      const pAnon = sched.runRateLimitedTask(async () => "anon-val");

      await onAStarted;

      // cancelNovelTasks("novel-a") は実行中 A の完了を待機し、A 系のみ null を返す
      const cancelPromise = sched
        .cancelNovelTasks("novel-a", { clearQueue: false })
        .then(() => order.push("cancel:done"));
      expect(order).toEqual([]);
      releaseA();
      await cancelPromise;

      expect(order).toEqual(["A:done:aborted=true", "cancel:done"]);
      expect(await pA).toBeNull();
      expect(await pAQueued).toBeNull();
      expect(await pB).toBe("b-val");
      expect(await pAnon).toBe("anon-val");

      // cancelAllTasks は novelId 未指定も含め全キャンセルで null を返す
      let notifyAllStarted!: () => void;
      const onAllStarted = new Promise<void>((r) => {
        notifyAllStarted = r;
      });
      let releaseAll!: () => void;
      const gateAll = new Promise<void>((r) => {
        releaseAll = r;
      });
      const pAll1 = sched.runRateLimitedTask(async () => {
        notifyAllStarted();
        await gateAll;
        throw new Error("ignored after cancel");
      });
      const pAll2 = sched.runRateLimitedTask(async () => "queued-all");
      await onAllStarted;
      const cancelAllP = sched.cancelAllTasks({ clearQueue: false });
      releaseAll();
      await cancelAllP;
      expect(await pAll1).toBeNull();
      expect(await pAll2).toBeNull();

      // dispose 後の runRateLimitedTask は即座に null を返す
      let notifyDispStarted!: () => void;
      const onDispStarted = new Promise<void>((r) => {
        notifyDispStarted = r;
      });
      let releaseDisp!: () => void;
      const gateDisp = new Promise<void>((r) => {
        releaseDisp = r;
      });
      const pDispActive = sched.runRateLimitedTask(async () => {
        notifyDispStarted();
        await gateDisp;
        return "should-be-null";
      });
      const pDispQueued = sched.runRateLimitedTask(async () => "queued-disp");
      await onDispStarted;
      sched.dispose();
      releaseDisp();
      expect(await pDispActive).toBeNull();
      expect(await pDispQueued).toBeNull();
      expect(await sched.runRateLimitedTask(async () => "after")).toBeNull();
    });

    it("low 一括キャッシュは rateLimitedTask 実行中に待機（preempted）し完了後に再開すること", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "rl-blocks-low",
        chapterCount: 1,
      });
      const events: string[] = [];
      const http = new MockHttpClient();
      http.setResponse(
        `https://kakuyomu.jp/works/rl-blocks-low/episodes/ep-1`,
        async () => {
          events.push("low:ep1");
          return {
            status: 200,
            url: "https://kakuyomu.jp/works/rl-blocks-low/episodes/ep-1",
            headers: {},
            html: episodeHtml(1),
          };
        },
      );
      const sched = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: http,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      let releaseRl!: () => void;
      const rlGate = new Promise<void>((r) => {
        releaseRl = r;
      });
      let notifyRlStarted!: () => void;
      const onRlStarted = new Promise<void>((r) => {
        notifyRlStarted = r;
      });
      const rlP = sched.runRateLimitedTask(async () => {
        events.push("rl:start");
        notifyRlStarted();
        await rlGate;
        events.push("rl:end");
        return "done";
      });
      await onRlStarted;

      await sched.enqueueBatchCache(novel.id, [1]);
      expect(sched.getNovelProgress(novel.id)?.status).toBe("preempted");
      expect(events).toEqual(["rl:start"]);

      releaseRl();
      await rlP;
      await vi.waitFor(() => {
        expect(sched.getNovelProgress(novel.id)?.status).toBe("completed");
      });
      expect(events).toEqual(["rl:start", "rl:end", "low:ep1"]);

      sched.dispose();
    });

    it("subscribeProgress リスナーが syncActiveBatchesStatus 中に同期 dispose した場合、fn を実行せず null を返すこと", async () => {
      const novel = await seedNovel(novelRepo, chapterRepo, {
        workId: "rl-sync-dispose",
        chapterCount: 1,
      });
      const sched = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient: new MockHttpClient(),
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 5000,
      });

      await sched.enqueueBatchCache(novel.id, [1]);
      let listenerFired = false;
      sched.subscribeProgress(novel.id, (p) => {
        if (!listenerFired && p.status === "preempted") {
          listenerFired = true;
          sched.dispose();
        }
      });

      const fn = vi.fn(async () => "never");
      const res = await sched.runRateLimitedTask(fn, { novelId: novel.id });
      expect(res).toBeNull();
      expect(fn).not.toHaveBeenCalled();
    });
  });
});
