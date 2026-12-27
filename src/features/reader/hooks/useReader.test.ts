import { renderHook, act, waitFor } from "@testing-library/react";
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  ServiceContext,
  ServiceProvider,
  type ServiceContextValue,
} from "../../../app/ServiceProvider";
import {
  useReader,
  toErrorMessage,
  isChapterFresh,
  delay,
  resolveEffectivePagingMode,
  calculateProgressFromPage,
  calculatePageFromProgress,
} from "./useReader";
import { resetTestDb } from "../../../storage/adapter/inMemoryDb";
import { SqlNovelRepository } from "../../../storage/repositories/novelRepository";
import { SqlChapterRepository } from "../../../storage/repositories/chapterRepository";
import { SqlSettingsRepository } from "../../../storage/repositories/settingsRepository";
import { MockHttpClient } from "../../../bridges/http/mockHttpClient";
import type { HttpClientBridge } from "../../../bridges/http/types";
import { createDefaultParserRegistry } from "../../../parsers/parserRegistry";
import type {
  ChapterRecord,
  NovelRecord,
  SettingsRepository,
  ReaderPagingMode,
} from "../../../storage/types";
import {
  SyncEngine,
  validateSyncState,
  type ActiveReaderConflictHandler,
} from "../../cloud-sync/services/syncEngine";
import { useBackgroundAutoPull } from "../../cloud-sync/hooks/useBackgroundAutoPull";
import { MockCloudSyncBridge } from "../../../bridges/cloud-sync/mockCloudSyncBridge";
import { SqlAppSettingsRepository } from "../../../storage/repositories/appSettingsRepository";
import type { CacheScheduler, NovelUpdatedEvent } from "../../cache/types";
import { createCacheScheduler } from "../../cache/services/cacheScheduler";
import { SqlQueueRepository } from "../../../storage/repositories/queueRepository";
import {
  CACHE_TTL_MS,
  SHORT_TIMEOUT_MS,
  STANDARD_TIMEOUT_MS,
  PREFETCH_INTERVAL_MS,
  PREFETCH_COUNT,
} from "../../../shared/constants/cache";
import workIndexHtml from "../../../parsers/kakuyomu/__fixtures__/work_index.html?raw";
import episodeContentHtml from "../../../parsers/kakuyomu/__fixtures__/episode_content.html?raw";
import narouWorkIndexSerializedHtml from "../../../parsers/narou/__fixtures__/work_index_serialized.html?raw";
import narouWorkIndexPage2Html from "../../../parsers/narou/__fixtures__/work_index_page2.html?raw";

