import { render, screen, waitFor, act } from "@testing-library/react";
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { composeStories } from "@storybook/react";
import * as stories from "./ReaderContainer.stories";
import { ReaderContainer, type ReaderContainerProps } from "./ReaderContainer";
import * as ReaderPageModule from "./ReaderPage";
import { ServiceProvider } from "../../../app/ServiceProvider";
import { RouterProvider, useRouter } from "../../../app/router";
import { resetTestDb } from "../../../storage/adapter/inMemoryDb";
import type { DatabaseAdapter } from "../../../storage/adapter/types";
import type {
  NovelRecord,
  ChapterRecord,
  NovelRepository,
  ChapterRepository,
  SettingsRepository,
  ReaderSettings,
} from "../../../storage/types";
import type { HttpClientBridge } from "../../../bridges/http/types";
import type { ParserRegistry } from "../../../parsers/parserRegistry";
import type {
  ActiveReaderConflictHandler,
  SyncEngine,
} from "../../cloud-sync/services/syncEngine";

const {
  Default,
  WithBookmark,
  Loading,
  Empty,
  WithCustomCallbacks,
  PagedMode,
} = composeStories(stories);

const sampleNovel: NovelRecord = {
  id: "kakuyomu:16817330658027210412",
  siteType: "kakuyomu",
  remoteWorkId: "16817330658027210412",
  canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
  title: "境界迷宮と異界の魔術師",
  author: "小野崎",
  synopsis: "異界から迷い込んだ青年が紡ぐファンタジー戦記。",
  totalChapters: 3,
  cachedChapters: 3,
  totalByteSize: 10240,
  bookmarkChapterIndex: null,
  bookmarkScrollProgress: 0,
  isFavorite: false,
  lastCheckedAt: null,
  lastReadAt: null,
  createdAt: "2026-10-25T10:00:00Z",
  updatedAt: "2026-10-26T07:00:00Z",
};

const sampleChapter1: ChapterRecord = {
  id: "kakuyomu:16817330658027210412:1",
  novelId: "kakuyomu:16817330658027210412",
  chapterIndex: 1,
  remoteChapterId: "1",
  partTitle: "第一部 旅立ち",
  title: "第1話 出会い",
  url: "https://kakuyomu.jp/works/16817330658027210412/episodes/1",
  bodyHtml:
    '<p>青い空に、二つの<ruby>太陽<rt>たいよう</rt></ruby>が輝いていた。<em class="bouten">異界</em>の地平線が広がる。</p>',
  byteSize: 1024,
  isRead: false,
  publishedAt: "2026-01-01T10:00:00Z",
  downloadedAt: new Date().toISOString(),
};

const sampleChapter2: ChapterRecord = {
  id: "kakuyomu:16817330658027210412:2",
  novelId: "kakuyomu:16817330658027210412",
  chapterIndex: 2,
  remoteChapterId: "2",
  partTitle: "第一部 旅立ち",
  title: "第2話 覚醒",
  url: "https://kakuyomu.jp/works/16817330658027210412/episodes/2",
  bodyHtml: "<p>木々が生い茂る迷宮の深層で、少年は静かに魔力を練り上げた。</p>",
  byteSize: 1200,
  isRead: false,
  publishedAt: "2026-01-02T10:00:00Z",
  downloadedAt: new Date().toISOString(),
};

const sampleChapter3: ChapterRecord = {
  id: "kakuyomu:16817330658027210412:3",
  novelId: "kakuyomu:16817330658027210412",
  chapterIndex: 3,
  remoteChapterId: "3",
  partTitle: "第二部 試練",
  title: "第3話 決戦の序曲",
  url: "https://kakuyomu.jp/works/16817330658027210412/episodes/3",
  bodyHtml: "<p>決戦の鐘が響き渡り、運命の歯車が動き始める。</p>",
  byteSize: 1500,
  isRead: false,
  publishedAt: "2026-01-03T10:00:00Z",
  downloadedAt: new Date().toISOString(),
};

function createMockNovelRepo(initialNovel: NovelRecord | null = sampleNovel): {
  repo: NovelRepository;
  updateBookmarkSpy: ReturnType<typeof vi.fn>;
} {
  let currentNovel = initialNovel;
  const updateBookmarkSpy = vi.fn(
    async (_id: string, chapterIndex: number, progress: number) => {
      if (currentNovel) {
        currentNovel = {
          ...currentNovel,
          bookmarkChapterIndex: chapterIndex,
          bookmarkScrollProgress: progress,
          lastReadAt: new Date().toISOString(),
        };
      }
    },
  );
  const repo: NovelRepository = {
    listNovels: async () => (currentNovel ? [currentNovel] : []),
    getNovelById: async (id: string) =>
      currentNovel && currentNovel.id === id ? currentNovel : null,
    upsertNovelWithToc: async () =>
      currentNovel ?? ({} as unknown as NovelRecord),
    updateBookmark: updateBookmarkSpy,
    setFavorite: async (_id: string, isFav: boolean) => {
      if (currentNovel) {
        currentNovel = {
          ...currentNovel,
          isFavorite: isFav,
        };
      }
    },
    deleteNovel: async () => {},
    clearNewUpdate: async () => {},
    updateLastCheckedAt: async () => {},
  };
  return { repo, updateBookmarkSpy };
}

