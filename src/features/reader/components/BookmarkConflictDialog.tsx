import React, { useEffect, useRef } from "react";

export interface BookmarkConflictDialogProps {
  /** ダイアログの表示状態 */
  isOpen: boolean;
  /** 現在この端末で表示しているエピソード連番 */
  currentChapterIndex: number;
  /** 他端末で更新されたクラウド同期しおりのエピソード連番 */
  remoteChapterIndex: number;
  /** 現在位置の進捗率（0.0〜1.0、省略時はレガシー文言互換） */
  currentScrollProgress?: number;
  /** 他端末位置の進捗率（0.0〜1.0、省略時はレガシー文言互換） */
  remoteScrollProgress?: number;
  /** 実効表示モード（同一話かつ "paged" 時はページ番号も併記） */
  effectivePagingMode?: "paged" | "scroll";
  /** 同一話かつ "paged" 時の現在ページ番号 */
  currentPage?: number;
  /** 同一話かつ "paged" 時の他端末ページ番号 */
  remotePage?: number;
  /** 解決アクション（移動／維持）の実行中フラグ */
  isResolving?: boolean;
  /** 移動ボタン押下時のコールバック */
  onMoveToRemote?: () => void;
  /** 維持ボタン押下時のコールバック */
  onKeepCurrent?: () => void;
}

function clampProgressPercent(progress: number): number {
  const clamped = Math.max(
    0,
    Math.min(1, Number.isFinite(progress) ? progress : 0),
  );
  return Math.round(clamped * 100);
}

function formatConflictPositionLabel(
  chapterIndex: number,
  progress: number,
  includePage: boolean,
  page?: number,
): string {
  const percent = clampProgressPercent(progress);
  if (includePage && page !== undefined) {
    return `第${chapterIndex}話 ${page}ページ目（${percent}%）`;
  }
  return `第${chapterIndex}話（${percent}%）`;
}

/**
 * クラウド同期によるしおり競合確認モーダルダイアログ
 *
 * 他端末でより進んだ／異なるエピソードへしおりが更新されたことを復帰時 Pull で検知した際、
 * ユーザーの明示的な2択選択まで背景操作・Escape・OS 戻る操作による誤離脱を抑止する。
 */
export const BookmarkConflictDialog: React.FC<BookmarkConflictDialogProps> = ({
  isOpen,
  currentChapterIndex,
  remoteChapterIndex,
  currentScrollProgress,
  remoteScrollProgress,
  effectivePagingMode,
  currentPage,
  remotePage,
  isResolving = false,
  onMoveToRemote,
  onKeepCurrent,
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;

    const dialog = dialogRef.current!;
    const firstEnabled = dialog.querySelector<HTMLButtonElement>(
      "button:not(:disabled)",
    );
    (firstEnabled ?? dialog).focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      if (e.key !== "Tab") {
        return;
      }

      const focusables = dialog.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)",
      );
      if (focusables.length === 0) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (e.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isOpen]);

  if (!isOpen) {
    return null;
  }

  const hasProgressInfo =
    currentScrollProgress !== undefined || remoteScrollProgress !== undefined;
  const includePage =
    currentChapterIndex === remoteChapterIndex &&
    effectivePagingMode === "paged" &&
    currentPage !== undefined &&
    remotePage !== undefined;

  const currentLabel = hasProgressInfo
    ? formatConflictPositionLabel(
        currentChapterIndex,
        currentScrollProgress ?? 0,
        includePage,
        currentPage,
      )
    : `第${currentChapterIndex}話`;
  const remoteLabel = hasProgressInfo
    ? formatConflictPositionLabel(
        remoteChapterIndex,
        remoteScrollProgress ?? 0,
        includePage,
        remotePage,
      )
    : `第${remoteChapterIndex}話`;
  const message = hasProgressInfo
    ? `別の端末で${remoteLabel}まで読み進められています（現在は${currentLabel}を表示中）。どちらの位置から読みますか？`
    : `別の端末で${remoteLabel}まで読み進められています（現在は${currentLabel}を表示中）。どちらの話から読みますか？`;

  return (
    <div
      data-testid="bookmark-conflict-backdrop"
      className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 z-50"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="bookmark-conflict-title"
        aria-describedby="bookmark-conflict-message"
        data-testid="bookmark-conflict-dialog"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-6 shadow-xl w-full max-w-md mx-auto focus:outline-hidden"
      >
        <h2
          id="bookmark-conflict-title"
          className="text-lg font-bold text-slate-900 dark:text-slate-100 mb-2"
        >
          他の端末で読書位置が更新されました
        </h2>
        <p
          id="bookmark-conflict-message"
          data-testid="bookmark-conflict-message"
          className="text-sm text-slate-600 dark:text-slate-300 mb-6 leading-relaxed"
        >
          {message}
        </p>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-3">
          <button
            type="button"
            data-testid="bookmark-conflict-keep-button"
            onClick={onKeepCurrent}
            disabled={isResolving}
            className="px-4 py-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
          >
            {currentLabel}のまま読む
          </button>
          <button
            type="button"
            data-testid="bookmark-conflict-move-button"
            onClick={onMoveToRemote}
            disabled={isResolving}
            className="px-4 py-2.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg transition-colors shadow-xs focus:outline-hidden focus:ring-2 focus:ring-emerald-500 disabled:opacity-50 disabled:bg-emerald-400 cursor-pointer disabled:cursor-not-allowed"
          >
            {remoteLabel}へ移動する
          </button>
        </div>
      </div>
    </div>
  );
};