describe("useReader", () => {
  beforeEach(async () => {
    await resetTestDb();
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createWrapper =
    (services?: React.ComponentProps<typeof ServiceProvider>["services"]) =>
    ({ children }: { children: React.ReactNode }) =>
      React.createElement(ServiceProvider, { services }, children);

  const createWithoutSchedulerWrapper =
    (services: {
      novelRepository: SqlNovelRepository;
      chapterRepository: SqlChapterRepository;
      settingsRepository: SqlSettingsRepository;
      httpClient: HttpClientBridge;
      syncEngine?: SyncEngine;
    }) =>
    ({ children }: { children: React.ReactNode }) => {
      const value = {
        ...services,
        parserRegistry: createDefaultParserRegistry(),
        cacheScheduler: undefined,
        isReady: true,
        error: null,
      } as unknown as ServiceContextValue;
      return React.createElement(ServiceContext.Provider, { value }, children);
    };

  const KAKUYOMU_WORK_ID = "1177354054881162325";
  const KAKUYOMU_EPISODE_IDS = [
    "1177354054881162326",
    "1177354054881162327",
    "1177354054881162328",
    "1177354054881162329",
  ];

  const seedNovelWithChapters = async (
    novelRepo: SqlNovelRepository,
    chapterRepo: SqlChapterRepository,
    options?: {
      chapterCount?: number;
      cachedCount?: number;
      isReadCount?: number;
      bookmarkChapterIndex?: number | null;
      bookmarkScrollProgress?: number;
      cachedDownloadedAt?: string | ((chapterIndex: number) => string);
    },
  ) => {
    const chapterCount = options?.chapterCount ?? 2;
    const cachedCount = options?.cachedCount ?? 0;
    const isReadCount = options?.isReadCount ?? 0;

    const novel = await novelRepo.upsertNovelWithToc(
      {
        siteType: "kakuyomu",
        remoteWorkId: KAKUYOMU_WORK_ID,
        canonicalUrl: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}`,
        title: "境界迷宮と異界の魔術師",
        author: "小野崎えいじ",
        synopsis: "異界の魔術師の物語",
        chapters: Array.from({ length: chapterCount }, (_, i) => ({
          chapterIndex: i + 1,
          remoteChapterId: KAKUYOMU_EPISODE_IDS[i] ?? `ep-${i + 1}`,
          partTitle: i >= 2 ? "第二章" : "第一章",
          title: `第${i + 1}話`,
          url: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}/episodes/${KAKUYOMU_EPISODE_IDS[i] ?? `ep-${i + 1}`}`,
          publishedAt: "2026-01-01T00:00:00Z",
        })),
        nextTocPageUrl: null,
      },
      "2026-01-01T00:00:00Z",
    );

    for (let i = 0; i < cachedCount; i++) {
      const downloadedAt = options?.cachedDownloadedAt
        ? typeof options.cachedDownloadedAt === "function"
          ? options.cachedDownloadedAt(i + 1)
          : options.cachedDownloadedAt
        : new Date().toISOString();
      await chapterRepo.saveChapterBody(
        novel.id,
        i + 1,
        {
          remoteChapterId: KAKUYOMU_EPISODE_IDS[i] ?? `ep-${i + 1}`,
          title: `第${i + 1}話`,
          bodyHtml: `<p>第${i + 1}話のキャッシュ済み本文です。</p>`,
          byteSize: 100,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        downloadedAt,
      );
    }

    for (let i = 0; i < isReadCount; i++) {
      await chapterRepo.markChapterRead(novel.id, i + 1, true);
    }

    if (
      options?.bookmarkChapterIndex !== undefined &&
      options?.bookmarkScrollProgress !== undefined
    ) {
      await novelRepo.updateBookmark(
        novel.id,
        options.bookmarkChapterIndex ?? 1,
        options.bookmarkScrollProgress,
      );
    }

    return (await novelRepo.getNovelById(novel.id))!;
  };

  const createMockHttpClient = () => {
    const client = new MockHttpClient();
    client.setResponse(/kakuyomu\.jp\/works\/.*\/episodes\/.*/, {
      status: 200,
      headers: {},
      html: episodeContentHtml,
    });
    client.setResponse(/kakuyomu\.jp\/works\/.*/, {
      status: 200,
      headers: {},
      html: workIndexHtml,
    });
    return client;
  };

  describe("エピソード取得と未キャッシュ話オンデマンド取得 (AC-RD-01)", () => {
    it("キャッシュ済み話が存在する場合、実通信を行わずに即時表示準備が完了すること (AC-RD-01)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const httpClient = createMockHttpClient();
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      expect(result.current.isLoading).toBe(true);

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(getHtmlSpy).not.toHaveBeenCalled();
      expect(result.current.novel).not.toBeNull();
      expect(result.current.novel?.id).toBe(seeded.id);
      expect(result.current.chapter).not.toBeNull();
      expect(result.current.chapter?.chapterIndex).toBe(1);
      expect(result.current.chapter?.bodyHtml).toContain(
        "第1話のキャッシュ済み本文です。",
      );
      expect(result.current.error).toBeNull();
    });

    it("未キャッシュ話（bodyHtml === null）を開いた場合、自動的にオンデマンド取得・DB保存され本文が表示されること (AC-RD-01)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 0, // 未キャッシュ
      });

      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.chapter).not.toBeNull();
      expect(result.current.chapter?.bodyHtml).not.toBeNull();
      // DB にも保存されていることを確認
      const dbChapter = await chapterRepo.getChapter(seeded.id, 1);
      expect(dbChapter?.bodyHtml).not.toBeNull();
      expect(result.current.error).toBeNull();
    });

    it("novelId 未指定時、listNovels() の先頭作品の第1話が自動的に読み込まれること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 1,
      });

      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
        }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.novel?.id).toBe(seeded.id);
      expect(result.current.chapterIndex).toBe(1);
      expect(result.current.chapter?.title).toBe("第1話");
    });

    it("options.chapterIndex 指定時はその話（第2話）が読み込まれること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.chapterIndex).toBe(2);
      expect(result.current.chapter?.title).toBe("第2話");
    });

    it("DB に作品が1件も存在しない場合、novel: null, chapter: null, totalChapters: 0 となりエラーにならないこと", async () => {
      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper(),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.novel).toBeNull();
      expect(result.current.chapter).toBeNull();
      expect(result.current.totalChapters).toBe(0);
      expect(result.current.hasPrevChapter).toBe(false);
      expect(result.current.hasNextChapter).toBe(false);
      expect(result.current.error).toBeNull();
    });

    it("存在しない novelId が指定された場合、novel: null, chapter: null となりエラーにならないこと", async () => {
      const { result } = renderHook(
        () => useReader({ novelId: "non-existent-id" }),
        {
          wrapper: createWrapper(),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.novel).toBeNull();
      expect(result.current.chapter).toBeNull();
      expect(result.current.error).toBeNull();
    });

    it("作品は存在するが指定の chapterIndex が DB に存在しない場合、chapter: null となること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 99 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.novel).not.toBeNull();
      expect(result.current.chapter).toBeNull();
      expect(result.current.error).toBeNull();
    });

    it("オンデマンド取得時にネットワーク通信エラーが発生した場合、error にメッセージが格納されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 0, // 未キャッシュ
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(/kakuyomu\.jp\/works\/.*\/episodes\/.*/, () => {
        throw new Error("HTTP 500: Server Error");
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.error).toContain("HTTP 500: Server Error");
    });

    it("アンマウント後に非同期処理が完了した場合に状態更新が行われないこと（isMounted ガード）", async () => {
      let resolveGetNovel: ((value: NovelRecord | null) => void) | null = null;
      const deferredNovel = new Promise<NovelRecord | null>((resolve) => {
        resolveGetNovel = resolve;
      });

      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      vi.spyOn(novelRepo, "getNovelById").mockImplementation(
        () => deferredNovel,
      );

      const { unmount } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(novelRepo.getNovelById).toHaveBeenCalled();
      });

      // 非同期解決前にアンマウント
      unmount();

      // その後非同期処理を完了させる
      await act(async () => {
        resolveGetNovel!(seeded);
      });
    });
  });

  describe("設定初期化・組み方向・テーマ・文字サイズ・行間の変更と永続化 (AC-RD-03, AC-RD-04, AC-RD-05)", () => {
    it("初回ロード時に settingsRepository から組版設定が正しく復元されること", async () => {
      const db = await resetTestDb();
      const settingsRepo = new SqlSettingsRepository(db);
      await settingsRepo.updateReaderSettings({
        writingMode: "horizontal-tb",
        theme: "dark",
        fontSizePx: 22,
        lineHeight: 2.0,
      });

      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper({ settingsRepository: settingsRepo }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.writingMode).toBe("horizontal-tb");
      expect(result.current.theme).toBe("dark");
      expect(result.current.fontSizePx).toBe(22);
      expect(result.current.lineHeight).toBe(2.0);
      expect(result.current.fontFamily).toBe("biz-ud-mincho");
      expect(result.current.pageMarginPx).toBe(20);
    });

    it("初回ロード時に settingsRepository から fontFamily と pageMarginPx が正常に復元されること (SYS-REQ-09)", async () => {
      const db = await resetTestDb();
      const settingsRepo = new SqlSettingsRepository(db);
      await settingsRepo.updateReaderSettings({
        fontFamily: "klee",
        pageMarginPx: 32,
      });

      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper({ settingsRepository: settingsRepo }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.fontFamily).toBe("klee");
      expect(result.current.pageMarginPx).toBe(32);
    });

    it("初回ロード時に settingsRepository.getReaderSettings が失敗した場合、fontFamily と pageMarginPx のデフォルト値（'biz-ud-mincho', 20）が維持されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const mockSettingsRepo: SettingsRepository = {
        getReaderSettings: async () => {
          throw new Error("設定読み出し失敗");
        },
        updateReaderSettings: async () => {
          throw new Error("更新不可");
        },
      };

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: mockSettingsRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.fontFamily).toBe("biz-ud-mincho");
      expect(result.current.pageMarginPx).toBe(20);
      expect(result.current.error).toBeNull();
    });

    it("初回ロード時に settingsRepository.getReaderSettings が例外を投げた場合でも、デフォルト設定値が維持されて正常にロードが完了すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const mockSettingsRepo: SettingsRepository = {
        getReaderSettings: async () => {
          throw new Error("設定読み出し失敗");
        },
        updateReaderSettings: async () => {
          throw new Error("更新不可");
        },
      };

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: mockSettingsRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.writingMode).toBe("vertical-rl");
      expect(result.current.theme).toBe("light");
      expect(result.current.fontSizePx).toBe(18);
      expect(result.current.lineHeight).toBe(1.8);
      expect(result.current.fontFamily).toBe("biz-ud-mincho");
      expect(result.current.pageMarginPx).toBe(20);
      expect(result.current.error).toBeNull();
    });

    it("初期状態において enableVolumeKeyPaging が false であること (AC-RD-26)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.enableVolumeKeyPaging).toBe(false);
    });

    it("settingsRepository に保存された enableVolumeKeyPaging (true) が初回ロード時に復元されること (AC-RD-26)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      await settingsRepo.updateReaderSettings({ enableVolumeKeyPaging: true });

      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.enableVolumeKeyPaging).toBe(true);
    });

    it("初回ロード時に settingsRepository.getReaderSettings が失敗した場合、enableVolumeKeyPaging のデフォルト値 (false) が維持されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const mockSettingsRepo: SettingsRepository = {
        getReaderSettings: async () => {
          throw new Error("設定取得失敗");
        },
        updateReaderSettings: async () => {
          throw new Error("設定保存失敗");
        },
      };

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: mockSettingsRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.enableVolumeKeyPaging).toBe(false);
      expect(result.current.error).toBeNull();
    });

    it("toggleWritingMode で vertical-rl と horizontal-tb が相互に切り替わり永続化されること (AC-RD-03)", async () => {
      const db = await resetTestDb();
      const settingsRepo = new SqlSettingsRepository(db);

      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper({ settingsRepository: settingsRepo }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.writingMode).toBe("vertical-rl");

      await act(async () => {
        await result.current.toggleWritingMode();
      });

      expect(result.current.writingMode).toBe("horizontal-tb");
      let saved = await settingsRepo.getReaderSettings();
      expect(saved.writingMode).toBe("horizontal-tb");

      await act(async () => {
        await result.current.toggleWritingMode();
      });

      expect(result.current.writingMode).toBe("vertical-rl");
      saved = await settingsRepo.getReaderSettings();
      expect(saved.writingMode).toBe("vertical-rl");
    });

    it("changeTheme でテーマ（light / sepia / dark / black）が変更され永続化されること (AC-RD-04)", async () => {
      const db = await resetTestDb();
      const settingsRepo = new SqlSettingsRepository(db);

      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper({ settingsRepository: settingsRepo }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.changeTheme("sepia");
      });
      expect(result.current.theme).toBe("sepia");
      let saved = await settingsRepo.getReaderSettings();
      expect(saved.theme).toBe("sepia");

      await act(async () => {
        await result.current.changeTheme("black");
      });
      expect(result.current.theme).toBe("black");
      saved = await settingsRepo.getReaderSettings();
      expect(saved.theme).toBe("black");
    });

    it("changeFontSize で文字サイズが 12〜32px にクランプされて更新・永続化されること (AC-RD-05)", async () => {
      const db = await resetTestDb();
      const settingsRepo = new SqlSettingsRepository(db);

      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper({ settingsRepository: settingsRepo }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // 正常範囲
      await act(async () => {
        await result.current.changeFontSize(20);
      });
      expect(result.current.fontSizePx).toBe(20);
      let saved = await settingsRepo.getReaderSettings();
      expect(saved.fontSizePx).toBe(20);

      // 下限クランプ (10 -> 12)
      await act(async () => {
        await result.current.changeFontSize(10);
      });
      expect(result.current.fontSizePx).toBe(12);
      saved = await settingsRepo.getReaderSettings();
      expect(saved.fontSizePx).toBe(12);

      // 上限クランプ (36 -> 32)
      await act(async () => {
        await result.current.changeFontSize(36);
      });
      expect(result.current.fontSizePx).toBe(32);
      saved = await settingsRepo.getReaderSettings();
      expect(saved.fontSizePx).toBe(32);
    });

    it("changeLineHeight で行間が 1.4〜2.4 にクランプかつ小数第1位に丸められて更新・永続化されること (AC-RD-05)", async () => {
      const db = await resetTestDb();
      const settingsRepo = new SqlSettingsRepository(db);

      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper({ settingsRepository: settingsRepo }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // 正常範囲かつ丸め (2.06 -> 2.1)
      await act(async () => {
        await result.current.changeLineHeight(2.06);
      });
      expect(result.current.lineHeight).toBe(2.1);
      let saved = await settingsRepo.getReaderSettings();
      expect(saved.lineHeight).toBe(2.1);

      // 下限クランプ (1.1 -> 1.4)
      await act(async () => {
        await result.current.changeLineHeight(1.1);
      });
      expect(result.current.lineHeight).toBe(1.4);
      saved = await settingsRepo.getReaderSettings();
      expect(saved.lineHeight).toBe(1.4);

      // 上限クランプ (2.8 -> 2.4)
      await act(async () => {
        await result.current.changeLineHeight(2.8);
      });
      expect(result.current.lineHeight).toBe(2.4);
      saved = await settingsRepo.getReaderSettings();
      expect(saved.lineHeight).toBe(2.4);
    });

    it("設定変更時に settingsRepository が例外を投げた場合、error にエラーメッセージが格納されること", async () => {
      const mockSettingsRepo: SettingsRepository = {
        getReaderSettings: async () => ({
          writingMode: "vertical-rl",
          theme: "light",
          fontFamily: "biz-ud-mincho",
          fontSizePx: 18,
          lineHeight: 1.8,
          pageMarginPx: 20,
          enableTapPaging: true,
          enableVolumeKeyPaging: false,
          pagingMode: "auto",
          updatedAt: "2026-01-01T00:00:00Z",
        }),
        updateReaderSettings: async () => {
          throw new Error("設定保存に失敗しました");
        },
      };

      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper({ settingsRepository: mockSettingsRepo }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.toggleWritingMode();
      });
      expect(result.current.error).toBe("設定保存に失敗しました");

      await act(async () => {
        await result.current.changeTheme("dark");
      });
      expect(result.current.error).toBe("設定保存に失敗しました");

      await act(async () => {
        await result.current.changeFontSize(20);
      });
      expect(result.current.error).toBe("設定保存に失敗しました");

      await act(async () => {
        await result.current.changeLineHeight(2.0);
      });
      expect(result.current.error).toBe("設定保存に失敗しました");
    });
  });

  describe("前後エピソード連続遷移（goToChapter）と境界制御 (AC-RD-06)", () => {
    it("goToChapter で次話（第2話）へ遷移でき、本文が読み込まれて true が返却されること (AC-RD-06)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      let transitionResult = false;
      await act(async () => {
        transitionResult = await result.current.goToChapter(2);
      });

      expect(transitionResult).toBe(true);
      expect(result.current.chapterIndex).toBe(2);
      expect(result.current.chapter?.title).toBe("第2話");
      expect(result.current.hasPrevChapter).toBe(true);
      expect(result.current.hasNextChapter).toBe(true);
    });

    it("遷移先が未キャッシュ話の場合、オンデマンド取得されて本文が保存・反映されること (AC-RD-06)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 1, // 第1話のみキャッシュ済み、第2話未キャッシュ
      });

      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      let transitionResult = false;
      await act(async () => {
        transitionResult = await result.current.goToChapter(2);
      });

      expect(transitionResult).toBe(true);
      expect(result.current.chapterIndex).toBe(2);
      expect(result.current.chapter?.bodyHtml).not.toBeNull();
      const dbChapter = await chapterRepo.getChapter(seeded.id, 2);
      expect(dbChapter?.bodyHtml).not.toBeNull();
    });

    it("未キャッシュ話への goToChapter 実行中、旧エピソード本文がクリアされてローディング状態となり、完了後に新本文が描画されること (AC-RD-06, AC-RD-28)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 1, // 第1話のみキャッシュ済み、第2話未キャッシュ
      });

      let resolveFetch!: (value: {
        html: string;
        status: number;
        headers: Record<string, string>;
      }) => void;
      const fetchPromise = new Promise<{
        html: string;
        status: number;
        headers: Record<string, string>;
      }>((resolve) => {
        resolveFetch = resolve;
      });
      const httpClient = createMockHttpClient();
      httpClient.getHtml = vi.fn().mockImplementation(() => fetchPromise);

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      expect(result.current.chapter?.bodyHtml).not.toBeNull();

      // 第2話（未キャッシュ）へ遷移開始
      let transitionPromise!: Promise<boolean>;
      act(() => {
        transitionPromise = result.current.goToChapter(2);
      });

      // 通信中: isLoading が true であり、直前の本文がクリアされて chapter === null となること
      await waitFor(() => {
        expect(result.current.isLoading).toBe(true);
        expect(result.current.chapter).toBeNull();
      });

      // 通信完了
      await act(async () => {
        resolveFetch({
          html: "<p>第2話本文</p>",
          status: 200,
          headers: {},
        });
        await transitionPromise;
      });

      expect(result.current.isLoading).toBe(false);
      expect(result.current.chapterIndex).toBe(2);
      expect(result.current.chapter?.bodyHtml).not.toBeNull();
    });

    it("キャッシュ済み話への goToChapter 実行時、本文がクリアされずチラつきなしで即座に切り替わること (AC-RD-06, AC-RD-28)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2, // 2話ともキャッシュ済み
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      expect(result.current.chapter?.bodyHtml).not.toBeNull();

      let transitionResult = false;
      await act(async () => {
        transitionResult = await result.current.goToChapter(2);
      });

      expect(transitionResult).toBe(true);
      expect(result.current.chapterIndex).toBe(2);
      expect(result.current.chapter?.title).toBe("第2話");
      expect(result.current.chapter?.bodyHtml).not.toBeNull();
    });

    it("goToChapter の遷移通信中に重複して goToChapter が呼び出された場合、多重実行がガードされて false が返却されること (AC-RD-06)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 1, // 第1話のみキャッシュ済み、第2・3話未キャッシュ
      });

      let resolveFetch!: (value: {
        html: string;
        status: number;
        headers: Record<string, string>;
      }) => void;
      const fetchPromise = new Promise<{
        html: string;
        status: number;
        headers: Record<string, string>;
      }>((resolve) => {
        resolveFetch = resolve;
      });
      const httpClient = createMockHttpClient();
      httpClient.getHtml = vi.fn().mockImplementation(() => fetchPromise);

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // 1回目の goToChapter(2) を開始
      let p1!: Promise<boolean>;
      act(() => {
        p1 = result.current.goToChapter(2);
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(true);
      });

      // 通信中に 2回目の goToChapter(3) を呼び出す
      let p2Result: boolean | undefined;
      await act(async () => {
        p2Result = await result.current.goToChapter(3);
      });

      // 多重実行防止により 2回目は false が即座に返ること
      expect(p2Result).toBe(false);

      // 1回目の通信を完了させる
      await act(async () => {
        resolveFetch({
          html: "<p>第2話本文</p>",
          status: 200,
          headers: {},
        });
        const p1Result = await p1;
        expect(p1Result).toBe(true);
      });

      expect(result.current.chapterIndex).toBe(2);
    });

    it("hasPrevChapter と hasNextChapter が第1話・中間話・最終話で正しく判定されること (AC-RD-06)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // 第1話: prev=false, next=true
      expect(result.current.hasPrevChapter).toBe(false);
      expect(result.current.hasNextChapter).toBe(true);

      // 第2話: prev=true, next=true
      await act(async () => {
        await result.current.goToChapter(2);
      });
      expect(result.current.hasPrevChapter).toBe(true);
      expect(result.current.hasNextChapter).toBe(true);

      // 第3話（最終話）: prev=true, next=false
      await act(async () => {
        await result.current.goToChapter(3);
      });
      expect(result.current.hasPrevChapter).toBe(true);
      expect(result.current.hasNextChapter).toBe(false);
    });

    it("novel === null の場合、goToChapter は何もせず false を返却すること (AC-RD-06)", async () => {
      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper(),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      let transitionResult = true;
      await act(async () => {
        transitionResult = await result.current.goToChapter(1);
      });
      expect(transitionResult).toBe(false);
    });

    it("targetChapterIndex < 1 または targetChapterIndex > totalChapters の場合、false を返却して遷移しないこと (AC-RD-06)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // 0（下限未満）
      let r1 = true;
      await act(async () => {
        r1 = await result.current.goToChapter(0);
      });
      expect(r1).toBe(false);
      expect(result.current.chapterIndex).toBe(1);

      // 3（上限超え、totalChapters=2）
      let r2 = true;
      await act(async () => {
        r2 = await result.current.goToChapter(3);
      });
      expect(r2).toBe(false);
      expect(result.current.chapterIndex).toBe(1);
    });

    it("goToChapter 処理中に例外が発生した場合、error が設定され false が返却されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      vi.spyOn(chapterRepo, "getChapter").mockRejectedValueOnce(
        new Error("DB 読み込み例外"),
      );

      let transitionResult = true;
      await act(async () => {
        transitionResult = await result.current.goToChapter(2);
      });

      expect(transitionResult).toBe(false);
      expect(result.current.error).toBe("DB 読み込み例外");
    });
  });

  describe("既読フラグ（is_read）の自動更新 (AC-RD-07)", () => {
    it("未読エピソードの本文表示準備完了時に markChapterRead が自動実行され isRead: true となること (AC-RD-07)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
        isReadCount: 0, // 全話未読
      });

      const markChapterReadSpy = vi.spyOn(chapterRepo, "markChapterRead");

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(markChapterReadSpy).toHaveBeenCalledWith(seeded.id, 1, true);
      expect(result.current.chapter?.isRead).toBe(true);

      const dbChapter = await chapterRepo.getChapter(seeded.id, 1);
      expect(dbChapter?.isRead).toBe(true);
    });

    it("すでに既読（isRead === true）のエピソードを開いた場合、重複して markChapterRead を呼び出さないこと", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
        isReadCount: 1, // 第1話は既読
      });

      const markChapterReadSpy = vi.spyOn(chapterRepo, "markChapterRead");

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(markChapterReadSpy).not.toHaveBeenCalled();
      expect(result.current.chapter?.isRead).toBe(true);
    });

    it("goToChapter で次話へ遷移する際、遷移前の現在話に対して確実に markChapterRead が実行されること (AC-RD-07)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
        isReadCount: 0,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      const markChapterReadSpy = vi.spyOn(chapterRepo, "markChapterRead");

      await act(async () => {
        await result.current.goToChapter(2);
      });

      // 遷移前の第1話、および遷移先の第2話の既読が記録されること
      expect(markChapterReadSpy).toHaveBeenCalledWith(seeded.id, 1, true);
      expect(markChapterReadSpy).toHaveBeenCalledWith(seeded.id, 2, true);
    });

    it("goToChapter で未キャッシュ話本文の解決中にアンマウントされた場合、遷移先話の markChapterRead・updateBookmark・startPrefetch が呼ばれないこと (R1-18)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 1, // 第1話のみキャッシュ済み、第2話は未キャッシュ
        isReadCount: 0,
      });

      let resolveGetHtml!: (value: {
        status: number;
        html: string;
        finalUrl: string;
      }) => void;
      const getHtmlPromise = new Promise<{
        status: number;
        html: string;
        finalUrl: string;
      }>((resolve) => {
        resolveGetHtml = resolve;
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        /kakuyomu\.jp\/works\/.*\/episodes\/.*/,
        async (req) => {
          if (req.url.includes("episodes")) {
            return await getHtmlPromise;
          }
          return {
            status: 200,
            html: "<html></html>",
            headers: {},
            url: req.url,
          };
        },
      );

      const markChapterReadSpy = vi.spyOn(chapterRepo, "markChapterRead");
      const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");

      const { result, unmount } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      let transitionPromise!: Promise<boolean>;
      act(() => {
        transitionPromise = result.current.goToChapter(2);
      });

      // 未キャッシュ話の本文取得待機中にコンポーネントがアンマウント
      unmount();

      // 本文取得完了
      resolveGetHtml({
        status: 200,
        html: `<p>第2話本文</p>`,
        finalUrl: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}/episodes/${KAKUYOMU_EPISODE_IDS[1]}`,
      });

      let transitionResult: boolean | undefined;
      await act(async () => {
        transitionResult = await transitionPromise;
      });

      expect(transitionResult).toBe(false);
      // 遷移前（第1話）の既読化は呼ばれる
      expect(markChapterReadSpy).toHaveBeenCalledWith(seeded.id, 1, true);
      // 遷移先（第2話）の既読化はアンマウントにより呼ばれない
      expect(markChapterReadSpy).not.toHaveBeenCalledWith(seeded.id, 2, true);
      // 遷移先（第2話）へのしおり更新はアンマウントにより呼ばれない
      expect(updateBookmarkSpy).not.toHaveBeenCalledWith(
        seeded.id,
        2,
        expect.anything(),
      );
    });

    it("goToChapter: 各非同期ステップ完了直後にアンマウントされていた場合、false を返して安全に中断されること (R1-18)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        isReadCount: 0,
      });

      // 1. markPreviousAsRead (L829)
      {
        const unmountRef = { current: () => {} };
        const orig = chapterRepo.markChapterRead.bind(chapterRepo);
        vi.spyOn(chapterRepo, "markChapterRead").mockImplementation(
          async (...args) => {
            unmountRef.current();
            return orig(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        let res: boolean | undefined;
        await act(async () => {
          res = await result.current.goToChapter(2);
        });
        expect(res).toBe(false);
      }

      // 2. getChapter (L836)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const orig = chapterRepo.getChapter.bind(chapterRepo);
        vi.spyOn(chapterRepo, "getChapter").mockImplementation(
          async (...args) => {
            unmountRef.current();
            return orig(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        let res: boolean | undefined;
        await act(async () => {
          res = await result.current.goToChapter(2);
        });
        expect(res).toBe(false);
      }

      // 3. resolveChapterBody (L849)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const db3 = await resetTestDb();
        const novelRepo3 = new SqlNovelRepository(db3);
        const chapterRepo3 = new SqlChapterRepository(db3);
        const seeded3 = await seedNovelWithChapters(novelRepo3, chapterRepo3, {
          chapterCount: 3,
          cachedCount: 1,
          isReadCount: 0,
        });

        const origSave = chapterRepo3.saveChapterBody.bind(chapterRepo3);
        vi.spyOn(chapterRepo3, "saveChapterBody").mockImplementation(
          async (...args) => {
            unmountRef.current();
            return origSave(...args);
          },
        );

        const httpClient = new MockHttpClient();
        httpClient.setResponse(
          /kakuyomu\.jp\/works\/.*\/episodes\/.*/,
          (req) => ({
            status: 200,
            html: episodeContentHtml,
            headers: {},
            url: req.url,
          }),
        );

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded3.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo3,
              chapterRepository: chapterRepo3,
              httpClient,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        let res: boolean | undefined;
        await act(async () => {
          res = await result.current.goToChapter(2);
        });
        expect(res).toBe(false);
      }

      // 4. 表示完了時 markChapterRead (L866)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const db4 = await resetTestDb();
        const novelRepo4 = new SqlNovelRepository(db4);
        const chapterRepo4 = new SqlChapterRepository(db4);
        const seeded4 = await seedNovelWithChapters(novelRepo4, chapterRepo4, {
          chapterCount: 3,
          cachedCount: 3,
          isReadCount: 0,
        });

        const origMark = chapterRepo4.markChapterRead.bind(chapterRepo4);
        vi.spyOn(chapterRepo4, "markChapterRead").mockImplementation(
          async (...args) => {
            if (args[1] === 2) {
              unmountRef.current();
            }
            return origMark(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded4.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo4,
              chapterRepository: chapterRepo4,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        let res: boolean | undefined;
        await act(async () => {
          res = await result.current.goToChapter(2);
        });
        expect(res).toBe(false);
      }

      // 5. updateBookmark (L877)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const db5 = await resetTestDb();
        const novelRepo5 = new SqlNovelRepository(db5);
        const chapterRepo5 = new SqlChapterRepository(db5);
        const seeded5 = await seedNovelWithChapters(novelRepo5, chapterRepo5, {
          chapterCount: 3,
          cachedCount: 3,
          isReadCount: 0,
        });

        const origUpdate = novelRepo5.updateBookmark.bind(novelRepo5);
        vi.spyOn(novelRepo5, "updateBookmark").mockImplementation(
          async (...args) => {
            unmountRef.current();
            return origUpdate(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded5.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo5,
              chapterRepository: chapterRepo5,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        let res: boolean | undefined;
        await act(async () => {
          res = await result.current.goToChapter(2);
        });
        expect(res).toBe(false);
      }

      // 6. getNovelById (L882)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const db6 = await resetTestDb();
        const novelRepo6 = new SqlNovelRepository(db6);
        const chapterRepo6 = new SqlChapterRepository(db6);
        const seeded6 = await seedNovelWithChapters(novelRepo6, chapterRepo6, {
          chapterCount: 3,
          cachedCount: 3,
          isReadCount: 0,
        });

        const origGetNovel = novelRepo6.getNovelById.bind(novelRepo6);
        let shouldUnmountOnGetNovel = false;
        vi.spyOn(novelRepo6, "getNovelById").mockImplementation(
          async (...args) => {
            if (shouldUnmountOnGetNovel) {
              unmountRef.current();
            }
            return origGetNovel(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded6.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo6,
              chapterRepository: chapterRepo6,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        shouldUnmountOnGetNovel = true;
        let res: boolean | undefined;
        await act(async () => {
          res = await result.current.goToChapter(2);
        });
        expect(res).toBe(false);
      }
    });
  });

  describe("しおり話数・スクロール進捗率の復元・自動保存 (AC-RD-08)", () => {
    it("保存済みしおり話と一致する場合、保存されていた bookmarkScrollProgress が復元されること (AC-RD-08)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
        bookmarkChapterIndex: 2,
        bookmarkScrollProgress: 0.65,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.initialScrollProgress).toBe(0.65);
      expect(result.current.scrollProgress).toBe(0.65);
    });

    it("保存済みしおり話と異なる話を開いた場合、進捗率は0となり直ちに updateBookmark でしおりが更新されること (AC-RD-08)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
        bookmarkChapterIndex: 2,
        bookmarkScrollProgress: 0.8,
      });

      const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.initialScrollProgress).toBe(0);
      expect(result.current.scrollProgress).toBe(0);
      expect(updateBookmarkSpy).toHaveBeenCalledWith(seeded.id, 1, 0);

      const dbNovel = await novelRepo.getNovelById(seeded.id);
      expect(dbNovel?.bookmarkChapterIndex).toBe(1);
      expect(dbNovel?.bookmarkScrollProgress).toBe(0);
    });

    it("updateScrollProgress で進捗率が 0.0〜1.0 にクランプされて更新され、updateBookmark で保存されること (AC-RD-08)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // 正常値 (0.42)
      await act(async () => {
        await result.current.updateScrollProgress(0.42);
      });
      expect(result.current.scrollProgress).toBe(0.42);
      await waitFor(async () => {
        const dbNovel = await novelRepo.getNovelById(seeded.id);
        expect(dbNovel?.bookmarkScrollProgress).toBe(0.42);
      });

      // 下限クランプ (-0.2 -> 0.0)
      await act(async () => {
        await result.current.updateScrollProgress(-0.2);
      });
      expect(result.current.scrollProgress).toBe(0);
      await waitFor(async () => {
        const dbNovel = await novelRepo.getNovelById(seeded.id);
        expect(dbNovel?.bookmarkScrollProgress).toBe(0);
      });

      // 上限クランプ (1.5 -> 1.0)
      await act(async () => {
        await result.current.updateScrollProgress(1.5);
      });
      expect(result.current.scrollProgress).toBe(1);
      await waitFor(async () => {
        const dbNovel = await novelRepo.getNovelById(seeded.id);
        expect(dbNovel?.bookmarkScrollProgress).toBe(1);
      });

      // 非有限値 (NaN -> 0.0)
      await act(async () => {
        await result.current.updateScrollProgress(Number.NaN);
      });
      expect(result.current.scrollProgress).toBe(0);
    });

    it("updateScrollProgress が連続呼び出しされた場合、300ms デバウンスされて最後の値のみが DB に保存されること (R1-12)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      updateBookmarkSpy.mockClear();

      // 連続スクロール呼び出し
      await act(async () => {
        void result.current.updateScrollProgress(0.1);
        void result.current.updateScrollProgress(0.2);
        void result.current.updateScrollProgress(0.35);
      });

      // 呼び出し直後はステートのみ更新され、DB 保存はまだ実行されていない
      expect(result.current.scrollProgress).toBe(0.35);
      expect(updateBookmarkSpy).not.toHaveBeenCalled();

      // 300ms 後にデバウンスが発火し、最後の値 0.35 のみ保存される
      await waitFor(async () => {
        expect(updateBookmarkSpy).toHaveBeenCalledTimes(1);
        expect(updateBookmarkSpy).toHaveBeenCalledWith(seeded.id, 1, 0.35);
        const dbNovel = await novelRepo.getNovelById(seeded.id);
        expect(dbNovel?.bookmarkScrollProgress).toBe(0.35);
      });
    });

    it("updateScrollProgress の 300ms デバウンス待機中に flushBookmark を呼ぶとタイマーがキャンセルされ即時保存されること (R1-12)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      updateBookmarkSpy.mockClear();

      vi.useFakeTimers();
      try {
        // スクロール進捗を更新後、デバウンス待機完了前に即時 flushBookmark
        await act(async () => {
          void result.current.updateScrollProgress(0.7);
          await result.current.flushBookmark();
        });

        // flushBookmark により即座に DB 保存される
        expect(updateBookmarkSpy).toHaveBeenCalledWith(seeded.id, 1, 0.7);
        const dbNovel = await novelRepo.getNovelById(seeded.id);
        expect(dbNovel?.bookmarkScrollProgress).toBe(0.7);

        // さらに 350ms 経過後も二重呼び出しされていないこと
        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });
        expect(updateBookmarkSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("flushBookmark で最新の (chapterIndex, scrollProgress) が DB に即時保存されること (AC-RD-08)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.updateScrollProgress(0.5);
      });

      updateBookmarkSpy.mockClear();

      await act(async () => {
        await result.current.flushBookmark();
      });

      expect(updateBookmarkSpy).toHaveBeenCalledWith(seeded.id, 1, 0.5);
    });

    it("flushBookmark の参照が作品情報の更新等で不要に変更されず安定していること (R1-12)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { result, rerender } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      const initialFlushBookmark = result.current.flushBookmark;

      // スクロール進捗を更新して再レンダーを発生させる
      await act(async () => {
        void result.current.updateScrollProgress(0.3);
      });

      rerender();

      expect(result.current.flushBookmark).toBe(initialFlushBookmark);
    });

    it("novel === null の状態で updateScrollProgress や flushBookmark を呼び出しても例外が発生しないこと", async () => {
      const { result } = renderHook(() => useReader(), {
        wrapper: createWrapper(),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.updateScrollProgress(0.5);
      });
      expect(result.current.scrollProgress).toBe(0.5);

      await act(async () => {
        await result.current.flushBookmark();
      });
      expect(result.current.error).toBeNull();
    });

    it("updateBookmark 時に例外が発生した場合、error にエラーメッセージが格納されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });

      vi.spyOn(novelRepo, "updateBookmark").mockRejectedValue(
        new Error("しおり更新例外"),
      );

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.updateScrollProgress(0.5);
      });
      await waitFor(() => {
        expect(result.current.error).toBe("しおり更新例外");
      });

      await act(async () => {
        await result.current.flushBookmark();
      });
      expect(result.current.error).toBe("しおり更新例外");
    });
  });

  describe("手動作品取得・更新（fetchNovelFromUrl）", () => {
    it("対応サイトURLから作品トップを取得・解析し、目次と対象話本文がオンデマンド保存・反映されること", async () => {
      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () =>
          useReader({
            initialWorkUrl: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}`,
          }),
        {
          wrapper: createWrapper({ httpClient }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.novel).not.toBeNull();
      expect(result.current.novel?.title).toBe("境界迷宮と異界の魔術師");
      expect(result.current.chapter).not.toBeNull();
      expect(result.current.chapter?.chapterIndex).toBe(1);
      expect(result.current.chapter?.isRead).toBe(true);
      expect(result.current.chapter?.bodyHtml).not.toBeNull();
      expect(result.current.error).toBeNull();
    });

    it("未対応 URL（パーサー未登録）の場合、HTTP 通信を行わずに直ちに error が設定されること", async () => {
      const httpClient = createMockHttpClient();
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const { result } = renderHook(
        () =>
          useReader({
            initialWorkUrl: "https://unsupported-site.example.com/novel/123",
          }),
        {
          wrapper: createWrapper({ httpClient }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(getHtmlSpy).not.toHaveBeenCalled();
      expect(result.current.error).toContain("No parser registered for URL");
    });

    it("対象 URL が未指定（空文字）の場合、即座に error が設定されること", async () => {
      const { result } = renderHook(() => useReader({ initialWorkUrl: "" }), {
        wrapper: createWrapper(),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.error).toBe("対象作品のURLが指定されていません");
    });

    it("通信例外が発生した場合、error にエラーメッセージが格納されること", async () => {
      const httpClient = new MockHttpClient();
      httpClient.setResponse(/kakuyomu\.jp\/works\/.*/, () => {
        throw new Error("HTTP 404: Not Found");
      });

      const { result } = renderHook(
        () =>
          useReader({
            initialWorkUrl: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}`,
          }),
        {
          wrapper: createWrapper({ httpClient }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.error).toBe("HTTP 404: Not Found");
    });

    it("チャプターが0件の作品の場合、作品レコードのみ保存され chapter: null となること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);

      const mockParser = {
        siteType: "kakuyomu" as const,
        canParse: () => true,
        normalizeWorkUrl: (url: string) => url,
        parseNovelIndex: () => ({
          siteType: "kakuyomu" as const,
          remoteWorkId: "00000",
          canonicalUrl: "https://kakuyomu.jp/works/00000",
          title: "空作品",
          author: "作者",
          synopsis: "あらすじ",
          chapters: [],
          nextTocPageUrl: null,
        }),
        parseChapterContent: () => {
          throw new Error("Should not be called");
        },
      };

      const parserRegistry = createDefaultParserRegistry();
      vi.spyOn(parserRegistry, "requireParser").mockReturnValue(mockParser);

      const httpClient = new MockHttpClient();
      httpClient.setResponse(/kakuyomu\.jp\/works\/00000/, {
        status: 200,
        headers: {},
        html: "<html></html>",
      });

      const { result } = renderHook(
        () =>
          useReader({
            initialWorkUrl: "https://kakuyomu.jp/works/00000",
          }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            parserRegistry,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.novel).not.toBeNull();
      expect(result.current.novel?.title).toBe("空作品");
      expect(result.current.chapter).toBeNull();
      expect(result.current.error).toBeNull();
    });

    it("作品ロード済みの状態で fetchNovelFromUrl を呼び出した場合、novel.canonicalUrl が対象 URL として解決されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const httpClient = createMockHttpClient();

      const { result } = renderHook(() => useReader({ novelId: seeded.id }), {
        wrapper: createWrapper({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          httpClient,
        }),
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.novel).not.toBeNull();
      expect(result.current.novel?.id).toBe(seeded.id);
      expect(result.current.error).toBeNull();
    });

    it("現在の chapterIndex が目次に存在しない場合、第1話（chapters[0]）にフォールバックして取得・反映されること", async () => {
      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () =>
          useReader({
            chapterIndex: 99,
            initialWorkUrl: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}`,
          }),
        {
          wrapper: createWrapper({ httpClient }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.novel).not.toBeNull();
      expect(result.current.chapter).not.toBeNull();
      expect(result.current.chapterIndex).toBe(1);
      expect(result.current.error).toBeNull();
    });

    it("fetchNovelFromUrl 完了時に chapterRepository.getChapter が null を返却した場合、chapter が null となること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);

      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () =>
          useReader({
            initialWorkUrl: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}`,
          }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      vi.spyOn(chapterRepo, "getChapter").mockResolvedValue(null);

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.novel).not.toBeNull();
      expect(result.current.chapter).toBeNull();
      expect(result.current.error).toBeNull();
    });

    it("fetchNovelFromUrl: 複数ページ目次作品（なろう）を取得した場合に fetchFullNovelIndex を介して全話が保存されること (R1-19)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);

      const httpClient = new MockHttpClient();
      httpClient.setResponse("https://ncode.syosetu.com/n9669bk/", () => ({
        status: 200,
        url: "https://ncode.syosetu.com/n9669bk/",
        headers: {},
        html: narouWorkIndexSerializedHtml,
      }));
      httpClient.setResponse("https://ncode.syosetu.com/n9669bk/?p=2", () => ({
        status: 200,
        url: "https://ncode.syosetu.com/n9669bk/?p=2",
        headers: {},
        html: narouWorkIndexPage2Html,
      }));
      httpClient.setResponse("https://ncode.syosetu.com/n9669bk/1/", () => ({
        status: 200,
        url: "https://ncode.syosetu.com/n9669bk/1/",
        headers: {},
        html: `<div id="novel_honbun"><p>第1話本文</p></div>`,
      }));

      const { result } = renderHook(
        () =>
          useReader({
            initialWorkUrl: "https://ncode.syosetu.com/n9669bk/",
          }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.novel).not.toBeNull();
      // 1ページ目 (3話) + 2ページ目 (2話) = 合計 5話
      expect(result.current.novel?.totalChapters).toBe(5);
      expect(result.current.chapter).not.toBeNull();
      expect(result.current.chapter?.chapterIndex).toBe(1);
    });

    it("fetchNovelFromUrl: 本文取得中にアンマウントされた場合、後続の DB 更新および状態更新が安全にスキップされること (R1-18)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);

      let resolveChapter!: (value: unknown) => void;
      const chapterPromise = new Promise((resolve) => {
        resolveChapter = resolve;
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        "https://kakuyomu.jp/works/1177354054881162325",
        () => ({
          status: 200,
          url: "https://kakuyomu.jp/works/1177354054881162325",
          headers: {},
          html: workIndexHtml,
        }),
      );
      httpClient.setResponse(
        `https://kakuyomu.jp/works/1177354054881162325/episodes/1177354054881162327`,
        async () => {
          await chapterPromise;
          return {
            status: 200,
            url: `https://kakuyomu.jp/works/1177354054881162325/episodes/1177354054881162327`,
            headers: {},
            html: episodeContentHtml,
          };
        },
      );

      const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");

      const { result, unmount } = renderHook(
        () =>
          useReader({
            initialWorkUrl: "https://kakuyomu.jp/works/1177354054881162325",
          }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      let fetchPromise!: Promise<void>;
      act(() => {
        fetchPromise = result.current.fetchNovelFromUrl();
      });

      // エピソード本文取得待ちの間にアンマウント
      unmount();

      resolveChapter(null);

      await act(async () => {
        await fetchPromise;
      });

      // アンマウントされたため、後続のしおり更新は行われない
      expect(updateBookmarkSpy).not.toHaveBeenCalled();
    });

    it("fetchNovelFromUrl: 各非同期実行中（upsertNovelWithToc, saveChapterBody, markChapterRead, updateBookmark, getNovelById）にアンマウントされた場合、安全に中断されること (R1-18)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);

      const targetUrl = "https://kakuyomu.jp/works/1177354054881162325";
      const httpClient = new MockHttpClient();
      httpClient.setResponse(targetUrl, () => ({
        status: 200,
        url: targetUrl,
        headers: {},
        html: workIndexHtml,
      }));
      httpClient.setResponse(
        /kakuyomu\.jp\/works\/.*\/episodes\/.*/,
        (req) => ({
          status: 200,
          url: req.url,
          headers: {},
          html: episodeContentHtml,
        }),
      );

      // 1. upsertNovelWithToc (L964)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const orig = novelRepo.upsertNovelWithToc.bind(novelRepo);
        vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementation(
          async (...args) => {
            unmountRef.current();
            return orig(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ initialWorkUrl: targetUrl }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        await act(async () => {
          await result.current.fetchNovelFromUrl();
        });
      }

      // 2. saveChapterBody (L978)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const db2 = await resetTestDb();
        const novelRepo2 = new SqlNovelRepository(db2);
        const chapterRepo2 = new SqlChapterRepository(db2);

        const orig = chapterRepo2.saveChapterBody.bind(chapterRepo2);
        vi.spyOn(chapterRepo2, "saveChapterBody").mockImplementation(
          async (...args) => {
            unmountRef.current();
            return orig(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ initialWorkUrl: targetUrl }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo2,
              chapterRepository: chapterRepo2,
              httpClient,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        await act(async () => {
          await result.current.fetchNovelFromUrl();
        });
      }

      // 3. markChapterRead (L986)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const db3 = await resetTestDb();
        const novelRepo3 = new SqlNovelRepository(db3);
        const chapterRepo3 = new SqlChapterRepository(db3);

        const orig = chapterRepo3.markChapterRead.bind(chapterRepo3);
        vi.spyOn(chapterRepo3, "markChapterRead").mockImplementation(
          async (...args) => {
            unmountRef.current();
            return orig(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ initialWorkUrl: targetUrl }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo3,
              chapterRepository: chapterRepo3,
              httpClient,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        await act(async () => {
          await result.current.fetchNovelFromUrl();
        });
      }

      // 4. updateBookmark (L993)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const db4 = await resetTestDb();
        const novelRepo4 = new SqlNovelRepository(db4);
        const chapterRepo4 = new SqlChapterRepository(db4);

        const orig = novelRepo4.updateBookmark.bind(novelRepo4);
        vi.spyOn(novelRepo4, "updateBookmark").mockImplementation(
          async (...args) => {
            unmountRef.current();
            return orig(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ initialWorkUrl: targetUrl }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo4,
              chapterRepository: chapterRepo4,
              httpClient,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        await act(async () => {
          await result.current.fetchNovelFromUrl();
        });
      }

      // 5. getNovelById (L996)
      {
        const unmountRef = { current: () => {} };
        vi.restoreAllMocks();
        const db5 = await resetTestDb();
        const novelRepo5 = new SqlNovelRepository(db5);
        const chapterRepo5 = new SqlChapterRepository(db5);

        let bookmarkUpdated = false;
        const origUpdate = novelRepo5.updateBookmark.bind(novelRepo5);
        vi.spyOn(novelRepo5, "updateBookmark").mockImplementation(
          async (...args) => {
            bookmarkUpdated = true;
            return origUpdate(...args);
          },
        );

        const orig = novelRepo5.getNovelById.bind(novelRepo5);
        vi.spyOn(novelRepo5, "getNovelById").mockImplementation(
          async (...args) => {
            if (bookmarkUpdated) {
              unmountRef.current();
            }
            return orig(...args);
          },
        );
        const { result, unmount } = renderHook(
          () => useReader({ initialWorkUrl: targetUrl }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo5,
              chapterRepository: chapterRepo5,
              httpClient,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        unmountRef.current = unmount;
        await act(async () => {
          await result.current.fetchNovelFromUrl();
        });
      }
    });
  });

  describe("toErrorMessage ヘルパー関数", () => {
    it("Error インスタンスで非空 message の場合はその message を返却すること", () => {
      expect(toErrorMessage(new Error("カスタムエラー"))).toBe(
        "カスタムエラー",
      );
    });

    it("Error インスタンスで空 message の場合はデフォルトメッセージを返却すること", () => {
      expect(toErrorMessage(new Error(""))).toBe("エラーが発生しました");
    });

    it("文字列が渡された場合はその文字列を返却すること", () => {
      expect(toErrorMessage("文字列例外")).toBe("文字列例外");
    });

    it("その他の型（オブジェクト等）が渡された場合はデフォルトメッセージを返却すること", () => {
      expect(toErrorMessage({ code: 500 })).toBe("エラーが発生しました");
    });
  });

  describe("isChapterFresh ヘルパー関数", () => {
    it("chapter が null または undefined の場合は false を返すこと", () => {
      expect(isChapterFresh(null)).toBe(false);
      expect(isChapterFresh(undefined)).toBe(false);
    });

    it("chapter.bodyHtml が null の場合は false を返すこと", () => {
      expect(
        isChapterFresh({
          id: "ch-1",
          novelId: "nov-1",
          chapterIndex: 1,
          remoteChapterId: "rem-1",
          title: "第1話",
          partTitle: null,
          url: "https://example.com/1",
          bodyHtml: null,
          byteSize: 0,
          isRead: false,
          publishedAt: "2026-01-01T00:00:00Z",
          downloadedAt: new Date().toISOString(),
        }),
      ).toBe(false);
    });

    it("chapter.downloadedAt が null の場合は false を返すこと", () => {
      expect(
        isChapterFresh({
          id: "ch-1",
          novelId: "nov-1",
          chapterIndex: 1,
          remoteChapterId: "rem-1",
          title: "第1話",
          partTitle: null,
          url: "https://example.com/1",
          bodyHtml: "<p>本文</p>",
          byteSize: 10,
          isRead: false,
          publishedAt: "2026-01-01T00:00:00Z",
          downloadedAt: null,
        }),
      ).toBe(false);
    });

    it("downloadedAt が不正な日時文字列の場合（Number.isNaN）は false を返すこと", () => {
      expect(
        isChapterFresh({
          id: "ch-1",
          novelId: "nov-1",
          chapterIndex: 1,
          remoteChapterId: "rem-1",
          title: "第1話",
          partTitle: null,
          url: "https://example.com/1",
          bodyHtml: "<p>本文</p>",
          byteSize: 10,
          isRead: false,
          publishedAt: "2026-01-01T00:00:00Z",
          downloadedAt: "invalid-date-string",
        }),
      ).toBe(false);
    });

    it("downloadedAt が 7日以上前の場合は false を返すこと", () => {
      const now = Date.now();
      const eightDaysAgo = new Date(now - (CACHE_TTL_MS + 1000)).toISOString();
      expect(
        isChapterFresh(
          {
            id: "ch-1",
            novelId: "nov-1",
            chapterIndex: 1,
            remoteChapterId: "rem-1",
            title: "第1話",
            partTitle: null,
            url: "https://example.com/1",
            bodyHtml: "<p>本文</p>",
            byteSize: 10,
            isRead: false,
            publishedAt: "2026-01-01T00:00:00Z",
            downloadedAt: eightDaysAgo,
          },
          now,
        ),
      ).toBe(false);
    });

    it("downloadedAt が 7日以内の場合は true を返すこと（引数省略時の now も含む）", () => {
      const freshChapter: ChapterRecord = {
        id: "ch-1",
        novelId: "nov-1",
        chapterIndex: 1,
        remoteChapterId: "rem-1",
        title: "第1話",
        partTitle: null,
        url: "https://example.com/1",
        bodyHtml: "<p>本文</p>",
        byteSize: 10,
        isRead: false,
        publishedAt: "2026-01-01T00:00:00Z",
        downloadedAt: new Date(Date.now() - 1000).toISOString(),
      };
      expect(isChapterFresh(freshChapter)).toBe(true);
    });
  });

  describe("delay ヘルパー関数", () => {
    it("呼び出し時点で既に signal.aborted が true の場合、即座に reject されること（reason あり/なし）", async () => {
      const controller = new AbortController();
      controller.abort("Custom Abort");
      await expect(delay(100, controller.signal)).rejects.toBe("Custom Abort");

      const emptyController = new AbortController();
      emptyController.abort();
      await expect(delay(100, emptyController.signal)).rejects.toThrow(
        /aborted/i,
      );

      const mockSignal = {
        aborted: true,
        reason: undefined,
        addEventListener: vi.fn(),
      } as unknown as AbortSignal;
      await expect(delay(100, mockSignal)).rejects.toThrow("Aborted");
    });

    it("待機中に signal.abort() が呼ばれた場合、タイマーが解除され reject されること（reason あり/なし）", async () => {
      const controller = new AbortController();
      const p = delay(1000, controller.signal);
      controller.abort("Aborted during wait");
      await expect(p).rejects.toBe("Aborted during wait");

      const controller2 = new AbortController();
      const p2 = delay(1000, controller2.signal);
      controller2.abort();
      await expect(p2).rejects.toThrow(/aborted/i);

      let abortListener: (() => void) | undefined;
      const mockSignal = {
        aborted: false,
        reason: undefined,
        addEventListener: (_event: string, fn: () => void) => {
          abortListener = fn;
        },
      } as unknown as AbortSignal;
      const p3 = delay(1000, mockSignal);
      abortListener?.();
      await expect(p3).rejects.toThrow("Aborted");
    });

    it("signal を指定しない場合、または abort されない場合、指定時間経過後に正常に resolve されること", async () => {
      const start = Date.now();
      await delay(10);
      expect(Date.now() - start).toBeGreaterThanOrEqual(5);

      const controller = new AbortController();
      await delay(10, controller.signal);
    });
  });

  describe("Props / State 変更の追従", () => {
    it("options.chapterIndex が変更された場合、新たに指定された話がロードされること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
      });

      const { result, rerender } = renderHook(
        ({ chapterIndex }) => useReader({ novelId: seeded.id, chapterIndex }),
        {
          initialProps: { chapterIndex: 1 },
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.chapterIndex).toBe(1);
      expect(result.current.chapter?.title).toBe("第1話");

      rerender({ chapterIndex: 3 });

      await waitFor(() => {
        expect(result.current.chapterIndex).toBe(3);
      });

      expect(result.current.chapter?.title).toBe("第3話");
    });
  });

  describe("読書中5話自動先読みとキャッシュ鮮度管理 (AC-RD-12, AC-RD-13)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    describe("キャッシュ鮮度判定と短タイムアウトフォールバック (AC-RD-13)", () => {
      it("取得から7日以内のキャッシュは HTTP 通信を行わず即座に本文が表示されること (AC-RD-13)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          cachedDownloadedAt: new Date(
            Date.now() - 3 * 24 * 60 * 60 * 1000,
          ).toISOString(), // 3日前
        });

        const httpClient = createMockHttpClient();
        const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        // マウント非同期処理のフラッシュ
        await act(async () => {
          await Promise.resolve();
        });

        expect(result.current.isLoading).toBe(false);
        expect(getHtmlSpy).not.toHaveBeenCalled();
        expect(result.current.chapter?.bodyHtml).toContain(
          "第1話のキャッシュ済み本文です。",
        );
        expect(result.current.error).toBeNull();
      });

      it("取得から7日経過したキャッシュは SHORT_TIMEOUT_MS (3000ms) で再取得を試み、成功時に新本文と新 downloadedAt で更新保存・表示されること (AC-RD-13)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const eightDaysAgo = new Date(
          Date.now() - (CACHE_TTL_MS + 24 * 60 * 60 * 1000),
        ).toISOString();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          cachedDownloadedAt: eightDaysAgo,
        });

        const httpClient = createMockHttpClient();
        const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });

        expect(result.current.isLoading).toBe(false);
        // 3秒短タイムアウトで呼び出されたことを検証
        expect(getHtmlSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            url: expect.stringContaining("episodes/"),
            timeoutMs: SHORT_TIMEOUT_MS,
          }),
        );
        expect(result.current.error).toBeNull();

        // fixture の内容で本文が更新されていること
        expect(result.current.chapter?.bodyHtml).not.toContain(
          "第1話のキャッシュ済み本文です。",
        );
        const updatedDbChapter = await chapterRepo.getChapter(seeded.id, 1);
        expect(
          new Date(updatedDbChapter!.downloadedAt!).getTime(),
        ).toBeGreaterThan(new Date(eightDaysAgo).getTime());
      });

      it("7日経過キャッシュの再取得でタイムアウトまたは通信エラーが発生した場合、エラー画面を出さず即座に既存キャッシュ本文にフォールバックすること (AC-RD-13)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const eightDaysAgo = new Date(
          Date.now() - (CACHE_TTL_MS + 24 * 60 * 60 * 1000),
        ).toISOString();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          cachedDownloadedAt: eightDaysAgo,
        });

        const httpClient = new MockHttpClient();
        httpClient.setResponse(/kakuyomu\.jp\/works\/.*\/episodes\/.*/, () => {
          throw new Error("HTTP 504: Gateway Timeout");
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });

        expect(result.current.isLoading).toBe(false);
        // エラー画面を出さず既存キャッシュへフォールバック
        expect(result.current.error).toBeNull();
        expect(result.current.chapter?.bodyHtml).toContain(
          "第1話のキャッシュ済み本文です。",
        );
      });

      it("goToChapter で7日経過キャッシュの話へ遷移した場合も同様に 3秒短タイムアウトで再取得され、失敗時に既存キャッシュへフォールバックすること (AC-RD-13)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const eightDaysAgo = new Date(
          Date.now() - (CACHE_TTL_MS + 24 * 60 * 60 * 1000),
        ).toISOString();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          cachedDownloadedAt: (idx) =>
            idx === 1 ? new Date().toISOString() : eightDaysAgo,
        });

        const httpClient = new MockHttpClient();
        // 第2話の通信でエラー
        httpClient.setResponse(/kakuyomu\.jp\/works\/.*\/episodes\/.*/, () => {
          throw new Error("Network Offline");
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        let transitionResult = false;
        await act(async () => {
          transitionResult = await result.current.goToChapter(2);
        });

        expect(transitionResult).toBe(true);
        expect(result.current.chapterIndex).toBe(2);
        // エラーにならずフォールバック
        expect(result.current.error).toBeNull();
        expect(result.current.chapter?.bodyHtml).toContain(
          "第2話のキャッシュ済み本文です。",
        );
      });

      it("未キャッシュ話（初回取得）の通信時は STANDARD_TIMEOUT_MS (10000ms) で取得され、失敗時は通常通りエラー画面が表示されること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 0,
        });

        const httpClient = new MockHttpClient();
        const getHtmlSpy = vi
          .spyOn(httpClient, "getHtml")
          .mockRejectedValue(new Error("HTTP 404: Not Found"));

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });

        expect(result.current.isLoading).toBe(false);
        expect(getHtmlSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            timeoutMs: STANDARD_TIMEOUT_MS,
          }),
        );
        expect(result.current.error).toContain("HTTP 404: Not Found");
      });

      it("未キャッシュ話の通信で HTTP 400 以上のステータスコードが返された場合、例外がスローされエラー画面が表示されること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 0,
        });

        const httpClient = new MockHttpClient();
        vi.spyOn(httpClient, "getHtml").mockResolvedValue({
          status: 500,
          url: "https://kakuyomu.jp/works/sample/episodes/1",
          headers: {},
          html: "",
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });

        expect(result.current.isLoading).toBe(false);
        expect(result.current.error).toContain(
          "エピソードの取得に失敗しました (HTTP 500)",
        );
      });

      it("goToChapter で未キャッシュ話への遷移時に通信エラーが発生した場合、エラーを設定しつつ対象話メタデータを保持すること (TR-10)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });

        const ch2 = await chapterRepo.getChapter(seeded.id, 2);
        expect(ch2).not.toBeNull();

        const httpClient = createMockHttpClient();
        httpClient.setResponse(ch2!.url, {
          status: 500,
          headers: {},
          html: "",
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });

        expect(result.current.isLoading).toBe(false);
        expect(result.current.chapter?.chapterIndex).toBe(1);

        let success = true;
        await act(async () => {
          success = await result.current.goToChapter(2);
        });

        expect(success).toBe(false);
        expect(result.current.isLoading).toBe(false);
        expect(result.current.error).toContain(
          "エピソードの取得に失敗しました (HTTP 500)",
        );
        expect(result.current.chapterIndex).toBe(2);
        expect(result.current.chapter?.chapterIndex).toBe(2);
        expect(result.current.chapter?.url).toBe(ch2!.url);
      });

      it("goToChapter 失敗時にエラー状態となり、hasPendingBookmark が false に保たれ flushBookmark で失敗先エピソードへ上書きされないこと (R1-18, R2-01)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });

        const ch2 = await chapterRepo.getChapter(seeded.id, 2);
        expect(ch2).not.toBeNull();

        const httpClient = createMockHttpClient();
        httpClient.setResponse(ch2!.url, {
          status: 500,
          headers: {},
          html: "",
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });

        // 第1話でスクロール進捗を 0.8 に進めて確定
        await act(async () => {
          result.current.updateScrollProgress(0.8);
          await result.current.flushBookmark();
        });

        expect(result.current.scrollProgress).toBe(0.8);

        // 第2話へ遷移を試行（通信エラーで失敗）
        let success = true;
        await act(async () => {
          success = await result.current.goToChapter(2);
        });

        expect(success).toBe(false);
        expect(result.current.chapterIndex).toBe(2);
        expect(result.current.scrollProgress).toBe(0);

        // R1-18: 失敗後は hasPendingBookmark が false のため、flushBookmark で第2話へ上書きされず第1話進捗 0.8 が保持されること
        await act(async () => {
          await result.current.flushBookmark();
        });

        const updatedNovel = await novelRepo.getNovelById(seeded.id);
        expect(updatedNovel?.bookmarkChapterIndex).toBe(1);
        expect(updatedNovel?.bookmarkScrollProgress).toBe(0.8);
      });

      it("未保存のスクロール進捗がある状態で goToChapter を呼ぶと、遷移前に旧話の進捗がフラッシュされ遷移失敗時も保持されること (R1-18)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });

        const ch2 = await chapterRepo.getChapter(seeded.id, 2);
        expect(ch2).not.toBeNull();

        const httpClient = createMockHttpClient();
        httpClient.setResponse(ch2!.url, {
          status: 500,
          headers: {},
          html: "",
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 第1話でスクロール進捗を更新（300ms デバウンス待機中・未フラッシュ）
        act(() => {
          void result.current.updateScrollProgress(0.75);
        });

        // 第2話へ遷移を試行（通信エラーで失敗するが、先に第1話進捗 0.75 が DB へフラッシュ済みであること）
        let success = true;
        await act(async () => {
          success = await result.current.goToChapter(2);
        });

        expect(success).toBe(false);
        const updatedNovel = await novelRepo.getNovelById(seeded.id);
        expect(updatedNovel?.bookmarkChapterIndex).toBe(1);
        expect(updatedNovel?.bookmarkScrollProgress).toBe(0.75);
      });

      it("goToChapter 開始時の flushBookmark 実行中にアンマウントされた場合、後続の既読・遷移処理を中断して false を返すこと (R1-18)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
        });

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });

        act(() => {
          void result.current.updateScrollProgress(0.5);
        });

        let resolveFlush: (() => void) | null = null;
        const updateSpy = vi
          .spyOn(novelRepo, "updateBookmark")
          .mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                resolveFlush = resolve;
              }),
          );
        const markReadSpy = vi.spyOn(chapterRepo, "markChapterRead");

        let goPromise: Promise<boolean>;
        act(() => {
          goPromise = result.current.goToChapter(2);
        });
        await act(async () => {
          await Promise.resolve();
        });

        unmount();

        let goResult = true;
        await act(async () => {
          resolveFlush?.();
          goResult = await goPromise!;
        });

        expect(goResult).toBe(false);
        expect(markReadSpy).not.toHaveBeenCalled();
        updateSpy.mockRestore();
        markReadSpy.mockRestore();
      });
    });

    describe("読書中5話自動先読み (AC-RD-12)", () => {
      it("第 N 話表示完了後、初期インターバル 1.5秒を経て N+1 〜 min(N+5, totalChapters) 話が 1.5秒間隔で順次バックグラウンド取得・DB保存されること (AC-RD-12)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        // 全7話、第1話のみキャッシュ済み
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 7,
          cachedCount: 1,
        });

        const httpClient = createMockHttpClient();
        const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 表示完了直後（初期インターバル 1500ms 経過前）: まだ先読み通信は行われない
        expect(getHtmlSpy).not.toHaveBeenCalled();

        // 1.5秒進める（初期インターバル経過） -> 第2話取得開始・完了
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });

        const ch2 = await chapterRepo.getChapter(seeded.id, 2);
        expect(ch2?.bodyHtml).not.toBeNull();
        let ch3 = await chapterRepo.getChapter(seeded.id, 3);
        expect(ch3?.bodyHtml).toBeNull();

        // さらに 1.5秒進める -> 第3話取得完了
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });
        ch3 = await chapterRepo.getChapter(seeded.id, 3);
        expect(ch3?.bodyHtml).not.toBeNull();

        // 第4話、第5話、第6話（計 PREFETCH_COUNT = 5話）まで進める
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });
        const ch4 = await chapterRepo.getChapter(seeded.id, 4);
        expect(ch4?.bodyHtml).not.toBeNull();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });
        const ch5 = await chapterRepo.getChapter(seeded.id, 5);
        expect(ch5?.bodyHtml).not.toBeNull();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });
        const ch6 = await chapterRepo.getChapter(seeded.id, 1 + PREFETCH_COUNT);
        expect(ch6?.bodyHtml).not.toBeNull();

        // さらにタイマーを進めても、第7話は 5話上限（N+5）のため先読みされないこと
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 2);
        });
        const ch7 = await chapterRepo.getChapter(seeded.id, 7);
        expect(ch7?.bodyHtml).toBeNull();
      });

      it("先読み対象話のうち 7日以内のキャッシュが存在する話は通信をスキップし、未キャッシュまたは7日経過話のみ取得されること (AC-RD-12)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const eightDaysAgo = new Date(
          Date.now() - (CACHE_TTL_MS + 24 * 60 * 60 * 1000),
        ).toISOString();
        // 全6話:
        // 第1話: 7日以内キャッシュ済み
        // 第2話: 7日以内キャッシュ済み -> スキップ
        // 第3話: 未キャッシュ -> STANDARD_TIMEOUT_MS で取得
        // 第4話: 7日経過キャッシュ -> SHORT_TIMEOUT_MS で取得
        // 第5話: 7日以内キャッシュ済み -> スキップ
        // 第6話: 未キャッシュ -> STANDARD_TIMEOUT_MS で取得
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 6,
          cachedCount: 5,
          cachedDownloadedAt: (idx) => {
            if (idx === 4) return eightDaysAgo;
            return new Date().toISOString();
          },
        });

        // 第3話と第6話を未キャッシュ（bodyHtml = null）にする
        await db.execute(
          "UPDATE chapters SET body_html = NULL WHERE chapter_index IN (3, 6);",
        );

        const httpClient = createMockHttpClient();
        const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 先読みを最後まで完了させる
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 6);
        });

        // getHtml が呼ばれたのは第3話、第4話、第6話のみ（第2話と第5話はスキップ）
        expect(getHtmlSpy).toHaveBeenCalledTimes(3);

        // 第4話は SHORT_TIMEOUT_MS で呼ばれていること
        const ch4Call = getHtmlSpy.mock.calls.find(
          (call) =>
            call[0].url.includes("ep-4") ||
            call[0].url.includes("1177354054881162329"),
        );
        expect(ch4Call?.[0].timeoutMs).toBe(SHORT_TIMEOUT_MS);

        // 第3話は STANDARD_TIMEOUT_MS で呼ばれていること
        const ch3Call = getHtmlSpy.mock.calls.find(
          (call) =>
            call[0].url.includes("ep-3") ||
            call[0].url.includes("1177354054881162328"),
        );
        expect(ch3Call?.[0].timeoutMs).toBe(STANDARD_TIMEOUT_MS);
      });

      it("先読み実行中に goToChapter で別話へ移動した場合、進行中の先読みが Abort され、新話数を起点として先読みが再開されること (AC-RD-12)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        // 全8話、第1話・第3話キャッシュ済み
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 8,
          cachedCount: 3,
        });

        const httpClient = createMockHttpClient();
        const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 第1話表示後、初期インターバル中に goToChapter(3)
        await act(async () => {
          await result.current.goToChapter(3);
        });

        expect(result.current.chapterIndex).toBe(3);
        getHtmlSpy.mockClear();

        // 1.5秒進める -> 新起点第4話取得
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });

        const ch4 = await chapterRepo.getChapter(seeded.id, 4);
        expect(ch4?.bodyHtml).not.toBeNull();
      });

      it("先読み実行中にコンポーネントがアンマウントされた場合、直ちに Abort され処理が安全に停止すること (AC-RD-12)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 5,
          cachedCount: 1,
        });

        const httpClient = createMockHttpClient();
        const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

        const { unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });

        // アンマウント
        unmount();

        // タイマーを進める
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 5);
        });

        // アンマウント後は先読みが実行されないこと
        expect(getHtmlSpy).not.toHaveBeenCalled();
        const ch2 = await chapterRepo.getChapter(seeded.id, 2);
        expect(ch2?.bodyHtml).toBeNull();
      });

      it("先読み中の通信失敗・例外が発生しても、読書画面にエラーを表示せず読書を継続でき、次話以降の先読みが継続されること (AC-RD-12)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 4,
          cachedCount: 1,
        });

        const httpClient = new MockHttpClient();
        // 第2話は通信失敗、第3話以降は成功
        httpClient.setResponse(
          /kakuyomu\.jp\/works\/.*\/episodes\/(?:1177354054881162327|ep-2)/,
          () => {
            throw new Error("HTTP 500: Server Error");
          },
        );
        httpClient.setResponse(
          /kakuyomu\.jp\/works\/.*\/episodes\/(?:1177354054881162328|ep-3)/,
          {
            status: 200,
            headers: {},
            html: episodeContentHtml,
          },
        );

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 1.5秒進める -> 第2話取得試行（失敗）
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });

        // 読書中画面にエラーが波及しないこと
        expect(result.current.error).toBeNull();
        const ch2 = await chapterRepo.getChapter(seeded.id, 2);
        expect(ch2?.bodyHtml).toBeNull();

        // さらに 1.5秒進める -> 第3話取得試行（成功）
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });

        expect(result.current.error).toBeNull();
        const ch3 = await chapterRepo.getChapter(seeded.id, 3);
        expect(ch3?.bodyHtml).not.toBeNull();
      });

      it("現在話が最終話（先読み対象話が存在しない場合）、先読みは実行されないこと", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
        });

        const httpClient = createMockHttpClient();
        const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }), // 最終話
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 5);
        });

        expect(getHtmlSpy).not.toHaveBeenCalled();
      });

      it("先読みループ中に chapterRepository.getChapter が例外を投げた場合、console.warn で警告され画面エラーにならないこと", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });

        const consoleWarnSpy = vi
          .spyOn(console, "warn")
          .mockImplementation(() => {});

        const httpClient = createMockHttpClient();

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: new SqlSettingsRepository(db),
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 先読み時の getChapter で例外を投げる
        vi.spyOn(chapterRepo, "getChapter").mockRejectedValueOnce(
          new Error("DB Connection Lost"),
        );

        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });

        expect(consoleWarnSpy).toHaveBeenCalledWith(
          "[useReader] Prefetch loop terminated unexpectedly",
          expect.any(Error),
        );
        expect(result.current.error).toBeNull();
        consoleWarnSpy.mockRestore();
      });

      it("先読み対象話が DB に存在しない場合（getChapter が null）、スキップされて以降の話が先読みされること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });

        const origGetChapter = chapterRepo.getChapter.bind(chapterRepo);
        const getChapterSpy = vi.spyOn(chapterRepo, "getChapter");
        // 第2話の getChapter のみ null を返すようにモック
        getChapterSpy.mockImplementation(async (novelId, idx) => {
          if (idx === 2) return null;
          return origGetChapter(novelId, idx);
        });

        const httpClient = createMockHttpClient();

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: new SqlSettingsRepository(db),
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 先読みを進める（第2話は null スキップ、第3話が取得される）
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS * 2);
        });

        getChapterSpy.mockRestore();
        const ch3 = await chapterRepo.getChapter(seeded.id, 3);
        expect(ch3?.bodyHtml).not.toBeNull();
      });

      it("先読み通信中に abort された場合、catch ブロックで静かに処理が中断すること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });

        const httpClient = new MockHttpClient();
        let abortPromiseReject: (() => void) | undefined;
        httpClient.setResponse(
          /kakuyomu\.jp\/works\/.*\/episodes\/.*/,
          (options) => {
            return new Promise((_resolve, reject) => {
              options.signal?.addEventListener("abort", () => {
                reject(options.signal?.reason ?? new Error("Aborted"));
              });
              abortPromiseReject = () => reject(new Error("Manual abort"));
            });
          },
        );

        const consoleWarnSpy = vi
          .spyOn(console, "warn")
          .mockImplementation(() => {});

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 初期インターバル経過し、第2話の通信が開始される
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });

        // 通信中にアンマウント（これにより signal.abort() が呼ばれる）
        unmount();

        expect(consoleWarnSpy).not.toHaveBeenCalled();
        consoleWarnSpy.mockRestore();
        abortPromiseReject?.();
      });

      it("表示開始時に対象作品の novel.hasNewUpdate === true の場合 clearNewUpdate が呼び出されること (AC-RD-11)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
        });

        // has_new_update = 1 に設定
        await db.execute("UPDATE novels SET has_new_update = 1 WHERE id = ?", [
          seeded.id,
        ]);

        const clearSpy = vi.spyOn(novelRepo, "clearNewUpdate");

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        expect(clearSpy).toHaveBeenCalledWith(seeded.id);
      });
    });
  });

  describe("クラウド同期連携 (AC-RD-14)", () => {
    it("goToChapter による話数変更時に syncEngine.notifyChanged が呼び出されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
      };
      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      mockSyncEngine.notifyChanged.mockClear();

      await act(async () => {
        const success = await result.current.goToChapter(2);
        expect(success).toBe(true);
      });

      expect(mockSyncEngine.notifyChanged).toHaveBeenCalled();
    });

    it("loadInitialData で未読エピソードを開いて既読更新されたとき、syncEngine.notifyChanged が呼び出されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      // 第1話を未読にしておく
      await db.execute(
        "UPDATE chapters SET is_read = 0 WHERE novel_id = ? AND chapter_index = 1",
        [seeded.id],
      );

      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
      };
      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockSyncEngine.notifyChanged).toHaveBeenCalled();
    });

    it("loadInitialData で対象話が既読済みかつ bookmarkChapterIndex が異なる場合、しおり更新後に syncEngine.notifyChanged が呼び出されること (R1-18)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      // 第1話・第2話とも既読済みにしておき、しおりだけ第1話のまま第2話を開く
      await db.execute("UPDATE chapters SET is_read = 1 WHERE novel_id = ?", [
        seeded.id,
      ]);
      await novelRepo.updateBookmark(seeded.id, 1, 0.2);

      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
      };
      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockSyncEngine.notifyChanged).toHaveBeenCalledTimes(1);
    });

    it("fetchNovelFromUrl でしおり更新後に syncEngine.notifyChanged が呼び出されること (R1-18)", async () => {
      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
      };
      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () =>
          useReader({
            initialWorkUrl: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}`,
          }),
        {
          wrapper: createWrapper({
            httpClient,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      mockSyncEngine.notifyChanged.mockClear();

      await act(async () => {
        await result.current.fetchNovelFromUrl();
      });

      expect(result.current.novel).not.toBeNull();
      expect(mockSyncEngine.notifyChanged).toHaveBeenCalled();
    });

    it("flushBookmark 呼び出し時に syncEngine.notifyChanged が呼び出されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
      };
      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      mockSyncEngine.notifyChanged.mockClear();

      act(() => {
        void result.current.updateScrollProgress(0.4);
      });

      await act(async () => {
        await result.current.flushBookmark();
      });

      expect(mockSyncEngine.notifyChanged).toHaveBeenCalled();
    });

    it("syncEngine が未設定（undefined）でもエラーなく動作すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });
      const httpClient = createMockHttpClient();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            syncEngine: undefined,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        const success = await result.current.goToChapter(2);
        expect(success).toBe(true);
      });

      expect(result.current.chapterIndex).toBe(2);
    });
  });

  describe("ページ送りモード・ページネーション状態管理 (v0.4 Issue #122, #150)", () => {
    describe("resolveEffectivePagingMode", () => {
      it("横書き（horizontal-tb）の場合、pagingMode に関わらず常に 'scroll' を返すこと (AC-RD-15, v0.5 Issue #168, #173)", () => {
        expect(resolveEffectivePagingMode("paged", "horizontal-tb")).toBe(
          "scroll",
        );
        expect(resolveEffectivePagingMode("scroll", "horizontal-tb")).toBe(
          "scroll",
        );
        expect(resolveEffectivePagingMode("auto", "horizontal-tb")).toBe(
          "scroll",
        );
      });

      it("縦書き（vertical-rl）かつ pagingMode が 'paged' または 'auto' の場合、'paged' を返すこと (AC-RD-15)", () => {
        expect(resolveEffectivePagingMode("paged", "vertical-rl")).toBe(
          "paged",
        );
        expect(resolveEffectivePagingMode("auto", "vertical-rl")).toBe("paged");
      });

      it("縦書き（vertical-rl）かつ pagingMode が 'scroll' の場合、'scroll' を返すこと (AC-RD-15)", () => {
        expect(resolveEffectivePagingMode("scroll", "vertical-rl")).toBe(
          "scroll",
        );
      });

      it("想定外の pagingMode 値が渡された場合、組み方向判定にフォールバックすること", () => {
        expect(
          resolveEffectivePagingMode(
            "invalid" as unknown as ReaderPagingMode,
            "vertical-rl",
          ),
        ).toBe("paged");
        expect(
          resolveEffectivePagingMode(
            "invalid" as unknown as ReaderPagingMode,
            "horizontal-tb",
          ),
        ).toBe("scroll");
      });
    });

    describe("calculateProgressFromPage", () => {
      it("totalPages が 1 以下の場合は 0 を返すこと", () => {
        expect(calculateProgressFromPage(1, 1)).toBe(0);
        expect(calculateProgressFromPage(1, 0)).toBe(0);
        expect(calculateProgressFromPage(1, -5)).toBe(0);
      });

      it("totalPages > 1 の場合、(currentPage - 1) / (totalPages - 1) で進捗率を算出すること", () => {
        expect(calculateProgressFromPage(1, 5)).toBe(0);
        expect(calculateProgressFromPage(3, 5)).toBe(0.5);
        expect(calculateProgressFromPage(5, 5)).toBe(1);
      });

      it("currentPage が範囲外の場合は [1, totalPages] にクランプして算出すること", () => {
        expect(calculateProgressFromPage(0, 5)).toBe(0);
        expect(calculateProgressFromPage(-10, 5)).toBe(0);
        expect(calculateProgressFromPage(100, 5)).toBe(1);
      });
    });

    describe("calculatePageFromProgress", () => {
      it("totalPages が 1 以下の場合は常に 1 を返すこと", () => {
        expect(calculatePageFromProgress(0.5, 1)).toBe(1);
        expect(calculatePageFromProgress(0.5, 0)).toBe(1);
        expect(calculatePageFromProgress(0.5, -5)).toBe(1);
      });

      it("進捗率から対応するページ番号を復元できること", () => {
        expect(calculatePageFromProgress(0, 5)).toBe(1);
        expect(calculatePageFromProgress(0.5, 5)).toBe(3);
        expect(calculatePageFromProgress(1, 5)).toBe(5);
        expect(calculatePageFromProgress(0.5, 11)).toBe(6);
      });

      it("進捗率が範囲外または非数の場合はクランプして復元すること", () => {
        expect(calculatePageFromProgress(-0.5, 5)).toBe(1);
        expect(calculatePageFromProgress(1.5, 5)).toBe(5);
        expect(calculatePageFromProgress(Number.NaN, 5)).toBe(1);
      });
    });

    describe("useReader による pagingMode / effectivePagingMode 状態管理", () => {
      it("settingsRepository から保存された pagingMode を初期読み込みできること", async () => {
        const db = await resetTestDb();
        const settingsRepo = new SqlSettingsRepository(db);
        await settingsRepo.updateReaderSettings({ pagingMode: "paged" });

        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.pagingMode).toBe("paged");
        expect(result.current.effectivePagingMode).toBe("paged");
      });

      it("settingsRepository の pagingMode が未設定の場合は初期値 'auto' となること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.pagingMode).toBe("auto");
        // デフォルト縦書き vertical-rl のため effectivePagingMode は paged
        expect(result.current.effectivePagingMode).toBe("paged");
      });

      it("changePagingMode を呼び出して pagingMode を変更し settingsRepository に永続化できること", async () => {
        const db = await resetTestDb();
        const settingsRepo = new SqlSettingsRepository(db);
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
          await result.current.changePagingMode("scroll");
        });

        expect(result.current.pagingMode).toBe("scroll");
        expect(result.current.effectivePagingMode).toBe("scroll");

        const updatedSettings = await settingsRepo.getReaderSettings();
        expect(updatedSettings.pagingMode).toBe("scroll");
      });

      it("changePagingMode 時に settingsRepository.updateReaderSettings が失敗した場合、error がセットされること", async () => {
        const db = await resetTestDb();
        const settingsRepo = new SqlSettingsRepository(db);
        vi.spyOn(settingsRepo, "updateReaderSettings").mockRejectedValueOnce(
          new Error("DB更新エラー"),
        );

        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
          await result.current.changePagingMode("paged");
        });

        expect(result.current.error).toBe("DB更新エラー");
      });

      it("組み方向（toggleWritingMode）を変更した際、pagingMode が 'auto' であれば effectivePagingMode が連動して切り替わること (AC-RD-15)", async () => {
        const db = await resetTestDb();
        const settingsRepo = new SqlSettingsRepository(db);
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.writingMode).toBe("vertical-rl");
        expect(result.current.pagingMode).toBe("auto");
        expect(result.current.effectivePagingMode).toBe("paged");

        await act(async () => {
          await result.current.toggleWritingMode();
        });

        expect(result.current.writingMode).toBe("horizontal-tb");
        expect(result.current.effectivePagingMode).toBe("scroll");

        await act(async () => {
          await result.current.toggleWritingMode();
        });

        expect(result.current.writingMode).toBe("vertical-rl");
        expect(result.current.effectivePagingMode).toBe("paged");
      });

      it("pagingMode が 'paged' であっても横書き（horizontal-tb）時は effectivePagingMode が 'scroll' 固定となること (v0.5 Issue #168, #173)", async () => {
        const db = await resetTestDb();
        const settingsRepo = new SqlSettingsRepository(db);
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "paged",
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.writingMode).toBe("horizontal-tb");
        expect(result.current.pagingMode).toBe("paged");
        expect(result.current.effectivePagingMode).toBe("scroll");
      });
    });

    describe("ページネーション操作・進捗率相互変換 (AC-RD-20)", () => {
      it("初期状態では currentPage = 1, totalPages = 1 であること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.currentPage).toBe(1);
        expect(result.current.totalPages).toBe(1);
      });

      it("setTotalPages で総ページ数を設定でき、1未満の値や非数は 1 にクランプされること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(10);
        });
        expect(result.current.totalPages).toBe(10);

        act(() => {
          result.current.setTotalPages(0);
        });
        expect(result.current.totalPages).toBe(1);

        act(() => {
          result.current.setTotalPages(-5);
        });
        expect(result.current.totalPages).toBe(1);

        act(() => {
          result.current.setTotalPages(Number.NaN);
        });
        expect(result.current.totalPages).toBe(1);
      });

      it("setTotalPages で currentPage が総ページ数を超えた場合、総ページ数にクランプされること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(10);
        });
        act(() => {
          result.current.goToPage(8);
        });
        expect(result.current.currentPage).toBe(8);

        act(() => {
          result.current.setTotalPages(5);
        });
        expect(result.current.currentPage).toBe(5);
        expect(result.current.totalPages).toBe(5);
      });

      it("goToPage で指定ページへ遷移し、進捗率が正しく算出されてしおりが更新されること (AC-RD-20)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(5);
        });

        // 5ページ中の3ページ目: (3 - 1) / (5 - 1) = 2 / 4 = 0.5
        await act(async () => {
          result.current.goToPage(3);
        });

        expect(result.current.currentPage).toBe(3);
        expect(result.current.scrollProgress).toBe(0.5);

        await waitFor(async () => {
          const reloadedNovel = await novelRepo.getNovelById(seeded.id);
          expect(reloadedNovel?.bookmarkChapterIndex).toBe(1);
          expect(reloadedNovel?.bookmarkScrollProgress).toBe(0.5);
        });
      });

      it("goToPage で第1ページ（1）に遷移した場合、進捗率は 0.0 となること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(5);
        });

        await act(async () => {
          result.current.goToPage(1);
        });

        expect(result.current.currentPage).toBe(1);
        expect(result.current.scrollProgress).toBe(0);
      });

      it("goToPage で最終ページに遷移した場合、進捗率は 1.0 となること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(5);
        });

        await act(async () => {
          result.current.goToPage(5);
        });

        expect(result.current.currentPage).toBe(5);
        expect(result.current.scrollProgress).toBe(1.0);
      });

      it("totalPages が 1 の場合、goToPage の進捗率は常に 0.0 となること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(1);
        });

        await act(async () => {
          result.current.goToPage(1);
        });

        expect(result.current.currentPage).toBe(1);
        expect(result.current.scrollProgress).toBe(0);
      });

      it("goToPage で範囲外の値（1未満・超過・NaN）が渡された場合、[1, totalPages] にクランプされること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(5);
        });

        await act(async () => {
          result.current.goToPage(0);
        });
        expect(result.current.currentPage).toBe(1);

        await act(async () => {
          result.current.goToPage(-10);
        });
        expect(result.current.currentPage).toBe(1);

        await act(async () => {
          result.current.goToPage(100);
        });
        expect(result.current.currentPage).toBe(5);

        await act(async () => {
          result.current.goToPage(Number.NaN);
        });
        expect(result.current.currentPage).toBe(1);
      });

      it("nextPage で次のページへ進み、最終ページではそれ以上進まないこと", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(3);
        });

        await act(async () => {
          result.current.nextPage();
        });
        expect(result.current.currentPage).toBe(2);

        await act(async () => {
          result.current.nextPage();
        });
        expect(result.current.currentPage).toBe(3);

        await act(async () => {
          result.current.nextPage();
        });
        expect(result.current.currentPage).toBe(3);
      });

      it("prevPage で前のページへ戻り、第1ページではそれ以上戻らないこと", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo);

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(3);
        });

        await act(async () => {
          result.current.goToPage(3);
        });
        expect(result.current.currentPage).toBe(3);

        await act(async () => {
          result.current.prevPage();
        });
        expect(result.current.currentPage).toBe(2);

        await act(async () => {
          result.current.prevPage();
        });
        expect(result.current.currentPage).toBe(1);

        await act(async () => {
          result.current.prevPage();
        });
        expect(result.current.currentPage).toBe(1);
      });
    });

    describe("しおり進捗率の復元とページネーション連動 (AC-RD-20)", () => {
      it("保存されたしおり進捗率（initialScrollProgress > 0）が存在する場合、初回 setTotalPages 時に対応するページ番号へ復元されること (AC-RD-20)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.5,
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.initialScrollProgress).toBe(0.5);
        expect(result.current.scrollProgress).toBe(0.5);

        // 総ページ数 11 の場合: Math.round(0.5 * (11 - 1)) + 1 = 5 + 1 = 6 ページ
        act(() => {
          result.current.setTotalPages(11);
        });

        expect(result.current.currentPage).toBe(6);
      });

      it("保存されたしおり進捗率（initialScrollProgress > 0）が存在し、初回 setTotalPages(1) の場合、currentPage = 1 に復元されること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.5,
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.initialScrollProgress).toBe(0.5);

        // 総ページ数 1 の場合: validTotal <= 1 のため 1 に復元
        act(() => {
          result.current.setTotalPages(1);
        });

        expect(result.current.currentPage).toBe(1);
      });

      it("初回 setTotalPages 後に再度 setTotalPages が呼ばれた場合は初期進捗率による復元を行わず、現在のページ位置を維持すること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.5,
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(11);
        });
        expect(result.current.currentPage).toBe(6);

        // ユーザーがページ 7 へ移動
        await act(async () => {
          result.current.goToPage(7);
        });
        expect(result.current.currentPage).toBe(7);

        // ウィンドウリサイズ等で再度 setTotalPages が呼ばれても、現在のページ 7 を維持（初期進捗率 0.5 で 6 に戻らない）
        act(() => {
          result.current.setTotalPages(15);
        });
        expect(result.current.currentPage).toBe(7);
      });

      it("リーダー再遷移時などユーザーがページ操作を行う前に複数回 setTotalPages が呼ばれた場合（初回仮計測後に確定総ページ数が通知された場合）、常に保存済み進捗率に対応する正しいページ番号へ復元され、1ページ目や最終ページに化けないこと (R1-26, AC-RD-20)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.5,
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.initialScrollProgress).toBe(0.5);

        // 1. 初期未確定時（例: 総ページ数 1）
        act(() => {
          result.current.setTotalPages(1);
        });
        expect(result.current.currentPage).toBe(1);

        // 2. スロット幅未確定による過大仮計測時（例: 総ページ数 21 -> 11ページ）
        act(() => {
          result.current.setTotalPages(21);
        });
        expect(result.current.currentPage).toBe(11);

        // 3. レイアウト・フォント確定後の本来の総ページ数（例: 総ページ数 11）
        // まだユーザーは goToPage を呼んでいないため、11ページへのクランプ（最終ページ化け）ではなく、
        // 進捗率 0.5 に対応する 6 ページ目（Math.round(0.5 * 10) + 1 = 6）へ正確に再復元されること
        act(() => {
          result.current.setTotalPages(11);
        });
        expect(result.current.currentPage).toBe(6);
      });

      it("保存されたしおり進捗率が 0.0 の場合、初回 setTotalPages 時も currentPage = 1 を維持すること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(10);
        });
        expect(result.current.currentPage).toBe(1);
      });

      it("別話を開いた場合（targetNovel.bookmarkChapterIndex !== targetIndex）、currentPage = 1, initialScrollProgress = 0, scrollProgress = 0 となること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.8,
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.currentPage).toBe(1);
        expect(result.current.initialScrollProgress).toBe(0);
        expect(result.current.scrollProgress).toBe(0);

        act(() => {
          result.current.setTotalPages(10);
        });
        expect(result.current.currentPage).toBe(1);
      });

      it("goToChapter で次話へ遷移した際、currentPage = 1, totalPages = 1, initialScrollProgress = 0, scrollProgress = 0 にリセットされること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.5,
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        act(() => {
          result.current.setTotalPages(11);
        });
        expect(result.current.currentPage).toBe(6);

        await act(async () => {
          const success = await result.current.goToChapter(2);
          expect(success).toBe(true);
        });

        expect(result.current.currentPage).toBe(1);
        expect(result.current.totalPages).toBe(1);
        expect(result.current.initialScrollProgress).toBe(0);
        expect(result.current.scrollProgress).toBe(0);

        act(() => {
          result.current.setTotalPages(8);
        });
        expect(result.current.currentPage).toBe(1);
      });

      it("goToChapter に startAt: 'end' を指定した場合、initialScrollProgress が 1.0 に設定され、setTotalPages 時に最終ページへ設定されること (R1-07)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
        });

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
          const success = await result.current.goToChapter(1, {
            startAt: "end",
          });
          expect(success).toBe(true);
        });

        expect(result.current.chapterIndex).toBe(1);
        expect(result.current.initialScrollProgress).toBe(1.0);
        expect(result.current.scrollProgress).toBe(1.0);

        // 総ページ数が計測されたら最終ページ（totalPages）に設定されること
        act(() => {
          result.current.setTotalPages(5);
        });
        expect(result.current.currentPage).toBe(5);
        expect(result.current.totalPages).toBe(5);
      });
    });

    describe("先読み（Prefetch）直列化とアンマウント保護 (R1-29)", () => {
      it("先読み実行中に連続して goToChapter が呼ばれた場合、前回の先読み完了を待ってから新エピソードの先読みが直列実行されること (R1-29)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 5,
          cachedCount: 2, // 1話・2話はキャッシュ済み、3話以降は未キャッシュ
        });

        let notifyFirstPrefetchStarted!: () => void;
        const onFirstPrefetchStarted = new Promise<void>((r) => {
          notifyFirstPrefetchStarted = r;
        });
        let unblockPrefetch!: () => void;
        const prefetchBlocker = new Promise<void>((r) => {
          unblockPrefetch = r;
        });
        let getHtmlCalls = 0;

        const customHttpClient: HttpClientBridge = {
          getHtml: async (options) => {
            getHtmlCalls += 1;
            if (getHtmlCalls === 1) {
              notifyFirstPrefetchStarted();
              await prefetchBlocker;
            }
            return {
              status: 200,
              url: options.url,
              headers: {},
              html: "<html><body><div class='widget-episodeBody'>第3話本文</div></body></html>",
            };
          },
        };

        vi.useFakeTimers();
        let unmountHook: (() => void) | undefined;
        try {
          const { result, unmount } = renderHook(
            () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
            {
              wrapper: createWrapper({
                novelRepository: novelRepo,
                chapterRepository: chapterRepo,
                httpClient: customHttpClient,
              }),
            },
          );
          unmountHook = unmount;

          await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(result.current.isLoading).toBe(false);

          // 1.5秒進めて先読みが第3話の HTTP リクエストでブロックされた状態にする
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
          });
          await onFirstPrefetchStarted;
          expect(getHtmlCalls).toBe(1);

          // 第2話へ遷移（goToChapter(2) 完了時に第2話の startPrefetch が走り、ブロック中の先行先読みを直列待機する）
          await act(async () => {
            const success = await result.current.goToChapter(2);
            expect(success).toBe(true);
          });

          // 先行先読みのブロック中は 1.5秒経過しても新先読みが開始されないこと（await previousPromise の直列待機検証）
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
          });
          expect(getHtmlCalls).toBe(1);

          // 先行先読みのブロックを解除し、直列化待機を通過させて新先読みの 1.5秒待機へ進める
          await act(async () => {
            unblockPrefetch();
            await Promise.resolve();
            await Promise.resolve();
          });
          expect(getHtmlCalls).toBe(1);

          // 先行先読み完了後、1.5秒経過で後続エピソードの先読みが直列開始されること
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
          });
          expect(getHtmlCalls).toBe(2);

          expect(result.current.chapterIndex).toBe(2);
          unmount();
        } finally {
          unblockPrefetch();
          unmountHook?.();
          vi.useRealTimers();
        }
      });

      it("loadInitialData の本文取得中にアンマウントされた場合、DB 更新処理がスキップされること (R1-29)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");

        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 0, // 未キャッシュ（通信発生）
          bookmarkChapterIndex: null, // しおりなし（ロード完了時は updateBookmark が走る）
        });

        let unblockFetch!: () => void;
        const fetchBlocker = new Promise<void>((r) => {
          unblockFetch = r;
        });
        let hasFetchStarted = false;

        const mockHttpClient = new MockHttpClient();
        mockHttpClient.setResponse(
          `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}/episodes/${KAKUYOMU_EPISODE_IDS[0]}`,
          async () => {
            hasFetchStarted = true;
            await fetchBlocker;
            return {
              status: 200,
              url: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}/episodes/${KAKUYOMU_EPISODE_IDS[0]}`,
              headers: {},
              html: "<html><body><div class='widget-episodeBody'>本文</div></body></html>",
            };
          },
        );

        const { unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient: mockHttpClient,
            }),
          },
        );

        // ServiceProvider 初期化完了と HTTP 通信開始を waitFor（act 内）で待機
        await waitFor(() => {
          expect(hasFetchStarted).toBe(true);
        });

        // 通信待機中にアンマウント
        await act(async () => {
          unmount();
          unblockFetch();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        // アンマウント後の不要な DB 書き込みがスキップされること
        expect(updateBookmarkSpy).not.toHaveBeenCalled();
      });

      it("先行先読みタスクの待機中にアンマウントされた場合、新先読みが安全に中断されること (R1-29)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);

        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 5,
          cachedCount: 2,
        });

        let notifyPrefetchStarted!: () => void;
        const onPrefetchStarted = new Promise<void>((r) => {
          notifyPrefetchStarted = r;
        });
        let unblockPrefetch!: () => void;
        const prefetchBlocker = new Promise<void>((r) => {
          unblockPrefetch = r;
        });
        let prefetchCalls = 0;

        const customHttpClient: HttpClientBridge = {
          getHtml: async (options) => {
            prefetchCalls += 1;
            notifyPrefetchStarted();
            await prefetchBlocker;
            return {
              status: 200,
              url: options.url,
              headers: {},
              html: "<html><body><div class='widget-episodeBody'>第3話本文</div></body></html>",
            };
          },
        };

        vi.useFakeTimers();
        let unmountHook: (() => void) | undefined;
        try {
          const { result, unmount } = renderHook(
            () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
            {
              wrapper: createWrapper({
                novelRepository: novelRepo,
                chapterRepository: chapterRepo,
                httpClient: customHttpClient,
              }),
            },
          );
          unmountHook = unmount;

          await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(result.current.isLoading).toBe(false);

          // 1.5秒進めて第3話の先読みがブロックされた状態にする
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
          });
          await onPrefetchStarted;
          expect(prefetchCalls).toBe(1);

          // 第2話へ遷移して新先読みを開始（ブロック中の先行タスクを await previousPromise で待機中）
          await act(async () => {
            await result.current.goToChapter(2);
          });

          // 先行タスク待機中の状態でアンマウント（signal.aborted = true になる）
          unmount();

          // 先行ブロック解除後も新先読みが開始されないこと
          await act(async () => {
            unblockPrefetch();
            await vi.advanceTimersByTimeAsync(1600);
          });
          expect(prefetchCalls).toBe(1);
        } finally {
          unblockPrefetch();
          unmountHook?.();
          vi.useRealTimers();
        }
      });

      it("startPrefetch が httpClient.getHtml に AbortSignal を伝播し、getHtml 解決前に abort された場合は saveChapterBody を呼び出さないこと (R2-13)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const saveBodySpy = vi.spyOn(chapterRepo, "saveChapterBody");

        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });

        let receivedSignal: AbortSignal | undefined;
        let notifyGetHtmlStarted!: () => void;
        const onGetHtmlStarted = new Promise<void>((r) => {
          notifyGetHtmlStarted = r;
        });
        let resolveGetHtml!: () => void;
        const getHtmlGate = new Promise<void>((r) => {
          resolveGetHtml = r;
        });

        const customHttpClient: HttpClientBridge = {
          getHtml: async (options) => {
            receivedSignal = options.signal;
            notifyGetHtmlStarted();
            await getHtmlGate;
            return {
              status: 200,
              url: options.url,
              headers: {},
              html: "<html><body><div class='widget-episodeBody'>第2話本文</div></body></html>",
            };
          },
        };

        vi.useFakeTimers();
        let unmountHook: (() => void) | undefined;
        try {
          const { result, unmount } = renderHook(
            () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
            {
              wrapper: createWrapper({
                novelRepository: novelRepo,
                chapterRepository: chapterRepo,
                httpClient: customHttpClient,
              }),
            },
          );
          unmountHook = unmount;

          await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(result.current.isLoading).toBe(false);
          saveBodySpy.mockClear();

          // 1.5秒進めて第2話の先読みリクエストを開始させる
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
          });
          await onGetHtmlStarted;
          expect(receivedSignal).toBeDefined();
          expect(receivedSignal?.aborted).toBe(false);

          // getHtml が解決する前にアンマウントして abort させる
          unmount();
          expect(receivedSignal?.aborted).toBe(true);

          // getHtml を正常解決させる（abort 済みのため saveChapterBody はスキップされること）
          await act(async () => {
            resolveGetHtml();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
          });

          expect(saveBodySpy).not.toHaveBeenCalled();
        } finally {
          resolveGetHtml();
          unmountHook?.();
          vi.useRealTimers();
        }
      });

      it("goToChapter で前話末尾遷移（startAt: 'end'）した直後にルーター同期で chapterIndex プロパティが更新されても、計測済みの末尾ページ位置（currentPage / totalPages）がリセットされないこと (R2-04)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);

        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
        });

        const { result, rerender } = renderHook(
          ({ chapterIdx }: { chapterIdx: number }) =>
            useReader({ novelId: seeded.id, chapterIndex: chapterIdx }),
          {
            initialProps: { chapterIdx: 2 },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
          expect(result.current.chapterIndex).toBe(2);
        });

        // 前話へ末尾開始（startAt: "end"）で遷移し、ReaderView のページ数計測（setTotalPages(3)）を実行
        await act(async () => {
          await result.current.goToChapter(1, { startAt: "end" });
        });
        act(() => {
          result.current.setTotalPages(3);
        });
        expect(result.current.totalPages).toBe(3);
        expect(result.current.currentPage).toBe(3);

        // ReaderContainer の router.navigateToReader による URL パラメータ（chapterIndex）同期をシミュレート
        rerender({ chapterIdx: 1 });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(result.current.chapterIndex).toBe(1);
        expect(result.current.totalPages).toBe(3);
        expect(result.current.currentPage).toBe(3);
      });
    });

    describe("しおり保護・画面ロック即時フラッシュ・クラウド同期競合検知 (Issue #342)", () => {
      it("未操作のまま flushBookmark() を呼び出しても updateBookmark および syncEngine.notifyChanged が実行されないこと", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
        });
        await novelRepo.updateBookmark(seeded.id, 1, 0.25);
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
        };

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        updateSpy.mockClear();
        mockSyncEngine.notifyChanged.mockClear();

        await act(async () => {
          await result.current.flushBookmark();
        });

        expect(updateSpy).not.toHaveBeenCalled();
        expect(mockSyncEngine.notifyChanged).not.toHaveBeenCalled();
      });

      it("updateScrollProgress の 300ms デバウンス保存完了時に syncEngine.notifyChanged が呼ばれ、その後の hidden 復帰で重複保存しないこと", async () => {
        vi.useFakeTimers();
        const originalVisibility = Object.getOwnPropertyDescriptor(
          document,
          "visibilityState",
        );
        try {
          const db = await resetTestDb();
          const novelRepo = new SqlNovelRepository(db);
          const chapterRepo = new SqlChapterRepository(db);
          const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
            chapterCount: 2,
            cachedCount: 2,
          });
          await novelRepo.updateBookmark(seeded.id, 1, 0);
          const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
          const mockSyncEngine = {
            notifyChanged: vi.fn().mockResolvedValue(undefined),
            subscribePullCompleted: vi.fn(() => () => {}),
          };

          const { result } = renderHook(
            () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
            {
              wrapper: createWrapper({
                novelRepository: novelRepo,
                chapterRepository: chapterRepo,
                syncEngine: mockSyncEngine as unknown as SyncEngine,
              }),
            },
          );

          await act(async () => {
            await vi.advanceTimersByTimeAsync(100);
          });
          expect(result.current.isLoading).toBe(false);

          updateSpy.mockClear();
          mockSyncEngine.notifyChanged.mockClear();

          act(() => {
            void result.current.updateScrollProgress(0.6);
          });
          await act(async () => {
            await vi.advanceTimersByTimeAsync(350);
          });

          expect(updateSpy).toHaveBeenCalledTimes(1);
          expect(updateSpy).toHaveBeenCalledWith(seeded.id, 1, 0.6);
          expect(mockSyncEngine.notifyChanged).toHaveBeenCalledTimes(1);

          // 300ms 保存済みのため hidden 移行時は追加保存しない
          updateSpy.mockClear();
          mockSyncEngine.notifyChanged.mockClear();
          act(() => {
            Object.defineProperty(document, "visibilityState", {
              value: "hidden",
              writable: true,
              configurable: true,
            });
            document.dispatchEvent(new Event("visibilitychange"));
          });
          await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(updateSpy).not.toHaveBeenCalled();
          expect(mockSyncEngine.notifyChanged).not.toHaveBeenCalled();
        } finally {
          if (originalVisibility) {
            Object.defineProperty(
              document,
              "visibilityState",
              originalVisibility,
            );
          }
          vi.useRealTimers();
        }
      });

      it("300ms デバウンス待機中に visibilityState === 'hidden' になったとき即時フラッシュされ、未操作時の hidden では保存しないこと", async () => {
        vi.useFakeTimers();
        const originalVisibility = Object.getOwnPropertyDescriptor(
          document,
          "visibilityState",
        );
        try {
          const db = await resetTestDb();
          const novelRepo = new SqlNovelRepository(db);
          const chapterRepo = new SqlChapterRepository(db);
          const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
            chapterCount: 2,
            cachedCount: 2,
          });
          await novelRepo.updateBookmark(seeded.id, 1, 0);
          const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
          const mockSyncEngine = {
            notifyChanged: vi.fn().mockResolvedValue(undefined),
            subscribePullCompleted: vi.fn(() => () => {}),
          };

          const { result } = renderHook(
            () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
            {
              wrapper: createWrapper({
                novelRepository: novelRepo,
                chapterRepository: chapterRepo,
                syncEngine: mockSyncEngine as unknown as SyncEngine,
              }),
            },
          );

          await act(async () => {
            await vi.advanceTimersByTimeAsync(100);
          });
          updateSpy.mockClear();
          mockSyncEngine.notifyChanged.mockClear();

          // 未操作時の hidden では保存しない
          act(() => {
            Object.defineProperty(document, "visibilityState", {
              value: "hidden",
              writable: true,
              configurable: true,
            });
            document.dispatchEvent(new Event("visibilitychange"));
          });
          await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(updateSpy).not.toHaveBeenCalled();

          // ページ移動後の 300ms 待機中に hidden になると即時フラッシュされる
          act(() => {
            void result.current.updateScrollProgress(0.8);
          });
          expect(updateSpy).not.toHaveBeenCalled();

          await act(async () => {
            Object.defineProperty(document, "visibilityState", {
              value: "hidden",
              writable: true,
              configurable: true,
            });
            document.dispatchEvent(new Event("visibilitychange"));
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(updateSpy).toHaveBeenCalledTimes(1);
          expect(updateSpy).toHaveBeenCalledWith(seeded.id, 1, 0.8);
          expect(mockSyncEngine.notifyChanged).toHaveBeenCalledTimes(1);
        } finally {
          if (originalVisibility) {
            Object.defineProperty(
              document,
              "visibilityState",
              originalVisibility,
            );
          }
          vi.useRealTimers();
        }
      });

      it("registerActiveReaderHandler で他端末の話数へ進んだしおりを検知したとき bookmarkConflict が設定され、移動・維持で解決できること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
        });
        await novelRepo.updateBookmark(seeded.id, 1, 0);
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, {
          lastReadAt: baseTs,
        });

        let activeHandler: ActiveReaderConflictHandler | null = null;
        let capturedListener:
          ((res: { pulled: boolean; mergedNovels: number }) => void) | null =
          null;
        const clearPendingSpy = vi.fn();
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn((listener) => {
            capturedListener = listener;
            return () => {};
          }),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {
                if (activeHandler === handler) {
                  activeHandler = null;
                }
              };
            },
          ),
          clearPendingConflictBookmark: clearPendingSpy,
        };

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.bookmarkConflict).toBeNull();
        expect(
          (
            activeHandler as ActiveReaderConflictHandler | null
          )?.getActiveNovelId(),
        ).toBe(seeded.id);

        // 競合なし時 resolveBookmarkConflict は false を返すこと
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
          expect(await result.current.resolveBookmarkConflict("keep")).toBe(
            false,
          );
        });

        // 古い lastReadAt や pulled: false は競合にならないこと
        await act(async () => {
          const action = activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: new Date(Date.now() - 120_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
          expect(action).toBe("apply");
          capturedListener?.({ pulled: false, mergedNovels: 0 });
        });
        expect(result.current.bookmarkConflict).toBeNull();

        // より新しい別話リモートしおりで conflict となり bookmarkConflict が設定されること
        const remoteTs1 = new Date(Date.now() - 30_000).toISOString();
        await act(async () => {
          const action = activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: remoteTs1,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
          expect(action).toBe("conflict");
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
              currentScrollProgress: 0,
              remoteScrollProgress: 0.4,
              remoteLastReadAt: remoteTs1,
            }),
          );
        });

        // subscribePullCompleted のみでは競合がクリアされないこと（責務分離）
        await act(async () => {
          capturedListener?.({ pulled: true, mergedNovels: 1 });
        });
        expect(result.current.bookmarkConflict).not.toBeNull();

        // 「移動する (move)」で第3話の進捗 0.4 まで復元遷移し、notifyChanged は呼ばず clearPendingConflictBookmark が呼ばれること
        mockSyncEngine.notifyChanged.mockClear();
        await act(async () => {
          const ok = await result.current.resolveBookmarkConflict("move");
          expect(ok).toBe(true);
        });
        expect(result.current.bookmarkConflict).toBeNull();
        expect(result.current.chapterIndex).toBe(3);
        expect(result.current.scrollProgress).toBe(0.4);
        expect(clearPendingSpy).toHaveBeenCalledWith(seeded.id);
        expect(mockSyncEngine.notifyChanged).not.toHaveBeenCalled();

        // 第3話表示中に第2話の競合を発生させ、「そのまま読む (keep)」で現在話と進捗を明示保存・通知すること
        const remoteTs2 = new Date(Date.now() - 10_000).toISOString();
        await act(async () => {
          const action = activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 2,
            remoteScrollProgress: 0.1,
            remoteLastReadAt: remoteTs2,
            remoteTotalChapters: 3,
            localChapterIndex: 3,
            localScrollProgress: 0.4,
            localLastReadAt: remoteTs1,
          });
          expect(action).toBe("conflict");
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 3,
              remoteChapterIndex: 2,
            }),
          );
        });

        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
        mockSyncEngine.notifyChanged.mockClear();
        clearPendingSpy.mockClear();

        await act(async () => {
          const ok = await result.current.resolveBookmarkConflict("keep");
          expect(ok).toBe(true);
        });
        expect(result.current.bookmarkConflict).toBeNull();
        expect(updateSpy).toHaveBeenCalledWith(seeded.id, 3, 0.4);
        expect(mockSyncEngine.notifyChanged).toHaveBeenCalledTimes(1);
        expect(clearPendingSpy).toHaveBeenCalledWith(seeded.id);
      });

      it("resolveBookmarkConflict('keep') 実行時は保留中の 300ms デバウンスタイマーを破棄し、DB 保存失敗時は false と error を返すこと", async () => {
        vi.useFakeTimers();
        try {
          const db = await resetTestDb();
          const novelRepo = new SqlNovelRepository(db);
          const chapterRepo = new SqlChapterRepository(db);
          const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
            chapterCount: 3,
            cachedCount: 3,
          });
          await novelRepo.updateBookmark(seeded.id, 1, 0);
          const baseTs = new Date(Date.now() - 120_000).toISOString();
          await novelRepo.updateSyncMetadata?.(seeded.id, {
            lastReadAt: baseTs,
          });

          let activeHandler: ActiveReaderConflictHandler | null = null;
          const mockSyncEngine = {
            notifyChanged: vi.fn().mockResolvedValue(undefined),
            subscribePullCompleted: vi.fn(() => () => {}),
            registerActiveReaderHandler: vi.fn(
              (handler: ActiveReaderConflictHandler) => {
                activeHandler = handler;
                return () => {};
              },
            ),
            clearPendingConflictBookmark: vi.fn(),
          };

          const { result } = renderHook(
            () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
            {
              wrapper: createWrapper({
                novelRepository: novelRepo,
                chapterRepository: chapterRepo,
                syncEngine: mockSyncEngine as unknown as SyncEngine,
              }),
            },
          );

          await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(result.current.isLoading).toBe(false);

          // スクロールで 300ms デバウンス待機中に競合検知 -> タイマーが破棄されること (R1-17)
          await act(async () => {
            void result.current.updateScrollProgress(0.45);
          });

          const remoteTs = new Date(Date.now() - 60_000).toISOString();
          await act(async () => {
            activeHandler?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0.5,
              remoteLastReadAt: remoteTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.45,
              localLastReadAt: baseTs,
            });
            await vi.advanceTimersByTimeAsync(20);
          });
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          );

          // keep を実行して DB 保存に失敗してもモーダルは維持され、再解決できること (R1-01)
          const updateSpy = vi
            .spyOn(novelRepo, "updateBookmark")
            .mockRejectedValueOnce(new Error("Keep save failed"));

          let keepResult = true;
          await act(async () => {
            keepResult = await result.current.resolveBookmarkConflict("keep");
          });
          expect(keepResult).toBe(false);
          expect(result.current.error).toContain("Keep save failed");
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          );
          expect(updateSpy).toHaveBeenCalledTimes(1);

          // 旧 300ms タイマーがキャンセルされているため追加呼び出しされないこと
          await act(async () => {
            await vi.advanceTimersByTimeAsync(400);
          });
          expect(updateSpy).toHaveBeenCalledTimes(1);
          updateSpy.mockRestore();
        } finally {
          vi.useRealTimers();
        }
      });

      it("resolveBookmarkConflict('move') 実行中は解決完了まで bookmarkConflict が維持され、二重実行が抑止されること (R1-01)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });
        await novelRepo.updateBookmark(seeded.id, 1, 0);
        const baseTs = new Date(Date.now() - 120_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

        const ch3 = await chapterRepo.getChapter(seeded.id, 3);
        expect(ch3).not.toBeNull();

        let resolveCh3Fetch:
          | ((res: {
              status: number;
              url: string;
              headers: Record<string, string>;
              html: string;
            }) => void)
          | null = null;
        const httpClient = createMockHttpClient();
        const getHtmlSpy = vi
          .spyOn(httpClient, "getHtml")
          .mockImplementation((options) => {
            if (options.url === ch3!.url) {
              return new Promise((resolve) => {
                resolveCh3Fetch = resolve;
              });
            }
            return Promise.resolve({
              status: 200,
              url: options.url,
              headers: {},
              html: "",
            });
          });

        let activeHandler: ActiveReaderConflictHandler | null = null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {};
            },
          ),
          clearPendingConflictBookmark: vi.fn(),
        };

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          );
        });

        let movePromise: Promise<boolean>;
        let secondCallResult = true;
        await act(async () => {
          movePromise = result.current.resolveBookmarkConflict("move");
          // 非同期処理進行中に二重呼び出ししても即座に false を返して抑止すること
          secondCallResult =
            await result.current.resolveBookmarkConflict("keep");
          await Promise.resolve();
        });

        expect(secondCallResult).toBe(false);
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 3,
          }),
        );

        await act(async () => {
          resolveCh3Fetch?.({
            status: 200,
            url: ch3!.url,
            headers: {},
            html: '<div class="widget-episodeBody"><p>第3話本文</p></div>',
          });
          const moveOk = await movePromise!;
          expect(moveOk).toBe(true);
        });

        expect(result.current.bookmarkConflict).toBeNull();
        expect(result.current.chapterIndex).toBe(3);
        getHtmlSpy.mockRestore();
      });

      it("resolveBookmarkConflict('move') 失敗時は bookmarkConflict・現在話本文・進捗が維持され、続けて 'keep' で解決できること (R1-01)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 1,
        });
        await novelRepo.updateBookmark(seeded.id, 1, 0);
        const baseTs = new Date(Date.now() - 120_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

        const ch3 = await chapterRepo.getChapter(seeded.id, 3);
        expect(ch3).not.toBeNull();
        const httpClient = createMockHttpClient();
        httpClient.setResponse(ch3!.url, {
          status: 500,
          headers: {},
          html: "",
        });

        let activeHandler: ActiveReaderConflictHandler | null = null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {};
            },
          ),
          clearPendingConflictBookmark: vi.fn(),
        };

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              httpClient,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        // 第1話の進捗を 0.6 にしておく
        await act(async () => {
          void result.current.updateScrollProgress(0.6);
        });

        await act(async () => {
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.6,
            localLastReadAt: baseTs,
          });
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          );
        });

        let moveResult = true;
        await act(async () => {
          moveResult = await result.current.resolveBookmarkConflict("move");
        });

        // 失敗してもモーダルは閉じず、第1話の本文・話数・進捗が破壊されないこと
        expect(moveResult).toBe(false);
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 3,
          }),
        );
        expect(result.current.chapterIndex).toBe(1);
        expect(result.current.chapter?.chapterIndex).toBe(1);
        expect(result.current.chapter?.bodyHtml).not.toBeNull();
        expect(result.current.scrollProgress).toBe(0.6);
        expect(result.current.error).not.toBeNull();

        // 続けて 'keep' を選ぶと正常解決し、error と bookmarkConflict が解消されること
        let keepResult = false;
        await act(async () => {
          keepResult = await result.current.resolveBookmarkConflict("keep");
        });
        expect(keepResult).toBe(true);
        expect(result.current.bookmarkConflict).toBeNull();
        expect(result.current.error).toBeNull();
        const saved = await novelRepo.getNovelById(seeded.id);
        expect(saved?.bookmarkChapterIndex).toBe(1);
        expect(saved?.bookmarkScrollProgress).toBe(0.6);
      });

      it("resolveBookmarkConflict('keep') 実行中の非同期待機中は二重実行を抑止し、完了後に競合状態を解消すること (R1-01)", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
        });
        await novelRepo.updateBookmark(seeded.id, 1, 0);
        const baseTs = new Date(Date.now() - 120_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

        let activeHandler: ActiveReaderConflictHandler | null = null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {};
            },
          ),
          clearPendingConflictBookmark: vi.fn(),
        };

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          );
        });

        let resolveUpdate: (() => void) | null = null;
        const updateSpy = vi
          .spyOn(novelRepo, "updateBookmark")
          .mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                resolveUpdate = resolve;
              }),
          );

        let keepPromise: Promise<boolean>;
        let secondCall = true;
        await act(async () => {
          keepPromise = result.current.resolveBookmarkConflict("keep");
          secondCall = await result.current.resolveBookmarkConflict("move");
          await Promise.resolve();
        });
        expect(secondCall).toBe(false);
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 3,
          }),
        );

        await act(async () => {
          resolveUpdate?.();
          const ok = await keepPromise!;
          expect(ok).toBe(true);
        });
        expect(result.current.bookmarkConflict).toBeNull();
        updateSpy.mockRestore();
      });

      it("競合表示中は 300ms デバウンスタイマーが破棄され、updateScrollProgress / flushBookmark / visibilitychange が DB しおりを上書きしないこと (R1-17)", async () => {
        vi.useFakeTimers();
        try {
          const db = await resetTestDb();
          const novelRepo = new SqlNovelRepository(db);
          const chapterRepo = new SqlChapterRepository(db);
          const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
            chapterCount: 3,
            cachedCount: 3,
          });
          await novelRepo.updateBookmark(seeded.id, 1, 0);
          const baseTs = new Date(Date.now() - 120_000).toISOString();
          await novelRepo.updateSyncMetadata?.(seeded.id, {
            lastReadAt: baseTs,
          });

          let activeHandler: ActiveReaderConflictHandler | null = null;
          const mockSyncEngine = {
            notifyChanged: vi.fn().mockResolvedValue(undefined),
            subscribePullCompleted: vi.fn(() => () => {}),
            registerActiveReaderHandler: vi.fn(
              (handler: ActiveReaderConflictHandler) => {
                activeHandler = handler;
                return () => {};
              },
            ),
            clearPendingConflictBookmark: vi.fn(),
          };

          const { result } = renderHook(
            () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
            {
              wrapper: createWrapper({
                novelRepository: novelRepo,
                chapterRepository: chapterRepo,
                syncEngine: mockSyncEngine as unknown as SyncEngine,
              }),
            },
          );

          await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(result.current.isLoading).toBe(false);

          // 競合検知前に 300ms タイマーを張る
          await act(async () => {
            void result.current.updateScrollProgress(0.4);
          });

          // リモートしおり（第3話）反映で競合検知 -> タイマー解除
          const remoteTs = new Date(Date.now() - 60_000).toISOString();
          await novelRepo.updateBookmark(seeded.id, 3, 0.7);
          await novelRepo.updateSyncMetadata?.(seeded.id, {
            lastReadAt: remoteTs,
          });
          const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
          await act(async () => {
            activeHandler?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0.7,
              remoteLastReadAt: remoteTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.4,
              localLastReadAt: baseTs,
            });
            await vi.advanceTimersByTimeAsync(20);
          });
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          );

          // 400ms 経過しても旧 300ms デバウンスタイマーが発火しないこと
          await act(async () => {
            await vi.advanceTimersByTimeAsync(400);
          });
          expect(updateSpy).not.toHaveBeenCalled();

          // 競合表示中の updateScrollProgress / flushBookmark / visibilitychange も DB 上書きしないこと
          await act(async () => {
            await result.current.updateScrollProgress(0.9);
            await result.current.flushBookmark();
          });
          const originalVisibility = Object.getOwnPropertyDescriptor(
            document,
            "visibilityState",
          );
          Object.defineProperty(document, "visibilityState", {
            value: "hidden",
            configurable: true,
          });
          act(() => {
            document.dispatchEvent(new Event("visibilitychange"));
          });
          if (originalVisibility) {
            Object.defineProperty(
              document,
              "visibilityState",
              originalVisibility,
            );
          }

          await act(async () => {
            await vi.advanceTimersByTimeAsync(400);
          });
          expect(updateSpy).not.toHaveBeenCalled();
          expect(result.current.scrollProgress).toBe(0.4);

          const dbNovel = await novelRepo.getNovelById(seeded.id);
          expect(dbNovel?.bookmarkChapterIndex).toBe(3);
          expect(dbNovel?.bookmarkScrollProgress).toBe(0.7);
          updateSpy.mockRestore();
        } finally {
          vi.useRealTimers();
        }
      });

      it("subscribePullCompleted の DB 再取得で null・例外・アンマウントが発生しても競合状態が安全に無視されること", async () => {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
        });

        let capturedListener:
          ((res: { pulled: boolean; mergedNovels: number }) => void) | null =
          null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn((listener) => {
            capturedListener = listener;
            return () => {};
          }),
        };

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        const getNovelSpy = vi.spyOn(novelRepo, "getNovelById");
        // 1. null 返却時は競合にならないこと
        getNovelSpy.mockResolvedValueOnce(null);
        await act(async () => {
          capturedListener?.({ pulled: true, mergedNovels: 1 });
          await Promise.resolve();
        });
        expect(result.current.bookmarkConflict).toBeNull();

        // 2. 例外スロー時は安全に無視されること
        getNovelSpy.mockRejectedValueOnce(new Error("DB read failure"));
        await act(async () => {
          capturedListener?.({ pulled: true, mergedNovels: 1 });
          await Promise.resolve();
        });
        expect(result.current.bookmarkConflict).toBeNull();

        // 3. 取得完了前にアンマウントされてもクラッシュしないこと
        let resolveLate: ((v: NovelRecord | null) => void) | null = null;
        getNovelSpy.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveLate = resolve;
            }),
        );
        act(() => {
          capturedListener?.({ pulled: true, mergedNovels: 1 });
        });
        unmount();
        await act(async () => {
          resolveLate?.({ ...seeded, bookmarkChapterIndex: 3 });
          await Promise.resolve();
        });
      });
    });
  });

  describe("CacheScheduler 優先度キュー統合 (Issue #344)", () => {
    const createMockCacheScheduler = (): CacheScheduler => ({
      enqueuePrefetch: vi.fn().mockResolvedValue(undefined),
      enqueueBatchCache: vi.fn().mockResolvedValue(undefined),
      enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
      refreshNovelIndex: vi.fn().mockResolvedValue(null),
      getUpdateCheckProgress: vi.fn().mockReturnValue({
        isCheckingUpdates: false,
        status: "idle",
        current: 0,
        total: 0,
        pausedReason: "none",
      }),
      subscribeUpdateCheckProgress: vi.fn().mockReturnValue(() => {}),
      subscribeNovelUpdated: vi.fn().mockReturnValue(() => {}),
      pauseNovelTasks: vi.fn().mockResolvedValue(undefined),
      cancelNovelTasks: vi.fn().mockResolvedValue(undefined),
      cancelAllTasks: vi.fn().mockResolvedValue(undefined),
      syncNovelProgress: vi.fn().mockResolvedValue(null),
      getNovelProgress: vi.fn().mockReturnValue(null),
      isNovelBatchCaching: vi.fn().mockReturnValue(false),
      subscribeProgress: vi.fn().mockReturnValue(() => {}),
      runRateLimitedTask: vi.fn().mockResolvedValue(null),
      dispose: vi.fn(),
    });

    it("未キャッシュ話の初期表示時、直接 httpClient を呼ばず cacheScheduler.enqueuePrefetch (high) 経由で取得し、続けて medium で次の5話を先読みすること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 7,
        cachedCount: 0,
      });

      const httpClient = createMockHttpClient();
      const httpSpy = vi.spyOn(httpClient, "getHtml");
      const mockScheduler = createMockCacheScheduler();
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        async ({ novelId: targetId, chapterIndexes, priority }) => {
          if (priority === "high") {
            for (const idx of chapterIndexes) {
              await chapterRepo.saveChapterBody(
                targetId,
                idx,
                {
                  remoteChapterId: KAKUYOMU_EPISODE_IDS[idx - 1] ?? `ep-${idx}`,
                  title: `第${idx}話`,
                  bodyHtml: `<p>スケジューラ経由で取得した第${idx}話本文</p>`,
                  byteSize: 128,
                  prevChapterUrl: null,
                  nextChapterUrl: null,
                },
                new Date().toISOString(),
              );
            }
          }
        },
      );

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            httpClient,
            cacheScheduler: mockScheduler,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(httpSpy).not.toHaveBeenCalled();
      expect(result.current.chapter?.bodyHtml).toContain(
        "スケジューラ経由で取得した第1話本文",
      );
      expect(mockScheduler.enqueuePrefetch).toHaveBeenNthCalledWith(1, {
        novelId: seeded.id,
        chapterIndexes: [1],
        priority: "high",
        signal: expect.any(AbortSignal),
      });
      expect(mockScheduler.enqueuePrefetch).toHaveBeenNthCalledWith(2, {
        novelId: seeded.id,
        chapterIndexes: [2, 3, 4, 5, 6],
        priority: "medium",
        signal: expect.any(AbortSignal),
      });
    });

    it("鮮度内キャッシュ済みの話では high を呼び出さず、medium のみで次の5話を先読みすること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 4,
        cachedCount: 1,
      });

      const mockScheduler = createMockCacheScheduler();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            cacheScheduler: mockScheduler,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockScheduler.enqueuePrefetch).toHaveBeenCalledTimes(1);
      expect(mockScheduler.enqueuePrefetch).toHaveBeenCalledWith({
        novelId: seeded.id,
        chapterIndexes: [2, 3, 4],
        priority: "medium",
        signal: expect.any(AbortSignal),
      });
    });

    it("7日経過キャッシュで priority: high が reject した場合は警告に留めて既存キャッシュへフォールバックし、getChapter 再取得が null でも既存キャッシュを保持すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const eightDaysAgo = new Date(
        Date.now() - (CACHE_TTL_MS + 24 * 60 * 60 * 1000),
      ).toISOString();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        cachedDownloadedAt: eightDaysAgo,
      });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const mockScheduler = createMockCacheScheduler();
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        async ({ priority }) => {
          if (priority === "high") {
            throw new Error("High priority timeout");
          }
        },
      );

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            cacheScheduler: mockScheduler,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.error).toBeNull();
      expect(result.current.chapter?.bodyHtml).toContain(
        "第1話のキャッシュ済み本文です。",
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[useReader] Stale chapter refresh failed for index 1, falling back to existing cache",
        expect.any(Error),
      );

      // getChapter の再取得が null を返しても既存 stale キャッシュが維持されること
      vi.mocked(mockScheduler.enqueuePrefetch).mockResolvedValue(undefined);
      const originalGetChapter = chapterRepo.getChapter.bind(chapterRepo);
      const getChapterSpy = vi
        .spyOn(chapterRepo, "getChapter")
        .mockImplementation(async (id, idx) => {
          if (
            idx === 2 &&
            getChapterSpy.mock.calls.filter((c) => c[1] === 2).length === 2
          ) {
            return null;
          }
          return originalGetChapter(id, idx);
        });

      await act(async () => {
        await result.current.goToChapter(2);
      });

      expect(result.current.error).toBeNull();
      expect(result.current.chapter?.bodyHtml).toContain(
        "第2話のキャッシュ済み本文です。",
      );
    });

    it("未キャッシュ話で priority: high が reject した場合はエラー伝播し、preserveChapterOnError 時は現在話としおり競合モーダルを保持すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 1,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.4,
      });
      const baseTs = new Date(Date.now() - 120_000).toISOString();
      await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

      let activeHandler: ActiveReaderConflictHandler | null = null;
      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
        subscribePullCompleted: vi.fn(() => () => {}),
        registerActiveReaderHandler: vi.fn(
          (handler: ActiveReaderConflictHandler) => {
            activeHandler = handler;
            return () => {};
          },
        ),
        clearPendingConflictBookmark: vi.fn(),
      };

      const mockScheduler = createMockCacheScheduler();
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        async ({ priority }) => {
          if (priority === "high") {
            throw new Error("Network failure on high task");
          }
        },
      );

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
            cacheScheduler: mockScheduler,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        activeHandler?.evaluateRemoteBookmark({
          novelId: seeded.id,
          remoteChapterIndex: 2,
          remoteScrollProgress: 0.5,
          remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0.4,
          localLastReadAt: baseTs,
        });
        await Promise.resolve();
      });
      expect(result.current.bookmarkConflict?.remoteChapterIndex).toBe(2);

      let resolved = true;
      await act(async () => {
        resolved = await result.current.resolveBookmarkConflict("move");
      });

      expect(resolved).toBe(false);
      expect(result.current.bookmarkConflict).not.toBeNull();
      expect(result.current.chapter?.chapterIndex).toBe(1);
    });

    it("goToChapter とアンマウント時に medium 先読みの AbortSignal のみが中断され、一括キャッシュ用タスク制御 API は呼ばれないこと", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 5,
        cachedCount: 5,
      });

      const capturedSignals: AbortSignal[] = [];
      let rejectFirstMedium: ((err: Error) => void) | null = null;
      let rejectSecondMedium: ((err: Error) => void) | null = null;
      const mockScheduler = createMockCacheScheduler();
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        ({ priority, signal }) => {
          if (priority === "medium" && signal) {
            capturedSignals.push(signal);
            return new Promise<void>((_, reject) => {
              if (capturedSignals.length === 1) {
                rejectFirstMedium = reject;
              } else {
                rejectSecondMedium = reject;
              }
            });
          }
          return Promise.resolve();
        },
      );

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const { result, unmount } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            cacheScheduler: mockScheduler,
          }),
        },
      );

      await waitFor(() => {
        expect(capturedSignals).toHaveLength(1);
      });
      expect(capturedSignals[0].aborted).toBe(false);

      await act(async () => {
        await result.current.goToChapter(2);
      });

      expect(capturedSignals[0].aborted).toBe(true);
      expect(capturedSignals).toHaveLength(2);
      expect(capturedSignals[1].aborted).toBe(false);

      // 中断済み第1回 medium が reject しても警告を出さず activePrefetchPromiseRef を破壊しないこと
      await act(async () => {
        rejectFirstMedium?.(new DOMException("Aborted", "AbortError"));
        await Promise.resolve();
      });
      expect(warnSpy).not.toHaveBeenCalled();

      // 非中断エラー時は console.warn が出ること
      await act(async () => {
        rejectSecondMedium?.(new Error("Unexpected medium prefetch error"));
        await Promise.resolve();
      });
      expect(warnSpy).toHaveBeenCalledWith(
        "[useReader] Prefetch loop terminated unexpectedly",
        expect.any(Error),
      );

      // 再度第3話先読みを開始してアンマウント時に AbortSignal が中断されること
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        ({ priority, signal }) => {
          if (priority === "medium" && signal) {
            capturedSignals.push(signal);
            return new Promise<void>(() => {});
          }
          return Promise.resolve();
        },
      );
      await act(async () => {
        await result.current.goToChapter(3);
      });
      expect(capturedSignals[2].aborted).toBe(false);

      unmount();
      expect(capturedSignals[2].aborted).toBe(true);
      expect(mockScheduler.pauseNovelTasks).not.toHaveBeenCalled();
      expect(mockScheduler.cancelNovelTasks).not.toHaveBeenCalled();
      expect(mockScheduler.cancelAllTasks).not.toHaveBeenCalled();
    });

    it("バックグラウンド low 一括キャッシュ実行中に useReader で未キャッシュ話を開くと high 割り込み・medium 先読み完了後に low が自動再開・完了すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const queueRepo = new SqlQueueRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 4,
        cachedCount: 0,
      });

      const lowCh1Gate: { resolve: (() => void) | null } = { resolve: null };
      const requestedEps: string[] = [];
      const httpClient = new MockHttpClient();
      httpClient.setResponse(
        /kakuyomu\.jp\/works\/.*\/episodes\/.*/,
        async (req) => {
          requestedEps.push(req.url);
          if (
            req.url.includes(KAKUYOMU_EPISODE_IDS[0]) &&
            requestedEps.length === 1
          ) {
            await new Promise<void>((resolve, reject) => {
              lowCh1Gate.resolve = resolve;
              req.signal?.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              });
            });
          }
          return {
            status: 200,
            headers: {},
            html: episodeContentHtml,
          };
        },
      );

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 10,
      });

      try {
        await scheduler.enqueueBatchCache(seeded.id, [1, 2]);
        await waitFor(() => {
          expect(requestedEps).toHaveLength(1);
        });
        expect(scheduler.getNovelProgress(seeded.id)?.status).toBe("running");

        // リーダーが第3話（未キャッシュ）を開いて high 割り込み + medium 第4話先読みを発火
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 3 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              queueRepository: queueRepo,
              httpClient,
              cacheScheduler: scheduler,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.chapter?.chapterIndex).toBe(3);
        expect(result.current.chapter?.bodyHtml).not.toBeNull();

        // medium 先読み（第4話）が完了するまで待機してからリーダーを離脱する
        await waitFor(
          async () => {
            const ch4Mid = await chapterRepo.getChapter(seeded.id, 4);
            expect(ch4Mid?.bodyHtml).not.toBeNull();
          },
          { timeout: 3000 },
        );

        // リーダー離脱後、中断された low タスクが自動再開して完了すること
        unmount();
        lowCh1Gate.resolve?.();

        await waitFor(
          () => {
            expect(scheduler.getNovelProgress(seeded.id)?.status).toBe(
              "completed",
            );
          },
          { timeout: 3000 },
        );

        const ch1 = await chapterRepo.getChapter(seeded.id, 1);
        const ch2 = await chapterRepo.getChapter(seeded.id, 2);
        const ch3 = await chapterRepo.getChapter(seeded.id, 3);
        const ch4 = await chapterRepo.getChapter(seeded.id, 4);
        expect(ch1?.bodyHtml).not.toBeNull();
        expect(ch2?.bodyHtml).not.toBeNull();
        expect(ch3?.bodyHtml).not.toBeNull();
        expect(ch4?.bodyHtml).not.toBeNull();
      } finally {
        scheduler.dispose();
      }
    });

    it("cacheScheduler 未注入時は直接 HTTP 取得およびフック直列先読みフォールバックが動作すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 0,
      });

      const httpClient = createMockHttpClient();
      const httpSpy = vi.spyOn(httpClient, "getHtml");

      const { result, unmount } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(httpSpy).toHaveBeenCalledTimes(1);
      expect(result.current.chapter?.bodyHtml).not.toBeNull();
      unmount();
    });

    it("cacheScheduler 未注入時のフォールバックで鮮度判定・HTTP 400エラー・先読み直列制御および中断保護が網羅的に動作すること", async () => {
      vi.useFakeTimers();
      try {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const eightDaysAgo = new Date(
          Date.now() - (CACHE_TTL_MS + 24 * 60 * 60 * 1000),
        ).toISOString();

        // 全6話構成、全話一旦キャッシュ済みにし、鮮度と未キャッシュ状態を作り分ける
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 6,
          cachedCount: 6,
          cachedDownloadedAt: eightDaysAgo,
        });
        // 第2話のみ鮮度内に更新（先読みスキップ検証）
        await chapterRepo.saveChapterBody(
          seeded.id,
          2,
          {
            remoteChapterId: KAKUYOMU_EPISODE_IDS[1],
            title: "第2話",
            bodyHtml: "<p>第2話 鮮度内キャッシュ</p>",
            byteSize: 80,
            prevChapterUrl: null,
            nextChapterUrl: null,
          },
          new Date().toISOString(),
        );
        // 第4話は未キャッシュ状態にする
        await db.execute(
          "UPDATE chapters SET body_html = NULL, byte_size = 0, downloaded_at = NULL WHERE novel_id = ? AND chapter_index = 4",
          [seeded.id],
        );

        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const ch5Gate: {
          resolve:
            | ((res: {
                url: string;
                status: number;
                headers: Record<string, string>;
                html: string;
              }) => void)
            | null;
        } = { resolve: null };
        const ch4AbortGate: { reject: ((err: Error) => void) | null } = {
          reject: null,
        };
        let forceStaleError = false;
        let useCh4AbortGate = false;

        // abort シグナルで即時 reject しないカスタム HttpClientBridge を使い、
        // 直列待機 (previousPromise)・完了後 abort (326行目)・例外後 abort (530行目) を通す
        const httpClient: HttpClientBridge = {
          getHtml: async (req) => {
            if (forceStaleError) {
              return {
                url: req.url,
                status: 503,
                headers: {},
                html: "unavailable",
              };
            }
            if (req.url.includes(KAKUYOMU_EPISODE_IDS[3])) {
              if (useCh4AbortGate) {
                return new Promise((_resolve, reject) => {
                  ch4AbortGate.reject = reject;
                });
              }
              return {
                url: req.url,
                status: 500,
                headers: {},
                html: "server error",
              };
            }
            if (req.url.endsWith("/episodes/ep-5")) {
              return new Promise((resolve) => {
                ch5Gate.resolve = resolve;
              });
            }
            return {
              url: req.url,
              status: 200,
              headers: {},
              html: episodeContentHtml,
            };
          },
        };

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
            }),
          },
        );

        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(false);

        // 1500ms 待機して第2話スキップ → 第3話 (stale SHORT_TIMEOUT_MS) → 第4話 (HTTP 500 -> warn) → 第5話待機まで進む
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });
        expect(warnSpy).toHaveBeenCalledWith(
          "[useReader] Prefetch failed for chapter 4",
          expect.any(Error),
        );

        // 第5話待機中に第2話（鮮度内）→第3話（stale エラーフォールバック）へ遷移し
        // previousPromise 待機中に signal.aborted = true となる経路 (490行目) も検証
        expect(ch5Gate.resolve).not.toBeNull();
        let goPromise: Promise<boolean> | null = null;
        await act(async () => {
          goPromise = result.current.goToChapter(2);
          await Promise.resolve();
        });
        await goPromise;

        forceStaleError = true;
        await db.execute(
          "UPDATE chapters SET downloaded_at = ? WHERE novel_id = ? AND chapter_index = 3",
          [eightDaysAgo, seeded.id],
        );
        await act(async () => {
          await result.current.goToChapter(3);
        });
        expect(warnSpy).toHaveBeenCalledWith(
          "[useReader] Stale chapter refresh failed for index 3, falling back to existing cache",
          expect.any(Error),
        );

        // 第5話の HTTP が abort 後に応答を返しても signal.aborted で破棄され (326行目)、
        // 第2話→第3話の先読み直列待機を順次解放して第4話待機へ進める
        forceStaleError = false;
        useCh4AbortGate = true;
        await act(async () => {
          ch5Gate.resolve?.({
            url: `https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}/episodes/ep-5`,
            status: 200,
            headers: {},
            html: episodeContentHtml,
          });
          await Promise.resolve();
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(PREFETCH_INTERVAL_MS);
        });

        // 第4話通信中にアンマウントしてから reject し signal.aborted 時 catch 早期リターン (530行目) を検証
        expect(ch4AbortGate.reject).not.toBeNull();
        unmount();
        await act(async () => {
          ch4AbortGate.reject?.(new DOMException("Aborted", "AbortError"));
          await Promise.resolve();
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("オンデマンド取得 AbortSignal 伝播・中断保護 (R1-13)", () => {
    const createSchedulerMock = (): CacheScheduler => ({
      enqueuePrefetch: vi.fn().mockResolvedValue(undefined),
      enqueueBatchCache: vi.fn().mockResolvedValue(undefined),
      enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
      refreshNovelIndex: vi.fn().mockResolvedValue(null),
      getUpdateCheckProgress: vi.fn().mockReturnValue({
        isCheckingUpdates: false,
        status: "idle",
        current: 0,
        total: 0,
        pausedReason: "none",
      }),
      subscribeUpdateCheckProgress: vi.fn().mockReturnValue(() => {}),
      subscribeNovelUpdated: vi.fn().mockReturnValue(() => {}),
      pauseNovelTasks: vi.fn().mockResolvedValue(undefined),
      cancelNovelTasks: vi.fn().mockResolvedValue(undefined),
      cancelAllTasks: vi.fn().mockResolvedValue(undefined),
      syncNovelProgress: vi.fn().mockResolvedValue(null),
      getNovelProgress: vi.fn().mockReturnValue(null),
      isNovelBatchCaching: vi.fn().mockReturnValue(false),
      subscribeProgress: vi.fn().mockReturnValue(() => {}),
      runRateLimitedTask: vi.fn().mockResolvedValue(null),
      dispose: vi.fn(),
    });

    interface DeferredControl<T = void> {
      promise: Promise<T>;
      resolve: (value: T) => void;
      reject: (reason: unknown) => void;
    }

    function createDeferred<T = void>(): DeferredControl<T> {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    const makeParsedChapterContent = (idx: number, bodyHtml: string) => ({
      remoteChapterId: KAKUYOMU_EPISODE_IDS[idx - 1] ?? `ep-${idx}`,
      title: `第${idx}話`,
      bodyHtml,
      byteSize: 128,
      prevChapterUrl: null,
      nextChapterUrl: null,
    });

    it("未キャッシュ話の初期表示（priority: 'high'）通信中にアンマウントされた場合、即座に AbortSignal が中断され後続の DB・State 更新や先読みが抑止されること (AC-RD-28, R1-13)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 0,
      });

      const ch1Gate = createDeferred();
      let capturedSignal: AbortSignal | undefined;
      const mockScheduler = createSchedulerMock();
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        async (req) => {
          if (req.priority === "high") {
            capturedSignal = req.signal;
            await ch1Gate.promise;
          }
        },
      );

      const markReadSpy = vi.spyOn(chapterRepo, "markChapterRead");
      const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");

      try {
        const { unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              cacheScheduler: mockScheduler,
            }),
          },
        );

        await waitFor(() => {
          expect(mockScheduler.enqueuePrefetch).toHaveBeenCalledTimes(1);
        });
        expect(capturedSignal).toBeInstanceOf(AbortSignal);
        expect(capturedSignal?.aborted).toBe(false);

        // アンマウント直後に high リクエストの AbortSignal が即座に中断されること（0ms）
        unmount();
        expect(capturedSignal?.aborted).toBe(true);

        // 中断後に enqueuePrefetch が通常完了しても DB 更新や medium 先読みを行わないこと
        await chapterRepo.saveChapterBody(
          seeded.id,
          1,
          makeParsedChapterContent(1, "<p>中断後に保存完了した本文</p>"),
          new Date().toISOString(),
        );
        await act(async () => {
          ch1Gate.resolve();
          await Promise.resolve();
        });

        expect(markReadSpy).not.toHaveBeenCalled();
        expect(updateBookmarkSpy).not.toHaveBeenCalled();
        expect(mockScheduler.enqueuePrefetch).toHaveBeenCalledTimes(1);
      } finally {
        ch1Gate.resolve();
      }
    });

    it("未キャッシュ話の初期表示（priority: 'high'）通信中に chapterIndex が変更された場合、前話の AbortSignal を即座に中断し遅延解決してもローディング解除フリッカーを起こさないこと (R1-13)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 0,
      });

      const gates = new Map<number, DeferredControl>([
        [1, createDeferred()],
        [2, createDeferred()],
      ]);
      const signals = new Map<number, AbortSignal | undefined>();
      const mockScheduler = createSchedulerMock();
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        async (req) => {
          if (req.priority === "high") {
            const idx = req.chapterIndexes[0];
            signals.set(idx, req.signal);
            await gates.get(idx)?.promise;
          }
        },
      );

      try {
        const { result, rerender } = renderHook(
          ({ chapterIndex }: { chapterIndex: number }) =>
            useReader({ novelId: seeded.id, chapterIndex }),
          {
            initialProps: { chapterIndex: 1 },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              cacheScheduler: mockScheduler,
            }),
          },
        );

        await waitFor(() => {
          expect(signals.has(1)).toBe(true);
        });
        expect(signals.get(1)).toBeInstanceOf(AbortSignal);
        expect(signals.get(1)?.aborted).toBe(false);
        expect(result.current.isLoading).toBe(true);

        // 第2話へ切り替えると第1話の high シグナルが即座に中断されること
        rerender({ chapterIndex: 2 });

        await waitFor(() => {
          expect(signals.has(2)).toBe(true);
        });
        expect(signals.get(1)?.aborted).toBe(true);
        expect(signals.get(2)).toBeInstanceOf(AbortSignal);
        expect(signals.get(2)?.aborted).toBe(false);

        // 第2話通信中に中断済みの第1話が解決しても isLoading を false へ戻さず第1話更新もしないこと
        await chapterRepo.saveChapterBody(
          seeded.id,
          1,
          makeParsedChapterContent(1, "<p>古い第1話本文</p>"),
          new Date().toISOString(),
        );
        await act(async () => {
          gates.get(1)?.resolve();
          await Promise.resolve();
        });
        expect(result.current.isLoading).toBe(true);
        const ch1InDb = await chapterRepo.getChapter(seeded.id, 1);
        expect(ch1InDb?.isRead).toBe(false);

        // 第2話を完了させると正常に描画されローディング解除されること
        await chapterRepo.saveChapterBody(
          seeded.id,
          2,
          makeParsedChapterContent(2, "<p>新しい第2話本文</p>"),
          new Date().toISOString(),
        );
        await act(async () => {
          gates.get(2)?.resolve();
          await Promise.resolve();
        });

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.error).toBeNull();
        expect(result.current.chapterIndex).toBe(2);
        expect(result.current.chapter?.bodyHtml).toContain("新しい第2話本文");
      } finally {
        gates.get(1)?.resolve();
        gates.get(2)?.resolve();
      }
    });

    it("初期表示（priority: 'high'）の通信中に goToChapter が呼ばれた場合、初期ロード側の AbortSignal を中断し解決・失敗のいずれで終了しても後続の遷移を妨害しないこと (R1-13)", async () => {
      for (const settleWithError of [false, true]) {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 4,
          cachedCount: 1,
        });

        const gates = new Map<number, DeferredControl>([
          [2, createDeferred()],
          [3, createDeferred()],
        ]);
        const signals = new Map<number, AbortSignal | undefined>();
        const mockScheduler = createSchedulerMock();
        vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
          async (req) => {
            if (req.priority === "high") {
              const idx = req.chapterIndexes[0];
              signals.set(idx, req.signal);
              await gates.get(idx)?.promise;
            }
          },
        );

        try {
          const { result, rerender } = renderHook(
            ({ chapterIndex }: { chapterIndex: number }) =>
              useReader({ novelId: seeded.id, chapterIndex }),
            {
              initialProps: { chapterIndex: 1 },
              wrapper: createWrapper({
                novelRepository: novelRepo,
                chapterRepository: chapterRepo,
                cacheScheduler: mockScheduler,
              }),
            },
          );

          await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
          });

          // 第2話（未キャッシュ）初期表示を開始して停止
          rerender({ chapterIndex: 2 });
          await waitFor(() => {
            expect(signals.has(2)).toBe(true);
          });
          expect(signals.get(2)).toBeInstanceOf(AbortSignal);
          expect(signals.get(2)?.aborted).toBe(false);

          // 第2話取得中に goToChapter(3) を呼び出すと第2話の high シグナルが即座に中断されること
          let goPromise: Promise<boolean> | null = null;
          act(() => {
            goPromise = result.current.goToChapter(3);
          });

          await waitFor(() => {
            expect(signals.has(3)).toBe(true);
          });
          expect(signals.get(2)?.aborted).toBe(true);
          expect(signals.get(3)?.aborted).toBe(false);
          expect(result.current.isLoading).toBe(true);

          // 第3話待機中に第2話が遅延解決または拒否されても、第2話による error や isLoading 解除は発生しないこと
          await act(async () => {
            if (settleWithError) {
              gates.get(2)?.reject(new DOMException("Aborted", "AbortError"));
            } else {
              gates.get(2)?.resolve();
            }
            await Promise.resolve();
          });

          expect(result.current.isLoading).toBe(true);
          expect(result.current.error).toBeNull();
          const ch2InDb = await chapterRepo.getChapter(seeded.id, 2);
          expect(ch2InDb?.isRead).toBe(false);

          // 第3話を完了させると正常に第3話へ遷移できること
          await chapterRepo.saveChapterBody(
            seeded.id,
            3,
            makeParsedChapterContent(3, "<p>遷移先第3話本文</p>"),
            new Date().toISOString(),
          );
          let goSuccess = false;
          await act(async () => {
            gates.get(3)?.resolve();
            goSuccess = await (goPromise as Promise<boolean>);
          });

          expect(goSuccess).toBe(true);
          expect(result.current.isLoading).toBe(false);
          expect(result.current.error).toBeNull();
          expect(result.current.chapterIndex).toBe(3);
          expect(result.current.chapter?.bodyHtml).toContain("遷移先第3話本文");
        } finally {
          gates.get(2)?.resolve();
          gates.get(3)?.resolve();
        }
      }
    });

    it("goToChapter で未キャッシュ話（priority: 'high'）を取得中にアンマウントされた場合、即座に AbortSignal が中断され拒否されてもエラー・DB 更新を抑止して false を返すこと (R1-13)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 1,
      });

      const ch2Gate = createDeferred();
      let capturedSignal: AbortSignal | undefined;
      const mockScheduler = createSchedulerMock();
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        async (req) => {
          if (req.priority === "high") {
            capturedSignal = req.signal;
            await ch2Gate.promise;
          }
        },
      );

      try {
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              cacheScheduler: mockScheduler,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        const markReadSpy = vi.spyOn(chapterRepo, "markChapterRead");
        const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");
        markReadSpy.mockClear();
        updateBookmarkSpy.mockClear();

        let goPromise: Promise<boolean> | null = null;
        act(() => {
          goPromise = result.current.goToChapter(2);
        });

        await waitFor(() => {
          expect(mockScheduler.enqueuePrefetch).toHaveBeenCalledTimes(2);
        });
        expect(capturedSignal).toBeInstanceOf(AbortSignal);
        expect(capturedSignal?.aborted).toBe(false);

        unmount();
        expect(capturedSignal?.aborted).toBe(true);

        let goSuccess = true;
        await act(async () => {
          ch2Gate.reject(new DOMException("Aborted", "AbortError"));
          goSuccess = await (goPromise as Promise<boolean>);
        });

        expect(goSuccess).toBe(false);
        expect(markReadSpy).toHaveBeenCalledTimes(1);
        expect(markReadSpy).toHaveBeenCalledWith(seeded.id, 1, true);
        expect(updateBookmarkSpy).not.toHaveBeenCalled();
        expect(mockScheduler.enqueuePrefetch).toHaveBeenCalledTimes(2);
      } finally {
        ch2Gate.resolve();
      }
    });

    it("goToChapter で未キャッシュ話（priority: 'high'）を取得中に chapterIndex プロパティが更新された場合、遷移の AbortSignal を中断しローディング・エラー・既読更新を抑止すること (R1-13)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 1,
      });

      const gates = new Map<number, DeferredControl>([
        [2, createDeferred()],
        [3, createDeferred()],
      ]);
      const signals = new Map<number, AbortSignal | undefined>();
      const mockScheduler = createSchedulerMock();
      vi.mocked(mockScheduler.enqueuePrefetch).mockImplementation(
        async (req) => {
          if (req.priority === "high") {
            const idx = req.chapterIndexes[0];
            signals.set(idx, req.signal);
            await gates.get(idx)?.promise;
          }
        },
      );

      try {
        const { result, rerender } = renderHook(
          ({ chapterIndex }: { chapterIndex: number }) =>
            useReader({ novelId: seeded.id, chapterIndex }),
          {
            initialProps: { chapterIndex: 1 },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              cacheScheduler: mockScheduler,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        let goPromise: Promise<boolean> | null = null;
        act(() => {
          goPromise = result.current.goToChapter(2);
        });

        await waitFor(() => {
          expect(signals.has(2)).toBe(true);
        });
        expect(signals.get(2)).toBeInstanceOf(AbortSignal);
        expect(signals.get(2)?.aborted).toBe(false);

        // chapterIndex 更新で第3話初期ロードへ切り替わると、進行中 goToChapter(2) の signal が即座に中断されること
        rerender({ chapterIndex: 3 });

        await waitFor(() => {
          expect(signals.has(3)).toBe(true);
        });
        expect(signals.get(2)?.aborted).toBe(true);
        expect(signals.get(3)?.aborted).toBe(false);

        // 第3話待機中に goToChapter(2) が解決しても false を返し isLoading を解除しないこと
        let goSuccess = true;
        await act(async () => {
          gates.get(2)?.resolve();
          goSuccess = await (goPromise as Promise<boolean>);
        });

        expect(goSuccess).toBe(false);
        expect(result.current.isLoading).toBe(true);
        const ch2InDb = await chapterRepo.getChapter(seeded.id, 2);
        expect(ch2InDb?.isRead).toBe(false);

        await chapterRepo.saveChapterBody(
          seeded.id,
          3,
          makeParsedChapterContent(3, "<p>切替先第3話本文</p>"),
          new Date().toISOString(),
        );
        await act(async () => {
          gates.get(3)?.resolve();
          await Promise.resolve();
        });

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.chapterIndex).toBe(3);

        // 中断後は isNavigatingChapterRef が解除されており再度 goToChapter が実行できること
        let backSuccess = false;
        await act(async () => {
          backSuccess = await result.current.goToChapter(1);
        });
        expect(backSuccess).toBe(true);
        expect(result.current.chapterIndex).toBe(1);
      } finally {
        gates.get(2)?.resolve();
        gates.get(3)?.resolve();
      }
    });

    it("cacheScheduler 未指定時の goToChapter 通信中に chapterIndex が更新されて httpClient が中断エラーを返した場合、エラー画面へ切り替えず新話ロードを完了すること (R1-13)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 1,
      });

      const gates = new Map<number, DeferredControl>([
        [2, createDeferred()],
        [3, createDeferred()],
      ]);
      const signals = new Map<number, AbortSignal | undefined>();
      const httpClient = new MockHttpClient();
      vi.spyOn(httpClient, "getHtml").mockImplementation(async (req) => {
        const chapterNum = req.url.endsWith(KAKUYOMU_EPISODE_IDS[1]) ? 2 : 3;
        signals.set(chapterNum, req.signal);
        req.signal?.addEventListener(
          "abort",
          () => {
            gates.get(chapterNum)?.reject(req.signal?.reason);
          },
          { once: true },
        );
        await gates.get(chapterNum)?.promise;
        return {
          url: req.url,
          status: 200,
          headers: {},
          html: episodeContentHtml,
        };
      });

      try {
        const { result, rerender } = renderHook(
          ({ chapterIndex }: { chapterIndex: number }) =>
            useReader({ novelId: seeded.id, chapterIndex }),
          {
            initialProps: { chapterIndex: 1 },
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
            }),
          },
        );

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        let goPromise: Promise<boolean> | null = null;
        act(() => {
          goPromise = result.current.goToChapter(2);
        });

        await waitFor(() => {
          expect(signals.has(2)).toBe(true);
        });
        expect(signals.get(2)).toBeInstanceOf(AbortSignal);
        expect(signals.get(2)?.aborted).toBe(false);

        rerender({ chapterIndex: 3 });

        await waitFor(() => {
          expect(signals.has(3)).toBe(true);
        });
        expect(signals.get(2)?.aborted).toBe(true);

        let goSuccess = true;
        await act(async () => {
          goSuccess = await (goPromise as Promise<boolean>);
        });
        expect(goSuccess).toBe(false);
        expect(result.current.error).toBeNull();
        expect(result.current.isLoading).toBe(true);

        await act(async () => {
          gates.get(3)?.resolve();
          await Promise.resolve();
        });

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.error).toBeNull();
        expect(result.current.chapterIndex).toBe(3);
      } finally {
        gates.get(2)?.resolve();
        gates.get(3)?.resolve();
      }
    });

    it("cacheScheduler 未指定時の未キャッシュ取得（STANDARD_TIMEOUT_MS）で httpClient.getHtml へ AbortSignal が伝播し、アンマウント時に即座に中断されること (R1-13)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 0,
      });

      const gate = createDeferred();
      let capturedSignal: AbortSignal | undefined;
      let capturedTimeoutMs: number | undefined;
      const httpClient = new MockHttpClient();
      vi.spyOn(httpClient, "getHtml").mockImplementation(async (req) => {
        capturedSignal = req.signal;
        capturedTimeoutMs = req.timeoutMs;
        req.signal?.addEventListener(
          "abort",
          () => {
            gate.reject(req.signal?.reason);
          },
          { once: true },
        );
        await gate.promise;
        return {
          url: req.url,
          status: 200,
          headers: {},
          html: episodeContentHtml,
        };
      });

      const saveBodySpy = vi.spyOn(chapterRepo, "saveChapterBody");

      try {
        const { unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
            }),
          },
        );

        await waitFor(() => {
          expect(httpClient.getHtml).toHaveBeenCalledTimes(1);
        });
        expect(capturedTimeoutMs).toBe(STANDARD_TIMEOUT_MS);
        expect(capturedSignal).toBeInstanceOf(AbortSignal);
        expect(capturedSignal?.aborted).toBe(false);

        unmount();
        expect(capturedSignal?.aborted).toBe(true);

        await act(async () => {
          await Promise.resolve();
        });
        expect(saveBodySpy).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
      }
    });

    it("cacheScheduler 未指定時の7日経過キャッシュ再取得（3秒短タイムアウト）でも SHORT_TIMEOUT_MS と同時に AbortSignal が伝播し、中断時は warn やフォールバック更新を抑止すること (AC-RD-13, R1-13)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const eightDaysAgo = new Date(
        Date.now() - (CACHE_TTL_MS + 24 * 60 * 60 * 1000),
      ).toISOString();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
        cachedDownloadedAt: eightDaysAgo,
      });

      const gates = new Map<number, DeferredControl>([
        [1, createDeferred()],
        [2, createDeferred()],
      ]);
      const signals = new Map<number, AbortSignal | undefined>();
      const timeouts = new Map<number, number | undefined>();
      const httpClient = new MockHttpClient();
      vi.spyOn(httpClient, "getHtml").mockImplementation(async (req) => {
        const chapterNum = req.url.endsWith(KAKUYOMU_EPISODE_IDS[0]) ? 1 : 2;
        signals.set(chapterNum, req.signal);
        timeouts.set(chapterNum, req.timeoutMs);
        req.signal?.addEventListener(
          "abort",
          () => {
            gates.get(chapterNum)?.reject(req.signal?.reason);
          },
          { once: true },
        );
        await gates.get(chapterNum)?.promise;
        return {
          url: req.url,
          status: 200,
          headers: {},
          html: episodeContentHtml,
        };
      });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const { result, rerender } = renderHook(
          ({ chapterIndex }: { chapterIndex: number }) =>
            useReader({ novelId: seeded.id, chapterIndex }),
          {
            initialProps: { chapterIndex: 1 },
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
            }),
          },
        );

        await waitFor(() => {
          expect(signals.has(1)).toBe(true);
        });
        expect(timeouts.get(1)).toBe(SHORT_TIMEOUT_MS);
        expect(signals.get(1)).toBeInstanceOf(AbortSignal);
        expect(signals.get(1)?.aborted).toBe(false);

        rerender({ chapterIndex: 2 });

        await waitFor(() => {
          expect(signals.has(2)).toBe(true);
        });
        expect(signals.get(1)?.aborted).toBe(true);
        expect(timeouts.get(2)).toBe(SHORT_TIMEOUT_MS);

        await act(async () => {
          gates.get(2)?.resolve();
          await Promise.resolve();
        });

        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.error).toBeNull();
        expect(result.current.chapterIndex).toBe(2);
        expect(warnSpy).not.toHaveBeenCalledWith(
          "[useReader] Stale chapter refresh failed for index 1, falling back to existing cache",
          expect.anything(),
        );
      } finally {
        gates.get(1)?.resolve();
        gates.get(2)?.resolve();
      }
    });
  });

  describe("短文完了自動保存・再計測ロールバック・lastReadAt同期・Pull非競合の検証 (Issue #375)", () => {
    it("実効 paged モードで setTotalPages(1) が呼ばれると未完了なら進捗率 1.0 が自動保存され、既に完了済み（>= 0.99）なら再保存されないこと (AC-RD-34, AC-RD-36)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const httpClient = new MockHttpClient();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        cachedCount: 2,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
      } as unknown as SyncEngine;

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
            syncEngine: mockSyncEngine,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      vi.useFakeTimers();
      try {
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
        mockSyncEngine.notifyChanged = vi.fn().mockResolvedValue(undefined);

        act(() => {
          result.current.setTotalPages(1);
        });

        expect(result.current.scrollProgress).toBe(1.0);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });

        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledWith(seeded.id, 1, 1.0);
        expect(mockSyncEngine.notifyChanged).toHaveBeenCalledTimes(1);
        expect(result.current.novel?.bookmarkScrollProgress).toBe(1.0);
        expect(result.current.novel?.lastReadAt).toBeTruthy();

        // 既に完了済み (>= 0.99) なら再度 setTotalPages(1) しても updateBookmark / notifyChanged は呼ばれないこと (AC-RD-34)
        updateSpy.mockClear();
        (mockSyncEngine.notifyChanged as ReturnType<typeof vi.fn>).mockClear();

        act(() => {
          result.current.setTotalPages(1);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });
        expect(updateSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("setTotalPages(1) の保留中にユーザー操作前の再計測で setTotalPages(3) が通知された場合、自動保存タイマーが破棄され保存済み進捗率へロールバックされること (R1-26)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const httpClient = new MockHttpClient();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        cachedCount: 2,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.5,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      vi.useFakeTimers();
      try {
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");

        // 1. 仮計測 totalPages=1 -> 1.0 自動保存予約
        act(() => {
          result.current.setTotalPages(1);
        });
        expect(result.current.scrollProgress).toBe(1.0);

        // 2. 300ms 経過前（かつユーザーページ変更前）に確定総ページ数 3 が到着
        act(() => {
          result.current.setTotalPages(3);
        });

        expect(result.current.scrollProgress).toBe(0.5);
        expect(result.current.currentPage).toBe(2);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(400);
        });
        expect(updateSpy).not.toHaveBeenCalled();

        const dbNovel = await novelRepo.getNovelById(seeded.id);
        expect(dbNovel?.bookmarkScrollProgress).toBe(0.5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("実効 scroll モードで markSingleScreenContentMeasured(true) が 1.0 を自動保存し、保留中の markSingleScreenContentMeasured(false) でロールバックされること、および paged 時は無視されること (AC-RD-36)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const httpClient = new MockHttpClient();
      await settingsRepo.updateReaderSettings({
        writingMode: "horizontal-tb",
        pagingMode: "scroll",
      });
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        cachedCount: 2,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.25,
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      vi.useFakeTimers();
      try {
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");

        // 仮計測で 1画面収まり (true) -> 1.0 自動保存を予約
        act(() => {
          result.current.markSingleScreenContentMeasured(true);
        });
        expect(result.current.scrollProgress).toBe(1.0);

        // 300ms 前に複数画面 (false) が通知された場合はロールバックされ保存されないこと
        act(() => {
          result.current.markSingleScreenContentMeasured(false);
        });
        expect(result.current.scrollProgress).toBe(0.25);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });
        expect(updateSpy).not.toHaveBeenCalled();

        // 再度 1画面収まり (true) が確定した場合は 300ms 後に 1.0 が永続化されること
        act(() => {
          result.current.markSingleScreenContentMeasured(true);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });
        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledWith(seeded.id, 1, 1.0);

        // 既に 1.0 完了済みなら再呼び出しで再保存されないこと
        updateSpy.mockClear();
        act(() => {
          result.current.markSingleScreenContentMeasured(true);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });
        expect(updateSpy).not.toHaveBeenCalled();

        // 実効 paged モードへ切替後は markSingleScreenContentMeasured(true) が無視されること
        await act(async () => {
          await result.current.toggleWritingMode();
          await result.current.changePagingMode("paged");
        });
        await act(async () => {
          await result.current.goToChapter(2);
        });
        updateSpy.mockClear();
        act(() => {
          result.current.markSingleScreenContentMeasured(true);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });
        expect(updateSpy).not.toHaveBeenCalled();
        expect(result.current.scrollProgress).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ローディング中・本文未取得・競合ダイアログ表示中は setTotalPages(1) および markSingleScreenContentMeasured(true) が自動保存を実行しないこと", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const httpClient = new MockHttpClient();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 1,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      await novelRepo.updateBookmark(seeded.id, 1, 0);
      const baseTs = new Date(Date.now() - 120_000).toISOString();
      await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

      let activeHandler: ActiveReaderConflictHandler | null = null;
      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
        subscribePullCompleted: vi.fn(() => () => {}),
        registerActiveReaderHandler: vi.fn(
          (handler: ActiveReaderConflictHandler) => {
            activeHandler = handler;
            return () => {};
          },
        ),
        clearPendingConflictBookmark: vi.fn(),
      };

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
          }),
        },
      );

      // isLoading=true 中は無視されること
      act(() => {
        result.current.setTotalPages(1);
      });
      expect(result.current.scrollProgress).toBe(0);

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // 競合検知後は setTotalPages(1) しても進捗上書きされないこと
      await act(async () => {
        activeHandler?.evaluateRemoteBookmark({
          novelId: seeded.id,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.4,
          remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0,
          localLastReadAt: baseTs,
        });
      });
      await waitFor(() => {
        expect(result.current.bookmarkConflict).not.toBeNull();
      });
      const updateSpyOnConflict = vi.spyOn(novelRepo, "updateBookmark");
      act(() => {
        result.current.setTotalPages(1);
      });
      expect(result.current.scrollProgress).toBe(0);
      await act(async () => {
        await result.current.flushBookmark();
      });
      expect(updateSpyOnConflict).not.toHaveBeenCalled();

      // スクロール進捗を戻した上でテストするため新規フックで未取得章・競合保護を検証
      const httpFailClient = new MockHttpClient();
      vi.spyOn(httpFailClient, "getHtml").mockRejectedValue(
        new Error("network down"),
      );
      const { result: resultNoBody } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient: httpFailClient,
          }),
        },
      );
      await waitFor(() => {
        expect(resultNoBody.current.isLoading).toBe(false);
      });
      expect(resultNoBody.current.chapter?.bodyHtml ?? null).toBeNull();
      act(() => {
        resultNoBody.current.setTotalPages(1);
      });
      expect(resultNoBody.current.scrollProgress).toBe(0);
    });

    it("subscribePullCompleted で lastReadAt が変化していない（TOC 自動繰り上げ等）場合は bookmarkConflict を発生させず totalChapters 等の作品メタデータのみ同期すること (Issue #375)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const httpClient = new MockHttpClient();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        bookmarkChapterIndex: 3,
        bookmarkScrollProgress: 1.0,
      });

      const readTs = "2026-11-01T10:00:00.000Z";
      await novelRepo.updateSyncMetadata?.(seeded.id, {
        lastReadAt: readTs,
      });

      let pullListener:
        ((res: { pulled: boolean; mergedNovels: number }) => void) | null =
        null;
      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
        subscribePullCompleted: vi.fn((listener) => {
          pullListener = listener;
          return () => {};
        }),
      };

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 3 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // Pull で新話が追加され DB 上のしおりが第4話へ繰り上がったが lastReadAt は readTs のまま変わらない状態
      await db.execute(
        "UPDATE novels SET total_chapters = 4, bookmark_chapter_index = 4, bookmark_scroll_progress = 0.0, last_read_at = ? WHERE id = ?;",
        [readTs, seeded.id],
      );

      await act(async () => {
        pullListener?.({ pulled: true, mergedNovels: 1 });
      });

      await waitFor(() => {
        expect(result.current.novel?.totalChapters).toBe(4);
      });
      expect(result.current.bookmarkConflict).toBeNull();
    });

    it("ローカルで updateBookmark 実行後に subscribePullCompleted が発火しても lastReadAt がメモリ同期されているため誤競合にならないこと", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const httpClient = new MockHttpClient();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });

      let pullListener:
        ((res: { pulled: boolean; mergedNovels: number }) => void) | null =
        null;
      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
        subscribePullCompleted: vi.fn((listener) => {
          pullListener = listener;
          return () => {};
        }),
      };

      // 第2話を開くことで loadInitialData 内の updateBookmark が実行される
      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      expect(result.current.novel?.lastReadAt).toBeTruthy();

      // 別話数への更新はあるが lastReadAt がローカルメモリ値より新しくない場合、誤競合にならないこと
      await db.execute(
        "UPDATE novels SET bookmark_chapter_index = 3, bookmark_scroll_progress = 0.0 WHERE id = ?;",
        [seeded.id],
      );
      const getNovelSpy = vi.spyOn(novelRepo, "getNovelById");
      await act(async () => {
        pullListener?.({ pulled: true, mergedNovels: 1 });
      });
      await waitFor(() => {
        expect(getNovelSpy).toHaveBeenCalledWith(seeded.id);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(result.current.bookmarkConflict).toBeNull();
    });

    it("R1-01: loadInitialData と persistBookmark は updateBookmark 完了時の現在時刻ではなく DB 実レコードの lastReadAt（T_mem === T_db）を同期保持すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const httpClient = new MockHttpClient();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });

      const dbTsSeed = new Date(Date.now() - 15_000).toISOString();
      const dbTsInit = new Date(Date.now() - 10_000).toISOString();
      const dbTsPersist = new Date(Date.now() - 5_000).toISOString();
      const remoteBetweenTs = new Date(Date.now() - 3_000).toISOString();
      await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: dbTsSeed });
      let nextDbTs = dbTsInit;

      const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
      vi.spyOn(novelRepo, "updateBookmark").mockImplementation(
        async (id, chIdx, prog) => {
          await origUpdate(id, chIdx, prog);
          await novelRepo.updateSyncMetadata?.(id, { lastReadAt: nextDbTs });
        },
      );

      let activeHandler: ActiveReaderConflictHandler | null = null;
      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
        subscribePullCompleted: vi.fn(() => () => {}),
        registerActiveReaderHandler: vi.fn(
          (handler: ActiveReaderConflictHandler) => {
            activeHandler = handler;
            return () => {};
          },
        ),
        clearPendingConflictBookmark: vi.fn(),
      };

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
            syncEngine: mockSyncEngine as unknown as SyncEngine,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      // loadInitialData 後に DB 実値と完全一致すること（T_mem > T_db スキューなし）
      expect(result.current.novel?.lastReadAt).toBe(dbTsInit);

      // persistBookmark (flushBookmark) でも DB 実値と完全一致すること
      nextDbTs = dbTsPersist;
      act(() => {
        void result.current.updateScrollProgress(0.5);
      });
      await act(async () => {
        await result.current.flushBookmark();
      });
      expect(result.current.novel?.lastReadAt).toBe(dbTsPersist);

      // 自己生成した dbTsInit / dbTsPersist は誤競合にならないこと
      await act(async () => {
        expect(
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0,
            remoteLastReadAt: dbTsPersist,
            remoteTotalChapters: 3,
            localChapterIndex: 2,
            localScrollProgress: 0.5,
            localLastReadAt: dbTsPersist,
          }),
        ).toBe("apply");
      });
      expect(result.current.bookmarkConflict).toBeNull();

      // T_db < remoteLastRead < T_now のリモート通知は正しく競合検知されること
      await act(async () => {
        expect(
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.0,
            remoteLastReadAt: remoteBetweenTs,
            remoteTotalChapters: 3,
            localChapterIndex: 2,
            localScrollProgress: 0.5,
            localLastReadAt: dbTsPersist,
          }),
        ).toBe("conflict");
      });
      await waitFor(() => {
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 2,
            remoteChapterIndex: 3,
            remoteLastReadAt: remoteBetweenTs,
          }),
        );
      });
    });

    it("R1-01: getNovelById が null を返す最小モック環境でも loadInitialData と persistBookmark がフォールバック値で正常完了すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const httpClient = new MockHttpClient();
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });

      const origGetNovel = novelRepo.getNovelById.bind(novelRepo);
      let callCount = 0;
      vi.spyOn(novelRepo, "getNovelById").mockImplementation(async (id) => {
        callCount++;
        // 初回ロードの初期取得および本文解決直後の再取得（1〜2回目）は実レコードを返し、updateBookmark 後の再取得（3回目）は null を返す最小モックを模擬
        if (callCount <= 2) {
          return origGetNovel(id);
        }
        return null;
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      expect(result.current.novel?.bookmarkChapterIndex).toBe(2);
      expect(result.current.novel?.bookmarkScrollProgress).toBe(0);

      act(() => {
        void result.current.updateScrollProgress(0.4);
      });
      await act(async () => {
        await result.current.flushBookmark();
      });
      expect(result.current.novel?.bookmarkChapterIndex).toBe(2);
      expect(result.current.novel?.bookmarkScrollProgress).toBe(0.4);
      expect(result.current.novel?.lastReadAt).toBeTruthy();
    });

    it("R1-01: loadInitialData の updateBookmark 完了後および getNovelById 再取得完了後にアンマウント済みなら処理を中断すること", async () => {
      // 1. loadInitialData: updateBookmark 完了後にアンマウント済み
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const httpClient = new MockHttpClient();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          isReadCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });

        const unmountRef = { current: () => {} };
        let updatePromise: Promise<void> | null = null;
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementation((...args) => {
          unmountRef.current();
          updatePromise = origUpdate(...args);
          return updatePromise;
        });
        const getNovelSpy = vi.spyOn(novelRepo, "getNovelById");
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              syncEngine: mockSyncEngine,
            }),
          },
        );
        unmountRef.current = unmount;

        await waitFor(() => {
          expect(novelRepo.updateBookmark).toHaveBeenCalledTimes(1);
        });
        await act(async () => {
          await updatePromise;
        });
        expect(getNovelSpy).toHaveBeenCalledTimes(2);
        expect(mockSyncEngine.notifyChanged).not.toHaveBeenCalled();
        expect(result.current.novel).toBeNull();
      }

      // 2. loadInitialData: updateBookmark 後の getNovelById 完了後にアンマウント済み
      {
        vi.restoreAllMocks();
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const httpClient = new MockHttpClient();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });

        const unmountRef = { current: () => {} };
        const origGetNovel = novelRepo.getNovelById.bind(novelRepo);
        let getCalls = 0;
        let thirdGetPromise: Promise<NovelRecord | null> | null = null;
        vi.spyOn(novelRepo, "getNovelById").mockImplementation((id) => {
          getCalls++;
          const p = origGetNovel(id);
          if (getCalls === 3) {
            unmountRef.current();
            thirdGetPromise = p;
          }
          return p;
        });

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
            }),
          },
        );
        unmountRef.current = unmount;

        await waitFor(() => {
          expect(novelRepo.getNovelById).toHaveBeenCalledTimes(3);
        });
        await act(async () => {
          await thirdGetPromise;
        });
        expect(result.current.novel).toBeNull();
      }
    });

    it("R1-01: persistBookmark の updateBookmark 完了後・getNovelById 完了後・例外捕捉時にアンマウント済みなら false を返し State 更新を抑止すること", async () => {
      // 1. persistBookmark: updateBookmark 完了後にアンマウント済み
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const httpClient = new MockHttpClient();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 120_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

        let activeHandler: ActiveReaderConflictHandler | null = null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {};
            },
          ),
          clearPendingConflictBookmark: vi.fn(),
        };

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );
        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).not.toBeNull();
        });

        const getNovelSpy = vi.spyOn(novelRepo, "getNovelById");
        getNovelSpy.mockClear();
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementationOnce(
          async (...args) => {
            unmount();
            return origUpdate(...args);
          },
        );

        let keepOk = true;
        await act(async () => {
          keepOk = await result.current.resolveBookmarkConflict("keep");
        });
        expect(keepOk).toBe(false);
        expect(getNovelSpy).not.toHaveBeenCalled();
        expect(result.current.bookmarkConflict).not.toBeNull();
      }

      // 2. persistBookmark: getNovelById 完了後にアンマウント済み
      {
        vi.restoreAllMocks();
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const httpClient = new MockHttpClient();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 120_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

        let activeHandler: ActiveReaderConflictHandler | null = null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {};
            },
          ),
          clearPendingConflictBookmark: vi.fn(),
        };

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );
        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).not.toBeNull();
        });

        const origGetNovel = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          async (id) => {
            unmount();
            return origGetNovel(id);
          },
        );

        let keepOk = true;
        await act(async () => {
          keepOk = await result.current.resolveBookmarkConflict("keep");
        });
        expect(keepOk).toBe(false);
        expect(result.current.bookmarkConflict).not.toBeNull();
      }

      // 3. persistBookmark: updateBookmark がアンマウント後に例外を投げた場合 error を更新しないこと
      {
        vi.restoreAllMocks();
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const httpClient = new MockHttpClient();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 120_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

        let activeHandler: ActiveReaderConflictHandler | null = null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {};
            },
          ),
          clearPendingConflictBookmark: vi.fn(),
        };

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );
        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).not.toBeNull();
        });

        vi.spyOn(novelRepo, "updateBookmark").mockImplementationOnce(
          async () => {
            unmount();
            throw new Error("unmounted write failure");
          },
        );

        let keepOk = true;
        await act(async () => {
          keepOk = await result.current.resolveBookmarkConflict("keep");
        });
        expect(keepOk).toBe(false);
        expect(result.current.error).toBeNull();
      }
    });

    it("R1-03: subscribePullCompleted で不正な日付文字列や null の境界でも NaN 比較で誤動作しないこと", async () => {
      // 1. prevLastReadAt === null かつ latestNovel.lastReadAt が不正文字列 -> 競合なし
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const httpClient = new MockHttpClient();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        await db.execute(
          "UPDATE novels SET last_read_at = NULL WHERE id = ?;",
          [seeded.id],
        );

        let pullListener:
          ((res: { pulled: boolean; mergedNovels: number }) => void) | null =
          null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn((listener) => {
            pullListener = listener;
            return () => {};
          }),
        };

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );
        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.novel?.lastReadAt).toBeNull();

        await db.execute(
          "UPDATE novels SET bookmark_chapter_index = 2, last_read_at = 'invalid-date' WHERE id = ?;",
          [seeded.id],
        );
        await act(async () => {
          pullListener?.({ pulled: true, mergedNovels: 1 });
        });
        await waitFor(() => {
          expect(result.current.novel?.bookmarkChapterIndex).toBe(2);
        });
        expect(result.current.bookmarkConflict).toBeNull();

        // latestNovel.lastReadAt === null かつ話数差異がある場合も競合なし
        await db.execute(
          "UPDATE novels SET bookmark_chapter_index = 3, last_read_at = NULL WHERE id = ?;",
          [seeded.id],
        );
        await act(async () => {
          pullListener?.({ pulled: true, mergedNovels: 1 });
        });
        await waitFor(() => {
          expect(result.current.novel?.bookmarkChapterIndex).toBe(3);
        });
        expect(result.current.bookmarkConflict).toBeNull();
      }

      // 2. prevLastReadAt が有効日時かつ latestNovel.lastReadAt が不正文字列 -> 競合なし
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const httpClient = new MockHttpClient();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });

        let pullListener:
          ((res: { pulled: boolean; mergedNovels: number }) => void) | null =
          null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn((listener) => {
            pullListener = listener;
            return () => {};
          }),
        };

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );
        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });

        await db.execute(
          "UPDATE novels SET bookmark_chapter_index = 2, last_read_at = 'not-a-valid-date' WHERE id = ?;",
          [seeded.id],
        );
        await act(async () => {
          pullListener?.({ pulled: true, mergedNovels: 1 });
        });
        await waitFor(() => {
          expect(result.current.novel?.bookmarkChapterIndex).toBe(2);
        });
        expect(result.current.bookmarkConflict).toBeNull();
      }

      // 3. prevLastReadAt が不正文字列かつ latestNovel.lastReadAt が有効日時 -> 競合検知されること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const httpClient = new MockHttpClient();
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        await db.execute(
          "UPDATE novels SET last_read_at = 'corrupted-date' WHERE id = ?;",
          [seeded.id],
        );

        let activeHandler: ActiveReaderConflictHandler | null = null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {};
            },
          ),
          clearPendingConflictBookmark: vi.fn(),
        };

        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
            }),
          },
        );
        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.novel?.lastReadAt).toBe("corrupted-date");

        const validRemoteTs = new Date(Date.now() - 60_000).toISOString();
        await act(async () => {
          expect(
            activeHandler?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0,
              remoteLastReadAt: validRemoteTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0,
              localLastReadAt: "corrupted-date",
            }),
          ).toBe("conflict");
        });
        await waitFor(() => {
          expect(result.current.bookmarkConflict).toEqual(
            expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          );
        });
      }
    });
  });

  describe("CacheScheduler 更新通知購読とメタデータ限定サイレント同期 (Issue #395 MK2)", () => {
    const createEventMockScheduler = () => {
      const listeners = new Set<(event: NovelUpdatedEvent) => void>();
      const unsubscribeSpy = vi.fn();
      const scheduler: CacheScheduler = {
        enqueuePrefetch: vi.fn().mockResolvedValue(undefined),
        enqueueBatchCache: vi.fn().mockResolvedValue(undefined),
        enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
        refreshNovelIndex: vi.fn().mockResolvedValue(null),
        getUpdateCheckProgress: vi.fn().mockReturnValue({
          isCheckingUpdates: false,
          status: "idle",
          current: 0,
          total: 0,
          pausedReason: "none",
        }),
        subscribeUpdateCheckProgress: vi.fn().mockReturnValue(() => {}),
        subscribeNovelUpdated: vi.fn((listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
            unsubscribeSpy();
          };
        }),
        pauseNovelTasks: vi.fn().mockResolvedValue(undefined),
        cancelNovelTasks: vi.fn().mockResolvedValue(undefined),
        cancelAllTasks: vi.fn().mockResolvedValue(undefined),
        syncNovelProgress: vi.fn().mockResolvedValue(null),
        getNovelProgress: vi.fn().mockReturnValue(null),
        isNovelBatchCaching: vi.fn().mockReturnValue(false),
        subscribeProgress: vi.fn().mockReturnValue(() => {}),
        runRateLimitedTask: vi.fn().mockResolvedValue(null),
        dispose: vi.fn(),
      };
      const emitNovelUpdated = (event: NovelUpdatedEvent) => {
        for (const listener of listeners) {
          listener(event);
        }
      };
      return { scheduler, emitNovelUpdated, unsubscribeSpy };
    };

    it("最新話閲覧中の更新完了イベント受信時、メタデータのみサイレント更新して即座に hasNextChapter === true になり、しおり・ページ・スクロール・未操作保護・競合状態は一切変更しないこと (AC-RD-35, AC-RD-38)", async () => {
      // 1) メタデータ限定更新・hasNextChapter・操作中しおり(hasPendingBookmarkRef / hasUserChangedPageRef)非破壊
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 2,
          bookmarkScrollProgress: 0.25,
        });
        await db.execute("UPDATE novels SET last_read_at = ? WHERE id = ?;", [
          "2026-01-01T00:00:00Z",
          seeded.id,
        ]);

        const { scheduler, emitNovelUpdated } = createEventMockScheduler();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              cacheScheduler: scheduler,
            }),
          },
        );

        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.totalChapters).toBe(2);
        expect(result.current.hasNextChapter).toBe(false);

        act(() => {
          result.current.setTotalPages(4);
          result.current.goToPage(3);
        });
        const prevPage = result.current.currentPage;
        const prevScroll = result.current.scrollProgress;

        // DB 側には新メタデータだけでなく意図的に異なるしおり値も設定し、しおりが上書きされないことを検証
        await db.execute(
          `UPDATE novels
           SET title = ?, author = ?, synopsis = ?, total_chapters = ?,
               latest_episode_published_at = ?, last_checked_at = ?, has_new_update = 1,
               bookmark_chapter_index = 1, bookmark_scroll_progress = 0.05, last_read_at = ?
           WHERE id = ?;`,
          [
            "更新後タイトル",
            "更新後著者",
            "更新後あらすじ",
            5,
            "2026-02-01T12:00:00Z",
            "2026-02-01T12:05:00Z",
            "2026-02-01T12:10:00Z",
            seeded.id,
          ],
        );

        await act(async () => {
          emitNovelUpdated({
            novelId: seeded.id,
            totalChapters: 5,
            hasNewUpdate: true,
            source: "background_update",
          });
        });

        await waitFor(() => {
          expect(result.current.totalChapters).toBe(5);
        });
        expect(result.current.hasNextChapter).toBe(true);
        expect(result.current.novel?.title).toBe("更新後タイトル");
        expect(result.current.novel?.author).toBe("更新後著者");
        expect(result.current.novel?.synopsis).toBe("更新後あらすじ");
        expect(result.current.novel?.latestEpisodePublishedAt).toBe(
          "2026-02-01T12:00:00Z",
        );
        expect(result.current.novel?.lastCheckedAt).toBe(
          "2026-02-01T12:05:00Z",
        );
        expect(result.current.novel?.hasNewUpdate).toBe(true);
        // しおり・既読日時・画面状態は一切破壊されない
        expect(result.current.novel?.bookmarkChapterIndex).toBe(2);
        expect(result.current.novel?.bookmarkScrollProgress).toBe(0.25);
        expect(result.current.novel?.lastReadAt).toBe("2026-01-01T00:00:00Z");
        expect(result.current.currentPage).toBe(prevPage);
        expect(result.current.scrollProgress).toBe(prevScroll);

        // hasPendingBookmarkRef が維持されているため flushBookmark で操作中の進捗を保存できる
        await act(async () => {
          await result.current.flushBookmark();
        });
        const flushed = await novelRepo.getNovelById(seeded.id);
        expect(flushed?.bookmarkChapterIndex).toBe(2);
        expect(flushed?.bookmarkScrollProgress).toBeCloseTo(prevScroll, 5);
        unmount();
      }

      // 2) 未操作保護 (hasUserChangedPageRef === false) と 1ページ自動保存予約 (isAutoSingleScreenSavePendingRef) の保持、および manual_refresh 反応
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 2,
          bookmarkScrollProgress: 0.25,
        });

        const { scheduler, emitNovelUpdated } = createEventMockScheduler();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              cacheScheduler: scheduler,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          result.current.setTotalPages(1);
        });
        expect(result.current.scrollProgress).toBe(1);

        await db.execute("UPDATE novels SET total_chapters = 4 WHERE id = ?;", [
          seeded.id,
        ]);
        await act(async () => {
          emitNovelUpdated({
            novelId: seeded.id,
            totalChapters: 4,
            hasNewUpdate: true,
            source: "manual_refresh",
          });
        });

        await waitFor(() => {
          expect(result.current.hasNextChapter).toBe(true);
        });
        expect(result.current.scrollProgress).toBe(1);

        // setTotalPages(2) で 1ページ自動保存ロールバック（isAutoSingleScreenSavePendingRef && !hasUserChangedPageRef）が正常作動する
        act(() => {
          result.current.setTotalPages(2);
        });
        expect(result.current.scrollProgress).toBe(0.25);
        unmount();
      }

      // 3) bookmarkConflict 保持中の裏更新でも競合ダイアログ状態が消えないこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const baseTs = new Date(Date.now() - 120_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

        let activeHandler: ActiveReaderConflictHandler | null = null;
        const mockSyncEngine = {
          notifyChanged: vi.fn().mockResolvedValue(undefined),
          subscribePullCompleted: vi.fn(() => () => {}),
          registerActiveReaderHandler: vi.fn(
            (handler: ActiveReaderConflictHandler) => {
              activeHandler = handler;
              return () => {};
            },
          ),
          clearPendingConflictBookmark: vi.fn(),
        };
        const { scheduler, emitNovelUpdated } = createEventMockScheduler();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mockSyncEngine as unknown as SyncEngine,
              cacheScheduler: scheduler,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        const newerTs = new Date(Date.now() - 60_000).toISOString();
        await act(async () => {
          activeHandler?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 2,
            remoteScrollProgress: 0,
            remoteLastReadAt: newerTs,
            remoteTotalChapters: 2,
            localChapterIndex: 1,
            localScrollProgress: 0.1,
            localLastReadAt: baseTs,
          });
        });
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 2,
          }),
        );

        await db.execute("UPDATE novels SET total_chapters = 4 WHERE id = ?;", [
          seeded.id,
        ]);
        await act(async () => {
          emitNovelUpdated({
            novelId: seeded.id,
            totalChapters: 4,
            hasNewUpdate: true,
            source: "background_update",
          });
        });

        await waitFor(() => {
          expect(result.current.totalChapters).toBe(4);
        });
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 2,
          }),
        );
        unmount();
      }
    });

    it("実 CacheScheduler 統合: 最新話閲覧中に裏の enqueueUpdateCheck が完了すると即座に hasNextChapter === true になり、そのまま次話へ遷移できること (AC-RD-35, AC-RD-38)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const queueRepo = new SqlQueueRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const httpClient = new MockHttpClient();
      httpClient.setResponse(`https://kakuyomu.jp/works/${KAKUYOMU_WORK_ID}`, {
        status: 200,
        headers: {},
        html: workIndexHtml,
      });
      httpClient.setResponse(/kakuyomu\.jp\/works\/.*\/episodes\/.*/, {
        status: 200,
        headers: {},
        html: episodeContentHtml,
      });

      const scheduler = createCacheScheduler({
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        queueRepository: queueRepo,
        httpClient,
        parserRegistry: createDefaultParserRegistry(),
        prefetchIntervalMs: 0,
      });

      try {
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              cacheScheduler: scheduler,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.hasNextChapter).toBe(false);

        await act(async () => {
          await scheduler.enqueueUpdateCheck([seeded.id], { force: true });
        });

        await waitFor(() => {
          expect(result.current.hasNextChapter).toBe(true);
          expect(result.current.totalChapters).toBe(4);
        });

        let moved = false;
        await act(async () => {
          moved = await result.current.goToChapter(3);
        });
        expect(moved).toBe(true);
        expect(result.current.chapterIndex).toBe(3);
        expect(result.current.chapter).not.toBeNull();
        unmount();
      } finally {
        scheduler.dispose();
      }
    });

    it("subscribeNovelUpdated: 未初期化(!isReady) / 未注入(!cacheScheduler) / 作品未ロード / 他作品 / null返却 / 例外 / await中のアンマウント・別作品切替・作品喪失の全保護分岐を安全に処理すること", async () => {
      // 1) isReady === false の間は購読しない
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const { scheduler } = createEventMockScheduler();

        const notReadyWrapper = ({
          children,
        }: {
          children: React.ReactNode;
        }) => {
          const value = {
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            httpClient: new MockHttpClient(),
            parserRegistry: createDefaultParserRegistry(),
            cacheScheduler: scheduler,
            isReady: false,
            error: null,
          } as unknown as ServiceContextValue;
          return React.createElement(
            ServiceContext.Provider,
            { value },
            children,
          );
        };

        const { unmount } = renderHook(
          () => useReader({ novelId: "n1", chapterIndex: 1 }),
          { wrapper: notReadyWrapper },
        );
        expect(scheduler.subscribeNovelUpdated).not.toHaveBeenCalled();
        unmount();
      }

      // 2) cacheScheduler 未注入時も安全に動作する
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
        });
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient: new MockHttpClient(),
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.novel?.id).toBe(seeded.id);
        unmount();
      }

      // 3) ロード中 (!novelRef.current)・他作品・null 返却・DB 例外・await 中アンマウント・unsubscribe
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
        });
        const { scheduler, emitNovelUpdated, unsubscribeSpy } =
          createEventMockScheduler();

        const getNovelSpy = vi.spyOn(novelRepo, "getNovelById");
        let resolveInitialGet!: (v: NovelRecord | null) => void;
        getNovelSpy.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveInitialGet = resolve;
            }),
        );

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              cacheScheduler: scheduler,
            }),
          },
        );
        await waitFor(() => expect(resolveInitialGet).toBeDefined());

        // 初期ロード完了前 (novelRef.current === null) の通知は無視
        const callsBeforeReady = getNovelSpy.mock.calls.length;
        act(() => {
          emitNovelUpdated({
            novelId: seeded.id,
            totalChapters: 3,
            hasNewUpdate: true,
            source: "background_update",
          });
        });
        expect(getNovelSpy).toHaveBeenCalledTimes(callsBeforeReady);

        await act(async () => {
          resolveInitialGet(seeded);
        });
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        // 別作品イベントは無視
        const callsAfterReady = getNovelSpy.mock.calls.length;
        act(() => {
          emitNovelUpdated({
            novelId: "other-novel",
            totalChapters: 10,
            hasNewUpdate: true,
            source: "background_update",
          });
        });
        expect(getNovelSpy).toHaveBeenCalledTimes(callsAfterReady);

        // getNovelById が null を返しても既存 novel を維持
        const callsBeforeNull = getNovelSpy.mock.calls.length;
        getNovelSpy.mockResolvedValueOnce(null);
        await act(async () => {
          emitNovelUpdated({
            novelId: seeded.id,
            totalChapters: 4,
            hasNewUpdate: true,
            source: "background_update",
          });
        });
        await waitFor(() =>
          expect(getNovelSpy).toHaveBeenCalledTimes(callsBeforeNull + 1),
        );
        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.novel?.totalChapters).toBe(2);

        // getNovelById が例外を投げても安全に吸収し既存 novel を維持
        const callsBeforeErr = getNovelSpy.mock.calls.length;
        getNovelSpy.mockRejectedValueOnce(new Error("DB error"));
        await act(async () => {
          emitNovelUpdated({
            novelId: seeded.id,
            totalChapters: 4,
            hasNewUpdate: true,
            source: "background_update",
          });
        });
        await waitFor(() =>
          expect(getNovelSpy).toHaveBeenCalledTimes(callsBeforeErr + 1),
        );
        await act(async () => {
          await Promise.resolve();
        });
        expect(result.current.novel?.totalChapters).toBe(2);

        // getNovelById 待機中にアンマウントされても setNovel を呼ばず安全終了
        let resolveLateUnmount!: (v: NovelRecord | null) => void;
        getNovelSpy.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveLateUnmount = resolve;
            }),
        );
        act(() => {
          emitNovelUpdated({
            novelId: seeded.id,
            totalChapters: 4,
            hasNewUpdate: true,
            source: "background_update",
          });
        });
        await waitFor(() => expect(resolveLateUnmount).toBeDefined());
        unmount();
        expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
        await act(async () => {
          resolveLateUnmount({ ...seeded, totalChapters: 99 });
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      // 4) getNovelById 待機中に別作品へ切替 / 存在しない作品へ切替（!latestInMemory と id 不一致）
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const novelA = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
        });
        const novelB = await novelRepo.upsertNovelWithToc(
          {
            siteType: "kakuyomu",
            remoteWorkId: "999999999",
            canonicalUrl: "https://kakuyomu.jp/works/999999999",
            title: "別作品B",
            author: "著者B",
            synopsis: "概要B",
            chapters: [
              {
                chapterIndex: 1,
                remoteChapterId: "b-ep-1",
                partTitle: null,
                title: "B第1話",
                url: "https://kakuyomu.jp/works/999999999/episodes/b-ep-1",
                publishedAt: "2026-01-01T00:00:00Z",
              },
            ],
            nextTocPageUrl: null,
          },
          "2026-01-01T00:00:00Z",
        );
        await chapterRepo.saveChapterBody(
          novelB.id,
          1,
          {
            remoteChapterId: "b-ep-1",
            title: "B第1話",
            bodyHtml: "<p>B本文</p>",
            byteSize: 20,
            prevChapterUrl: null,
            nextChapterUrl: null,
          },
          new Date().toISOString(),
        );

        const { scheduler, emitNovelUpdated } = createEventMockScheduler();
        const getNovelSpy = vi.spyOn(novelRepo, "getNovelById");

        const { result, rerender, unmount } = renderHook(
          ({ targetId }: { targetId: string }) =>
            useReader({ novelId: targetId, chapterIndex: 1 }),
          {
            initialProps: { targetId: novelA.id },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              cacheScheduler: scheduler,
            }),
          },
        );
        await waitFor(() => expect(result.current.novel?.id).toBe(novelA.id));

        // 作品Aの取得待機中に別作品Bへ切替
        let resolveSwitchB!: (v: NovelRecord | null) => void;
        getNovelSpy.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSwitchB = resolve;
            }),
        );
        act(() => {
          emitNovelUpdated({
            novelId: novelA.id,
            totalChapters: 5,
            hasNewUpdate: true,
            source: "background_update",
          });
        });
        await waitFor(() => expect(resolveSwitchB).toBeDefined());
        rerender({ targetId: novelB.id });
        await waitFor(() => expect(result.current.novel?.id).toBe(novelB.id));
        await act(async () => {
          resolveSwitchB({ ...novelA, title: "A遅れ更新", totalChapters: 5 });
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(result.current.novel?.id).toBe(novelB.id);
        expect(result.current.novel?.title).toBe("別作品B");

        // 作品Bの取得待機中に存在しない作品へ切替（novelRef.current === null）
        let resolveSwitchNull!: (v: NovelRecord | null) => void;
        getNovelSpy.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSwitchNull = resolve;
            }),
        );
        act(() => {
          emitNovelUpdated({
            novelId: novelB.id,
            totalChapters: 3,
            hasNewUpdate: true,
            source: "background_update",
          });
        });
        await waitFor(() => expect(resolveSwitchNull).toBeDefined());
        rerender({ targetId: "missing-novel-id" });
        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
          expect(result.current.novel).toBeNull();
        });
        await act(async () => {
          resolveSwitchNull({
            ...novelB,
            title: "B遅れ更新",
            totalChapters: 3,
          });
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(result.current.novel).toBeNull();
        unmount();
      }
    });

    it("R1-15: リーダー閲覧中にバックグラウンド更新で hasNewUpdate: true になった後、goToChapter で次話へ遷移すると clearNewUpdate が呼ばれ novel.hasNewUpdate === false になること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 2,
        cachedCount: 2,
      });

      const { scheduler, emitNovelUpdated } = createEventMockScheduler();

      const { result, unmount } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            cacheScheduler: scheduler,
          }),
        },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(result.current.novel?.hasNewUpdate).toBe(false);

      // バックグラウンド更新で第3話が追加され has_new_update = 1 になった状態を再現
      await novelRepo.upsertNovelWithToc(
        {
          siteType: "kakuyomu",
          remoteWorkId: seeded.remoteWorkId,
          canonicalUrl: seeded.canonicalUrl,
          title: seeded.title,
          author: seeded.author,
          synopsis: seeded.synopsis,
          chapters: [1, 2, 3].map((idx) => {
            const remoteChapterId =
              KAKUYOMU_EPISODE_IDS[idx - 1] ?? `ep-${idx}`;
            return {
              chapterIndex: idx,
              remoteChapterId,
              partTitle: idx >= 3 ? "第二章" : "第一章",
              title: `第${idx}話`,
              url: `https://kakuyomu.jp/works/${seeded.remoteWorkId}/episodes/${remoteChapterId}`,
              publishedAt:
                idx === 3 ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z",
            };
          }),
          nextTocPageUrl: null,
        },
        new Date().toISOString(),
        { updateOnly: true },
      );
      await chapterRepo.saveChapterBody(
        seeded.id,
        3,
        {
          remoteChapterId: KAKUYOMU_EPISODE_IDS[2] ?? "ep-3",
          title: "第3話",
          bodyHtml: "<p>第3話本文</p>",
          byteSize: 20,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );

      await act(async () => {
        emitNovelUpdated({
          novelId: seeded.id,
          totalChapters: 3,
          hasNewUpdate: true,
          source: "background_update",
        });
      });
      await waitFor(() =>
        expect(result.current.novel?.hasNewUpdate).toBe(true),
      );
      expect(result.current.hasNextChapter).toBe(true);

      const clearSpy = vi.spyOn(novelRepo, "clearNewUpdate");

      // 1) clearNewUpdate が失敗しても遷移自体は成功しエラーにしないこと（hasNewUpdate は true を維持）
      clearSpy.mockRejectedValueOnce(new Error("clearNewUpdate failed"));
      let res1: boolean | undefined;
      await act(async () => {
        res1 = await result.current.goToChapter(3);
      });
      expect(res1).toBe(true);
      expect(clearSpy).toHaveBeenCalledWith(seeded.id);
      expect(result.current.error).toBeNull();
      expect(result.current.chapterIndex).toBe(3);
      expect(result.current.novel?.hasNewUpdate).toBe(true);

      // 2) 通常の goToChapter で clearNewUpdate が成功し novel.hasNewUpdate === false かつ DB も 0 に同期されること
      clearSpy.mockClear();
      let res2: boolean | undefined;
      await act(async () => {
        res2 = await result.current.goToChapter(2);
      });
      expect(res2).toBe(true);
      expect(clearSpy).toHaveBeenCalledWith(seeded.id);
      expect(result.current.novel?.hasNewUpdate).toBe(false);
      const dbNovel = await novelRepo.getNovelById(seeded.id);
      expect(dbNovel?.hasNewUpdate).toBe(false);

      // 3) clearNewUpdate 完了前（resolve / reject 双方）にアンマウントされた場合は false を返し State 更新を抑止すること
      await db.execute("UPDATE novels SET has_new_update = 1 WHERE id = ?;", [
        seeded.id,
      ]);
      const unmountRef1 = { current: unmount };
      const origClear = novelRepo.clearNewUpdate.bind(novelRepo);
      clearSpy.mockImplementationOnce(async (id) => {
        unmountRef1.current();
        return origClear(id);
      });
      let res3: boolean | undefined;
      await act(async () => {
        res3 = await result.current.goToChapter(3);
      });
      expect(res3).toBe(false);

      // reject 前にアンマウントされた場合も false を返すこと
      const { result: result2, unmount: unmount2 } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            cacheScheduler: scheduler,
          }),
        },
      );
      await waitFor(() => expect(result2.current.isLoading).toBe(false));
      await db.execute("UPDATE novels SET has_new_update = 1 WHERE id = ?;", [
        seeded.id,
      ]);
      clearSpy.mockImplementationOnce(async () => {
        unmount2();
        throw new Error("clearNewUpdate failed after unmount");
      });
      let res4: boolean | undefined;
      await act(async () => {
        res4 = await result2.current.goToChapter(3);
      });
      expect(res4).toBe(false);
    });
  });

  describe("しおり進捗競合ダイアログ・保留評価・同一話 in-place 復元・hidden Push 順序 (Issue #418)", () => {
    function createSyncEngineMock() {
      let activeHandler: ActiveReaderConflictHandler | null = null;
      let pullListener:
        ((res: { pulled: boolean; mergedNovels: number }) => void) | null =
        null;
      const clearPendingConflictBookmark = vi.fn();
      const flushDebouncedPush = vi.fn().mockResolvedValue(undefined);
      const notifyChanged = vi.fn().mockResolvedValue(undefined);
      const registerActiveReaderHandler = vi.fn(
        (handler: ActiveReaderConflictHandler) => {
          activeHandler = handler;
          return () => {
            if (activeHandler === handler) {
              activeHandler = null;
            }
          };
        },
      );
      const syncEngine = {
        notifyChanged,
        subscribePullCompleted: vi.fn((listener) => {
          pullListener = listener;
          return () => {};
        }),
        registerActiveReaderHandler,
        clearPendingConflictBookmark,
        flushDebouncedPush,
      } as unknown as SyncEngine;
      return {
        syncEngine,
        clearPendingConflictBookmark,
        flushDebouncedPush,
        notifyChanged,
        registerActiveReaderHandler,
        getActiveHandler: () => activeHandler,
        getPullListener: () => pullListener,
      };
    }

    it("初期ロードの resolveChapterBody 中に競合検知された場合、初期 updateBookmark をスキップし本文と競合ダイアログを表示すること (AC-RD-30, AC-RD-39)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 0,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const baseTs = new Date(Date.now() - 60_000).toISOString();
      await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });

      const ch2 = await chapterRepo.getChapter(seeded.id, 2);
      const httpClient = createMockHttpClient();
      const mock = createSyncEngineMock();
      const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");
      const remoteTs = new Date(Date.now() - 10_000).toISOString();

      vi.spyOn(httpClient, "getHtml").mockImplementation(async (options) => {
        if (options.url === ch2!.url) {
          // 本文取得中に競合が到着
          expect(mock.getActiveHandler()?.getActiveNovelId()).toBe(seeded.id);
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0.7,
              remoteLastReadAt: remoteTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0,
              localLastReadAt: baseTs,
            }),
          ).toBe("conflict");
          return {
            status: 200,
            url: options.url,
            headers: {},
            html: episodeContentHtml,
          };
        }
        return { status: 200, url: options.url, headers: {}, html: "" };
      });

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
        {
          wrapper: createWithoutSchedulerWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: new SqlSettingsRepository(db),
            httpClient,
            syncEngine: mock.syncEngine,
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(updateBookmarkSpy).not.toHaveBeenCalled();
      expect(result.current.chapter?.bodyHtml).not.toBeNull();
      expect(result.current.bookmarkConflict).toEqual(
        expect.objectContaining({
          currentChapterIndex: 2,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.7,
          remoteLastReadAt: remoteTs,
        }),
      );
    });

    it("同一話競合は scroll モードで 20% 以上即競合、19% 未満は非競合、null/不正日時は非競合と判定すること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      await settingsRepo.updateReaderSettings({
        writingMode: "horizontal-tb",
        pagingMode: "scroll",
      });
      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.1,
      });
      const baseTs = new Date(Date.now() - 60_000).toISOString();
      await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
      const mock = createSyncEngineMock();

      const { result } = renderHook(
        () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            syncEngine: mock.syncEngine,
          }),
        },
      );
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      const newerTs = new Date(Date.now() - 10_000).toISOString();
      await act(async () => {
        // null / invalid timestamp は非競合
        expect(
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.8,
            remoteLastReadAt: null,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.1,
            localLastReadAt: baseTs,
          }),
        ).toBe("apply");
        expect(
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.8,
            remoteLastReadAt: "invalid-date",
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.1,
            localLastReadAt: baseTs,
          }),
        ).toBe("apply");
        // 19% 差は非競合
        expect(
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.29,
            remoteLastReadAt: newerTs,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.1,
            localLastReadAt: baseTs,
          }),
        ).toBe("apply");
        // 20% 差（浮動小数誤差含む）は scroll モードで即競合
        expect(
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.3,
            remoteLastReadAt: newerTs,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.1,
            localLastReadAt: baseTs,
          }),
        ).toBe("conflict");
      });

      expect(result.current.bookmarkConflict).toEqual(
        expect.objectContaining({
          currentChapterIndex: 1,
          remoteChapterIndex: 1,
          currentScrollProgress: 0.1,
          remoteScrollProgress: 0.3,
          effectivePagingMode: "scroll",
        }),
      );
      expect(result.current.bookmarkConflict?.currentPage).toBeUndefined();
      expect(result.current.bookmarkConflict?.remotePage).toBeUndefined();

      // 同一話 in-place "move": notifyChanged 非実行・updateSyncMetadata で remoteLastReadAt 維持
      const updateMetaSpy = vi.spyOn(novelRepo, "updateSyncMetadata");
      mock.notifyChanged.mockClear();
      await act(async () => {
        expect(await result.current.resolveBookmarkConflict("move")).toBe(true);
      });
      expect(result.current.bookmarkConflict).toBeNull();
      expect(result.current.scrollProgress).toBe(0.3);
      expect(result.current.initialScrollProgress).toBe(0.3);
      expect(updateMetaSpy).toHaveBeenCalledWith(seeded.id, {
        lastReadAt: newerTs,
      });
      expect(mock.notifyChanged).not.toHaveBeenCalled();
      expect(mock.clearPendingConflictBookmark).toHaveBeenCalledWith(seeded.id);
    });

    it("同一話 paged モードで初回 setTotalPages 計測前は保留し、確定後にページ差 >= 2 で表示、< 2 でサイレント反映すること", async () => {
      // 1) 確定後ページ差 >= 2 -> ダイアログ表示 -> 同一話 in-place move で currentPage 更新
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        const newerTs = new Date(Date.now() - 10_000).toISOString();
        await act(async () => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.6,
              remoteLastReadAt: newerTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: baseTs,
            }),
          ).toBe("conflict");
        });
        // 計測前はダイアログ未表示かつ flush/hidden 抑止
        expect(result.current.bookmarkConflict).toBeNull();
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
        await act(async () => {
          await result.current.flushBookmark();
          await result.current.updateScrollProgress(0.8);
        });
        const origVis = Object.getOwnPropertyDescriptor(
          document,
          "visibilityState",
        );
        Object.defineProperty(document, "visibilityState", {
          value: "hidden",
          configurable: true,
        });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        if (origVis) {
          Object.defineProperty(document, "visibilityState", origVis);
        }
        expect(updateSpy).not.toHaveBeenCalled();

        // 初回 setTotalPages(11) -> page 2 vs page 7 (diff 5 >= 2) -> ダイアログ表示
        act(() => {
          result.current.setTotalPages(11);
        });
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 1,
            effectivePagingMode: "paged",
            currentPage: 2,
            remotePage: 7,
          }),
        );

        // in-place move で currentPage = 7 へ復元
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            true,
          );
        });
        expect(result.current.currentPage).toBe(7);
        expect(result.current.scrollProgress).toBe(0.6);

        // 計測済み状態で totalPages > 1（totalPages=3）かつ進捗差 >= 20%（0.6 vs 0.85 -> 0.25）でもページ差 1（page 2 vs page 3）は "apply"
        act(() => {
          result.current.setTotalPages(3);
        });
        const minorPageDiffTs = new Date(Date.now() - 6_000).toISOString();
        await act(async () => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.85,
              remoteLastReadAt: minorPageDiffTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.6,
              localLastReadAt: newerTs,
            }),
          ).toBe("apply");
        });
        expect(result.current.bookmarkConflict).toBeNull();

        // 計測済み状態でページ差 >= 2（totalPages=11 -> page 7 vs page 1 -> diff 6）は "conflict"
        act(() => {
          result.current.setTotalPages(11);
        });
        const evenNewerTs = new Date(Date.now() - 5_000).toISOString();
        await act(async () => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.0,
              remoteLastReadAt: evenNewerTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.6,
              localLastReadAt: newerTs,
            }),
          ).toBe("conflict");
        });
        expect(result.current.bookmarkConflict?.remotePage).toBe(1);
        unmount();
      }

      // 2) 確定後 validTotal === 1（短文）-> ページ差 0 < 2 -> clearPending + サイレント反映（notifyChanged 非実行）
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        const newerTs = new Date(Date.now() - 10_000).toISOString();
        await act(async () => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.5,
              remoteLastReadAt: newerTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0,
              localLastReadAt: baseTs,
            }),
          ).toBe("conflict");
        });

        mock.notifyChanged.mockClear();
        const updateMetaSpy = vi.spyOn(novelRepo, "updateSyncMetadata");
        act(() => {
          result.current.setTotalPages(1);
        });
        await waitFor(() => {
          expect(updateMetaSpy).toHaveBeenCalledWith(seeded.id, {
            lastReadAt: newerTs,
          });
          expect(result.current.novel?.lastReadAt).toBe(newerTs);
        });
        expect(result.current.bookmarkConflict).toBeNull();
        expect(mock.clearPendingConflictBookmark).toHaveBeenCalledWith(
          seeded.id,
        );
        expect(result.current.scrollProgress).toBe(0.5);
        expect(mock.notifyChanged).not.toHaveBeenCalled();

        // 計測済み totalPages === 1 ではページ差 0 のため即 "apply"
        await act(async () => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 1.0,
              remoteLastReadAt: new Date(Date.now() - 1_000).toISOString(),
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.5,
              localLastReadAt: newerTs,
            }),
          ).toBe("apply");
        });
        unmount();
      }
    });

    it("同一話保留のサイレント反映で getNovelById が null の場合や例外時、およびユーザー操作済み時の分岐が安全に処理されること", async () => {
      // A: getNovelById null fallback
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        const newerTs = new Date(Date.now() - 10_000).toISOString();
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: newerTs,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        let resolveGetNull!: () => void;
        const getNullDone = new Promise<void>((r) => {
          resolveGetNull = r;
        });
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(async () => {
          resolveGetNull();
          return null;
        });
        act(() => {
          result.current.setTotalPages(1);
        });
        await act(async () => {
          await getNullDone;
          await Promise.resolve();
        });
        expect(result.current.bookmarkConflict).toBeNull();
        unmount();
      }

      // B: updateBookmark throws during silent apply
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 10_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        let resolveSilentFail!: () => void;
        const silentFailDone = new Promise<void>((r) => {
          resolveSilentFail = r;
        });
        vi.spyOn(novelRepo, "updateBookmark").mockImplementationOnce(
          async () => {
            resolveSilentFail();
            throw new Error("silent apply fail");
          },
        );
        act(() => {
          result.current.setTotalPages(1);
        });
        await act(async () => {
          await silentFailDone;
          await Promise.resolve();
        });
        expect(result.current.error).toBeNull();
        unmount();
      }

      // C: ユーザー操作済みならサイレント反映をスキップ
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 10_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
          result.current.goToPage(1);
        });
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
        await act(async () => {
          result.current.setTotalPages(1);
          await Promise.resolve();
        });
        expect(updateSpy).not.toHaveBeenCalled();
        unmount();
      }

      // D: サイレント反映の getNovelById 完了前にアンマウント
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 10_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        let resolveUnmountGet!: () => void;
        const unmountGetDone = new Promise<void>((r) => {
          resolveUnmountGet = r;
        });
        const origGet = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          async (id) => {
            unmount();
            const rec = await origGet(id);
            resolveUnmountGet();
            return rec;
          },
        );
        act(() => {
          result.current.setTotalPages(1);
        });
        await act(async () => {
          await unmountGetDone;
          await Promise.resolve();
        });
      }
    });

    it("同一話 in-place move の DB 失敗・アンマウント・getNovelById null、異話範囲外の目次補完成功/失敗/アンマウント・refreshed null を安全に処理すること", async () => {
      // 1) 同一話 in-place move: DB エラー -> ダイアログ維持・error 設定
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        const newerTs = new Date(Date.now() - 10_000).toISOString();
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: newerTs,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        vi.spyOn(novelRepo, "updateBookmark").mockRejectedValueOnce(
          new Error("in-place save fail"),
        );
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
        expect(result.current.bookmarkConflict).not.toBeNull();
        expect(result.current.error).toContain("in-place save fail");

        // getNovelById null fallback でも in-place move 成功
        vi.spyOn(novelRepo, "getNovelById").mockResolvedValueOnce(null);
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            true,
          );
        });
        expect(result.current.bookmarkConflict).toBeNull();

        // アンマウント中は false
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.9,
            remoteLastReadAt: new Date(Date.now() - 1_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.5,
            localLastReadAt: newerTs,
          });
        });
        const origGet = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          async (id) => {
            unmount();
            return origGet(id);
          },
        );
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
      }

      // 2) 異話範囲外（remoteChapterIndex > totalChapters）: 目次補完失敗 -> ダイアログ維持・error 設定
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const httpClient = createMockHttpClient();
        vi.spyOn(httpClient, "getHtml").mockRejectedValueOnce(
          new Error("TOC fetch failed"),
        );
        const mock = createSyncEngineMock();
        const { result } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: new SqlSettingsRepository(db),
              httpClient,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        const newerTs = new Date(Date.now() - 10_000).toISOString();
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: newerTs,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
        expect(result.current.bookmarkConflict).not.toBeNull();
        expect(result.current.error).toContain("TOC fetch failed");

        // 目次補完成功 -> remoteChapterIndex へ遷移・進捗復元
        vi.spyOn(httpClient, "getHtml").mockImplementation(async (options) => {
          if (options.url.includes("/episodes/")) {
            return {
              status: 200,
              url: options.url,
              headers: {},
              html: episodeContentHtml,
            };
          }
          return {
            status: 200,
            url: options.url,
            headers: {},
            html: workIndexHtml,
          };
        });
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            true,
          );
        });
        expect(result.current.bookmarkConflict).toBeNull();
        expect(result.current.chapterIndex).toBe(3);
        expect(result.current.scrollProgress).toBe(0.4);
      }

      // 3) 異話範囲外 目次補完中にアンマウント -> false
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const httpClient = createMockHttpClient();
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: new SqlSettingsRepository(db),
              httpClient,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: new Date(Date.now() - 10_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        vi.spyOn(httpClient, "getHtml").mockImplementationOnce(async () => {
          unmount();
          return {
            status: 200,
            url: seeded.canonicalUrl,
            headers: {},
            html: workIndexHtml,
          };
        });
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
      }
    });

    it("visibilitychange hidden 時に useReader 単独では SQLite へ flushBookmark のみ実行し二重 flushDebouncedPush せず、novelId 切替で競合状態がリセットされること (R1-15)", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const seeded1 = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const baseTs1 = new Date(Date.now() - 180_000).toISOString();
      await novelRepo.updateSyncMetadata?.(seeded1.id, { lastReadAt: baseTs1 });
      const seeded2 = await novelRepo.upsertNovelWithToc(
        {
          siteType: "kakuyomu",
          remoteWorkId: "22222222222222222222",
          canonicalUrl: "https://kakuyomu.jp/works/22222222222222222222",
          title: "別作品テスト",
          author: "テスト著者",
          synopsis: "切替検証用",
          chapters: [1, 2, 3].map((idx) => ({
            chapterIndex: idx,
            remoteChapterId: `ep2-${idx}`,
            partTitle: "第一章",
            title: `第${idx}話`,
            url: `https://kakuyomu.jp/works/22222222222222222222/episodes/ep2-${idx}`,
            publishedAt: "2026-01-01T00:00:00Z",
          })),
          nextTocPageUrl: null,
        },
        "2026-01-01T00:00:00Z",
      );
      await chapterRepo.saveChapterBody(
        seeded2.id,
        1,
        {
          remoteChapterId: "ep2-1",
          title: "第1話",
          bodyHtml: "<p>別作品第1話本文</p>",
          byteSize: 100,
          prevChapterUrl: null,
          nextChapterUrl: null,
        },
        new Date().toISOString(),
      );
      await novelRepo.updateBookmark(seeded2.id, 1, 0);
      const baseTs2 = new Date(Date.now() - 180_000).toISOString();
      await novelRepo.updateSyncMetadata?.(seeded2.id, { lastReadAt: baseTs2 });
      const mock = createSyncEngineMock();
      const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
      const updateSpy = vi
        .spyOn(novelRepo, "updateBookmark")
        .mockImplementation(async (...args) => {
          await origUpdate(...args);
        });

      const { result, rerender } = renderHook(
        ({ novelId }: { novelId: string }) =>
          useReader({ novelId, chapterIndex: 1 }),
        {
          initialProps: { novelId: seeded1.id },
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            syncEngine: mock.syncEngine,
          }),
        },
      );
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      expect(typeof mock.getActiveHandler()?.flushPendingBookmark).toBe(
        "function",
      );

      updateSpy.mockClear();
      await act(async () => {
        void result.current.updateScrollProgress(0.5);
      });
      const origVis = Object.getOwnPropertyDescriptor(
        document,
        "visibilityState",
      );
      Object.defineProperty(document, "visibilityState", {
        value: "hidden",
        configurable: true,
      });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => {
        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(updateSpy).toHaveBeenCalledWith(seeded1.id, 1, 0.5);
      });
      if (origVis) {
        Object.defineProperty(document, "visibilityState", origVis);
      }
      // useReader の hidden リスナーは flushDebouncedPush を直接多重呼び出ししないこと (R1-15)
      expect(mock.flushDebouncedPush).not.toHaveBeenCalled();

      // 競合を発生させた後に novelId 切替 -> 競合状態がクリアされること
      await act(async () => {
        mock.getActiveHandler()?.evaluateRemoteBookmark({
          novelId: seeded1.id,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.5,
          remoteLastReadAt: new Date(Date.now() - 120_000).toISOString(),
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0.5,
          localLastReadAt: baseTs1,
        });
      });
      expect(result.current.bookmarkConflict).not.toBeNull();

      rerender({ novelId: seeded2.id });
      await waitFor(() => {
        expect(result.current.novel?.id).toBe(seeded2.id);
        expect(result.current.isLoading).toBe(false);
      });
      expect(result.current.bookmarkConflict).toBeNull();

      // subscribePullCompleted が非競合時に同一話進捗と paged ページを同期すること
      const remoteTs = new Date(Date.now() - 120_000).toISOString();
      await db.execute(
        "UPDATE novels SET bookmark_chapter_index = 1, bookmark_scroll_progress = 0.15, last_read_at = ? WHERE id = ?;",
        [remoteTs, seeded2.id],
      );
      act(() => {
        mock.getPullListener()?.({ pulled: true, mergedNovels: 1 });
      });
      await waitFor(() => {
        expect(result.current.scrollProgress).toBe(0.15);
      });

      // 競合中は subscribePullCompleted が非破壊メタデータのみ同期すること
      await act(async () => {
        mock.getActiveHandler()?.evaluateRemoteBookmark({
          novelId: seeded2.id,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.8,
          remoteLastReadAt: new Date(Date.now() - 60_000).toISOString(),
          remoteTotalChapters: 4,
          localChapterIndex: 1,
          localScrollProgress: 0.15,
          localLastReadAt: remoteTs,
        });
      });
      await db.execute("UPDATE novels SET total_chapters = 4 WHERE id = ?;", [
        seeded2.id,
      ]);
      act(() => {
        mock.getPullListener()?.({ pulled: true, mergedNovels: 1 });
      });
      await waitFor(() => {
        expect(result.current.totalChapters).toBe(4);
      });
      expect(result.current.bookmarkConflict).not.toBeNull();
    });

    it("C1 100% 境界補完: baseline=null・NaN 進捗率・novelId 省略時 getActiveNovelId・null lastReadAt・各 await 後アンマウントを網羅すること", async () => {
      // 1) novelId 省略時の getActiveNovelId（ロード前 null / ロード後 novel.id）、baseline=null での競合、NaN remoteScrollProgress
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
        });
        await db.execute(
          "UPDATE novels SET last_read_at = NULL WHERE id = ?;",
          [seeded.id],
        );
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(() => useReader(), {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            syncEngine: mock.syncEngine,
          }),
        });
        expect(mock.getActiveHandler()?.getActiveNovelId()).toBeNull();
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(mock.getActiveHandler()?.getActiveNovelId()).toBe(seeded.id);

        // baseline === null かつ valid remoteLastReadAt -> 競合（NaN 進捗率は 0 へ正規化）
        const remoteTs = new Date(Date.now() - 60_000).toISOString();
        await act(async () => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 2,
              remoteScrollProgress: Number.NaN,
              remoteLastReadAt: remoteTs,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0,
              localLastReadAt: null,
            }),
          ).toBe("conflict");
        });
        expect(result.current.bookmarkConflict?.remoteScrollProgress).toBe(0);

        // keep 成功時に lastReadAt が null フォールバックされる分岐
        const origGet = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          async (id) => {
            const rec = await origGet(id);
            return rec ? { ...rec, lastReadAt: null } : null;
          },
        );
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("keep")).toBe(
            true,
          );
        });
        expect(result.current.bookmarkConflict).toBeNull();
        unmount();
      }

      // 2) silent apply の reloaded.lastReadAt === null 分岐
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.5,
            remoteLastReadAt: new Date(Date.now() - 10_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        const origGet = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          async (id) => {
            const rec = await origGet(id);
            return rec ? { ...rec, lastReadAt: null } : null;
          },
        );
        act(() => {
          result.current.setTotalPages(1);
        });
        await waitFor(() => {
          expect(result.current.novel?.lastReadAt).toBeNull();
        });
        expect(result.current.bookmarkConflict).toBeNull();
        unmount();
      }

      // 3) 同一話 in-place move の reloaded.lastReadAt === null / 異話 move の refreshed === null & lastReadAt === null
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 180_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        const remoteTs1 = new Date(Date.now() - 120_000).toISOString();
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: remoteTs1,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        const origGet = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          async (id) => {
            const rec = await origGet(id);
            return rec ? { ...rec, lastReadAt: null } : null;
          },
        );
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            true,
          );
        });

        // 異話 move 完了後の getNovelById が null の場合
        const remoteTs2 = new Date(Date.now() - 60_000).toISOString();
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 2,
            remoteScrollProgress: 0.3,
            remoteLastReadAt: remoteTs2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.4,
            localLastReadAt: remoteTs1,
          });
        });
        vi.spyOn(novelRepo, "getNovelById")
          .mockImplementationOnce(async (id) => origGet(id))
          .mockResolvedValueOnce(null);
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            true,
          );
        });

        // 異話 move 完了後の getNovelById で lastReadAt === null の場合
        const remoteTs3 = new Date(Date.now() - 30_000).toISOString();
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.2,
            remoteLastReadAt: remoteTs3,
            remoteTotalChapters: 3,
            localChapterIndex: 2,
            localScrollProgress: 0.3,
            localLastReadAt: null,
          });
        });
        vi.spyOn(novelRepo, "getNovelById")
          .mockImplementationOnce(async (id) => origGet(id))
          .mockImplementationOnce(async (id) => {
            const rec = await origGet(id);
            return rec ? { ...rec, lastReadAt: null } : null;
          });
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            true,
          );
        });
        unmount();
      }

      // 4) goToChapter の updateSyncMetadata 中にアンマウント & 範囲外目次補完 upsertNovelWithToc 中にアンマウント
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        const origMeta = novelRepo.updateSyncMetadata!.bind(novelRepo);
        vi.spyOn(novelRepo, "updateSyncMetadata").mockImplementationOnce(
          async (id, meta) => {
            unmount();
            return origMeta(id, meta);
          },
        );
        await act(async () => {
          expect(
            await result.current.goToChapter(2, {
              initialProgress: 0.5,
              preserveLastReadAt: new Date(Date.now() - 1_000).toISOString(),
            }),
          ).toBe(false);
        });
      }

      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const httpClient = createMockHttpClient();
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: new SqlSettingsRepository(db),
              httpClient,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: new Date(Date.now() - 10_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        const origUpsert = novelRepo.upsertNovelWithToc.bind(novelRepo);
        vi.spyOn(novelRepo, "upsertNovelWithToc").mockImplementationOnce(
          async (index, fetchedAt, options) => {
            unmount();
            return origUpsert(index, fetchedAt, options);
          },
        );
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
      }

      // 5) goToChapter で chapterRef.current が null（第1話未取得時）のフォールバック
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 0,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        await db.execute(
          "DELETE FROM chapters WHERE novel_id = ? AND chapter_index = 1;",
          [seeded.id],
        );
        const httpClient = createMockHttpClient();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWithoutSchedulerWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: new SqlSettingsRepository(db),
              httpClient,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.chapter).toBeNull();
        await act(async () => {
          expect(await result.current.goToChapter(2)).toBe(true);
        });
        unmount();
      }
    });

    it("Round 1 是正 (No. 601〜603): 自己生成 lastReadAt 非進行・作品切替ガード・保留再評価の章/作品不一致ガード・異話 move 完了前アンマウント保護", async () => {
      // No. 601a: 自端末保存由来 lastReadAt (T2) を含む subscribePullCompleted は sessionBaselineLastReadAtRef を進めず、後続 T1 (T0 < T1 < T2) の競合検知を漏らさないこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const t0 = new Date(Date.now() - 60_000).toISOString();
        const t1 = new Date(Date.now() - 30_000).toISOString();
        const t2 = new Date(Date.now() - 10_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t0 });
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementationOnce(
          async (id, chIdx, prog) => {
            await origUpdate(id, chIdx, prog);
            await novelRepo.updateSyncMetadata?.(id, { lastReadAt: t2 });
          },
        );
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        // 自端末で進捗保存 -> selfGeneratedReadAtSetRef に t2 が登録される
        act(() => {
          void result.current.updateScrollProgress(0.2);
        });
        await act(async () => {
          await result.current.flushBookmark();
        });
        expect(result.current.novel?.lastReadAt).toBe(t2);

        // subscribePullCompleted が自己生成 t2 を読み戻しても sessionBaselineLastReadAtRef (t0) は進まないこと
        act(() => {
          mock.getPullListener()?.({ pulled: true, mergedNovels: 1 });
        });
        await waitFor(() => {
          expect(result.current.novel?.lastReadAt).toBe(t2);
        });

        // T0 < T1 < T2 のリモート変更 T1 が競合として検知されること
        await act(async () => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0.5,
              remoteLastReadAt: t1,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.2,
              localLastReadAt: t2,
            }),
          ).toBe("conflict");
        });
        expect(result.current.bookmarkConflict?.remoteLastReadAt).toBe(t1);
        unmount();
      }

      // No. 601b: subscribePullCompleted 待機中に別作品へ切り替わった場合は旧作品の DB 結果で state / baseline を更新しないこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded1 = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const seeded2 = await novelRepo.upsertNovelWithToc(
          {
            siteType: "kakuyomu",
            remoteWorkId: "33333333333333333333",
            canonicalUrl: "https://kakuyomu.jp/works/33333333333333333333",
            title: "切替先作品",
            author: "テスト著者",
            synopsis: "ガード検証用",
            chapters: [1, 2].map((idx) => ({
              chapterIndex: idx,
              remoteChapterId: `ep3-${idx}`,
              partTitle: "第一章",
              title: `第${idx}話`,
              url: `https://kakuyomu.jp/works/33333333333333333333/episodes/ep3-${idx}`,
              publishedAt: "2026-01-01T00:00:00Z",
            })),
            nextTocPageUrl: null,
          },
          "2026-01-01T00:00:00Z",
        );
        await chapterRepo.saveChapterBody(
          seeded2.id,
          1,
          {
            remoteChapterId: "ep3-1",
            title: "第1話",
            bodyHtml: "<p>切替先第1話</p>",
            byteSize: 100,
            prevChapterUrl: null,
            nextChapterUrl: null,
          },
          new Date().toISOString(),
        );
        await novelRepo.updateBookmark(seeded2.id, 1, 0);
        const mock = createSyncEngineMock();
        const { result, rerender, unmount } = renderHook(
          ({ novelId }: { novelId: string }) =>
            useReader({ novelId, chapterIndex: 1 }),
          {
            initialProps: { novelId: seeded1.id },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.novel?.id).toBe(seeded1.id));
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        let resolveStalePull!: (v: NovelRecord | null) => void;
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          () =>
            new Promise((r) => {
              resolveStalePull = r;
            }),
        );
        act(() => {
          mock.getPullListener()?.({ pulled: true, mergedNovels: 1 });
        });
        rerender({ novelId: seeded2.id });
        await waitFor(() => expect(result.current.novel?.id).toBe(seeded2.id));
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        await act(async () => {
          resolveStalePull({ ...seeded1, totalChapters: 99 });
          await Promise.resolve();
        });
        expect(result.current.novel?.id).toBe(seeded2.id);
        expect(result.current.totalChapters).toBe(2);
        unmount();
      }

      // No. 602: setTotalPages の保留再評価で章不一致時はサイレント適用・clearPending をスキップすること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.5,
              remoteLastReadAt: new Date(Date.now() - 10_000).toISOString(),
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0,
              localLastReadAt: baseTs,
            }),
          ).toBe("conflict");
        });
        // 第2話へ移動して章不一致状態にしてから setTotalPages(1) -> 旧第1話の保留候補は破棄され適用されないこと
        await act(async () => {
          await result.current.goToChapter(2);
        });
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
        mock.clearPendingConflictBookmark.mockClear();
        await act(async () => {
          result.current.setTotalPages(1);
          await Promise.resolve();
        });
        expect(mock.clearPendingConflictBookmark).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
        expect(result.current.bookmarkConflict).toBeNull();
        unmount();
      }

      // No. 603: resolveBookmarkConflict("move") 異話分岐で goToChapter 成功後の getNovelById 完了時にアンマウント済みなら state 更新せず true を返すこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const baseTs = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: baseTs });
        const mock = createSyncEngineMock();
        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        await act(async () => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 2,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: new Date(Date.now() - 10_000).toISOString(),
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: baseTs,
          });
        });
        const origGet = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById")
          .mockImplementationOnce(async (id) => origGet(id))
          .mockImplementationOnce(async (id) => {
            unmount();
            return origGet(id);
          });
        mock.clearPendingConflictBookmark.mockClear();
        let moveOk = false;
        await act(async () => {
          moveOk = await result.current.resolveBookmarkConflict("move");
        });
        expect(moveOk).toBe(true);
        expect(mock.clearPendingConflictBookmark).not.toHaveBeenCalled();
      }
    });

    it("R1-15: useBackgroundAutoPull と useReader 同時マウント時の visibilitychange hidden で flushBookmark が先行完了し最新 SQLite 値で 1 回のみ Push され、並行 flushBookmark も単一フライト化されること", async () => {
      const db = await resetTestDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const settingsRepo = new SqlSettingsRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = createMockHttpClient();

      const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
        chapterCount: 3,
        cachedCount: 3,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.1,
      });
      const t0 = new Date(Date.now() - 120_000).toISOString();
      await novelRepo.updateSyncMetadata?.(seeded.id, {
        lastReadAt: t0,
        createdAt: t0,
        updatedAt: t0,
      });

      const realSyncEngine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const callOrder: string[] = [];
      let notifyUpdateStarted!: () => void;
      const updateStarted = new Promise<void>((r) => {
        notifyUpdateStarted = r;
      });
      let releaseUpdate!: () => void;
      const updateGate = new Promise<void>((r) => {
        releaseUpdate = r;
      });
      let gateEnabled = false;

      const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
      const updateSpy = vi
        .spyOn(novelRepo, "updateBookmark")
        .mockImplementation(async (id, chIdx, prog) => {
          if (gateEnabled) {
            callOrder.push(`updateBookmark:start:${prog}`);
            notifyUpdateStarted();
            await updateGate;
            await origUpdate(id, chIdx, prog);
            callOrder.push(`updateBookmark:end:${prog}`);
            return;
          }
          await origUpdate(id, chIdx, prog);
        });

      const origPushFile = bridge.pushFile.bind(bridge);
      const pushFileSpy = vi
        .spyOn(bridge, "pushFile")
        .mockImplementation(async (content: string) => {
          callOrder.push("pushFile");
          return origPushFile(content);
        });

      // AppContent と同じ順序（useBackgroundAutoPull 先 -> useReader 後）で同時マウント
      const { result, unmount } = renderHook(
        () => {
          useBackgroundAutoPull();
          return useReader({ novelId: seeded.id, chapterIndex: 1 });
        },
        {
          wrapper: createWrapper({
            novelRepository: novelRepo,
            chapterRepository: chapterRepo,
            settingsRepository: settingsRepo,
            appSettingsRepository: appSettingsRepo,
            cloudSyncBridge: bridge,
            syncEngine: realSyncEngine,
            httpClient,
          }),
        },
      );
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      // 起動時 Pull 完了を待機
      await waitFor(() => {
        expect(realSyncEngine.getLastPullCompletedAt()).not.toBeNull();
      });

      updateSpy.mockClear();
      pushFileSpy.mockClear();
      callOrder.length = 0;

      // 事前の保留 Push（古い SQLite 0.1）＋ 300ms デバウンス待機中の最新スクロール（0.77）
      void realSyncEngine.notifyChanged(10_000);
      act(() => {
        void result.current.updateScrollProgress(0.77);
      });

      gateEnabled = true;
      const origVis = Object.getOwnPropertyDescriptor(
        document,
        "visibilityState",
      );
      try {
        Object.defineProperty(document, "visibilityState", {
          value: "hidden",
          configurable: true,
        });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await updateStarted;
        // ゲート待機中に pushFile が先行実行されていないこと、および追加の flushBookmark も同一フライトに合流すること
        expect(pushFileSpy).not.toHaveBeenCalled();
        const extraFlushP = result.current.flushBookmark();
        releaseUpdate();
        await act(async () => {
          await extraFlushP;
        });

        await waitFor(() => {
          expect(pushFileSpy).toHaveBeenCalledTimes(1);
        });
        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(callOrder).toEqual([
          "updateBookmark:start:0.77",
          "updateBookmark:end:0.77",
          "pushFile",
        ]);
        const pushed = validateSyncState((await bridge.pullFile())!);
        expect(pushed.novels[seeded.id].bookmarkScrollProgress).toBe(0.77);
      } finally {
        if (origVis) {
          Object.defineProperty(document, "visibilityState", origVis);
        }
        unmount();
      }
    });

    it("R1-03: 初期ロード確定前（getReaderSettings/getNovelById 待機中）の evaluateRemoteBookmark はバッファリングして conflict を返し、初期化確定後に最新候補を再評価（偽陽性抑止・scroll競合・paged保留・非競合サイレント適用・novelId切替リセット）すること", async () => {
      // 1) 同値 T1 候補の偽陽性抑止（初期ロード完了前に T1 が着信してもダイアログを開かず clearPendingConflictBookmark のみ呼ぶ）
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.5,
        });
        const t0 = new Date(Date.now() - 120_000).toISOString();
        const t1 = new Date(Date.now() - 60_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        let isSettingsCalled = false;
        let releaseSettings!: () => void;
        const settingsGate = new Promise<void>((r) => {
          releaseSettings = r;
        });
        const origGetSettings =
          settingsRepo.getReaderSettings.bind(settingsRepo);
        vi.spyOn(settingsRepo, "getReaderSettings").mockImplementationOnce(
          async () => {
            isSettingsCalled = true;
            await settingsGate;
            return origGetSettings();
          },
        );
        const updateBookmarkSpy = vi.spyOn(novelRepo, "updateBookmark");
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );

        await waitFor(() => expect(isSettingsCalled).toBe(true));
        // 初期化確定前に null / 不正日時 / 同値 T1 / 古い T0 が着信しても即座に "apply" を返し pendingConflictBookmarks を汚染しないこと
        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.9,
              remoteLastReadAt: null,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.5,
              localLastReadAt: t1,
            }),
          ).toBe("apply");
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.8,
              remoteLastReadAt: "invalid-date",
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.5,
              localLastReadAt: t1,
            }),
          ).toBe("apply");
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.5,
              remoteLastReadAt: t1,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.5,
              localLastReadAt: t1,
            }),
          ).toBe("apply");
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0.9,
              remoteLastReadAt: t0,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.5,
              localLastReadAt: t1,
            }),
          ).toBe("apply");
          // 一方 localLastReadAt が null の候補は一時バッファ保護し、初期化確定後に DB の T1 と同値判明すればダイアログを開かず解除のみ行うこと
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.5,
              remoteLastReadAt: t1,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.5,
              localLastReadAt: null,
            }),
          ).toBe("conflict");
        });
        expect(result.current.bookmarkConflict).toBeNull();

        releaseSettings();
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.bookmarkConflict).toBeNull();
        expect(mock.clearPendingConflictBookmark).toHaveBeenCalledWith(
          seeded.id,
        );
        expect(updateBookmarkSpy).not.toHaveBeenCalled();
        unmount();
      }

      // 2) 初期設定が scroll モードのとき、設定確定前に着信した複数候補のうち最新 T3 (>=20%差) が scroll 基準で即競合ダイアログを開くこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 60_000).toISOString();
        const t3 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        let isSettingsCalled = false;
        let releaseSettings!: () => void;
        const settingsGate = new Promise<void>((r) => {
          releaseSettings = r;
        });
        const origGetSettings =
          settingsRepo.getReaderSettings.bind(settingsRepo);
        vi.spyOn(settingsRepo, "getReaderSettings").mockImplementationOnce(
          async () => {
            isSettingsCalled = true;
            await settingsGate;
            return origGetSettings();
          },
        );
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );

        await waitFor(() => expect(isSettingsCalled).toBe(true));
        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.25,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.6,
              remoteLastReadAt: t3,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });
        expect(result.current.bookmarkConflict).toBeNull();

        releaseSettings();
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 1,
            currentScrollProgress: 0.1,
            remoteScrollProgress: 0.6,
            effectivePagingMode: "scroll",
            remoteLastReadAt: t3,
          }),
        );
        unmount();
      }

      // 3) 初期ロード前バッファの非競合新着候補（差 15% < 20%）は DB 書込完了後に clearPendingConflictBookmark を呼んでサイレント適用されること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        let isSettingsCalled = false;
        let releaseSettings!: () => void;
        const settingsGate = new Promise<void>((r) => {
          releaseSettings = r;
        });
        const origGetSettings =
          settingsRepo.getReaderSettings.bind(settingsRepo);
        vi.spyOn(settingsRepo, "getReaderSettings").mockImplementationOnce(
          async () => {
            isSettingsCalled = true;
            await settingsGate;
            return origGetSettings();
          },
        );

        const callOrder: string[] = [];
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementation(
          async (...args) => {
            await origUpdate(...args);
            callOrder.push("updateBookmark");
          },
        );
        const origMeta = novelRepo.updateSyncMetadata!.bind(novelRepo);
        vi.spyOn(novelRepo, "updateSyncMetadata").mockImplementation(
          async (...args) => {
            await origMeta(...args);
            callOrder.push("updateSyncMetadata");
          },
        );
        const mock = createSyncEngineMock();
        mock.clearPendingConflictBookmark.mockImplementation(() => {
          callOrder.push("clearPendingConflictBookmark");
        });

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );

        await waitFor(() => expect(isSettingsCalled).toBe(true));
        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.25,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        releaseSettings();
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.bookmarkConflict).toBeNull();
        expect(result.current.scrollProgress).toBe(0.25);
        expect(result.current.initialScrollProgress).toBe(0.25);
        expect(result.current.novel?.lastReadAt).toBe(t2);
        expect(callOrder).toEqual([
          "updateBookmark",
          "updateSyncMetadata",
          "clearPendingConflictBookmark",
        ]);
        unmount();
      }

      // 4) 初期設定が paged モードのとき、設定確定前に着信した同一話 >=20% 候補は pendingSameChapterConflictRef へ保留され setTotalPages 後に再評価されること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        let isSettingsCalled = false;
        let releaseSettings!: () => void;
        const settingsGate = new Promise<void>((r) => {
          releaseSettings = r;
        });
        const origGetSettings =
          settingsRepo.getReaderSettings.bind(settingsRepo);
        vi.spyOn(settingsRepo, "getReaderSettings").mockImplementationOnce(
          async () => {
            isSettingsCalled = true;
            await settingsGate;
            return origGetSettings();
          },
        );
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );

        await waitFor(() => expect(isSettingsCalled).toBe(true));
        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.6,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        releaseSettings();
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        // paged 未計測なのでダイアログ未表示で保留
        expect(result.current.bookmarkConflict).toBeNull();
        act(() => {
          result.current.setTotalPages(11);
        });
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 1,
            effectivePagingMode: "paged",
            currentPage: 2,
            remotePage: 7,
          }),
        );
        unmount();
      }
    });

    it("R1-06: pendingSameChapterConflictRef の scroll 切替/確定時再評価・goToChapter クリア・setTotalPages 不一致フォールスルー・非競合サイレント適用の DB 書込後 clearPendingConflictBookmark 順序を検証すること", async () => {
      // 1) toggleWritingMode / changePagingMode で実効 scroll へ切替時に pendingSameChapterConflictRef が即再評価され競合ダイアログが開くこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.6,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });
        expect(result.current.bookmarkConflict).toBeNull();

        // toggleWritingMode (vertical-rl -> horizontal-tb => scroll) で即再評価しダイアログ表示
        await act(async () => {
          await result.current.toggleWritingMode();
        });
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 1,
            effectivePagingMode: "scroll",
            remoteScrollProgress: 0.6,
          }),
        );
        unmount();
      }

      // 1b) changePagingMode("scroll") で実効 scroll へ切替時も pendingSameChapterConflictRef が即再評価され競合ダイアログが開くこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.8,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });
        expect(result.current.bookmarkConflict).toBeNull();

        await act(async () => {
          await result.current.changePagingMode("scroll");
        });
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 1,
            effectivePagingMode: "scroll",
            remoteScrollProgress: 0.8,
          }),
        );
        unmount();
      }

      // 2) goToChapter 実行時に pendingSameChapterConflictRef がクリアされ clearPendingConflictBookmark が呼ばれ、遷移先での自動保存が停止しないこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.6,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        mock.clearPendingConflictBookmark.mockClear();
        await act(async () => {
          expect(await result.current.goToChapter(2)).toBe(true);
        });
        expect(mock.clearPendingConflictBookmark).toHaveBeenCalledWith(
          seeded.id,
        );

        // 第2話での進捗更新と flushBookmark が正常に DB 保存されること（永久停止していないこと）
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
        act(() => {
          void result.current.updateScrollProgress(0.45);
        });
        await act(async () => {
          await result.current.flushBookmark();
        });
        expect(updateSpy).toHaveBeenCalledWith(seeded.id, 2, 0.45);
        unmount();
      }

      // 3) setTotalPages で pendingSameChapterConflictRef が章不一致/作品不一致のとき clearPendingConflictBookmark を呼び、return せず単一画面 1.0 自動保存へフォールスルーすること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, rerender, unmount } = renderHook(
          ({ chIdx }: { chIdx: number }) =>
            useReader({ novelId: seeded.id, chapterIndex: chIdx }),
          {
            initialProps: { chIdx: 1 },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.6,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        // props 経由で第2話へ切替（goToChapter を経由しない章不一致）
        rerender({ chIdx: 2 });
        await waitFor(() => {
          expect(result.current.chapterIndex).toBe(2);
          expect(result.current.isLoading).toBe(false);
        });

        mock.clearPendingConflictBookmark.mockClear();
        const updateSpy = vi.spyOn(novelRepo, "updateBookmark");
        act(() => {
          result.current.setTotalPages(1);
        });
        expect(mock.clearPendingConflictBookmark).toHaveBeenCalledWith(
          seeded.id,
        );
        // 単一画面自動保存（1.0）へフォールスルーしていること
        expect(result.current.scrollProgress).toBe(1.0);
        await act(async () => {
          await result.current.flushBookmark();
        });
        expect(updateSpy).toHaveBeenCalledWith(seeded.id, 2, 1.0);
        unmount();
      }

      // 4) setTotalPages の非競合サイレント自動反映では updateBookmark -> updateSyncMetadata 完了後に clearPendingConflictBookmark が呼ばれること (#3 補強)
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        const callOrder: string[] = [];
        let releaseUpdate!: () => void;
        const updateGate = new Promise<void>((r) => {
          releaseUpdate = r;
        });
        let notifyUpdateEntered!: () => void;
        const updateEntered = new Promise<void>((r) => {
          notifyUpdateEntered = r;
        });
        let gateOn = false;
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementation(
          async (...args) => {
            if (gateOn) {
              notifyUpdateEntered();
              await updateGate;
            }
            await origUpdate(...args);
            callOrder.push("updateBookmark");
          },
        );
        const origMeta = novelRepo.updateSyncMetadata!.bind(novelRepo);
        vi.spyOn(novelRepo, "updateSyncMetadata").mockImplementation(
          async (...args) => {
            await origMeta(...args);
            callOrder.push("updateSyncMetadata");
          },
        );
        const mock = createSyncEngineMock();
        mock.clearPendingConflictBookmark.mockImplementation(() => {
          callOrder.push("clearPendingConflictBookmark");
        });

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        callOrder.length = 0;

        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.5,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        gateOn = true;
        act(() => {
          result.current.setTotalPages(1);
        });
        await updateEntered;
        // DB 書込完了前は clearPendingConflictBookmark がまだ呼ばれていないこと
        expect(mock.clearPendingConflictBookmark).not.toHaveBeenCalled();

        releaseUpdate();
        await waitFor(() => {
          expect(callOrder).toEqual([
            "updateBookmark",
            "updateSyncMetadata",
            "clearPendingConflictBookmark",
          ]);
        });
        unmount();
      }
    });

    it("R1-13: resolveBookmarkConflict('keep') は updateBookmark -> clearPendingConflictBookmark -> notifyChanged の順序で実行し、getNovelById 待機中アンマウントでも順序維持・updateBookmark 失敗時は解除/通知しないこと", async () => {
      // 1) 通常成功: updateBookmark -> clearPendingConflictBookmark -> notifyChanged
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.2,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        const callOrder: string[] = [];
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementation(
          async (...args) => {
            await origUpdate(...args);
            callOrder.push("updateBookmark");
          },
        );
        const mock = createSyncEngineMock();
        mock.clearPendingConflictBookmark.mockImplementation(() => {
          callOrder.push("clearPendingConflictBookmark");
        });
        mock.notifyChanged.mockImplementation(async () => {
          callOrder.push("notifyChanged");
        });

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        callOrder.length = 0;

        act(() => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.8,
            remoteLastReadAt: t2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.2,
            localLastReadAt: t1,
          });
        });

        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("keep")).toBe(
            true,
          );
        });
        expect(callOrder).toEqual([
          "updateBookmark",
          "clearPendingConflictBookmark",
          "notifyChanged",
        ]);
        unmount();
      }

      // 2) getNovelById 待機中にアンマウントされても clearPendingConflictBookmark -> notifyChanged が完了すること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.2,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        const callOrder: string[] = [];
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementation(
          async (...args) => {
            await origUpdate(...args);
            callOrder.push("updateBookmark");
          },
        );
        const mock = createSyncEngineMock();
        mock.clearPendingConflictBookmark.mockImplementation(() => {
          callOrder.push("clearPendingConflictBookmark");
        });
        mock.notifyChanged.mockImplementation(async () => {
          callOrder.push("notifyChanged");
        });

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        callOrder.length = 0;

        act(() => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.8,
            remoteLastReadAt: t2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.2,
            localLastReadAt: t1,
          });
        });

        const origGet = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          async (id) => {
            unmount();
            return origGet(id);
          },
        );
        let keepOk = true;
        await act(async () => {
          keepOk = await result.current.resolveBookmarkConflict("keep");
        });
        expect(keepOk).toBe(false);
        expect(callOrder).toEqual([
          "updateBookmark",
          "clearPendingConflictBookmark",
          "notifyChanged",
        ]);
      }

      // 3) updateBookmark 失敗時は clearPendingConflictBookmark / notifyChanged を呼ばず競合ダイアログを維持すること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.2,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.8,
            remoteLastReadAt: t2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.2,
            localLastReadAt: t1,
          });
        });

        mock.clearPendingConflictBookmark.mockClear();
        mock.notifyChanged.mockClear();
        vi.spyOn(novelRepo, "updateBookmark").mockRejectedValueOnce(
          new Error("keep db failed"),
        );

        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("keep")).toBe(
            false,
          );
        });
        expect(mock.clearPendingConflictBookmark).not.toHaveBeenCalled();
        expect(mock.notifyChanged).not.toHaveBeenCalled();
        expect(result.current.bookmarkConflict).not.toBeNull();
        unmount();
      }
    });

    it("R1-17: 異話 move の範囲外目次補完で cacheScheduler 注入時は refreshNovelIndex を優先し、成功・null 中断・例外・アンマウント・未注入フォールバックを正しく処理すること", async () => {
      // 1) cacheScheduler 注入時: refreshNovelIndex 成功 -> 第3話へ移動し進捗復元
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const queueRepo = new SqlQueueRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        const httpClient = createMockHttpClient();
        vi.spyOn(httpClient, "getHtml").mockImplementation(async (options) => {
          if (options.url.includes("/episodes/")) {
            return {
              status: 200,
              url: options.url,
              headers: {},
              html: episodeContentHtml,
            };
          }
          return {
            status: 200,
            url: options.url,
            headers: {},
            html: workIndexHtml,
          };
        });
        const scheduler = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient,
          parserRegistry: createDefaultParserRegistry(),
        });
        const refreshSpy = vi.spyOn(scheduler, "refreshNovelIndex");
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              cacheScheduler: scheduler,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: t2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: t1,
          });
        });

        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            true,
          );
        });
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(refreshSpy).toHaveBeenCalledWith(seeded.id);
        expect(result.current.bookmarkConflict).toBeNull();
        expect(result.current.chapterIndex).toBe(3);
        expect(result.current.scrollProgress).toBe(0.4);
        scheduler.dispose();
        unmount();
      }

      // 2) cacheScheduler.refreshNovelIndex が null を返却 -> 安全中断 false（ダイアログ維持・goToChapter 非実行）
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const queueRepo = new SqlQueueRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        const httpClient = createMockHttpClient();
        const scheduler = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient,
          parserRegistry: createDefaultParserRegistry(),
        });
        const refreshSpy = vi
          .spyOn(scheduler, "refreshNovelIndex")
          .mockResolvedValueOnce(null);
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              cacheScheduler: scheduler,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: t2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: t1,
          });
        });

        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
        expect(refreshSpy).toHaveBeenCalledWith(seeded.id);
        expect(result.current.bookmarkConflict).not.toBeNull();
        expect(result.current.chapterIndex).toBe(1);

        // refreshNovelIndex 待機中アンマウント -> false
        refreshSpy.mockImplementationOnce(async () => {
          unmount();
          return null;
        });
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
        scheduler.dispose();
      }

      // 3) refreshNovelIndex 後の getNovelById が null / 待機中アンマウント / 例外時も安全中断すること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const queueRepo = new SqlQueueRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        const httpClient = createMockHttpClient();
        const scheduler = createCacheScheduler({
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          queueRepository: queueRepo,
          httpClient,
          parserRegistry: createDefaultParserRegistry(),
        });
        const parser = createDefaultParserRegistry().requireParser(
          seeded.canonicalUrl,
        );
        const parsedIndex = parser.parseNovelIndex(
          workIndexHtml,
          seeded.canonicalUrl,
        );
        const refreshSpy = vi
          .spyOn(scheduler, "refreshNovelIndex")
          .mockRejectedValueOnce(new Error("scheduler refresh fail"))
          .mockResolvedValueOnce(parsedIndex)
          .mockResolvedValueOnce(parsedIndex);
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              httpClient,
              cacheScheduler: scheduler,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.4,
            remoteLastReadAt: t2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0,
            localLastReadAt: t1,
          });
        });

        // 例外時: error 設定・false 返却
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
        expect(result.current.error).toContain("scheduler refresh fail");
        expect(result.current.bookmarkConflict).not.toBeNull();

        // refreshNovelIndex 非 null 後 getNovelById が null -> 作品未更新のまま false
        vi.spyOn(novelRepo, "getNovelById").mockResolvedValueOnce(null);
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
        expect(result.current.bookmarkConflict).not.toBeNull();

        // refreshNovelIndex 非 null 後 getNovelById 待機中にアンマウント -> false
        const origGet = novelRepo.getNovelById.bind(novelRepo);
        vi.spyOn(novelRepo, "getNovelById").mockImplementationOnce(
          async (id) => {
            unmount();
            return origGet(id);
          },
        );
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            false,
          );
        });
        expect(refreshSpy).toHaveBeenCalledTimes(3);
        scheduler.dispose();
      }
    });

    it("R1-12: scrollRestoreKey が初期値 0 から同一話 in-place move・非競合同期（subscribePullCompleted）・サイレント自動反映で同値進捗でも単調増加すること", async () => {
      // 1) 同一話 in-place move & subscribePullCompleted 非競合同一話進捗同期（remoteScrollProgress === initialScrollProgress）
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.4,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 60_000).toISOString();
        const t3 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.initialScrollProgress).toBe(0.4);
        expect(result.current.scrollRestoreKey).toBe(0);

        // ユーザーが 0.85 へスクロールした後に remoteScrollProgress=0.4（initialScrollProgress と同値）で競合 -> move
        act(() => {
          void result.current.updateScrollProgress(0.85);
        });
        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.4,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.85,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });
        await act(async () => {
          expect(await result.current.resolveBookmarkConflict("move")).toBe(
            true,
          );
        });
        expect(result.current.initialScrollProgress).toBe(0.4);
        expect(result.current.scrollRestoreKey).toBe(1);

        // 続けて非競合の同一話進捗同期（同値 0.4, 新しい lastReadAt=t3）で scrollRestoreKey が 2 へ増加
        await novelRepo.updateBookmark(seeded.id, 1, 0.4);
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t3 });
        await act(async () => {
          mock.getPullListener()?.({ pulled: true, mergedNovels: 1 });
        });
        await waitFor(() => expect(result.current.novel?.lastReadAt).toBe(t3));
        expect(result.current.initialScrollProgress).toBe(0.4);
        expect(result.current.scrollRestoreKey).toBe(2);
        unmount();
      }

      // 2) 非競合サイレント自動反映（setTotalPages 時のページ差 < 2）でも scrollRestoreKey が増加すること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.scrollRestoreKey).toBe(0);

        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.35,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        await act(async () => {
          result.current.setTotalPages(2);
        });
        await waitFor(() => expect(result.current.novel?.lastReadAt).toBe(t2));
        expect(result.current.initialScrollProgress).toBe(0.35);
        expect(result.current.scrollRestoreKey).toBe(1);
        unmount();
      }
    });

    it("R1-03/R1-06 境界分岐補完: 初期バッファの別作品破棄・サイレント適用中アンマウント・scroll確定再評価時の章不一致破棄と20%未満サイレント反映およびアンマウント保護を網羅すること", async () => {
      // 1) 初期ロード前バッファ候補が別 novelId の場合は clearPendingConflictBookmark(otherId) を呼んで破棄すること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        let isSettingsCalled = false;
        let releaseSettings!: () => void;
        const settingsGate = new Promise<void>((r) => {
          releaseSettings = r;
        });
        const origGetSettings =
          settingsRepo.getReaderSettings.bind(settingsRepo);
        vi.spyOn(settingsRepo, "getReaderSettings").mockImplementationOnce(
          async () => {
            isSettingsCalled = true;
            await settingsGate;
            return origGetSettings();
          },
        );
        const mock = createSyncEngineMock();

        const { result, unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );

        await waitFor(() => expect(isSettingsCalled).toBe(true));
        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: "other-novel-id",
              remoteChapterIndex: 2,
              remoteScrollProgress: 0.7,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        releaseSettings();
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(mock.clearPendingConflictBookmark).toHaveBeenCalledWith(
          "other-novel-id",
        );
        expect(result.current.bookmarkConflict).toBeNull();
        unmount();
      }

      // 2) 初期ロード前バッファの非競合サイレント適用中にアンマウントされた場合は安全に中断すること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });

        let isSettingsCalled = false;
        let releaseSettings!: () => void;
        const settingsGate = new Promise<void>((r) => {
          releaseSettings = r;
        });
        const origGetSettings =
          settingsRepo.getReaderSettings.bind(settingsRepo);
        vi.spyOn(settingsRepo, "getReaderSettings").mockImplementationOnce(
          async () => {
            isSettingsCalled = true;
            await settingsGate;
            return origGetSettings();
          },
        );

        const mock = createSyncEngineMock();

        const { unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 1 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );

        let isUpdateCalled = false;
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementationOnce(
          async (...args) => {
            isUpdateCalled = true;
            unmount();
            await origUpdate(...args);
          },
        );

        await waitFor(() => expect(isSettingsCalled).toBe(true));
        act(() => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.25,
            remoteLastReadAt: t2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.1,
            localLastReadAt: t1,
          });
        });

        releaseSettings();
        await waitFor(() => expect(isUpdateCalled).toBe(true));
      }

      // 3) pendingSameChapterConflictRef 保持中に別話 chapterIndex かつ scroll 設定で再ロードされた場合、章不一致で破棄しつつ clearPendingConflictBookmark を呼ぶこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, rerender, unmount } = renderHook(
          ({ ch }: { ch?: number }) =>
            useReader({ novelId: seeded.id, chapterIndex: ch }),
          {
            initialProps: { ch: undefined as number | undefined },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.6,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });
        rerender({ ch: 2 });
        await waitFor(() => expect(result.current.chapterIndex).toBe(2));
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(mock.clearPendingConflictBookmark).toHaveBeenCalledWith(
          seeded.id,
        );
        expect(result.current.bookmarkConflict).toBeNull();
        unmount();
      }

      // 4) pendingSameChapterConflictRef 保持中に実効 scroll で同一話再ロードし差分 < 20% となった場合、サイレント適用＋DB 書込後解除が完遂すること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, rerender, unmount } = renderHook(
          ({ ch }: { ch?: number }) =>
            useReader({ novelId: seeded.id, chapterIndex: ch }),
          {
            initialProps: { ch: undefined as number | undefined },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.35,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });

        await novelRepo.updateBookmark(seeded.id, 1, 0.25);
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });

        const callOrder: string[] = [];
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementation(
          async (...args) => {
            await origUpdate(...args);
            callOrder.push("updateBookmark");
          },
        );
        const origMeta = novelRepo.updateSyncMetadata!.bind(novelRepo);
        vi.spyOn(novelRepo, "updateSyncMetadata").mockImplementation(
          async (...args) => {
            await origMeta(...args);
            callOrder.push("updateSyncMetadata");
          },
        );
        mock.clearPendingConflictBookmark.mockImplementation(() => {
          callOrder.push("clearPendingConflictBookmark");
        });

        rerender({ ch: 1 });
        await waitFor(() => expect(result.current.novel?.lastReadAt).toBe(t2));
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.bookmarkConflict).toBeNull();
        expect(result.current.scrollProgress).toBe(0.35);
        expect(result.current.scrollRestoreKey).toBe(1);
        expect(callOrder).toEqual([
          "updateBookmark",
          "updateSyncMetadata",
          "clearPendingConflictBookmark",
        ]);
        unmount();
      }

      // 5) scroll 確定再評価のサイレント適用（scrollReevalPromise）待機中にアンマウントされた場合は安全に中断すること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, rerender, unmount } = renderHook(
          ({ ch }: { ch?: number }) =>
            useReader({ novelId: seeded.id, chapterIndex: ch }),
          {
            initialProps: { ch: undefined as number | undefined },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        act(() => {
          mock.getActiveHandler()?.evaluateRemoteBookmark({
            novelId: seeded.id,
            remoteChapterIndex: 1,
            remoteScrollProgress: 0.35,
            remoteLastReadAt: t2,
            remoteTotalChapters: 3,
            localChapterIndex: 1,
            localScrollProgress: 0.1,
            localLastReadAt: t1,
          });
        });

        await novelRepo.updateBookmark(seeded.id, 1, 0.25);
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });

        let isUpdateCalled = false;
        const origUpdate = novelRepo.updateBookmark.bind(novelRepo);
        vi.spyOn(novelRepo, "updateBookmark").mockImplementationOnce(
          async (...args) => {
            isUpdateCalled = true;
            unmount();
            await origUpdate(...args);
          },
        );

        rerender({ ch: 1 });
        await waitFor(() => expect(isUpdateCalled).toBe(true));
      }
    });

    it("PR #435 Round 1 (5063728043): 初期ロード窓・novelId 切替窓で古い/同値/不正/自己生成リモート候補は即 apply を返して実 SyncEngine の Trailing Push・アンマウント時上書きを防ぎ、新着候補のみバッファ・置換・切替跨ぎ維持されること", async () => {
      // 1) 実 SyncEngine: ローカルの方が新しい状態で初期ロード中に Pull + Trailing Push やアンマウント後 Push が起きても古いリモート値へ巻き戻されないこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        const appSettingsRepo = new SqlAppSettingsRepository(db);
        const parserRegistry = createDefaultParserRegistry();
        const httpClient = createMockHttpClient();
        const bridge = new MockCloudSyncBridge();
        await bridge.signIn();

        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 2,
          bookmarkScrollProgress: 0.7,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, {
          lastReadAt: t2,
          createdAt: t1,
          updatedAt: t2,
        });

        // Drive 側には古いリモート進捗（第1話 0.1, T1 < T2）を配置
        await bridge.pushFile(
          JSON.stringify({
            version: 1,
            lastSyncedAt: t1,
            novels: {
              [seeded.id]: {
                id: seeded.id,
                siteType: seeded.siteType,
                remoteWorkId: seeded.remoteWorkId,
                canonicalUrl: seeded.canonicalUrl,
                title: seeded.title,
                author: seeded.author,
                synopsis: seeded.synopsis,
                totalChapters: 3,
                hasNewUpdate: 0,
                latestEpisodePublishedAt: null,
                bookmarkChapterIndex: 1,
                bookmarkScrollProgress: 0.1,
                lastReadAt: t1,
                isFavorite: 0,
                readChapterIds: ["1"],
                createdAt: t1,
                updatedAt: t1,
              },
            },
            deletedNovels: {},
          }),
        );

        const realSyncEngine = new SyncEngine({
          bridge,
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          appSettingsRepository: appSettingsRepo,
          parserRegistry,
          httpClient,
        });
        // 未送信ローカル変更フラグを立てた状態（Pull 完了後に Trailing Push が走る）
        void realSyncEngine.notifyChanged(60_000);

        let isSettingsCalled = false;
        let releaseSettings!: () => void;
        const settingsGate = new Promise<void>((r) => {
          releaseSettings = r;
        });
        const origGetSettings =
          settingsRepo.getReaderSettings.bind(settingsRepo);
        vi.spyOn(settingsRepo, "getReaderSettings").mockImplementationOnce(
          async () => {
            isSettingsCalled = true;
            await settingsGate;
            return origGetSettings();
          },
        );

        const { unmount } = renderHook(
          () => useReader({ novelId: seeded.id, chapterIndex: 2 }),
          {
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              appSettingsRepository: appSettingsRepo,
              cloudSyncBridge: bridge,
              syncEngine: realSyncEngine,
              httpClient,
            }),
          },
        );

        await waitFor(() => expect(isSettingsCalled).toBe(true));

        // 初期ロード確定前に Pull（＋Trailing Push）が走っても古いリモート T1 が pendingConflictBookmarks を汚染せずローカル T2（第2話 0.7）が Push されること
        await act(async () => {
          await realSyncEngine.pullAndMerge();
        });
        const stateAfterPull = validateSyncState((await bridge.pullFile())!);
        expect(stateAfterPull.novels[seeded.id].bookmarkChapterIndex).toBe(2);
        expect(stateAfterPull.novels[seeded.id].bookmarkScrollProgress).toBe(
          0.7,
        );
        expect(stateAfterPull.novels[seeded.id].lastReadAt).toBe(t2);

        // 初期ロード完了前にアンマウントしてから追加 Push してもローカル T2 が維持されること
        unmount();
        releaseSettings();
        await realSyncEngine.pushCurrentState();
        const stateAfterUnmountPush = validateSyncState(
          (await bridge.pullFile())!,
        );
        expect(
          stateAfterUnmountPush.novels[seeded.id].bookmarkChapterIndex,
        ).toBe(2);
        expect(
          stateAfterUnmountPush.novels[seeded.id].bookmarkScrollProgress,
        ).toBe(0.7);
      }

      // 2) selfGeneratedReadAtSetRef 包含時は初期ロード窓でも即 "apply"、localLastReadAt 不正日時時はバッファ保護・古い候補は上書きしないこと
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });
        const seeded = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 3,
          cachedCount: 3,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 60_000).toISOString();
        const t3 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, rerender, unmount } = renderHook(
          ({ ch }: { ch: number }) =>
            useReader({ novelId: seeded.id, chapterIndex: ch }),
          {
            initialProps: { ch: 1 },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        // 自端末書き込みで selfGeneratedReadAtSetRef に現在時刻を登録
        act(() => {
          void result.current.updateScrollProgress(0.4);
        });
        await act(async () => {
          await result.current.flushBookmark();
        });
        const selfTs = result.current.novel!.lastReadAt!;

        // 同一作品で再ロード窓を作る（DB の lastReadAt を t1 に戻して t3 が新着になるよう調整）
        await novelRepo.updateSyncMetadata?.(seeded.id, { lastReadAt: t1 });
        let isSettingsCalled = false;
        let releaseSettings!: () => void;
        const settingsGate = new Promise<void>((r) => {
          releaseSettings = r;
        });
        const origGetSettings =
          settingsRepo.getReaderSettings.bind(settingsRepo);
        vi.spyOn(settingsRepo, "getReaderSettings").mockImplementationOnce(
          async () => {
            isSettingsCalled = true;
            await settingsGate;
            return origGetSettings();
          },
        );

        rerender({ ch: 2 });
        await waitFor(() => expect(isSettingsCalled).toBe(true));

        act(() => {
          // 自己生成タイムスタンプは初期ロード窓でも即 "apply"
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0.9,
              remoteLastReadAt: selfTs,
              remoteTotalChapters: 3,
              localChapterIndex: 2,
              localScrollProgress: 0,
              localLastReadAt: null,
            }),
          ).toBe("apply");
          // localLastReadAt が不正日時文字列のときは有効な remoteLastReadAt=t3 をバッファ保護
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0.8,
              remoteLastReadAt: t3,
              remoteTotalChapters: 3,
              localChapterIndex: 2,
              localScrollProgress: 0,
              localLastReadAt: "invalid-local-date",
            }),
          ).toBe("conflict");
          // 既バッファ t3 より古い t2 は上書きしないこと
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: seeded.id,
              remoteChapterIndex: 3,
              remoteScrollProgress: 0.2,
              remoteLastReadAt: t2,
              remoteTotalChapters: 3,
              localChapterIndex: 2,
              localScrollProgress: 0,
              localLastReadAt: "invalid-local-date",
            }),
          ).toBe("conflict");
        });

        releaseSettings();
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            remoteChapterIndex: 3,
            remoteScrollProgress: 0.8,
            remoteLastReadAt: t3,
          }),
        );
        unmount();
      }

      // 3) novelId 切替窓（novelRef.current?.id !== candidate.novelId）で旧作品と誤比較せず、新作品向けバッファが置換・切替跨ぎ維持され、別作品切替時はクリアされること
      {
        const db = await resetTestDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const settingsRepo = new SqlSettingsRepository(db);
        await settingsRepo.updateReaderSettings({
          writingMode: "horizontal-tb",
          pagingMode: "scroll",
        });

        const novelA = await seedNovelWithChapters(novelRepo, chapterRepo, {
          chapterCount: 2,
          cachedCount: 2,
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: 0.1,
        });
        const novelB = await novelRepo.upsertNovelWithToc(
          {
            siteType: "kakuyomu",
            remoteWorkId: "2222222222222222222",
            canonicalUrl: "https://kakuyomu.jp/works/2222222222222222222",
            title: "作品B",
            author: "作者B",
            synopsis: "概要B",
            chapters: [
              {
                chapterIndex: 1,
                remoteChapterId: "b1",
                partTitle: null,
                title: "B第1話",
                url: "https://kakuyomu.jp/works/2222222222222222222/episodes/b1",
                publishedAt: null,
              },
            ],
            nextTocPageUrl: null,
          },
          "2026-01-01T00:00:00Z",
        );
        await chapterRepo.saveChapterBody(
          novelB.id,
          1,
          {
            remoteChapterId: "b1",
            title: "B第1話",
            bodyHtml: "<p>作品B第1話本文</p>",
            byteSize: 100,
            prevChapterUrl: null,
            nextChapterUrl: null,
          },
          new Date().toISOString(),
        );
        const novelC = await novelRepo.upsertNovelWithToc(
          {
            siteType: "kakuyomu",
            remoteWorkId: "3333333333333333333",
            canonicalUrl: "https://kakuyomu.jp/works/3333333333333333333",
            title: "作品C",
            author: "作者C",
            synopsis: "概要C",
            chapters: [
              {
                chapterIndex: 1,
                remoteChapterId: "c1",
                partTitle: null,
                title: "C第1話",
                url: "https://kakuyomu.jp/works/3333333333333333333/episodes/c1",
                publishedAt: null,
              },
            ],
            nextTocPageUrl: null,
          },
          "2026-01-01T00:00:00Z",
        );
        await chapterRepo.saveChapterBody(
          novelC.id,
          1,
          {
            remoteChapterId: "c1",
            title: "C第1話",
            bodyHtml: "<p>作品C第1話本文</p>",
            byteSize: 100,
            prevChapterUrl: null,
            nextChapterUrl: null,
          },
          new Date().toISOString(),
        );

        const t0 = new Date(Date.now() - 180_000).toISOString();
        const t1 = new Date(Date.now() - 120_000).toISOString();
        const t2 = new Date(Date.now() - 60_000).toISOString();
        const t3 = new Date(Date.now() - 30_000).toISOString();
        await novelRepo.updateSyncMetadata?.(novelA.id, { lastReadAt: t1 });
        await novelRepo.updateBookmark(novelB.id, 1, 0.2);
        await novelRepo.updateSyncMetadata?.(novelB.id, { lastReadAt: t1 });
        await novelRepo.updateBookmark(novelC.id, 1, 0.2);
        await novelRepo.updateSyncMetadata?.(novelC.id, { lastReadAt: t1 });
        const mock = createSyncEngineMock();

        const { result, rerender, unmount } = renderHook(
          ({ id }: { id: string }) =>
            useReader({ novelId: id, chapterIndex: 1 }),
          {
            initialProps: { id: novelA.id },
            wrapper: createWrapper({
              novelRepository: novelRepo,
              chapterRepository: chapterRepo,
              settingsRepository: settingsRepo,
              syncEngine: mock.syncEngine,
            }),
          },
        );
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.novel?.id).toBe(novelA.id);

        // novelA ロード済み（isInitialLoadReadyRef === true）の状態で novelB 候補が着信（レンダー〜useEffect 間の novelId 切替窓を模擬）
        act(() => {
          // 1) novelB の古い候補は旧作品 novelA と誤比較されず即 "apply"
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: novelB.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.9,
              remoteLastReadAt: t0,
              remoteTotalChapters: 1,
              localChapterIndex: 1,
              localScrollProgress: 0.2,
              localLastReadAt: t1,
            }),
          ).toBe("apply");
          expect(result.current.bookmarkConflict).toBeNull();

          // 2) 別作品（novelC）の最新 T3 候補が先に入っていても、後続の novelB（T2 < T3）が existing.novelId !== candidate.novelId で置換すること
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: novelC.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.9,
              remoteLastReadAt: t3,
              remoteTotalChapters: 1,
              localChapterIndex: 1,
              localScrollProgress: 0.2,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: novelB.id,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.8,
              remoteLastReadAt: t2,
              remoteTotalChapters: 1,
              localChapterIndex: 1,
              localScrollProgress: 0.2,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
          // novelA 側にはダイアログを出さないこと
          expect(result.current.bookmarkConflict).toBeNull();
        });

        // novelB へ切替 -> useEffect([novelId]) で novelB 向けバッファは消去されず、novelB 初期ロード完了時に競合ダイアログが開くこと
        rerender({ id: novelB.id });
        await waitFor(() => expect(result.current.novel?.id).toBe(novelB.id));
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.bookmarkConflict).toEqual(
          expect.objectContaining({
            currentChapterIndex: 1,
            remoteChapterIndex: 1,
            currentScrollProgress: 0.2,
            remoteScrollProgress: 0.8,
            remoteLastReadAt: t2,
          }),
        );

        // 逆に novelA 向けバッファが残った状態で novelC へ切替えた場合は useEffect([novelId]) でクリアされること
        act(() => {
          expect(
            mock.getActiveHandler()?.evaluateRemoteBookmark({
              novelId: novelA.id,
              remoteChapterIndex: 2,
              remoteScrollProgress: 0.9,
              remoteLastReadAt: t3,
              remoteTotalChapters: 2,
              localChapterIndex: 1,
              localScrollProgress: 0.1,
              localLastReadAt: t1,
            }),
          ).toBe("conflict");
        });
        rerender({ id: novelC.id });
        await waitFor(() => expect(result.current.novel?.id).toBe(novelC.id));
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.bookmarkConflict).toBeNull();
        unmount();
      }
    });
  });
});