function createMockChapterRepo(
  chapters: ChapterRecord[] = [sampleChapter1, sampleChapter2, sampleChapter3],
): { repo: ChapterRepository; markChapterReadSpy: ReturnType<typeof vi.fn> } {
  const chapterMap = new Map<number, ChapterRecord>(
    chapters.map((ch) => [ch.chapterIndex, ch]),
  );
  const markChapterReadSpy = vi.fn(
    async (_novelId: string, chapterIndex: number, isRead: boolean) => {
      const existing = chapterMap.get(chapterIndex);
      if (existing) {
        chapterMap.set(chapterIndex, { ...existing, isRead });
      }
    },
  );
  const repo: ChapterRepository = {
    listChaptersByNovelId: async () => Array.from(chapterMap.values()),
    getChapter: async (_novelId: string, chapterIndex: number) =>
      chapterMap.get(chapterIndex) ?? null,
    saveChapterBody: async (_novelId, chapterIndex, parsed, downloadedAt) => {
      const existing = chapterMap.get(chapterIndex);
      if (existing) {
        chapterMap.set(chapterIndex, {
          ...existing,
          title: parsed.title,
          bodyHtml: parsed.bodyHtml,
          byteSize: parsed.byteSize,
          downloadedAt,
        });
      }
    },
    markChapterRead: markChapterReadSpy,
    deleteCachedBodies: async () => 0,
    deleteAllCachedBodies: async () => 0,
    getStorageCacheSummary: async () => ({
      totalCachedChapters: 0,
      totalByteSize: 0,
    }),
  };
  return { repo, markChapterReadSpy };
}

function createMockSettingsRepo(
  initial?: Partial<ReaderSettings>,
): SettingsRepository {
  let current: ReaderSettings = {
    writingMode: "vertical-rl",
    theme: "light",
    fontFamily: "mincho",
    fontSizePx: 18,
    lineHeight: 1.8,
    pageMarginPx: 16,
    enableTapPaging: false,
    enableVolumeKeyPaging: false,
    pagingMode: "auto",
    updatedAt: "2026-10-26T00:00:00Z",
    ...initial,
  };
  return {
    getReaderSettings: async () => current,
    updateReaderSettings: async (patch) => {
      current = { ...current, ...patch };
      return current;
    },
  };
}

const mockDatabaseAdapter: DatabaseAdapter = {
  execute: async () => {},
  query: async () => [],
  runTransaction: async (fn) => fn(mockDatabaseAdapter),
  close: async () => {},
};

interface TestWrapperProps extends ReaderContainerProps {
  initialPath?: string;
  novelRepository?: NovelRepository;
  chapterRepository?: ChapterRepository;
  settingsRepository?: SettingsRepository;
  databaseAdapter?: DatabaseAdapter;
  httpClient?: HttpClientBridge;
  parserRegistry?: ParserRegistry;
  syncEngine?: SyncEngine;
}

const TestWrapper: React.FC<TestWrapperProps> = ({
  initialPath,
  novelRepository,
  chapterRepository,
  settingsRepository,
  databaseAdapter,
  httpClient,
  parserRegistry,
  syncEngine,
  ...containerProps
}) => {
  const resolvedPath =
    initialPath ??
    (containerProps.novelId && containerProps.chapterIndex
      ? `/novels/${containerProps.novelId}/chapters/${containerProps.chapterIndex}`
      : "/novels/kakuyomu:16817330658027210412/chapters/1");

  const [defaultSettingsRepo] = React.useState(() => createMockSettingsRepo());
  const resolvedSettingsRepo = settingsRepository ?? defaultSettingsRepo;
  const resolvedDbAdapter = databaseAdapter ?? mockDatabaseAdapter;

  const services = React.useMemo(
    () => ({
      databaseAdapter: resolvedDbAdapter,
      settingsRepository: resolvedSettingsRepo,
      ...(novelRepository ? { novelRepository } : {}),
      ...(chapterRepository ? { chapterRepository } : {}),
      ...(httpClient ? { httpClient } : {}),
      ...(parserRegistry ? { parserRegistry } : {}),
      ...(syncEngine ? { syncEngine } : {}),
    }),
    [
      resolvedDbAdapter,
      resolvedSettingsRepo,
      novelRepository,
      chapterRepository,
      httpClient,
      parserRegistry,
      syncEngine,
    ],
  );

  return (
    <RouterProvider initialPath={resolvedPath}>
      <TestObserver containerProps={containerProps} services={services} />
    </RouterProvider>
  );
};

const TestObserver: React.FC<{
  containerProps: ReaderContainerProps;
  services: Parameters<typeof ServiceProvider>[0]["services"];
}> = ({ containerProps, services }) => {
  const router = useRouter();
  return (
    <div>
      <div data-testid="observed-current-path">{router.currentPath}</div>
      <div data-testid="observed-browser-origin">
        {router.browserOrigin ?? ""}
      </div>
      <ServiceProvider services={services}>
        <ReaderContainer {...containerProps} />
      </ServiceProvider>
    </div>
  );
};

