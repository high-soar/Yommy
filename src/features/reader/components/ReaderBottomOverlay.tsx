import React from "react";
import type { BottomTab } from "../../../shared/ui/BottomTabBar";
import { ReaderChapterNav } from "./ReaderChapterNav";

export interface ReaderBottomOverlayProps {
  /** オーバーレイの開閉表示状態（true: スライドイン表示、false: 画面外へ退避） */
  isOpen: boolean;
  /** 現在表示中のエピソード連番（1始まり） */
  chapterIndex: number;
  /** 作品の全エピソード数 */
  totalChapters: number;
  /** エピソード通信中フラグ（省略時: false） */
  isLoading?: boolean;
  /** リーダー画面のアクティブタブ（省略時: "bookshelf"） */
  activeTab?: BottomTab;
  /** 「前の話へ」ボタン押下時のコールバック */
  onPrevChapter: () => void;
  /** 「次の話へ」ボタン押下時のコールバック */
  onNextChapter: () => void;
  /** 下部タブ選択時のコールバック */
  onSelectTab?: (tab: BottomTab) => void;
  /** 実効ページ送りモード（'paged' または 'scroll'、省略時: 'scroll'） */
  effectivePagingMode?: "paged" | "scroll";
  /** ページめくり表示時の現在ページ番号（1始まり、省略時: 1） */
  currentPage?: number;
  /** ページめくり表示時の総ページ数（省略時: 1） */
  totalPages?: number;
  /** ページシークバー操作時のコールバック */
  onPageChange?: (targetPage: number) => void;
}

interface ReaderTabItem {
  id: BottomTab;
  label: string;
  icon: string;
  testId: string;
}

const READER_TABS: ReaderTabItem[] = [
  {
    id: "bookshelf",
    label: "本棚",
    icon: "📚",
    testId: "reader-bottom-tab-bookshelf",
  },
  {
    id: "search",
    label: "検索",
    icon: "🔍",
    testId: "reader-bottom-tab-search",
  },
  {
    id: "ranking",
    label: "ランキング",
    icon: "🏆",
    testId: "reader-bottom-tab-ranking",
  },
  {
    id: "settings",
    label: "設定",
    icon: "⚙️",
    testId: "reader-bottom-tab-settings",
  },
];

/**
 * ページシークバー（RTL）、前後話ナビゲーション、および4タブバー（本棚/検索/ランキング/設定）を統合したスライドインオーバーレイ（Presentational）
 *
 * 画面最下部タッチや中央タップでスライドイン表示され、読書没入感を保ちつつ素早いページシーク・エピソード遷移・ナビゲーションを提供する。
 */
export const ReaderBottomOverlay: React.FC<ReaderBottomOverlayProps> = ({
  isOpen,
  chapterIndex,
  totalChapters,
  isLoading = false,
  activeTab = "bookshelf",
  onPrevChapter,
  onNextChapter,
  onSelectTab,
  effectivePagingMode = "scroll",
  currentPage = 1,
  totalPages = 1,
  onPageChange,
}) => {
  const isSeekbarDisabled = totalPages <= 1 || isLoading;
  const seekbarProgressPercent =
    totalPages > 1
      ? Math.min(100, Math.max(0, ((currentPage - 1) / (totalPages - 1)) * 100))
      : 0;

  return (
    <div
      data-testid="reader-bottom-overlay"
      data-active-tab={activeTab}
      aria-hidden={!isOpen}
      inert={!isOpen ? true : undefined}
      className={`fixed bottom-0 left-0 right-0 z-40 bg-white/95 dark:bg-zinc-900/95 shadow-lg border-t border-zinc-200 dark:border-zinc-800 transition-transform duration-200 ease-in-out ${
        isOpen ? "translate-y-0" : "translate-y-full pointer-events-none"
      }`}
    >
      {/* 最上段: ページシークバー領域（paged モード時のみ描画） */}
      {effectivePagingMode === "paged" && (
        <div
          data-testid="reader-page-seekbar-section"
          className="px-3 pt-2.5 pb-0 max-w-4xl mx-auto w-full flex flex-col gap-1"
        >
          <div className="flex justify-end items-center text-xs">
            <span
              data-testid="reader-page-seekbar-label"
              className="font-medium text-zinc-600 dark:text-zinc-300 select-none"
            >
              {currentPage} / {totalPages} ページ
            </span>
          </div>
          <div
            data-testid="reader-page-seekbar-track-wrapper"
            className={`relative flex items-center h-6 w-full${
              isSeekbarDisabled ? " opacity-40" : ""
            }`}
          >
            <div
              data-testid="reader-page-seekbar-track"
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-700 overflow-hidden"
            >
              <div
                data-testid="reader-page-seekbar-fill"
                data-progress={String(seekbarProgressPercent)}
                className="absolute right-0 top-0 bottom-0 rounded-full bg-emerald-600 dark:bg-emerald-500"
                style={{ width: `${seekbarProgressPercent}%` }}
              />
            </div>
            <input
              type="range"
              data-testid="reader-page-seekbar"
              dir="rtl"
              min={1}
              max={totalPages}
              value={currentPage}
              disabled={isSeekbarDisabled}
              onChange={(e) => onPageChange?.(Number(e.target.value))}
              aria-label="ページ位置シークバー"
              aria-valuetext={`${currentPage} / ${totalPages} ページ`}
              className="reader-seekbar-input relative z-10 w-full h-6 m-0 bg-transparent appearance-none cursor-pointer disabled:cursor-not-allowed focus:outline-none"
            />
          </div>
        </div>
      )}

      {/* 中段: 前後話ナビゲーション */}
      <div className="p-3 pb-2 max-w-4xl mx-auto w-full">
        <ReaderChapterNav
          chapterIndex={chapterIndex}
          totalChapters={totalChapters}
          isLoading={isLoading}
          onPrevChapter={onPrevChapter}
          onNextChapter={onNextChapter}
        />
      </div>

      {/* 下段: 下部タブバー */}
      <div
        data-testid="reader-bottom-tabs"
        role="tablist"
        aria-label="リーダーナビゲーションタブ"
        className="grid grid-cols-4 border-t border-zinc-200 dark:border-zinc-800 max-w-4xl mx-auto w-full"
      >
        {READER_TABS.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              data-testid={tab.testId}
              aria-selected={isActive}
              onClick={() => onSelectTab?.(tab.id)}
              className={`flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-2 py-1.5 sm:py-3 px-1 sm:px-4 text-xs sm:text-sm font-medium transition-colors cursor-pointer select-none whitespace-nowrap ${
                isActive
                  ? "text-emerald-700 dark:text-emerald-400 font-bold bg-emerald-50/50 dark:bg-emerald-950/20"
                  : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
              }`}
            >
              <span aria-hidden="true">{tab.icon}</span>
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
