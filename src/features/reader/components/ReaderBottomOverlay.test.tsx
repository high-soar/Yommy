import { render, screen, fireEvent, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, afterEach } from "vitest";
import { composeStories } from "@storybook/react";
import * as stories from "./ReaderBottomOverlay.stories";
import { ReaderBottomOverlay } from "./ReaderBottomOverlay";
import * as ReaderChapterNavModule from "./ReaderChapterNav";

const {
  Default,
  Closed,
  FirstChapter,
  LastChapter,
  Loading,
  SearchTabActive,
  RankingTabActive,
  SettingsTabActive,
  PagedFirstPage,
  PagedWithSeekbar,
  PagedLastPage,
  PagedSinglePage,
  PagedLoading,
  ScrollMode,
} = composeStories(stories);

describe("ReaderBottomOverlay", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Storybook Stories 検証 (composeStories)", () => {
    it("Default ストーリーでオーバーレイが展開表示され、ReaderChapterNav への Props と4タブが表示されること", () => {
      const navSpy = vi
        .spyOn(ReaderChapterNavModule, "ReaderChapterNav")
        .mockImplementation(() => null);
      render(<Default />);
      const overlay = screen.getByTestId("reader-bottom-overlay");
      expect(overlay).toBeInTheDocument();
      expect(overlay).toHaveAttribute("aria-hidden", "false");
      expect(overlay).not.toHaveAttribute("inert");
      expect(overlay).toHaveClass("translate-y-0");
      expect(overlay).not.toHaveClass("translate-y-full");

      // 連続スクロール（既定）時はシークバー領域が非表示であること
      expect(
        screen.queryByTestId("reader-page-seekbar-section"),
      ).not.toBeInTheDocument();

      // ReaderChapterNav への Props 伝達検証（親子分離）
      expect(navSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          chapterIndex: 2,
          totalChapters: 5,
          isLoading: false,
        }),
        undefined,
      );

      // 下部タブ (4タブ)
      const tabs = screen.getByTestId("reader-bottom-tabs");
      expect(tabs).toHaveClass("grid-cols-4");

      const bookshelfTab = screen.getByTestId("reader-bottom-tab-bookshelf");
      const searchTab = screen.getByTestId("reader-bottom-tab-search");
      const rankingTab = screen.getByTestId("reader-bottom-tab-ranking");
      const settingsTab = screen.getByTestId("reader-bottom-tab-settings");

      expect(bookshelfTab).toBeInTheDocument();
      expect(bookshelfTab).toHaveAttribute("role", "tab");
      expect(bookshelfTab).toHaveAttribute("aria-selected", "true");

      expect(searchTab).toBeInTheDocument();
      expect(searchTab).toHaveAttribute("role", "tab");
      expect(searchTab).toHaveAttribute("aria-selected", "false");

      expect(rankingTab).toBeInTheDocument();
      expect(rankingTab).toHaveAttribute("role", "tab");
      expect(rankingTab).toHaveAttribute("aria-selected", "false");

      expect(settingsTab).toBeInTheDocument();
      expect(settingsTab).toHaveAttribute("role", "tab");
      expect(settingsTab).toHaveAttribute("aria-selected", "false");
    });

    it("Closed ストーリーでオーバーレイが非表示スタイル（translate-y-full pointer-events-none）かつ aria-hidden=true となること", () => {
      render(<Closed />);
      const overlay = screen.getByTestId("reader-bottom-overlay");
      expect(overlay).toBeInTheDocument();
      expect(overlay).toHaveAttribute("aria-hidden", "true");
      expect(overlay).toHaveAttribute("inert");
      expect(overlay).toHaveClass("translate-y-full");
      expect(overlay).toHaveClass("pointer-events-none");
      expect(overlay).not.toHaveClass("translate-y-0");
    });

    it("FirstChapter ストーリーで第1話の props が ReaderChapterNav へ渡されること", () => {
      const navSpy = vi
        .spyOn(ReaderChapterNavModule, "ReaderChapterNav")
        .mockImplementation(() => null);
      render(<FirstChapter />);
      expect(navSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          chapterIndex: 1,
          totalChapters: 5,
          isLoading: false,
        }),
        undefined,
      );
    });

    it("LastChapter ストーリーで最終話の props が ReaderChapterNav へ渡されること", () => {
      const navSpy = vi
        .spyOn(ReaderChapterNavModule, "ReaderChapterNav")
        .mockImplementation(() => null);
      render(<LastChapter />);
      expect(navSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          chapterIndex: 5,
          totalChapters: 5,
          isLoading: false,
        }),
        undefined,
      );
    });

    it("Loading ストーリーで通信中フラグ isLoading=true が ReaderChapterNav へ渡されること", () => {
      const navSpy = vi
        .spyOn(ReaderChapterNavModule, "ReaderChapterNav")
        .mockImplementation(() => null);
      render(<Loading />);
      expect(navSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          chapterIndex: 2,
          totalChapters: 5,
          isLoading: true,
        }),
        undefined,
      );
    });

    it("SearchTabActive ストーリーで検索タブが aria-selected=true となること", () => {
      render(<SearchTabActive />);
      expect(screen.getByTestId("reader-bottom-overlay")).toHaveAttribute(
        "data-active-tab",
        "search",
      );
      expect(screen.getByTestId("reader-bottom-tab-search")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.getByTestId("reader-bottom-tab-bookshelf")).toHaveAttribute(
        "aria-selected",
        "false",
      );
      expect(screen.getByTestId("reader-bottom-tab-ranking")).toHaveAttribute(
        "aria-selected",
        "false",
      );
      expect(screen.getByTestId("reader-bottom-tab-settings")).toHaveAttribute(
        "aria-selected",
        "false",
      );
    });

    it("RankingTabActive ストーリーでランキングタブが aria-selected=true となること", () => {
      render(<RankingTabActive />);
      expect(screen.getByTestId("reader-bottom-tab-ranking")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.getByTestId("reader-bottom-tab-bookshelf")).toHaveAttribute(
        "aria-selected",
        "false",
      );
      expect(screen.getByTestId("reader-bottom-tab-search")).toHaveAttribute(
        "aria-selected",
        "false",
      );
      expect(screen.getByTestId("reader-bottom-tab-settings")).toHaveAttribute(
        "aria-selected",
        "false",
      );
    });

    it("SettingsTabActive ストーリーで設定タブが aria-selected=true となること", () => {
      render(<SettingsTabActive />);
      const bookshelfTab = screen.getByTestId("reader-bottom-tab-bookshelf");
      const settingsTab = screen.getByTestId("reader-bottom-tab-settings");
      expect(bookshelfTab).toHaveAttribute("aria-selected", "false");
      expect(settingsTab).toHaveAttribute("aria-selected", "true");
    });

    it("PagedFirstPage ストーリーで1ページ目（0%・右端起点）の既読領域とRTLスライダーが表示されること (AC-RD-37)", () => {
      render(<PagedFirstPage />);
      const seekbarSection = screen.getByTestId("reader-page-seekbar-section");
      expect(seekbarSection).toBeInTheDocument();

      const trackWrapper = screen.getByTestId(
        "reader-page-seekbar-track-wrapper",
      );
      expect(trackWrapper).not.toHaveClass("opacity-40");

      const fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "0");
      expect(fill.style.width).toBe("0%");

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar).toHaveAttribute("dir", "rtl");
      expect(seekbar).toHaveAttribute("min", "1");
      expect(seekbar).toHaveAttribute("max", "5");
      expect(seekbar).toHaveValue("1");
      expect(seekbar).toHaveAttribute("aria-valuetext", "1 / 5 ページ");
      expect(seekbar).not.toBeDisabled();

      expect(screen.getByTestId("reader-page-seekbar-label")).toHaveTextContent(
        "1 / 5 ページ",
      );
    });

    it("PagedWithSeekbar ストーリーでページシークバー領域・RTLスライダー・ページラベルが表示されること (AC-RD-25, AC-RD-37)", () => {
      render(<PagedWithSeekbar />);
      const seekbarSection = screen.getByTestId("reader-page-seekbar-section");
      expect(seekbarSection).toBeInTheDocument();

      const trackWrapper = screen.getByTestId(
        "reader-page-seekbar-track-wrapper",
      );
      expect(trackWrapper).not.toHaveClass("opacity-40");

      const fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "25");
      expect(fill.style.width).toBe("25%");

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar).toBeInTheDocument();
      expect(seekbar).toHaveAttribute("dir", "rtl");
      expect(seekbar).toHaveAttribute("min", "1");
      expect(seekbar).toHaveAttribute("max", "5");
      expect(seekbar).toHaveValue("2");
      expect(seekbar).toHaveAttribute("aria-valuetext", "2 / 5 ページ");
      expect(seekbar).not.toBeDisabled();

      const label = screen.getByTestId("reader-page-seekbar-label");
      expect(label).toBeInTheDocument();
      expect(label).toHaveTextContent("2 / 5 ページ");
    });

    it("PagedLastPage ストーリーで最終ページ（100%・左端到達）の既読領域とRTLスライダーが表示されること (AC-RD-37)", () => {
      render(<PagedLastPage />);
      const seekbarSection = screen.getByTestId("reader-page-seekbar-section");
      expect(seekbarSection).toBeInTheDocument();

      const trackWrapper = screen.getByTestId(
        "reader-page-seekbar-track-wrapper",
      );
      expect(trackWrapper).not.toHaveClass("opacity-40");

      const fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "100");
      expect(fill.style.width).toBe("100%");

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar).toHaveAttribute("dir", "rtl");
      expect(seekbar).toHaveAttribute("min", "1");
      expect(seekbar).toHaveAttribute("max", "5");
      expect(seekbar).toHaveValue("5");
      expect(seekbar).toHaveAttribute("aria-valuetext", "5 / 5 ページ");
      expect(seekbar).not.toBeDisabled();

      expect(screen.getByTestId("reader-page-seekbar-label")).toHaveTextContent(
        "5 / 5 ページ",
      );
    });

    it("PagedSinglePage ストーリーで単一ページ（totalPages=1）時にシークバーが無効化・全体半透明となること (AC-RD-25, AC-RD-37)", () => {
      render(<PagedSinglePage />);
      const seekbarSection = screen.getByTestId("reader-page-seekbar-section");
      expect(seekbarSection).toBeInTheDocument();

      const trackWrapper = screen.getByTestId(
        "reader-page-seekbar-track-wrapper",
      );
      expect(trackWrapper).toHaveClass("opacity-40");

      const fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "0");
      expect(fill.style.width).toBe("0%");

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar).toBeInTheDocument();
      expect(seekbar).toBeDisabled();
      expect(seekbar).toHaveAttribute("min", "1");
      expect(seekbar).toHaveAttribute("max", "1");
      expect(seekbar).toHaveValue("1");

      const label = screen.getByTestId("reader-page-seekbar-label");
      expect(label).toBeInTheDocument();
      expect(label).toHaveTextContent("1 / 1 ページ");
    });

    it("PagedLoading ストーリーで通信中にシークバー無効化・塗り保持半透明と ReaderChapterNav への isLoading=true 伝達がされること (AC-RD-25, AC-RD-37)", () => {
      const navSpy = vi
        .spyOn(ReaderChapterNavModule, "ReaderChapterNav")
        .mockImplementation(() => null);
      render(<PagedLoading />);
      const seekbarSection = screen.getByTestId("reader-page-seekbar-section");
      expect(seekbarSection).toBeInTheDocument();

      const trackWrapper = screen.getByTestId(
        "reader-page-seekbar-track-wrapper",
      );
      expect(trackWrapper).toHaveClass("opacity-40");

      const fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "25");
      expect(fill.style.width).toBe("25%");

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar).toBeInTheDocument();
      expect(seekbar).toBeDisabled();

      expect(navSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          chapterIndex: 2,
          totalChapters: 5,
          isLoading: true,
        }),
        undefined,
      );
    });

    it("ScrollMode ストーリーで連続スクロール時はシークバー領域が描画されないこと (AC-RD-25)", () => {
      render(<ScrollMode />);
      expect(
        screen.queryByTestId("reader-page-seekbar-section"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("reader-page-seekbar"),
      ).not.toBeInTheDocument();
    });
  });

  describe("RTL ページシークバーの検証（AC-RD-25）", () => {
    it("effectivePagingMode === 'paged' かつ totalPages > 1 のときシークバー領域と RTL スライダーが正常描画されること", () => {
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          effectivePagingMode="paged"
          currentPage={3}
          totalPages={10}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      const section = screen.getByTestId("reader-page-seekbar-section");
      expect(section).toBeInTheDocument();

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar).toBeInTheDocument();
      expect(seekbar).toHaveAttribute("dir", "rtl");
      expect(seekbar).toHaveAttribute("min", "1");
      expect(seekbar).toHaveAttribute("max", "10");
      expect(seekbar).toHaveValue("3");
      expect(seekbar).not.toBeDisabled();

      const label = screen.getByTestId("reader-page-seekbar-label");
      expect(label).toBeInTheDocument();
      expect(label).toHaveTextContent("3 / 10 ページ");
    });

    it("スライダー操作（change イベント）で onPageChange コールバックへ数値化されたページ番号が通知されること", () => {
      const onPageChange = vi.fn();
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          effectivePagingMode="paged"
          currentPage={2}
          totalPages={8}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
          onPageChange={onPageChange}
        />,
      );

      const seekbar = screen.getByTestId("reader-page-seekbar");
      fireEvent.change(seekbar, { target: { value: "6" } });

      expect(onPageChange).toHaveBeenCalledTimes(1);
      expect(onPageChange).toHaveBeenCalledWith(6);
    });

    it("onPageChange が未指定の場合にスライダーを操作しても例外が発生しないこと", () => {
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          effectivePagingMode="paged"
          currentPage={2}
          totalPages={8}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(() => {
        fireEvent.change(seekbar, { target: { value: "4" } });
      }).not.toThrow();
    });

    it("effectivePagingMode === 'scroll' または未指定のときはシークバー領域が描画されないこと", () => {
      const { rerender } = render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          effectivePagingMode="scroll"
          currentPage={2}
          totalPages={8}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      expect(
        screen.queryByTestId("reader-page-seekbar-section"),
      ).not.toBeInTheDocument();

      rerender(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          currentPage={2}
          totalPages={8}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      expect(
        screen.queryByTestId("reader-page-seekbar-section"),
      ).not.toBeInTheDocument();
    });

    it("totalPages <= 1 のときはスライダーが無効化（disabled）されること", () => {
      const { rerender } = render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          effectivePagingMode="paged"
          currentPage={1}
          totalPages={1}
          isLoading={false}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      expect(screen.getByTestId("reader-page-seekbar")).toBeDisabled();

      rerender(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          effectivePagingMode="paged"
          currentPage={1}
          totalPages={0}
          isLoading={false}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      expect(screen.getByTestId("reader-page-seekbar")).toBeDisabled();
    });

    it("isLoading === true のときは totalPages > 1 であってもスライダーが無効化（disabled）されること", () => {
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          effectivePagingMode="paged"
          currentPage={2}
          totalPages={5}
          isLoading={true}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      expect(screen.getByTestId("reader-page-seekbar")).toBeDisabled();
    });

    it("currentPage および totalPages が省略された場合に既定値 1 が適用されること", () => {
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={3}
          effectivePagingMode="paged"
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar).toHaveAttribute("min", "1");
      expect(seekbar).toHaveAttribute("max", "1");
      expect(seekbar).toHaveValue("1");
      expect(seekbar).toBeDisabled();

      const label = screen.getByTestId("reader-page-seekbar-label");
      expect(label).toHaveTextContent("1 / 1 ページ");
    });
  });

  describe("RTL ページシークバーの既読領域塗りつぶしと視認性・操作性改善（AC-RD-37）", () => {
    it("DOM 親子階層（track の子要素に fill がネスト）および各要素の属性・Tailwind クラス契約を満たし、通常有効時に重複半透明が付かないこと (AC-RD-37)", () => {
      const onPageChange = vi.fn();
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={2}
          totalChapters={5}
          isLoading={false}
          effectivePagingMode="paged"
          currentPage={2}
          totalPages={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
          onPageChange={onPageChange}
        />,
      );

      const trackWrapper = screen.getByTestId(
        "reader-page-seekbar-track-wrapper",
      );
      expect(trackWrapper).toHaveClass(
        "relative",
        "flex",
        "items-center",
        "h-6",
        "w-full",
      );
      expect(trackWrapper).not.toHaveClass("opacity-40");

      const track = screen.getByTestId("reader-page-seekbar-track");
      expect(track.parentElement).toBe(trackWrapper);
      expect(track).toHaveAttribute("aria-hidden", "true");
      expect(track).toHaveClass(
        "pointer-events-none",
        "absolute",
        "inset-x-0",
        "top-1/2",
        "-translate-y-1/2",
        "h-1.5",
        "rounded-full",
        "bg-zinc-200",
        "dark:bg-zinc-700",
        "overflow-hidden",
      );

      const fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill.parentElement).toBe(track);
      expect(fill).toHaveClass(
        "absolute",
        "right-0",
        "top-0",
        "bottom-0",
        "rounded-full",
        "bg-emerald-600",
        "dark:bg-emerald-500",
      );
      expect(fill).toHaveAttribute("data-progress", "25");
      expect(fill.style.width).toBe("25%");

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar.parentElement).toBe(trackWrapper);
      expect(seekbar).toHaveAttribute("dir", "rtl");
      expect(seekbar).toHaveAttribute("aria-label", "ページ位置シークバー");
      expect(seekbar).toHaveAttribute("aria-valuetext", "2 / 5 ページ");
      expect(seekbar).toHaveClass(
        "reader-seekbar-input",
        "relative",
        "z-10",
        "w-full",
        "h-6",
        "m-0",
        "bg-transparent",
        "appearance-none",
        "cursor-pointer",
        "disabled:cursor-not-allowed",
        "focus:outline-none",
      );
      expect(seekbar).not.toHaveClass("disabled:opacity-40");
      expect(seekbar).not.toBeDisabled();

      fireEvent.change(seekbar, { target: { value: "4" } });
      expect(onPageChange).toHaveBeenCalledTimes(1);
      expect(onPageChange).toHaveBeenCalledWith(4);
    });

    it("既読領域塗りつぶし率が 1/5 (0%), 2/5 (25%), 5/5 (100%) で正確に算出されること (AC-RD-37)", () => {
      const { rerender } = render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={5}
          effectivePagingMode="paged"
          currentPage={1}
          totalPages={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      let fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "0");
      expect(fill.style.width).toBe("0%");
      expect(screen.getByTestId("reader-page-seekbar")).toHaveAttribute(
        "aria-valuetext",
        "1 / 5 ページ",
      );

      rerender(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={5}
          effectivePagingMode="paged"
          currentPage={2}
          totalPages={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "25");
      expect(fill.style.width).toBe("25%");
      expect(screen.getByTestId("reader-page-seekbar")).toHaveAttribute(
        "aria-valuetext",
        "2 / 5 ページ",
      );

      rerender(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={5}
          effectivePagingMode="paged"
          currentPage={5}
          totalPages={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "100");
      expect(fill.style.width).toBe("100%");
      expect(screen.getByTestId("reader-page-seekbar")).toHaveAttribute(
        "aria-valuetext",
        "5 / 5 ページ",
      );
    });

    it("単一ページ（totalPages=1 および 0）時は塗りつぶし 0%・disabled・track-wrapper に opacity-40 が適用されること (AC-RD-37)", () => {
      const { rerender } = render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={5}
          isLoading={false}
          effectivePagingMode="paged"
          currentPage={1}
          totalPages={1}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      expect(screen.getByTestId("reader-page-seekbar-fill")).toHaveAttribute(
        "data-progress",
        "0",
      );
      expect(screen.getByTestId("reader-page-seekbar-fill").style.width).toBe(
        "0%",
      );
      expect(screen.getByTestId("reader-page-seekbar")).toBeDisabled();
      expect(screen.getByTestId("reader-page-seekbar")).not.toHaveClass(
        "disabled:opacity-40",
      );
      expect(
        screen.getByTestId("reader-page-seekbar-track-wrapper"),
      ).toHaveClass("opacity-40");

      rerender(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={5}
          isLoading={false}
          effectivePagingMode="paged"
          currentPage={1}
          totalPages={0}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      expect(screen.getByTestId("reader-page-seekbar-fill")).toHaveAttribute(
        "data-progress",
        "0",
      );
      expect(screen.getByTestId("reader-page-seekbar-fill").style.width).toBe(
        "0%",
      );
      expect(screen.getByTestId("reader-page-seekbar")).toBeDisabled();
      expect(
        screen.getByTestId("reader-page-seekbar-track-wrapper"),
      ).toHaveClass("opacity-40");
    });

    it("通信中（isLoading=true かつ 2/5 ページ）時は現在ページの塗り幅 25% を保持したまま disabled と全体半透明（opacity-40）が適用されること (AC-RD-37)", () => {
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={5}
          isLoading={true}
          effectivePagingMode="paged"
          currentPage={2}
          totalPages={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      const fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "25");
      expect(fill.style.width).toBe("25%");

      const seekbar = screen.getByTestId("reader-page-seekbar");
      expect(seekbar).toBeDisabled();
      expect(seekbar).not.toHaveClass("disabled:opacity-40");

      expect(
        screen.getByTestId("reader-page-seekbar-track-wrapper"),
      ).toHaveClass("opacity-40");
    });

    it("範囲外ページ（currentPage=0 および currentPage=10 / totalPages=5）が 0% と 100% にクランプされること (AC-RD-37)", () => {
      const { rerender } = render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={5}
          effectivePagingMode="paged"
          currentPage={0}
          totalPages={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      let fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "0");
      expect(fill.style.width).toBe("0%");
      expect(screen.getByTestId("reader-page-seekbar")).not.toBeDisabled();

      rerender(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={1}
          totalChapters={5}
          effectivePagingMode="paged"
          currentPage={10}
          totalPages={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      fill = screen.getByTestId("reader-page-seekbar-fill");
      expect(fill).toHaveAttribute("data-progress", "100");
      expect(fill.style.width).toBe("100%");
      expect(screen.getByTestId("reader-page-seekbar")).not.toBeDisabled();
    });
  });

  describe("ユーザーインタラクションおよびコールバックの検証", () => {
    it("ReaderChapterNav の onPrevChapter 呼び出し時に onPrevChapter コールバックが呼ばれること", () => {
      const navSpy = vi
        .spyOn(ReaderChapterNavModule, "ReaderChapterNav")
        .mockImplementation(() => null);
      try {
        const onPrev = vi.fn();
        render(
          <ReaderBottomOverlay
            isOpen={true}
            chapterIndex={2}
            totalChapters={5}
            onPrevChapter={onPrev}
            onNextChapter={vi.fn()}
          />,
        );

        const navProps = navSpy.mock.calls.at(-1)?.[0];
        expect(navProps?.chapterIndex).toBe(2);
        expect(navProps?.totalChapters).toBe(5);
        act(() => {
          navProps?.onPrevChapter();
        });
        expect(onPrev).toHaveBeenCalledTimes(1);
      } finally {
        navSpy.mockRestore();
      }
    });

    it("ReaderChapterNav の onNextChapter 呼び出し時に onNextChapter コールバックが呼ばれること", () => {
      const navSpy = vi
        .spyOn(ReaderChapterNavModule, "ReaderChapterNav")
        .mockImplementation(() => null);
      try {
        const onNext = vi.fn();
        render(
          <ReaderBottomOverlay
            isOpen={true}
            chapterIndex={2}
            totalChapters={5}
            onPrevChapter={vi.fn()}
            onNextChapter={onNext}
          />,
        );

        const navProps = navSpy.mock.calls.at(-1)?.[0];
        act(() => {
          navProps?.onNextChapter();
        });
        expect(onNext).toHaveBeenCalledTimes(1);
      } finally {
        navSpy.mockRestore();
      }
    });

    it("「本棚」タブボタン押下で onSelectTab('bookshelf') が呼び出されること", async () => {
      const user = userEvent.setup();
      const onSelectTab = vi.fn();
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={2}
          totalChapters={5}
          activeTab="settings"
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
          onSelectTab={onSelectTab}
        />,
      );

      await user.click(screen.getByTestId("reader-bottom-tab-bookshelf"));
      expect(onSelectTab).toHaveBeenCalledWith("bookshelf");
    });

    it("「検索」タブボタン押下で onSelectTab('search') が呼び出されること", async () => {
      const user = userEvent.setup();
      const onSelectTab = vi.fn();
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={2}
          totalChapters={5}
          activeTab="bookshelf"
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
          onSelectTab={onSelectTab}
        />,
      );

      await user.click(screen.getByTestId("reader-bottom-tab-search"));
      expect(onSelectTab).toHaveBeenCalledWith("search");
    });

    it("「ランキング」タブボタン押下で onSelectTab('ranking') が呼び出されること", async () => {
      const user = userEvent.setup();
      const onSelectTab = vi.fn();
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={2}
          totalChapters={5}
          activeTab="bookshelf"
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
          onSelectTab={onSelectTab}
        />,
      );

      await user.click(screen.getByTestId("reader-bottom-tab-ranking"));
      expect(onSelectTab).toHaveBeenCalledWith("ranking");
    });

    it("「設定」タブボタン押下で onSelectTab('settings') が呼び出されること", async () => {
      const user = userEvent.setup();
      const onSelectTab = vi.fn();
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={2}
          totalChapters={5}
          activeTab="bookshelf"
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
          onSelectTab={onSelectTab}
        />,
      );

      await user.click(screen.getByTestId("reader-bottom-tab-settings"));
      expect(onSelectTab).toHaveBeenCalledWith("settings");
    });

    it("onSelectTab が未指定の場合にタブボタンを押下しても例外が発生しないこと", async () => {
      const user = userEvent.setup();
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={2}
          totalChapters={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      await expect(
        user.click(screen.getByTestId("reader-bottom-tab-bookshelf")),
      ).resolves.not.toThrow();
      await expect(
        user.click(screen.getByTestId("reader-bottom-tab-settings")),
      ).resolves.not.toThrow();
    });

    it("閉じるボタン（✕）は描画されず、本文タップ非表示に一本化されていること", () => {
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={2}
          totalChapters={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      expect(
        screen.queryByTestId("reader-bottom-overlay-close"),
      ).not.toBeInTheDocument();
    });

    it("下部タブの各ボタンがスマホ幅での改行を防止するスタイル（whitespace-nowrap, flex-col sm:flex-row）を持つこと", () => {
      render(
        <ReaderBottomOverlay
          isOpen={true}
          chapterIndex={2}
          totalChapters={5}
          onPrevChapter={vi.fn()}
          onNextChapter={vi.fn()}
        />,
      );

      const tabIds = [
        "reader-bottom-tab-bookshelf",
        "reader-bottom-tab-search",
        "reader-bottom-tab-ranking",
        "reader-bottom-tab-settings",
      ];

      for (const tabId of tabIds) {
        const tab = screen.getByTestId(tabId);
        expect(tab).toHaveClass("whitespace-nowrap");
        expect(tab).toHaveClass("flex-col");
        expect(tab).toHaveClass("sm:flex-row");
      }
    });
  });
});
