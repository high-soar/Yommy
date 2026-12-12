import { render, screen, waitFor, act } from "@testing-library/react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { composeStories } from "@storybook/react";
import * as stories from "./App.stories";
import { App, AppContent, getActiveTab } from "./App";
import { MockAppBridge } from "./bridges/app/mockAppBridge";
import { resetTestDb } from "./storage/adapter/inMemoryDb";
import { ServiceProvider } from "./app/ServiceProvider";
import {
  RouterProvider,
  useRouter,
  type RouterContextValue,
} from "./app/router";
import * as BookshelfContainerModule from "./features/bookshelf/components/BookshelfContainer";
import * as NovelDetailContainerModule from "./features/novel-detail/components/NovelDetailContainer";
import * as ReaderContainerModule from "./features/reader/components/ReaderContainer";
import * as SearchContainerModule from "./features/search/components/SearchContainer";
import * as RankingContainerModule from "./features/ranking/components/RankingContainer";
import * as SettingsContainerModule from "./features/settings/components/SettingsContainer";
import * as WebViewImportContainerModule from "./features/webview-import/components/WebViewImportContainer";
import * as BottomTabBarModule from "./shared/ui/BottomTabBar";
import type { CacheScheduler } from "./features/cache/types";
import type { NovelRepository, NovelSummary } from "./storage/types";

const {
  Default,
  SearchRoute,
  RankingRoute,
  SettingsRoute,
  NovelDetailRoute,
  ReaderRoute,
  ExitToastRoute,
  BrowserRoute,
} = composeStories(stories);