describe("ReaderContainer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    localStorage.clear();
    window.history.pushState(null, "", "/");
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe("Storybook Stories レンダリング検証 (composeStories)", () => {
    beforeEach(async () => {
      await resetTestDb();
    });

    it("Default ストーリーで直接の子 ReaderPage に novel・chapter（第1話）・chapterIndex・totalChapters の初期Propsが渡されること (AC-RD-01)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      render(<Default />);

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            novel: expect.objectContaining({
              id: sampleNovel.id,
              title: "境界迷宮と異界の魔術師",
            }),
            chapter: expect.objectContaining({
              chapterIndex: 1,
              title: "第1話 出会い",
            }),
            chapterIndex: 1,
            totalChapters: 3,
            isLoading: false,
          }),
          undefined,
        );
      });
    });

    it("WithBookmark ストーリーで直接の子 ReaderPage に指定話数（第2話）および initialScrollProgress (0.5) が渡されること (AC-RD-08)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      render(<WithBookmark />);

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            novel: expect.objectContaining({
              id: sampleNovel.id,
              title: "境界迷宮と異界の魔術師",
            }),
            chapter: expect.objectContaining({
              chapterIndex: 2,
              title: "第2話 覚醒",
            }),
            chapterIndex: 2,
            totalChapters: 3,
            initialScrollProgress: 0.5,
            isLoading: false,
          }),
          undefined,
        );
      });
    });

    it("Loading ストーリーで ReaderPage に isLoading=true、novel=null、chapter=null が渡されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      render(<Loading />);

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: true,
            novel: null,
            chapter: null,
          }),
          undefined,
        );
      });
    });

    it("Empty ストーリーで ReaderPage に isLoading=false、novel=null、chapter=null が渡されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      render(<Empty />);

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            novel: null,
            chapter: null,
          }),
          undefined,
        );
      });
    });

    it("WithCustomCallbacks ストーリーでカスタムコールバック注入時も ReaderPage に作品・話データと遷移ハンドラ群が伝播されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      render(<WithCustomCallbacks />);

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            novel: expect.objectContaining({
              id: sampleNovel.id,
              title: "境界迷宮と異界の魔術師",
            }),
            chapterIndex: 1,
            onSelectTab: expect.any(Function),
            onPrevChapter: expect.any(Function),
            onNextChapter: expect.any(Function),
            onBackToToc: expect.any(Function),
          }),
          undefined,
        );
      });
    });

    it("PagedMode ストーリーでページ送りモード（paged）の設定が ReaderPage に伝播されること (AC-RD-15)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      render(<PagedMode />);

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            pagingMode: "paged",
            currentPage: 1,
            totalPages: 1,
          }),
          undefined,
        );
      });
    });
  });

  describe("下部タブ遷移時のしおり保存と画面遷移の検証 (AC-RD-08, TR-01)", () => {
    it("下部オーバーレイの「本棚」タブクリック時、flushBookmark が実行されカスタムコールバックが呼び出されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onBackToBookshelf = vi.fn();
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          onBackToBookshelf={onBackToBookshelf}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      });

      updateBookmarkSpy.mockClear();
      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onScrollProgressChange(0.3);
      });
      await act(async () => {
        lastProps.onSelectTab?.("bookshelf");
      });

      await waitFor(() => {
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0.3);
        expect(onBackToBookshelf).toHaveBeenCalledTimes(1);
      });
      pageSpy.mockRestore();
    });

    it("下部オーバーレイの「本棚」タブクリック時、コールバック省略時にルーターの navigateToBookshelf が呼び出されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      await act(async () => {
        lastProps.onSelectTab?.("bookshelf");
      });

      await waitFor(() => {
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          "/",
        );
      });
      pageSpy.mockRestore();
    });

    it("下部オーバーレイの「設定」タブクリック時、flushBookmark が実行されカスタムコールバックが呼び出されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateSettings = vi.fn();
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          onNavigateSettings={onNavigateSettings}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      });

      updateBookmarkSpy.mockClear();
      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onScrollProgressChange(0.3);
      });
      await act(async () => {
        lastProps.onSelectTab?.("settings");
      });

      await waitFor(() => {
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0.3);
        expect(onNavigateSettings).toHaveBeenCalledTimes(1);
      });
      pageSpy.mockRestore();
    });

    it("下部オーバーレイの「設定」タブクリック時、コールバック省略時にルーターの navigate('/settings') が呼び出されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      await act(async () => {
        lastProps.onSelectTab?.("settings");
      });

      await waitFor(() => {
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          "/settings",
        );
      });
      pageSpy.mockRestore();
    });

    it("下部オーバーレイの「検索」タブクリック時、flushBookmark が実行されルーターの navigateToSearch が呼び出されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      });

      updateBookmarkSpy.mockClear();
      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onScrollProgressChange(0.3);
      });
      await act(async () => {
        lastProps.onSelectTab?.("search");
      });

      await waitFor(() => {
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0.3);
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          "/search",
        );
      });
      pageSpy.mockRestore();
    });

    it("下部オーバーレイの「ランキング」タブクリック時、flushBookmark が実行されルーターの navigateToRanking が呼び出されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      });

      updateBookmarkSpy.mockClear();
      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onScrollProgressChange(0.3);
      });
      await act(async () => {
        lastProps.onSelectTab?.("ranking");
      });

      await waitFor(() => {
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0.3);
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          "/ranking",
        );
      });
      pageSpy.mockRestore();
    });
  });

  describe("OS バックキーおよび画面離脱時のしおり自動保存 (AC-RD-08, TR-06)", () => {
    it("popstate イベント（OS バックキー操作）発生時に flushBookmark が実行されること (R1-11)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      updateBookmarkSpy.mockClear();

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onScrollProgressChange(0.4);
      });

      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });

      await waitFor(
        () => {
          expect(updateBookmarkSpy).toHaveBeenCalledWith(
            sampleNovel.id,
            1,
            0.4,
          );
        },
        { timeout: 10000 },
      );
    }, 15000);

    it("コンポーネントのアンマウント時に未保存進捗があれば flushBookmark が実行されること (R1-11)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      const { unmount } = render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      updateBookmarkSpy.mockClear();

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onScrollProgressChange(0.4);
      });

      unmount();

      await waitFor(
        () => {
          expect(updateBookmarkSpy).toHaveBeenCalledWith(
            sampleNovel.id,
            1,
            0.4,
          );
        },
        { timeout: 10000 },
      );
    }, 15000);

    it("未操作のまま popstate やアンマウントが発生したとき updateBookmark が再呼び出しされないこと (Issue #342)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const novelAtChapter1 = {
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.2,
      };
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(novelAtChapter1);
      const { repo: chapterRepository } = createMockChapterRepo();

      const { unmount } = render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      updateBookmarkSpy.mockClear();
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      unmount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(updateBookmarkSpy).not.toHaveBeenCalled();
      pageSpy.mockRestore();
    });
  });

  describe("前後エピソード遷移の検証 (TR-05, AC-RD-06)", () => {
    it("第1話でオーバーレイを展開して「次の話へ」クリック時、第2話へ遷移しカスタム onNavigateChapter が呼び出されること (TR-05)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateChapter = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          onNavigateChapter={onNavigateChapter}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onNextChapter();
      });

      await waitFor(() => {
        expect(onNavigateChapter).toHaveBeenCalledWith(sampleNovel.id, 2);
      });
      pageSpy.mockRestore();
    });

    it("第1話でオーバーレイから「次の話へ」クリック時、コールバック省略時にルーターの navigateToReader が呼び出されること (TR-05)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onNextChapter();
      });

      await waitFor(() => {
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/novels/${encodeURIComponent(sampleNovel.id)}/chapters/2`,
        );
      });
      pageSpy.mockRestore();
    });

    it("第2話でオーバーレイから「前の話へ」クリック時、第1話へ遷移しカスタム onNavigateChapter が呼び出されること (TR-05)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateChapter = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={2}
          onNavigateChapter={onNavigateChapter}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onPrevChapter();
      });

      await waitFor(() => {
        expect(onNavigateChapter).toHaveBeenCalledWith(sampleNovel.id, 1);
      });
      pageSpy.mockRestore();
    });

    it("第2話でオーバーレイから「前の話へ」クリック時、コールバック省略時にルーターの navigateToReader が呼び出されること (TR-05)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={2}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onPrevChapter();
      });

      await waitFor(() => {
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/novels/${encodeURIComponent(sampleNovel.id)}/chapters/1`,
        );
      });
      pageSpy.mockRestore();
    });

    it("novelId 省略時でも novel.id から targetId を解決して次話遷移できること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateChapter = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          chapterIndex={1}
          onNavigateChapter={onNavigateChapter}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onNextChapter();
      });

      await waitFor(() => {
        expect(onNavigateChapter).toHaveBeenCalledWith(sampleNovel.id, 2);
      });
      pageSpy.mockRestore();
    });

    it("novelId 省略時でも novel.id から targetId を解決して前話遷移できること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateChapter = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          chapterIndex={2}
          onNavigateChapter={onNavigateChapter}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onPrevChapter();
      });

      await waitFor(() => {
        expect(onNavigateChapter).toHaveBeenCalledWith(sampleNovel.id, 1);
      });
      pageSpy.mockRestore();
    });

    it("第1話で「前の話へ」イベントが発火しても（goToChapter が false を返却）、遷移処理が実行されないこと", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateChapter = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          onNavigateChapter={onNavigateChapter}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onPrevChapter();
      });

      expect(onNavigateChapter).not.toHaveBeenCalled();
      pageSpy.mockRestore();
    });

    it("最終話で「次の話へ」イベントが発火しても（goToChapter が false を返却）、遷移処理が実行されないこと", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateChapter = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={3}
          onNavigateChapter={onNavigateChapter}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.calls[pageSpy.mock.calls.length - 1][0];
      act(() => {
        lastProps.onNextChapter();
      });

      expect(onNavigateChapter).not.toHaveBeenCalled();
      pageSpy.mockRestore();
    });
  });

  describe("本文スクロール時の進捗率更新 (AC-RD-08)", () => {
    it("ReaderPage に渡された onScrollProgressChange が呼ばれた際、スクロール進捗率が更新され updateBookmark が実行されること (AC-RD-08, R1-01, R1-11)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();
      const settingsRepository = createMockSettingsRepo({
        pagingMode: "scroll",
      });

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          settingsRepository={settingsRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            isLoading: false,
            novel: expect.objectContaining({ id: sampleNovel.id }),
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      const matchingCall = pageSpy.mock.calls
        .slice()
        .reverse()
        .find(
          (call) =>
            call[0]?.isLoading === false &&
            call[0]?.novel?.id === sampleNovel.id &&
            call[0]?.chapter?.chapterIndex === 1,
        );
      const props = matchingCall?.[0];
      await act(async () => {
        props?.onScrollProgressChange?.(0.5);
      });

      await waitFor(
        () => {
          expect(updateBookmarkSpy).toHaveBeenCalledWith(
            sampleNovel.id,
            1,
            0.5,
          );
        },
        { timeout: 10000 },
      );
    }, 15000);
  });

  describe("Props 未指定時のデフォルト動作", () => {
    it("Props を指定せずにマウントした際、DB の先頭作品が自動ロードされて ReaderPage に渡されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            novel: expect.objectContaining({
              id: sampleNovel.id,
              title: "境界迷宮と異界の魔術師",
            }),
            chapterIndex: 1,
            isLoading: false,
          }),
          undefined,
        );
      });
    });

    it("activeTab props が指定された場合、直接の子 ReaderPage へ伝搬されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          activeTab="search"
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            activeTab: "search",
          }),
          undefined,
        );
      });
    });
  });

  describe("ページネーション状態・コールバックの ReaderPage への接続検証 (AC-RD-15, AC-RD-16, AC-RD-20)", () => {
    it("ReaderContainer は useReader の pagingMode, currentPage, totalPages, goToPage, setTotalPages を ReaderPage に接続すること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            pagingMode: "auto",
            currentPage: 1,
            totalPages: 1,
            onPageChange: expect.any(Function),
            onTotalPagesChange: expect.any(Function),
          }),
          undefined,
        );
      });
    });

    it("settingsRepository の pagingMode が paged の場合、ReaderPage に pagingMode='paged' が渡されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();
      const settingsRepository = createMockSettingsRepo({
        pagingMode: "paged",
      });

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          settingsRepository={settingsRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            pagingMode: "paged",
          }),
          undefined,
        );
      });
    });

    it("ReaderPage に渡された onTotalPagesChange が呼ばれた際、totalPages が更新されること (R1-11)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            novel: expect.objectContaining({ id: sampleNovel.id }),
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      // 直近の呼び出しから onTotalPagesChange を取得して発火
      const lastCallProps = pageSpy.mock.lastCall?.[0];
      expect(lastCallProps?.onTotalPagesChange).toBeDefined();

      act(() => {
        lastCallProps?.onTotalPagesChange?.(12);
      });

      await waitFor(
        () => {
          expect(pageSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
              totalPages: 12,
            }),
            undefined,
          );
        },
        { timeout: 10000 },
      );
    }, 15000);

    it("ReaderPage に渡された onPageChange が呼ばれた際、currentPage が更新されること (R1-11)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            novel: expect.objectContaining({ id: sampleNovel.id }),
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      // 先に totalPages を設定
      const firstProps = pageSpy.mock.lastCall?.[0];
      act(() => {
        firstProps?.onTotalPagesChange?.(10);
      });

      await waitFor(
        () => {
          expect(pageSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({ totalPages: 10 }),
            undefined,
          );
        },
        { timeout: 10000 },
      );

      // onPageChange でページ移動
      const updatedProps = pageSpy.mock.lastCall?.[0];
      expect(updatedProps?.onPageChange).toBeDefined();

      act(() => {
        updatedProps?.onPageChange?.(4);
      });

      await waitFor(
        () => {
          expect(pageSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
              currentPage: 4,
            }),
            undefined,
          );
        },
        { timeout: 10000 },
      );
    }, 15000);
  });

  describe("フォント種別・画面余白の ReaderPage へのバケツリレー検証 (AC-RD-21, SYS-REQ-09, v0.5 Issue #169, #180)", () => {
    it("settingsRepository の fontFamily と pageMarginPx が useReader を経由して ReaderPage に伝播されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();
      const settingsRepository = createMockSettingsRepo({
        fontFamily: "biz-ud-gothic",
        pageMarginPx: 32,
      });

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          settingsRepository={settingsRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            fontFamily: "biz-ud-gothic",
            pageMarginPx: 32,
          }),
          undefined,
        );
      });
    });
  });

  describe("上部オーバーレイ「← 目次」押下による目次復帰連携 (AC-RD-24, TR-06, v0.6 Issue #202)", () => {
    it("ReaderPage に onBackToToc ハンドラーが渡されていること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
            onBackToToc: expect.any(Function),
          }),
          undefined,
        );
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      expect(lastProps?.onBackToToc).toBeDefined();
      expect(typeof lastProps?.onBackToToc).toBe("function");
    });

    it("カスタム onBackToToc が渡された場合、ReaderPage の onBackToToc 呼び出しで flushBookmark 実行後にカスタムコールバックが呼ばれること (R1-23)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onBackToToc = vi.fn();
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          onBackToToc={onBackToToc}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      });

      updateBookmarkSpy.mockClear();
      const lastProps = pageSpy.mock.lastCall?.[0];
      act(() => {
        lastProps?.onScrollProgressChange(0.35);
      });
      await act(async () => {
        await lastProps?.onBackToToc?.();
      });

      await waitFor(() => {
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0.35);
        expect(onBackToToc).toHaveBeenCalledTimes(1);
      });
    });

    it("onBackToToc 省略時、ReaderPage の onBackToToc 呼び出しで flushBookmark 実行後にルーターの navigateToNovelDetail が呼ばれること (R1-23)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } =
        createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      });

      updateBookmarkSpy.mockClear();
      const lastProps = pageSpy.mock.lastCall?.[0];
      act(() => {
        lastProps?.onScrollProgressChange(0.35);
      });
      await act(async () => {
        await lastProps?.onBackToToc?.();
      });

      await waitFor(() => {
        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0.35);
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/novels/${encodeURIComponent(sampleNovel.id)}`,
        );
      });
    });

    it("novelId 省略時、novel レコードの id から navigateToNovelDetail が呼ばれること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo();

      render(
        <TestWrapper
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            novel: expect.objectContaining({ id: sampleNovel.id }),
          }),
          undefined,
        );
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      expect(lastProps?.onBackToToc).toBeDefined();

      // onBackToToc を直接発火
      await act(async () => {
        lastProps?.onBackToToc?.();
      });

      await waitFor(() => {
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/novels/${encodeURIComponent(sampleNovel.id)}`,
        );
      });
    });

    it("novelId も novel も存在しない場合、クラッシュせず安全に終了すること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(null);
      const { repo: chapterRepository } = createMockChapterRepo([]);

      render(
        <TestWrapper
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            novel: null,
          }),
          undefined,
        );
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      expect(lastProps?.onBackToToc).toBeDefined();

      await act(async () => {
        lastProps?.onBackToToc?.();
      });

      // パスが変わっていないこと（未遷移）
      expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
        "/novels/kakuyomu:16817330658027210412/chapters/1",
      );
    });
  });

  describe("音量キーページ送り連携（enableVolumeKeyPaging / AC-RD-26, Issue #203）", () => {
    it("useReader から受け取った enableVolumeKeyPaging が ReaderPage に正しく伝播されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const settingsRepository = createMockSettingsRepo({
        enableVolumeKeyPaging: true,
      });

      render(
        <TestWrapper
          chapterIndex={1}
          settingsRepository={settingsRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enableVolumeKeyPaging: true,
          }),
          undefined,
        );
      });
    });
  });

  describe("内蔵ブラウザフォールバック連携 (onOpenWebView / AC-RD-29, TR-10)", () => {
    it("onOpenWebView が渡された場合、ReaderPage へ正しく伝播され呼び出せること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onOpenWebViewMock = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo([
        sampleChapter1,
      ]);

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          onOpenWebView={onOpenWebViewMock}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      expect(lastProps?.onOpenWebView).toBeDefined();

      lastProps?.onOpenWebView?.();
      expect(onOpenWebViewMock).toHaveBeenCalledWith(sampleChapter1.url);
    });

    it("onOpenWebView が省略された場合、デフォルトで router.navigateToBrowser により /browser へ遷移すること (AC-RD-29, TR-10, R1-19)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const { repo: chapterRepository } = createMockChapterRepo([
        sampleChapter1,
      ]);

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      expect(lastProps?.onOpenWebView).toBeDefined();

      act(() => {
        lastProps?.onOpenWebView?.();
      });

      await waitFor(() => {
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/browser?url=${encodeURIComponent(sampleChapter1.url)}&novelId=${encodeURIComponent(sampleNovel.id)}&chapterIndex=1`,
        );
        expect(screen.getByTestId("observed-browser-origin")).toHaveTextContent(
          `/novels/${sampleNovel.id}/chapters/1`,
        );
      });
    });

    it("targetId が存在しない場合（initialWorkUrl のみ）、novelId パラメータなしで /browser へ遷移すること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const emptyNovelRepo: NovelRepository = {
        listNovels: async () => [],
        getNovelById: async () => null,
        upsertNovelWithToc: async () => ({}) as never,
        updateBookmark: async () => {},
        setFavorite: async () => {},
        deleteNovel: async () => {},
        clearNewUpdate: async () => {},
        updateLastCheckedAt: async () => {},
      };
      const emptyChapterRepo: ChapterRepository = {
        listChaptersByNovelId: async () => [],
        getChapter: async () => null,
        saveChapterBody: async () => {},
        markChapterRead: async () => {},
        deleteCachedBodies: async () => 0,
        deleteAllCachedBodies: async () => 0,
        getStorageCacheSummary: async () => ({
          totalCachedChapters: 0,
          totalByteSize: 0,
        }),
      };

      const customWorkUrl = "https://kakuyomu.jp/works/9999999999";

      render(
        <TestWrapper
          initialWorkUrl={customWorkUrl}
          chapterIndex={1}
          novelRepository={emptyNovelRepo}
          chapterRepository={emptyChapterRepo}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      expect(lastProps?.onOpenWebView).toBeDefined();

      act(() => {
        lastProps?.onOpenWebView?.();
      });

      await waitFor(() => {
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/browser?url=${encodeURIComponent(customWorkUrl)}&chapterIndex=1`,
        );
      });
    });

    it("targetUrl が存在しない場合、onOpenWebView 実行時になにも実行されないこと", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const emptyNovelRepo: NovelRepository = {
        listNovels: async () => [],
        getNovelById: async () => null,
        upsertNovelWithToc: async () => ({}) as never,
        updateBookmark: async () => {},
        setFavorite: async () => {},
        deleteNovel: async () => {},
        clearNewUpdate: async () => {},
        updateLastCheckedAt: async () => {},
      };
      const emptyChapterRepo: ChapterRepository = {
        listChaptersByNovelId: async () => [],
        getChapter: async () => null,
        saveChapterBody: async () => {},
        markChapterRead: async () => {},
        deleteCachedBodies: async () => 0,
        deleteAllCachedBodies: async () => 0,
        getStorageCacheSummary: async () => ({
          totalCachedChapters: 0,
          totalByteSize: 0,
        }),
      };

      render(
        <TestWrapper
          novelRepository={emptyNovelRepo}
          chapterRepository={emptyChapterRepo}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      expect(lastProps?.onOpenWebView).toBeDefined();

      act(() => {
        lastProps?.onOpenWebView?.();
      });

      expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
        "/novels/kakuyomu:16817330658027210412/chapters/1",
      );
    });

    it("chapter.url がなく novel.canonicalUrl が存在し、かつ novelId プロップス未指定で novel.id が存在する場合、novel 側の値で /browser へ遷移すること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo(sampleNovel);
      const emptyChapterRepo: ChapterRepository = {
        listChaptersByNovelId: async () => [],
        getChapter: async () => null,
        saveChapterBody: async () => {},
        markChapterRead: async () => {},
        deleteCachedBodies: async () => 0,
        deleteAllCachedBodies: async () => 0,
        getStorageCacheSummary: async () => ({
          totalCachedChapters: 0,
          totalByteSize: 0,
        }),
      };

      render(
        <TestWrapper
          initialWorkUrl={sampleNovel.canonicalUrl}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={emptyChapterRepo}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenCalled();
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      expect(lastProps?.onOpenWebView).toBeDefined();

      act(() => {
        lastProps?.onOpenWebView?.();
      });

      await waitFor(() => {
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/browser?url=${encodeURIComponent(sampleNovel.canonicalUrl)}&novelId=${encodeURIComponent(sampleNovel.id)}&chapterIndex=1`,
        );
      });
    });
  });

  describe("しおり競合確認ダイアログ統合と戻る操作抑止 (Issue #342)", () => {
    const createConflictMockSyncEngine = () => {
      let activeHandler: ActiveReaderConflictHandler | null = null;
      let pullListener:
        ((res: { pulled: boolean; mergedNovels: number }) => void) | null =
        null;
      const clearPendingConflictBookmark = vi.fn();
      const mockSyncEngine = {
        notifyChanged: vi.fn().mockResolvedValue(undefined),
        subscribePullCompleted: vi.fn((listener) => {
          pullListener = listener;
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
        clearPendingConflictBookmark,
        flushDebouncedPush: vi.fn().mockResolvedValue(undefined),
      } as unknown as SyncEngine;
      return {
        mockSyncEngine,
        clearPendingConflictBookmark,
        getActiveHandler: () => activeHandler,
        getPullListener: () => pullListener,
      };
    };

    it("競合発生時は router.blockBackNavigation が有効化され popstate 離脱・flushBookmark が抑止され、「移動する」成功時にのみ URL が同期されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } = createMockNovelRepo({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const { repo: chapterRepository } = createMockChapterRepo();
      const { mockSyncEngine, getActiveHandler } =
        createConflictMockSyncEngine();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          syncEngine={mockSyncEngine}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      updateBookmarkSpy.mockClear();
      const remoteTs = new Date(Date.now() - 60_000).toISOString();
      await act(async () => {
        getActiveHandler()?.evaluateRemoteBookmark({
          novelId: sampleNovel.id,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.5,
          remoteLastReadAt: remoteTs,
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0,
          localLastReadAt: null,
        });
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
              currentScrollProgress: 0,
              remoteScrollProgress: 0.5,
              remoteLastReadAt: remoteTs,
            }),
          }),
          undefined,
        );
      });

      // 競合ダイアログ表示中の popstate はルート遷移も flushBookmark も実行しないこと
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
        `/novels/${sampleNovel.id}/chapters/1`,
      );
      expect(updateBookmarkSpy).not.toHaveBeenCalled();

      // 「第3話へ移動する」選択で第3話へ遷移し URL が同期されること
      const lastProps = pageSpy.mock.lastCall?.[0];
      await act(async () => {
        await lastProps?.onResolveBookmarkConflictMove?.();
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: null,
          }),
          undefined,
        );
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/novels/${encodeURIComponent(sampleNovel.id)}/chapters/3`,
        );
      });
      pageSpy.mockRestore();
    });

    it("同一話数での競合「移動する」選択時は URL 再遷移を行わず in-place で進捗復元すること (Issue #418)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateChapter = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const { repo: chapterRepository } = createMockChapterRepo();
      const settingsRepository = createMockSettingsRepo({
        writingMode: "horizontal-tb",
        pagingMode: "scroll",
      });
      const { mockSyncEngine, getActiveHandler } =
        createConflictMockSyncEngine();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          onNavigateChapter={onNavigateChapter}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          settingsRepository={settingsRepository}
          syncEngine={mockSyncEngine}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      const remoteTs = new Date(Date.now() - 60_000).toISOString();
      await act(async () => {
        getActiveHandler()?.evaluateRemoteBookmark({
          novelId: sampleNovel.id,
          remoteChapterIndex: 1,
          remoteScrollProgress: 0.65,
          remoteLastReadAt: remoteTs,
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0,
          localLastReadAt: null,
        });
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.65,
            }),
          }),
          undefined,
        );
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      await act(async () => {
        await lastProps?.onResolveBookmarkConflictMove?.();
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: null,
            initialScrollProgress: 0.65,
          }),
          undefined,
        );
      });
      expect(onNavigateChapter).not.toHaveBeenCalled();
      expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
        `/novels/${sampleNovel.id}/chapters/1`,
      );
      pageSpy.mockRestore();
    });

    it("「第N話のまま読む」選択時は現在話と進捗が明示保存され URL が現在話のまま維持されること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } = createMockNovelRepo({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const { repo: chapterRepository } = createMockChapterRepo();
      const { mockSyncEngine, getActiveHandler } =
        createConflictMockSyncEngine();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          syncEngine={mockSyncEngine}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      updateBookmarkSpy.mockClear();
      const remoteTs = new Date(Date.now() - 60_000).toISOString();
      await act(async () => {
        getActiveHandler()?.evaluateRemoteBookmark({
          novelId: sampleNovel.id,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.5,
          remoteLastReadAt: remoteTs,
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0,
          localLastReadAt: null,
        });
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          }),
          undefined,
        );
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      await act(async () => {
        await lastProps?.onResolveBookmarkConflictKeep?.();
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: null,
          }),
          undefined,
        );
      });
      expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 0);
      expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
        `/novels/${sampleNovel.id}/chapters/1`,
      );
      pageSpy.mockRestore();
    });

    it("「移動する」選択時に遷移先エピソード取得が失敗した場合は URL 遷移を行わず現在パスを維持すること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const onNavigateChapter = vi.fn();
      const { repo: novelRepository } = createMockNovelRepo({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const { repo: chapterRepository } = createMockChapterRepo([
        sampleChapter1,
        sampleChapter2,
        { ...sampleChapter3, bodyHtml: null, downloadedAt: null },
      ]);
      const failingHttpClient: HttpClientBridge = {
        getHtml: vi.fn().mockRejectedValue(new Error("Network error")),
      };
      const { mockSyncEngine, getActiveHandler } =
        createConflictMockSyncEngine();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          onNavigateChapter={onNavigateChapter}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          httpClient={failingHttpClient}
          syncEngine={mockSyncEngine}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      const remoteTs = new Date(Date.now() - 60_000).toISOString();
      await act(async () => {
        getActiveHandler()?.evaluateRemoteBookmark({
          novelId: sampleNovel.id,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.5,
          remoteLastReadAt: remoteTs,
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0,
          localLastReadAt: null,
        });
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          }),
          undefined,
        );
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      await act(async () => {
        await lastProps?.onResolveBookmarkConflictMove?.();
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
            isResolvingBookmarkConflict: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });
      expect(onNavigateChapter).not.toHaveBeenCalled();
      expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
        `/novels/${sampleNovel.id}/chapters/1`,
      );
      pageSpy.mockRestore();
    });

    it("「移動する」解決の非同期通信中は isResolvingBookmarkConflict が true・bookmarkConflict が維持され、二重実行が抑止されること (R1-01)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository } = createMockNovelRepo({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const { repo: chapterRepository } = createMockChapterRepo([
        sampleChapter1,
        sampleChapter2,
        { ...sampleChapter3, bodyHtml: null, downloadedAt: null },
      ]);
      let resolveFetch:
        | ((res: {
            status: number;
            url: string;
            headers: Record<string, string>;
            html: string;
          }) => void)
        | null = null;
      const getHtmlMock = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      );
      const deferredHttpClient: HttpClientBridge = {
        getHtml: getHtmlMock,
      };
      const { mockSyncEngine, getActiveHandler } =
        createConflictMockSyncEngine();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          httpClient={deferredHttpClient}
          syncEngine={mockSyncEngine}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      const remoteTs = new Date(Date.now() - 60_000).toISOString();
      await act(async () => {
        getActiveHandler()?.evaluateRemoteBookmark({
          novelId: sampleNovel.id,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.5,
          remoteLastReadAt: remoteTs,
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0,
          localLastReadAt: null,
        });
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          }),
          undefined,
        );
      });

      const lastProps = pageSpy.mock.lastCall?.[0];
      let movePromise: Promise<void> | void | undefined;
      act(() => {
        movePromise = lastProps?.onResolveBookmarkConflictMove?.();
        // 二重連打はガードされること
        void lastProps?.onResolveBookmarkConflictKeep?.();
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
            isResolvingBookmarkConflict: true,
          }),
          undefined,
        );
      });
      expect(getHtmlMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveFetch?.({
          status: 200,
          url: sampleChapter3.url,
          headers: {},
          html: '<div class="widget-episodeBody"><p>第3話本文</p></div>',
        });
        await Promise.resolve(movePromise);
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: null,
            isResolvingBookmarkConflict: false,
          }),
          undefined,
        );
        expect(screen.getByTestId("observed-current-path")).toHaveTextContent(
          `/novels/${encodeURIComponent(sampleNovel.id)}/chapters/3`,
        );
      });
      pageSpy.mockRestore();
    });

    it("bookmarkConflict 表示中のアンマウントでは flushBookmark（updateBookmark）が実行されないこと (R1-17)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } = createMockNovelRepo({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const { repo: chapterRepository } = createMockChapterRepo();
      const { mockSyncEngine, getActiveHandler } =
        createConflictMockSyncEngine();

      const { unmount } = render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          syncEngine={mockSyncEngine}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            chapter: expect.objectContaining({ chapterIndex: 1 }),
          }),
          undefined,
        );
      });

      // スクロールして未保存しおり状態を作った直後に競合検知
      act(() => {
        pageSpy.mock.lastCall?.[0]?.onScrollProgressChange?.(0.5);
      });
      updateBookmarkSpy.mockClear();
      const remoteTs = new Date(Date.now() - 60_000).toISOString();
      await act(async () => {
        getActiveHandler()?.evaluateRemoteBookmark({
          novelId: sampleNovel.id,
          remoteChapterIndex: 3,
          remoteScrollProgress: 0.8,
          remoteLastReadAt: remoteTs,
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0.5,
          localLastReadAt: null,
        });
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              currentChapterIndex: 1,
              remoteChapterIndex: 3,
            }),
          }),
          undefined,
        );
      });

      unmount();
      expect(updateBookmarkSpy).not.toHaveBeenCalled();
      pageSpy.mockRestore();
    });

    it("onSingleScreenContentMeasured が ReaderPage へ渡され、scroll モードでの 1画面収まり通知によりしおり進捗 1.0 が永続化されること (Issue #375)", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const { repo: novelRepository, updateBookmarkSpy } = createMockNovelRepo({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
      });
      const { repo: chapterRepository } = createMockChapterRepo();
      const settingsRepository = createMockSettingsRepo({
        writingMode: "horizontal-tb",
        pagingMode: "scroll",
      });

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          settingsRepository={settingsRepository}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            pagingMode: "scroll",
          }),
          undefined,
        );
      });

      vi.useFakeTimers();
      try {
        const lastProps = pageSpy.mock.lastCall?.[0];
        expect(typeof lastProps?.onSingleScreenContentMeasured).toBe(
          "function",
        );

        act(() => {
          lastProps?.onSingleScreenContentMeasured?.(true);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });

        expect(updateBookmarkSpy).toHaveBeenCalledWith(sampleNovel.id, 1, 1.0);
        pageSpy.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it("R1-12: scrollRestoreKey が ReaderPage へ伝播され、同値 initialScrollProgress の同一話 move および非競合進捗同期で単調増加すること", async () => {
      const pageSpy = vi
        .spyOn(ReaderPageModule, "ReaderPage")
        .mockImplementation(() => null);
      const t1 = new Date(Date.now() - 120_000).toISOString();
      const t2 = new Date(Date.now() - 60_000).toISOString();
      const t3 = new Date(Date.now() - 30_000).toISOString();
      const { repo: novelRepository } = createMockNovelRepo({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.4,
        lastReadAt: t1,
      });
      const { repo: chapterRepository } = createMockChapterRepo();
      const settingsRepository = createMockSettingsRepo({
        writingMode: "horizontal-tb",
        pagingMode: "scroll",
      });
      const { mockSyncEngine, getActiveHandler, getPullListener } =
        createConflictMockSyncEngine();

      render(
        <TestWrapper
          novelId={sampleNovel.id}
          chapterIndex={1}
          novelRepository={novelRepository}
          chapterRepository={chapterRepository}
          settingsRepository={settingsRepository}
          syncEngine={mockSyncEngine}
        />,
      );

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            isLoading: false,
            initialScrollProgress: 0.4,
            scrollRestoreKey: 0,
          }),
          undefined,
        );
      });

      // ユーザーが 0.85 へスクロールした後に remoteScrollProgress=0.4（initialScrollProgress と同値）で競合 -> move
      act(() => {
        pageSpy.mock.lastCall?.[0]?.onScrollProgressChange?.(0.85);
      });
      act(() => {
        getActiveHandler()?.evaluateRemoteBookmark({
          novelId: sampleNovel.id,
          remoteChapterIndex: 1,
          remoteScrollProgress: 0.4,
          remoteLastReadAt: t2,
          remoteTotalChapters: 3,
          localChapterIndex: 1,
          localScrollProgress: 0.85,
          localLastReadAt: t1,
        });
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: expect.objectContaining({
              remoteChapterIndex: 1,
              remoteScrollProgress: 0.4,
            }),
          }),
          undefined,
        );
      });

      await act(async () => {
        await pageSpy.mock.lastCall?.[0]?.onResolveBookmarkConflictMove?.();
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            bookmarkConflict: null,
            initialScrollProgress: 0.4,
            scrollRestoreKey: 1,
          }),
          undefined,
        );
      });

      // さらに非競合の同一話進捗同期（同値 0.4, 新しい lastReadAt=t3）で scrollRestoreKey が 2 へ増加すること
      vi.spyOn(novelRepository, "getNovelById").mockResolvedValueOnce({
        ...sampleNovel,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.4,
        lastReadAt: t3,
      });
      await act(async () => {
        getPullListener()?.({ pulled: true, mergedNovels: 1 });
      });

      await waitFor(() => {
        expect(pageSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            initialScrollProgress: 0.4,
            scrollRestoreKey: 2,
          }),
          undefined,
        );
      });
      pageSpy.mockRestore();
    });
  });
});