describe("App コンポーネント", () => {
  beforeEach(async () => {
    localStorage.clear();
    await resetTestDb();
    window.history.pushState(null, "", "/");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Storybook ストーリーのレンダリング検証 (composeStories)", () => {
    it("Default ストーリー: 全画面シェル内に BookshelfContainer と BottomTabBar（本棚アクティブ）を描画する", async () => {
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<Default />);

        const appRoot = screen.getByTestId("app-root");
        expect(appRoot).toBeInTheDocument();
        expect(appRoot).toHaveClass("h-dvh");

        await waitFor(() => {
          expect(bookshelfSpy).toHaveBeenCalled();
          expect(bottomSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({
              activeTab: "bookshelf",
              onSelectBookshelf: expect.any(Function),
              onSelectSearch: expect.any(Function),
              onSelectRanking: expect.any(Function),
              onSelectSettings: expect.any(Function),
            }),
            undefined,
          );
        });
      } finally {
        bookshelfSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("SearchRoute ストーリー: SearchContainer と BottomTabBar（検索アクティブ）を描画する", async () => {
      const searchSpy = vi
        .spyOn(SearchContainerModule, "SearchContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<SearchRoute />);

        expect(screen.getByTestId("app-root")).toBeInTheDocument();
        await waitFor(() => {
          expect(searchSpy).toHaveBeenCalled();
          expect(bottomSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({ activeTab: "search" }),
            undefined,
          );
        });
      } finally {
        searchSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("RankingRoute ストーリー: RankingContainer と BottomTabBar（ランキングアクティブ）を描画する", async () => {
      const rankingSpy = vi
        .spyOn(RankingContainerModule, "RankingContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<RankingRoute />);

        expect(screen.getByTestId("app-root")).toBeInTheDocument();
        await waitFor(() => {
          expect(rankingSpy).toHaveBeenCalled();
          expect(bottomSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({ activeTab: "ranking" }),
            undefined,
          );
        });
      } finally {
        rankingSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("SettingsRoute ストーリー: SettingsContainer と BottomTabBar（設定アクティブ）を描画する", async () => {
      const settingsSpy = vi
        .spyOn(SettingsContainerModule, "SettingsContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<SettingsRoute />);

        expect(screen.getByTestId("app-root")).toBeInTheDocument();
        await waitFor(() => {
          expect(settingsSpy).toHaveBeenCalled();
          expect(bottomSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({ activeTab: "settings" }),
            undefined,
          );
        });
      } finally {
        settingsSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("NovelDetailRoute ストーリー: NovelDetailContainer と BottomTabBar（本棚アクティブ）を描画する", async () => {
      const novelDetailSpy = vi
        .spyOn(NovelDetailContainerModule, "NovelDetailContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<NovelDetailRoute />);

        expect(screen.getByTestId("app-root")).toBeInTheDocument();
        await waitFor(() => {
          expect(novelDetailSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              novelId: "kakuyomu:16817330658027210412",
            }),
            undefined,
          );
          expect(bottomSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({ activeTab: "bookshelf" }),
            undefined,
          );
        });
      } finally {
        novelDetailSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("ReaderRoute ストーリー: ReaderContainer を描画し、常駐下部タブバーは非表示とする", async () => {
      const readerSpy = vi
        .spyOn(ReaderContainerModule, "ReaderContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<ReaderRoute />);

        expect(screen.getByTestId("app-root")).toBeInTheDocument();
        await waitFor(() => {
          expect(readerSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              novelId: "kakuyomu:16817330658027210412",
              chapterIndex: 1,
              activeTab: "bookshelf",
            }),
            undefined,
          );
        });

        // リーダー画面では常駐 BottomTabBar は描画されない
        expect(bottomSpy).not.toHaveBeenCalled();
      } finally {
        readerSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("ExitToastRoute ストーリー: 本棚画面で終了確認トーストが表示された状態を描画する", async () => {
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<ExitToastRoute />);

        expect(screen.getByTestId("app-root")).toBeInTheDocument();
        await waitFor(() => {
          expect(bookshelfSpy).toHaveBeenCalled();
        });

        const toast = screen.getByTestId("exit-app-toast");
        expect(toast).toBeInTheDocument();
        expect(toast).toHaveTextContent(
          "もう一度バックボタンを押すと終了します",
        );
        expect(toast).toHaveAttribute("role", "status");
      } finally {
        bookshelfSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("ExitToastRoute ストーリー: ServiceProvider 初期化完了（isReady: true）後も終了確認トーストが消えず表示され続ける (R1-24)", async () => {
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        delete window.__yommyServices;
        render(<ExitToastRoute />);

        await waitFor(() => {
          expect(window.__yommyServices?.isReady).toBe(true);
          expect(bookshelfSpy).toHaveBeenCalled();
        });

        const toast = screen.getByTestId("exit-app-toast");
        expect(toast).toBeInTheDocument();
        expect(toast).toHaveTextContent(
          "もう一度バックボタンを押すと終了します",
        );
        expect(toast).toHaveAttribute("role", "status");
      } finally {
        bookshelfSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("BrowserRoute ストーリー: WebViewImportContainer を描画し、外側の BottomTabBar は非表示とする (SCR-04)", async () => {
      const browserSpy = vi
        .spyOn(WebViewImportContainerModule, "WebViewImportContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<BrowserRoute />);
        expect(screen.getByTestId("app-root")).toBeInTheDocument();
        await waitFor(() => {
          expect(browserSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              initialUrl: "https://kakuyomu.jp/works/16817330658027210412",
              novelId: "kakuyomu:16817330658027210412",
              activeTab: "bookshelf",
            }),
            undefined,
          );
        });
        expect(bottomSpy).not.toHaveBeenCalled();
      } finally {
        browserSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });
  });

  describe("ルーティングと下部タブナビゲーション操作の検証", () => {
    it("下部タブバーの「検索」を選択すると検索画面へ遷移する (TR-01)", async () => {
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const searchSpy = vi
        .spyOn(SearchContainerModule, "SearchContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/" />);

      await waitFor(() => {
        expect(bottomSpy).toHaveBeenCalled();
      });

      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectSearch?.();
      });

      await waitFor(() => {
        expect(searchSpy).toHaveBeenCalled();
      });
    });

    it("下部タブバーの「ランキング」を選択するとランキング画面へ遷移する (TR-01)", async () => {
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const rankingSpy = vi
        .spyOn(RankingContainerModule, "RankingContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/" />);

      await waitFor(() => {
        expect(bottomSpy).toHaveBeenCalled();
      });

      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectRanking?.();
      });

      await waitFor(() => {
        expect(rankingSpy).toHaveBeenCalled();
      });
    });

    it("下部タブバーの「設定」を選択すると設定画面へ遷移する (TR-01)", async () => {
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const settingsSpy = vi
        .spyOn(SettingsContainerModule, "SettingsContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/" />);

      await waitFor(() => {
        expect(bottomSpy).toHaveBeenCalled();
      });

      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectSettings();
      });

      await waitFor(() => {
        expect(settingsSpy).toHaveBeenCalled();
      });
    });

    it("検索画面で下部タブバーの「本棚」を選択すると本棚画面へ遷移する (TR-01b)", async () => {
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/search" />);

      await waitFor(() => {
        expect(bottomSpy).toHaveBeenCalled();
      });

      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectBookshelf();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("ランキング画面で下部タブバーの「本棚」を選択すると本棚画面へ遷移する (TR-01b)", async () => {
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/ranking" />);

      await waitFor(() => {
        expect(bottomSpy).toHaveBeenCalled();
      });

      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectBookshelf();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("設定画面で下部タブバーの「本棚」を選択すると本棚画面へ遷移する (TR-01b)", async () => {
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/settings" />);

      await waitFor(() => {
        expect(bottomSpy).toHaveBeenCalled();
      });

      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectBookshelf();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("作品詳細画面で下部タブバーの「本棚」を選択すると本棚画面へ遷移する (TR-01b)", async () => {
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/novels/kakuyomu:16817330658027210412" />);

      await waitFor(() => {
        expect(bottomSpy).toHaveBeenCalled();
      });

      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectBookshelf();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("リーダー画面から本棚画面へ遷移した際、BookshelfContainer が描画されること", async () => {
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      let routerRef: RouterContextValue | null = null;
      const RouterCapture: React.FC = () => {
        routerRef = useRouter();
        return null;
      };

      render(
        <ServiceProvider>
          <RouterProvider initialPath="/novels/kakuyomu:16817330658027210412/chapters/1">
            <AppContent />
            <RouterCapture />
          </RouterProvider>
        </ServiceProvider>,
      );

      act(() => {
        routerRef?.navigateToBookshelf();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("リーダー画面から設定画面へ遷移した際、SettingsContainer が描画されること", async () => {
      const settingsSpy = vi
        .spyOn(SettingsContainerModule, "SettingsContainer")
        .mockImplementation(() => null);
      let routerRef: RouterContextValue | null = null;
      const RouterCapture: React.FC = () => {
        routerRef = useRouter();
        return null;
      };

      render(
        <ServiceProvider>
          <RouterProvider initialPath="/novels/kakuyomu:16817330658027210412/chapters/1">
            <AppContent />
            <RouterCapture />
          </RouterProvider>
        </ServiceProvider>,
      );

      act(() => {
        routerRef?.navigateToSettings();
      });

      await waitFor(() => {
        expect(settingsSpy).toHaveBeenCalled();
      });
    });

    it("リーダー画面から検索画面へ遷移した際、SearchContainer が描画されること", async () => {
      const searchSpy = vi
        .spyOn(SearchContainerModule, "SearchContainer")
        .mockImplementation(() => null);
      let routerRef: RouterContextValue | null = null;
      const RouterCapture: React.FC = () => {
        routerRef = useRouter();
        return null;
      };

      render(
        <ServiceProvider>
          <RouterProvider initialPath="/novels/kakuyomu:16817330658027210412/chapters/1">
            <AppContent />
            <RouterCapture />
          </RouterProvider>
        </ServiceProvider>,
      );

      act(() => {
        routerRef?.navigateToSearch();
      });

      await waitFor(() => {
        expect(searchSpy).toHaveBeenCalled();
      });
    });

    it("リーダー画面からランキング画面へ遷移した際、RankingContainer が描画されること", async () => {
      const rankingSpy = vi
        .spyOn(RankingContainerModule, "RankingContainer")
        .mockImplementation(() => null);
      let routerRef: RouterContextValue | null = null;
      const RouterCapture: React.FC = () => {
        routerRef = useRouter();
        return null;
      };

      render(
        <ServiceProvider>
          <RouterProvider initialPath="/novels/kakuyomu:16817330658027210412/chapters/1">
            <AppContent />
            <RouterCapture />
          </RouterProvider>
        </ServiceProvider>,
      );

      act(() => {
        routerRef?.navigateToRanking();
      });

      await waitFor(() => {
        expect(rankingSpy).toHaveBeenCalled();
      });
    });

    it("リーダー画面で OS 戻る操作（popstate）を行うと作品詳細画面へ戻る", async () => {
      const readerSpy = vi
        .spyOn(ReaderContainerModule, "ReaderContainer")
        .mockImplementation(() => null);
      const novelDetailSpy = vi
        .spyOn(NovelDetailContainerModule, "NovelDetailContainer")
        .mockImplementation(() => null);
      render(
        <App initialPath="/novels/kakuyomu:16817330658027210412/chapters/1" />,
      );

      await waitFor(() => {
        expect(readerSpy).toHaveBeenCalled();
      });

      await act(async () => {
        window.history.pushState(
          null,
          "",
          "/novels/kakuyomu:16817330658027210412",
        );
        window.dispatchEvent(new PopStateEvent("popstate"));
      });

      await waitFor(() => {
        expect(novelDetailSpy).toHaveBeenCalled();
      });
    });

    it("カスタム initialWorkUrl および props 省略時にも正常に動作する", async () => {
      const readerSpy = vi
        .spyOn(ReaderContainerModule, "ReaderContainer")
        .mockImplementation(() => null);
      render(
        <App
          initialPath="/novels/kakuyomu:16817330658027210412/chapters/1"
          initialWorkUrl="https://kakuyomu.jp/works/16817330658027210412"
        />,
      );

      await waitFor(() => {
        expect(readerSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            initialWorkUrl: "https://kakuyomu.jp/works/16817330658027210412",
          }),
          undefined,
        );
      });
    });
  });

  describe("実機システム戻るボタン（AppBridge）連携と論理階層遷移・終了UXの検証 (AC-AB-02〜06)", () => {
    it("リーダー画面 (SCR-03) で戻るボタン押下時、目次画面 (SCR-02) へ論理階層遷移すること (AC-AB-02, TR-06)", async () => {
      const mockAppBridge = new MockAppBridge();
      const readerSpy = vi
        .spyOn(ReaderContainerModule, "ReaderContainer")
        .mockImplementation(() => null);
      const novelDetailSpy = vi
        .spyOn(NovelDetailContainerModule, "NovelDetailContainer")
        .mockImplementation(() => null);
      render(
        <App
          initialPath="/novels/kakuyomu:16817330658027210412/chapters/1"
          appBridge={mockAppBridge}
        />,
      );

      await waitFor(() => {
        expect(readerSpy).toHaveBeenCalled();
      });

      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      await waitFor(() => {
        expect(novelDetailSpy).toHaveBeenCalled();
      });
    });

    it("作品詳細・目次画面 (SCR-02) で戻るボタン押下時、本棚画面 (SCR-01) へ復帰すること (AC-AB-03, TR-07)", async () => {
      const mockAppBridge = new MockAppBridge();
      const novelDetailSpy = vi
        .spyOn(NovelDetailContainerModule, "NovelDetailContainer")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      render(
        <App
          initialPath="/novels/kakuyomu:16817330658027210412"
          appBridge={mockAppBridge}
        />,
      );

      await waitFor(() => {
        expect(novelDetailSpy).toHaveBeenCalled();
      });

      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("設定画面 (SCR-05) で戻るボタン押下時、ホーム本棚画面 (SCR-01) へ復帰すること (AC-AB-04, TR-12)", async () => {
      const mockAppBridge = new MockAppBridge();
      const settingsSpy = vi
        .spyOn(SettingsContainerModule, "SettingsContainer")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/settings" appBridge={mockAppBridge} />);

      await waitFor(() => {
        expect(settingsSpy).toHaveBeenCalled();
      });

      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("リーダー画面 (SCR-03) から設定画面 (SCR-05) へ遷移後、戻るボタン押下時にリーダー画面へ復帰すること (AC-AB-04, TR-12)", async () => {
      const mockAppBridge = new MockAppBridge();
      const readerSpy = vi
        .spyOn(ReaderContainerModule, "ReaderContainer")
        .mockImplementation(() => null);
      const settingsSpy = vi
        .spyOn(SettingsContainerModule, "SettingsContainer")
        .mockImplementation(() => null);
      let routerRef: RouterContextValue | null = null;
      const RouterCapture: React.FC = () => {
        routerRef = useRouter();
        return null;
      };

      render(
        <ServiceProvider services={{ appBridge: mockAppBridge }}>
          <RouterProvider initialPath="/novels/kakuyomu:16817330658027210412/chapters/1">
            <AppContent />
            <RouterCapture />
          </RouterProvider>
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(readerSpy).toHaveBeenCalled();
      });

      // 設定画面へ遷移
      act(() => {
        routerRef?.navigateToSettings();
      });

      await waitFor(() => {
        expect(settingsSpy).toHaveBeenCalled();
      });

      // 戻るボタンを押下
      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      // リーダー画面へ復帰することをアサート
      await waitFor(() => {
        expect(readerSpy).toHaveBeenCalled();
      });
    });

    it("作品詳細画面 (SCR-02) から下部タブ経由で設定画面 (SCR-05) へ遷移後、戻るボタン押下時に作品詳細画面へ復帰すること (AC-AB-04, TR-12)", async () => {
      const mockAppBridge = new MockAppBridge();
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const novelDetailSpy = vi
        .spyOn(NovelDetailContainerModule, "NovelDetailContainer")
        .mockImplementation(() => null);
      const settingsSpy = vi
        .spyOn(SettingsContainerModule, "SettingsContainer")
        .mockImplementation(() => null);
      render(
        <App
          initialPath="/novels/kakuyomu:16817330658027210412"
          appBridge={mockAppBridge}
        />,
      );

      await waitFor(() => {
        expect(novelDetailSpy).toHaveBeenCalled();
      });

      // 設定タブをクリック
      act(() => {
        bottomSpy.mock.calls.at(-1)?.[0]?.onSelectSettings();
      });

      await waitFor(() => {
        expect(settingsSpy).toHaveBeenCalled();
      });

      // 戻るボタンを押下
      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      // 作品詳細画面へ復帰することをアサート
      await waitFor(() => {
        expect(novelDetailSpy).toHaveBeenCalled();
      });
    });

    it("検索画面 (SCR-06) で戻るボタン押下時、ホーム本棚画面 (SCR-01) へ復帰すること (TR-12)", async () => {
      const mockAppBridge = new MockAppBridge();
      const searchSpy = vi
        .spyOn(SearchContainerModule, "SearchContainer")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/search" appBridge={mockAppBridge} />);

      await waitFor(() => {
        expect(searchSpy).toHaveBeenCalled();
      });

      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("ランキング画面 (SCR-07) で戻るボタン押下時、ホーム本棚画面 (SCR-01) へ復帰すること (TR-12)", async () => {
      const mockAppBridge = new MockAppBridge();
      const rankingSpy = vi
        .spyOn(RankingContainerModule, "RankingContainer")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/ranking" appBridge={mockAppBridge} />);

      await waitFor(() => {
        expect(rankingSpy).toHaveBeenCalled();
      });

      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
    });

    it("内蔵ブラウザ画面 (SCR-04) で戻るボタン押下時、router.back() が呼ばれて直前の画面へ論理復帰すること (SCR-04, TR-12)", async () => {
      const mockAppBridge = new MockAppBridge();
      const browserSpy = vi
        .spyOn(WebViewImportContainerModule, "WebViewImportContainer")
        .mockImplementation(() => null);
      const novelDetailSpy = vi
        .spyOn(NovelDetailContainerModule, "NovelDetailContainer")
        .mockImplementation(() => null);
      render(
        <App
          appBridge={mockAppBridge}
          initialPath="/browser?url=https%3A%2F%2Fkakuyomu.jp%2Fworks%2F16817330658027210412&novelId=kakuyomu%3A16817330658027210412"
        />,
      );

      await waitFor(() => {
        expect(browserSpy).toHaveBeenCalled();
      });

      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      await waitFor(() => {
        expect(novelDetailSpy).toHaveBeenCalled();
      });
      expect(mockAppBridge.exitAppCalled).toBe(false);
    });

    it("本棚画面 (SCR-01) で戻るボタン1回目押下時、終了せず確認トーストが表示され2秒後に自動消去されること (AC-AB-05, TR-13)", async () => {
      const mockAppBridge = new MockAppBridge();
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<App initialPath="/" appBridge={mockAppBridge} />);

        await waitFor(() => {
          expect(bookshelfSpy).toHaveBeenCalled();
          expect(bottomSpy).toHaveBeenCalled();
        });

        expect(screen.queryByTestId("exit-app-toast")).not.toBeInTheDocument();

        // 1回目の戻るボタン押下
        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });

        expect(mockAppBridge.exitAppCalled).toBe(false);
        const toast = screen.getByTestId("exit-app-toast");
        expect(toast).toBeInTheDocument();
        expect(toast).toHaveTextContent(
          "もう一度バックボタンを押すと終了します",
        );

        // 2000ms 経過でトーストが消えること
        await waitFor(
          () => {
            expect(
              screen.queryByTestId("exit-app-toast"),
            ).not.toBeInTheDocument();
          },
          { timeout: 3000 },
        );
      } finally {
        bookshelfSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("本棚画面 (SCR-01) でトースト表示中にタブ切り替えで他画面へ遷移したとき、確認トーストが即座に消去されること (TR-13, R1-11)", async () => {
      const mockAppBridge = new MockAppBridge();
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const searchSpy = vi
        .spyOn(SearchContainerModule, "SearchContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/" appBridge={mockAppBridge} />);

      await waitFor(() => {
        expect(bottomSpy).toHaveBeenCalled();
      });

      // 1回目の戻るボタン押下でトースト表示
      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });
      expect(screen.getByTestId("exit-app-toast")).toBeInTheDocument();

      // 検索タブを押下して画面遷移
      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectSearch?.();
      });

      // 検索画面へ遷移し、トーストが消えていること
      await waitFor(() => {
        expect(searchSpy).toHaveBeenCalled();
      });
      expect(screen.queryByTestId("exit-app-toast")).not.toBeInTheDocument();
    });

    it("本棚画面 (SCR-01) で2秒以内に連続2回戻るボタンを押下した場合は exitApp が呼ばれること (AC-AB-06, TR-13)", async () => {
      const mockAppBridge = new MockAppBridge();
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<App initialPath="/" appBridge={mockAppBridge} />);

        await waitFor(() => {
          expect(bookshelfSpy).toHaveBeenCalled();
          expect(bottomSpy).toHaveBeenCalled();
        });

        // 1回目の押下
        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });
        expect(mockAppBridge.exitAppCalled).toBe(false);

        // 2秒以内の2回目押下
        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });
        expect(mockAppBridge.exitAppCalled).toBe(true);
        expect(screen.queryByTestId("exit-app-toast")).not.toBeInTheDocument();
      } finally {
        bookshelfSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("本棚画面 (SCR-01) で2秒以上経過後に再度戻るボタンを押下した場合は exitApp は呼ばれず再度トーストが表示されること (TR-13)", async () => {
      const mockAppBridge = new MockAppBridge();
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        render(<App initialPath="/" appBridge={mockAppBridge} />);

        await waitFor(() => {
          expect(bookshelfSpy).toHaveBeenCalled();
          expect(bottomSpy).toHaveBeenCalled();
        });

        // 1回目の戻るボタン押下
        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });
        expect(screen.getByTestId("exit-app-toast")).toBeInTheDocument();

        // 2000ms 経過してトーストが消えるのを待つ
        await waitFor(
          () => {
            expect(
              screen.queryByTestId("exit-app-toast"),
            ).not.toBeInTheDocument();
          },
          { timeout: 3000 },
        );

        // 2秒以上経過後の2回目押下
        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });

        expect(mockAppBridge.exitAppCalled).toBe(false);
        expect(screen.getByTestId("exit-app-toast")).toBeInTheDocument();
      } finally {
        bookshelfSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("コンポーネントがアンマウントされた際、バックボタンリスナーおよびトーストタイマーが破棄されること", async () => {
      const mockAppBridge = new MockAppBridge();
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      try {
        const { unmount } = render(
          <App initialPath="/" appBridge={mockAppBridge} />,
        );

        await waitFor(() => {
          expect(bookshelfSpy).toHaveBeenCalled();
          expect(bottomSpy).toHaveBeenCalled();
        });

        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });
        expect(screen.getByTestId("exit-app-toast")).toBeInTheDocument();

        unmount();

        // アンマウント後は triggerBackButton を呼んでもエラーにならない
        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });
      } finally {
        bookshelfSpy.mockRestore();
        bottomSpy.mockRestore();
      }
    });

    it("本棚で戻るボタン押下後、トースト表示中に設定画面へ遷移して戻るボタンを押下した際、トーストタイマーが解除され直前画面へ復帰すること", async () => {
      const mockAppBridge = new MockAppBridge();
      const bottomSpy = vi
        .spyOn(BottomTabBarModule, "BottomTabBar")
        .mockImplementation(() => null);
      const bookshelfSpy = vi
        .spyOn(BookshelfContainerModule, "BookshelfContainer")
        .mockImplementation(() => null);
      const settingsSpy = vi
        .spyOn(SettingsContainerModule, "SettingsContainer")
        .mockImplementation(() => null);
      render(<App initialPath="/" appBridge={mockAppBridge} />);

      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });

      // 本棚で戻るボタン押下（トースト表示開始）
      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });
      expect(screen.getByTestId("exit-app-toast")).toBeInTheDocument();

      // トースト表示中に設定タブへ遷移
      const lastProps = bottomSpy.mock.calls.at(-1)?.[0];
      act(() => {
        lastProps?.onSelectSettings();
      });
      await waitFor(() => {
        expect(settingsSpy).toHaveBeenCalled();
      });

      // 設定画面で戻るボタンを押下
      await act(async () => {
        await mockAppBridge.triggerBackButton();
      });

      // 本棚画面に復帰し、トーストが消去されていること
      await waitFor(() => {
        expect(bookshelfSpy).toHaveBeenCalled();
      });
      expect(screen.queryByTestId("exit-app-toast")).not.toBeInTheDocument();
    });

    describe("探索元アクティブタブ判定 (getActiveTab / novelOrigin 連携)", () => {
      it("getActiveTab が各ルート名および探索元に応じて適切なタブを返すこと", () => {
        expect(getActiveTab("settings")).toBe("settings");
        expect(getActiveTab("search")).toBe("search");
        expect(getActiveTab("ranking")).toBe("ranking");

        // novel-detail
        expect(getActiveTab("novel-detail", "/search")).toBe("search");
        expect(getActiveTab("novel-detail", "/ranking")).toBe("ranking");
        expect(getActiveTab("novel-detail", "/")).toBe("bookshelf");
        expect(getActiveTab("novel-detail", null)).toBe("bookshelf");
        expect(getActiveTab("novel-detail", undefined)).toBe("bookshelf");

        // reader
        expect(getActiveTab("reader", "/search")).toBe("search");
        expect(getActiveTab("reader", "/ranking")).toBe("ranking");
        expect(getActiveTab("reader", "/")).toBe("bookshelf");
        expect(getActiveTab("reader", null)).toBe("bookshelf");
        expect(getActiveTab("reader", undefined)).toBe("bookshelf");

        // browser (SCR-04, TR-12)
        expect(getActiveTab("browser", "/search")).toBe("search");
        expect(getActiveTab("browser", "/ranking")).toBe("ranking");
        expect(getActiveTab("browser", "/")).toBe("bookshelf");
        expect(getActiveTab("browser", null)).toBe("bookshelf");
        expect(getActiveTab("browser", undefined)).toBe("bookshelf");

        // bookshelf and others
        expect(getActiveTab("bookshelf")).toBe("bookshelf");
        expect(getActiveTab("unknown")).toBe("bookshelf");
      });

      it("検索画面 (/search) から作品詳細およびリーダーへ遷移した際、探索元のアクティブタブ（検索）が反映されること", async () => {
        const searchSpy = vi
          .spyOn(SearchContainerModule, "SearchContainer")
          .mockImplementation(() => null);
        const novelDetailSpy = vi
          .spyOn(NovelDetailContainerModule, "NovelDetailContainer")
          .mockImplementation(() => null);
        const readerSpy = vi
          .spyOn(ReaderContainerModule, "ReaderContainer")
          .mockImplementation(() => null);
        const bottomSpy = vi
          .spyOn(BottomTabBarModule, "BottomTabBar")
          .mockImplementation(() => null);
        try {
          let routerRef: RouterContextValue | null = null;
          const RouterCapture: React.FC = () => {
            routerRef = useRouter();
            return null;
          };

          render(
            <ServiceProvider>
              <RouterProvider initialPath="/search">
                <AppContent />
                <RouterCapture />
              </RouterProvider>
            </ServiceProvider>,
          );

          await waitFor(() => {
            expect(searchSpy).toHaveBeenCalled();
            expect(bottomSpy).toHaveBeenLastCalledWith(
              expect.objectContaining({ activeTab: "search" }),
              undefined,
            );
          });

          // 検索画面から作品詳細へ遷移
          act(() => {
            routerRef?.navigateToNovelDetail("kakuyomu:16817330658027210412");
          });

          await waitFor(() => {
            expect(novelDetailSpy).toHaveBeenCalledWith(
              expect.objectContaining({
                novelId: "kakuyomu:16817330658027210412",
              }),
              undefined,
            );
            // 目次画面でも探索元である「検索」タブがアクティブであること
            expect(bottomSpy).toHaveBeenLastCalledWith(
              expect.objectContaining({ activeTab: "search" }),
              undefined,
            );
          });

          // リーダー画面へ遷移
          act(() => {
            routerRef?.navigateToReader("kakuyomu:16817330658027210412", 1);
          });

          await waitFor(() => {
            expect(readerSpy).toHaveBeenCalledWith(
              expect.objectContaining({ activeTab: "search" }),
              undefined,
            );
          });
        } finally {
          searchSpy.mockRestore();
          novelDetailSpy.mockRestore();
          readerSpy.mockRestore();
          bottomSpy.mockRestore();
        }
      });

      it("ランキング画面 (/ranking) から作品詳細およびリーダーへ遷移した際、探索元のアクティブタブ（ランキング）が反映されること", async () => {
        const rankingSpy = vi
          .spyOn(RankingContainerModule, "RankingContainer")
          .mockImplementation(() => null);
        const novelDetailSpy = vi
          .spyOn(NovelDetailContainerModule, "NovelDetailContainer")
          .mockImplementation(() => null);
        const readerSpy = vi
          .spyOn(ReaderContainerModule, "ReaderContainer")
          .mockImplementation(() => null);
        const bottomSpy = vi
          .spyOn(BottomTabBarModule, "BottomTabBar")
          .mockImplementation(() => null);
        try {
          let routerRef: RouterContextValue | null = null;
          const RouterCapture: React.FC = () => {
            routerRef = useRouter();
            return null;
          };

          render(
            <ServiceProvider>
              <RouterProvider initialPath="/ranking">
                <AppContent />
                <RouterCapture />
              </RouterProvider>
            </ServiceProvider>,
          );

          await waitFor(() => {
            expect(rankingSpy).toHaveBeenCalled();
            expect(bottomSpy).toHaveBeenLastCalledWith(
              expect.objectContaining({ activeTab: "ranking" }),
              undefined,
            );
          });

          // ランキング画面から作品詳細へ遷移
          act(() => {
            routerRef?.navigateToNovelDetail("kakuyomu:16817330658027210412");
          });

          await waitFor(() => {
            expect(novelDetailSpy).toHaveBeenCalledWith(
              expect.objectContaining({
                novelId: "kakuyomu:16817330658027210412",
              }),
              undefined,
            );
            // 目次画面でも探索元である「ランキング」タブがアクティブであること
            expect(bottomSpy).toHaveBeenLastCalledWith(
              expect.objectContaining({ activeTab: "ranking" }),
              undefined,
            );
          });

          // リーダー画面へ遷移
          act(() => {
            routerRef?.navigateToReader("kakuyomu:16817330658027210412", 1);
          });

          await waitFor(() => {
            expect(readerSpy).toHaveBeenCalledWith(
              expect.objectContaining({ activeTab: "ranking" }),
              undefined,
            );
          });
        } finally {
          rankingSpy.mockRestore();
          novelDetailSpy.mockRestore();
          readerSpy.mockRestore();
          bottomSpy.mockRestore();
        }
      });

      it("route.name === 'browser' のとき WebViewImportContainer が描画され、外側の BottomTabBar は非表示となること (SCR-04, TR-12)", async () => {
        const browserSpy = vi
          .spyOn(WebViewImportContainerModule, "WebViewImportContainer")
          .mockImplementation(() => null);
        const bottomSpy = vi
          .spyOn(BottomTabBarModule, "BottomTabBar")
          .mockImplementation(() => null);
        try {
          render(
            <ServiceProvider>
              <RouterProvider initialPath="/browser?url=https%3A%2F%2Fkakuyomu.jp%2Fworks%2F16817330658027210412&novelId=kakuyomu%3A16817330658027210412&chapterIndex=1">
                <AppContent />
              </RouterProvider>
            </ServiceProvider>,
          );

          await waitFor(() => {
            expect(browserSpy).toHaveBeenCalledWith(
              expect.objectContaining({
                initialUrl: "https://kakuyomu.jp/works/16817330658027210412",
                novelId: "kakuyomu:16817330658027210412",
                chapterIndex: 1,
                activeTab: "bookshelf",
              }),
              undefined,
            );
          });
          // 外側 BottomTabBar は非表示
          expect(bottomSpy).not.toHaveBeenCalled();
        } finally {
          browserSpy.mockRestore();
          bottomSpy.mockRestore();
        }
      });
    });

    describe("戻るブロック連携と全画面バックグラウンド自動 Pull (Issue #342)", () => {
      it("router.blockBackNavigation 登録中は AppBridge のシステム戻るボタン押下でも遷移・終了トーストが発火しないこと", async () => {
        const mockAppBridge = new MockAppBridge();
        const routerRef: { current: RouterContextValue | null } = {
          current: null,
        };
        const RouterCapture: React.FC = () => {
          routerRef.current = useRouter();
          return null;
        };

        render(
          <ServiceProvider services={{ appBridge: mockAppBridge }}>
            <RouterProvider initialPath="/novels/kakuyomu:16817330658027210412/chapters/1">
              <AppContent />
              <RouterCapture />
            </RouterProvider>
          </ServiceProvider>,
        );

        let release: (() => void) | undefined;
        act(() => {
          release = routerRef.current?.blockBackNavigation?.();
        });

        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });
        expect(routerRef.current?.route.name).toBe("reader");

        // 解除後は通常通り目次画面へ戻る
        act(() => {
          release?.();
        });
        await act(async () => {
          await mockAppBridge.triggerBackButton();
        });
        await waitFor(() => {
          expect(routerRef.current?.route.name).toBe("novel-detail");
        });
      });

      it.each([
        {
          screenName: "リーダー画面 (SCR-03)",
          initialPath: "/novels/kakuyomu:16817330658027210412/chapters/1",
        },
        {
          screenName: "作品詳細画面 (SCR-02)",
          initialPath: "/novels/kakuyomu:16817330658027210412",
        },
      ])(
        "$screenName 表示中に5分経過で画面復帰したとき自動 Pull が発火すること",
        async ({ initialPath }) => {
          const mockSyncEngine = {
            pullAndMerge: vi
              .fn()
              .mockResolvedValue({ pulled: true, mergedNovels: 1 }),
            subscribePullCompleted: vi.fn(() => () => {}),
            notifyChanged: vi.fn().mockResolvedValue(undefined),
          };
          const connectedBridge = {
            getAuthState: vi.fn().mockResolvedValue({
              status: "connected" as const,
              email: "reader@example.com",
            }),
            signIn: vi.fn(),
            signOut: vi.fn(),
            pullFile: vi.fn(),
            pushFile: vi.fn(),
          };

          const originalVisibility = Object.getOwnPropertyDescriptor(
            document,
            "visibilityState",
          );
          const nowSpy = vi.spyOn(Date, "now");

          try {
            render(
              <ServiceProvider
                services={{
                  syncEngine: mockSyncEngine as unknown as NonNullable<
                    React.ComponentProps<typeof ServiceProvider>["services"]
                  >["syncEngine"],
                  cloudSyncBridge: connectedBridge,
                }}
              >
                <RouterProvider initialPath={initialPath}>
                  <AppContent />
                </RouterProvider>
              </ServiceProvider>,
            );

            const baseNow = 1_700_000_000_000;
            nowSpy.mockReturnValue(baseNow);
            act(() => {
              Object.defineProperty(document, "visibilityState", {
                value: "hidden",
                writable: true,
                configurable: true,
              });
              document.dispatchEvent(new Event("visibilitychange"));
            });

            nowSpy.mockReturnValue(baseNow + 301_000);
            act(() => {
              Object.defineProperty(document, "visibilityState", {
                value: "visible",
                writable: true,
                configurable: true,
              });
              document.dispatchEvent(new Event("visibilitychange"));
            });

            await waitFor(() => {
              expect(mockSyncEngine.pullAndMerge).toHaveBeenCalledTimes(1);
            });
          } finally {
            nowSpy.mockRestore();
            if (originalVisibility) {
              Object.defineProperty(
                document,
                "visibilityState",
                originalVisibility,
              );
            }
          }
        },
      );
    });

    describe("全画面バックグラウンド更新確認フック (useBackgroundUpdateCheck) 連携 (Issue #395)", () => {
      it.each([
        {
          screenName: "本棚画面 (SCR-01)",
          initialPath: "/",
        },
        {
          screenName: "リーダー画面 (SCR-03)",
          initialPath: "/novels/kakuyomu:16817330658027210412/chapters/1",
        },
        {
          screenName: "作品詳細画面 (SCR-02)",
          initialPath: "/novels/kakuyomu:16817330658027210412",
        },
      ])(
        "$screenName 表示中に isReady 到達および visibilitychange → visible 復帰で enqueueUpdateCheck が発火すること (AC-BS-17)",
        async ({ initialPath }) => {
          vi.spyOn(
            BookshelfContainerModule,
            "BookshelfContainer",
          ).mockImplementation(() => null);
          vi.spyOn(
            NovelDetailContainerModule,
            "NovelDetailContainer",
          ).mockImplementation(() => null);
          vi.spyOn(ReaderContainerModule, "ReaderContainer").mockImplementation(
            () => null,
          );
          vi.spyOn(BottomTabBarModule, "BottomTabBar").mockImplementation(
            () => null,
          );

          const staleNovel: NovelSummary = {
            id: "kakuyomu:stale-app-test",
            siteType: "kakuyomu",
            remoteWorkId: "stale-app-test",
            canonicalUrl: "https://kakuyomu.jp/works/stale-app-test",
            title: "更新対象作品",
            author: "著者",
            totalChapters: 1,
            cachedChapters: 0,
            totalByteSize: 0,
            bookmarkChapterIndex: null,
            bookmarkScrollProgress: 0,
            isFavorite: false,
            hasNewUpdate: false,
            latestEpisodePublishedAt: null,
            lastCheckedAt: null,
            lastReadAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          };

          const mockNovelRepository = {
            listNovels: vi.fn().mockResolvedValue([staleNovel]),
          } as unknown as NovelRepository;
          const mockScheduler = {
            enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
            dispose: vi.fn(),
          } as unknown as CacheScheduler;

          const originalVisibility = Object.getOwnPropertyDescriptor(
            document,
            "visibilityState",
          );

          try {
            render(
              <ServiceProvider
                services={{
                  novelRepository: mockNovelRepository,
                  cacheScheduler: mockScheduler,
                }}
              >
                <RouterProvider initialPath={initialPath}>
                  <AppContent />
                </RouterProvider>
              </ServiceProvider>,
            );

            await waitFor(() => {
              expect(mockScheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(1);
            });
            expect(mockScheduler.enqueueUpdateCheck).toHaveBeenLastCalledWith(
              ["kakuyomu:stale-app-test"],
              { force: false },
            );

            act(() => {
              Object.defineProperty(document, "visibilityState", {
                value: "hidden",
                writable: true,
                configurable: true,
              });
              document.dispatchEvent(new Event("visibilitychange"));
            });

            act(() => {
              Object.defineProperty(document, "visibilityState", {
                value: "visible",
                writable: true,
                configurable: true,
              });
              document.dispatchEvent(new Event("visibilitychange"));
            });

            await waitFor(() => {
              expect(mockScheduler.enqueueUpdateCheck).toHaveBeenCalledTimes(2);
            });
          } finally {
            if (originalVisibility) {
              Object.defineProperty(
                document,
                "visibilityState",
                originalVisibility,
              );
            }
          }
        },
      );
    });
  });
});
