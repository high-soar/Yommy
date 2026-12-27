import { useState, useEffect, useCallback, useRef } from "react";
import { useServices } from "../../../app/ServiceProvider";
import { fetchFullNovelIndex } from "../../../parsers/fetchFullNovelIndex";
import type {
  NovelRecord,
  ChapterRecord,
  WritingMode,
  ReaderTheme,
  ReaderPagingMode,
  ReaderFontFamily,
} from "../../../storage/types";
import {
  SHORT_TIMEOUT_MS,
  STANDARD_TIMEOUT_MS,
  PREFETCH_INTERVAL_MS,
  PREFETCH_COUNT,
} from "../../../shared/constants/cache";
import {
  DEFAULT_FONT_FAMILY,
  DEFAULT_PAGE_MARGIN_PX,
} from "../../../shared/constants/typography";
import {
  isChapterFresh,
  delay,
  toErrorMessage,
} from "../../../shared/utils/cache";
import {
  isBookmarkAtEnd,
  SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD,
  SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON,
  SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF,
} from "../../../shared/constants/bookmark";
import type {
  ActiveReaderConflictAction,
  ReaderConflictCandidate,
} from "../../cloud-sync/services/syncEngine";

export { isChapterFresh, delay, toErrorMessage };

/**
 * ページ送りモードと組み方向から実効動作モード（"paged" | "scroll"）を算出する純粋関数
 */
export function resolveEffectivePagingMode(
  pagingMode: ReaderPagingMode,
  writingMode: WritingMode,
): "paged" | "scroll" {
  if (writingMode === "horizontal-tb") {
    return "scroll";
  }
  return pagingMode === "scroll" ? "scroll" : "paged";
}

/**
 * 現在ページ番号と総ページ数から進捗率（0.0〜1.0）を算出する純粋関数
 */
export function calculateProgressFromPage(
  currentPage: number,
  totalPages: number,
): number {
  if (totalPages <= 1) return 0;
  const clampedPage = Math.max(
    1,
    Math.min(totalPages, Math.round(currentPage)),
  );
  return (clampedPage - 1) / (totalPages - 1);
}

/**
 * 保存された進捗率（0.0〜1.0）と総ページ数から復元ページ番号（1始まり）を算出する純粋関数
 */
export function calculatePageFromProgress(
  progress: number,
  totalPages: number,
): number {
  if (totalPages <= 1) return 1;
  const clampedProgress = Math.max(
    0,
    Math.min(1, Number.isFinite(progress) ? progress : 0),
  );
  return Math.min(
    totalPages,
    Math.max(1, Math.round(clampedProgress * (totalPages - 1)) + 1),
  );
}

/**
 * デフォルトの検証用カクヨム作品URL
 */
export const DEFAULT_KAKUYOMU_URL =
  "https://kakuyomu.jp/works/16817330658027210412";

export interface UseReaderOptions {
  novelId?: string;
  chapterIndex?: number;
  initialWorkUrl?: string;
}

function clampProgress(progress: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
}

function parseTimestampMs(iso: string | null): number {
  if (!iso) return -Infinity;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : -Infinity;
}

export interface GoToChapterOptions {
  /** 遷移先エピソードの表示開始位置（"start": 先頭 0.0、"end": 末尾 1.0・最終ページ） */
  startAt?: "start" | "end";
  /** 指定時は startAt より優先して初期進捗率（0.0〜1.0）を復元する（競合移動復元用） */
  initialProgress?: number;
  /** 遷移失敗時に現在表示中エピソードの本文・ページ番号・進捗を保持するか（しおり競合解決 "move" 用） */
  preserveChapterOnError?: boolean;
  /** 指定時は updateBookmark による now 上書きを行わず、指定の lastReadAt を復元維持する */
  preserveLastReadAt?: string | null;
}

/**
 * クラウド同期によるしおり競合検知状態
 */
export interface BookmarkConflictState {
  currentChapterIndex: number;
  remoteChapterIndex: number;
  currentScrollProgress?: number;
  remoteScrollProgress?: number;
  effectivePagingMode?: "paged" | "scroll";
  currentPage?: number;
  remotePage?: number;
  remoteLastReadAt?: string | null;
  remoteTotalChapters?: number;
}

interface InternalBookmarkConflictState extends BookmarkConflictState {
  remoteLastReadAt: string | null;
}

export interface UseReaderResult {
  novel: NovelRecord | null;
  chapter: ChapterRecord | null;
  chapterIndex: number;
  totalChapters: number;
  writingMode: WritingMode;
  theme: ReaderTheme;
  fontSizePx: number;
  lineHeight: number;
  /** 現在のフォント種別（既定値: 'biz-ud-mincho'、v0.5 Issue #169） */
  fontFamily: ReaderFontFamily;
  /** 現在の画面余白 px（既定値: 20、v0.5 Issue #169） */
  pageMarginPx: number;
  initialScrollProgress: number;
  /** 同一話 in-place 復元や非競合同期で initialScrollProgress 同値時にも DOM スクロール位置を再復元させる単調増加キー (R1-12) */
  scrollRestoreKey: number;
  scrollProgress: number;
  pagingMode: ReaderPagingMode;
  effectivePagingMode: "paged" | "scroll";
  /** ハードウェア音量キーページ送り有効フラグ（既定値: false、v0.6 Issue #203） */
  enableVolumeKeyPaging: boolean;
  currentPage: number;
  totalPages: number;
  isLoading: boolean;
  error: string | null;
  hasPrevChapter: boolean;
  hasNextChapter: boolean;
  toggleWritingMode: () => Promise<void>;
  changeTheme: (theme: ReaderTheme) => Promise<void>;
  changeFontSize: (fontSizePx: number) => Promise<void>;
  changeLineHeight: (lineHeight: number) => Promise<void>;
  changePagingMode: (pagingMode: ReaderPagingMode) => Promise<void>;
  goToPage: (targetPage: number) => void;
  nextPage: () => void;
  prevPage: () => void;
  setTotalPages: (total: number) => void;
  markSingleScreenContentMeasured: (isSingleScreen: boolean) => void;
  updateScrollProgress: (progress: number) => Promise<void>;
  flushBookmark: () => Promise<void>;
  goToChapter: (
    targetChapterIndex: number,
    options?: GoToChapterOptions,
  ) => Promise<boolean>;
  fetchNovelFromUrl: () => Promise<void>;
  /** クラウド同期によるしおり競合状態（競合なし時は null） */
  bookmarkConflict: BookmarkConflictState | null;
  /** しおり競合を解決する（"move": 他端末話へ移動、"keep": 現在話を維持して同期） */
  resolveBookmarkConflict: (action: "move" | "keep") => Promise<boolean>;
}

/**
 * 小説リーダー画面（SCR-03）の状態管理カスタムフック。
 *
 * 【提供機能】
 * 1. エピソード読み込みと未キャッシュ話オンデマンド取得（TR-03, TR-04, TR-05）
 * 2. 既読フラグ（is_read = 1）の自動更新（表示完了時および次話遷移時）
 * 3. しおり（bookmark_chapter_index）とスクロール進捗率（bookmark_scroll_progress）の復元・自動保存
 * 4. 組版設定（組み方向・4テーマ・文字サイズ・行間・フォント種別・画面余白）の読み込み・変更・永続化
 * 5. 前後エピソード遷移（goToChapter）と境界制御
 * 6. 手動作品取得・更新パイプライン（fetchNovelFromUrl）
 * 7. 読書中5話自動先読みパイプライン（AC-RD-12: 1.5秒レートリミット・直列取得・AbortController制御）
 * 8. キャッシュ鮮度管理とフォールバック（AC-RD-13: TTL 7日・3秒短タイムアウト再取得・既存本文フォールバック）
 * 9. ページ送りモード（auto / paged / scroll）と実効モード（effectivePagingMode）の算出・永続化（AC-RD-15）
 * 10. ページネーション状態管理（currentPage, totalPages, goToPage, nextPage, prevPage）としおり進捗率の相互変換・復元（AC-RD-20）
 */
export function useReader(options: UseReaderOptions = {}): UseReaderResult {
  const {
    httpClient,
    parserRegistry,
    novelRepository,
    chapterRepository,
    settingsRepository,
    syncEngine,
    cacheScheduler,
    isReady,
  } = useServices();

  const {
    novelId,
    chapterIndex,
    initialWorkUrl = DEFAULT_KAKUYOMU_URL,
  } = options;

  const [novel, setNovel] = useState<NovelRecord | null>(null);
  const [chapter, setChapter] = useState<ChapterRecord | null>(null);
  const [currentChapterIndex, setCurrentChapterIndex] = useState<number>(
    chapterIndex ?? 1,
  );
  const [writingMode, setWritingMode] = useState<WritingMode>("vertical-rl");
  const [theme, setTheme] = useState<ReaderTheme>("light");
  const [fontSizePx, setFontSizePx] = useState<number>(18);
  const [lineHeight, setLineHeight] = useState<number>(1.8);
  const [fontFamily, setFontFamily] =
    useState<ReaderFontFamily>(DEFAULT_FONT_FAMILY);
  const [pageMarginPx, setPageMarginPx] = useState<number>(
    DEFAULT_PAGE_MARGIN_PX,
  );
  const [pagingMode, setPagingMode] = useState<ReaderPagingMode>("auto");
  const [enableVolumeKeyPaging, setEnableVolumeKeyPaging] =
    useState<boolean>(false);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [totalPages, setTotalPagesState] = useState<number>(1);
  const [initialScrollProgress, setInitialScrollProgress] = useState<number>(0);
  const [scrollRestoreKey, setScrollRestoreKey] = useState<number>(0);
  const [scrollProgress, setScrollProgress] = useState<number>(0);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [bookmarkConflict, setBookmarkConflict] =
    useState<BookmarkConflictState | null>(null);

  const novelRef = useRef<NovelRecord | null>(novel);
  const chapterRef = useRef<ChapterRecord | null>(chapter);
  const currentChapterIndexRef = useRef<number>(currentChapterIndex);
  const scrollProgressRef = useRef<number>(scrollProgress);
  const currentPageRef = useRef<number>(currentPage);
  const totalPagesRef = useRef<number>(totalPages);
  const initialScrollProgressRef = useRef<number>(initialScrollProgress);
  const hasUserChangedPageRef = useRef<boolean>(false);
  const hasPendingBookmarkRef = useRef<boolean>(false);
  const isAutoSingleScreenSavePendingRef = useRef<boolean>(false);
  const isLoadingRef = useRef<boolean>(isLoading);
  const writingModeRef = useRef<WritingMode>(writingMode);
  const pagingModeRef = useRef<ReaderPagingMode>(pagingMode);
  const effectivePagingModeRef = useRef<"paged" | "scroll">(
    resolveEffectivePagingMode(pagingMode, writingMode),
  );
  const bookmarkConflictRef = useRef<InternalBookmarkConflictState | null>(
    null,
  );
  const prefetchAbortControllerRef = useRef<AbortController | null>(null);
  const chapterFetchAbortControllerRef = useRef<AbortController | null>(null);
  const activePrefetchPromiseRef = useRef<Promise<void> | null>(null);
  const lastGoToChapterIndexRef = useRef<number | null>(null);
  const bookmarkDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const isNavigatingChapterRef = useRef<boolean>(false);
  const isResolvingConflictRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const novelIdRef = useRef<string | undefined>(novelId);
  const prevNovelIdRef = useRef<string | undefined>(novelId);
  const sessionBaselineLastReadAtRef = useRef<string | null>(null);
  const selfGeneratedReadAtSetRef = useRef<Set<string>>(new Set());
  const pendingSameChapterConflictRef = useRef<ReaderConflictCandidate | null>(
    null,
  );
  const isInitialLoadReadyRef = useRef<boolean>(false);
  const pendingPreInitConflictCandidateRef = useRef<{
    candidate: ReaderConflictCandidate;
    remoteMs: number;
  } | null>(null);
  const hasMeasuredTotalPagesRef = useRef<boolean>(false);
  const activeFlushBookmarkPromiseRef = useRef<Promise<void> | null>(null);

  novelIdRef.current = novelId;
  writingModeRef.current = writingMode;
  pagingModeRef.current = pagingMode;
  effectivePagingModeRef.current = resolveEffectivePagingMode(
    pagingMode,
    writingMode,
  );

  useEffect(() => {
    novelRef.current = novel;
  }, [novel]);

  useEffect(() => {
    chapterRef.current = chapter;
  }, [chapter]);

  useEffect(() => {
    isLoadingRef.current = isLoading;
  }, [isLoading]);

  useEffect(() => {
    currentChapterIndexRef.current = currentChapterIndex;
  }, [currentChapterIndex]);

  useEffect(() => {
    scrollProgressRef.current = scrollProgress;
  }, [scrollProgress]);

  useEffect(() => {
    currentPageRef.current = currentPage;
  }, [currentPage]);

  useEffect(() => {
    totalPagesRef.current = totalPages;
  }, [totalPages]);

  useEffect(() => {
    initialScrollProgressRef.current = initialScrollProgress;
  }, [initialScrollProgress]);

  useEffect(() => {
    return () => {
      if (bookmarkDebounceTimerRef.current) {
        clearTimeout(bookmarkDebounceTimerRef.current);
        bookmarkDebounceTimerRef.current = null;
      }
    };
  }, []);

  const clearBookmarkDebounceTimer = useCallback(() => {
    if (bookmarkDebounceTimerRef.current) {
      clearTimeout(bookmarkDebounceTimerRef.current);
      bookmarkDebounceTimerRef.current = null;
    }
  }, []);

  /**
   * エピソード切替時または初期読み込み時にページネーション状態を初期化する内部関数
   */
  const resetPaginationState = useCallback(
    (initialProgress: number = 0, currentProgress: number = 0): void => {
      clearBookmarkDebounceTimer();
      setInitialScrollProgress(initialProgress);
      initialScrollProgressRef.current = initialProgress;
      setScrollProgress(currentProgress);
      scrollProgressRef.current = currentProgress;
      setCurrentPage(1);
      currentPageRef.current = 1;
      setTotalPagesState(1);
      totalPagesRef.current = 1;
      hasUserChangedPageRef.current = false;
      hasPendingBookmarkRef.current = false;
      isAutoSingleScreenSavePendingRef.current = false;
      hasMeasuredTotalPagesRef.current = false;
    },
    [clearBookmarkDebounceTimer],
  );

  const recordSelfGeneratedReadAt = useCallback(
    (reloaded: NovelRecord | null): void => {
      if (reloaded?.lastReadAt) {
        selfGeneratedReadAtSetRef.current.add(reloaded.lastReadAt);
      }
    },
    [],
  );

  const isNewerRemoteReadAt = useCallback(
    (remoteLastReadAt: string | null): boolean => {
      if (!remoteLastReadAt) {
        return false;
      }
      if (selfGeneratedReadAtSetRef.current.has(remoteLastReadAt)) {
        return false;
      }
      const remoteMs = Date.parse(remoteLastReadAt);
      if (!Number.isFinite(remoteMs)) {
        return false;
      }
      const baseline = sessionBaselineLastReadAtRef.current;
      if (baseline === null) {
        return true;
      }
      const baselineMs = Date.parse(baseline);
      if (!Number.isFinite(baselineMs)) {
        return true;
      }
      return remoteMs > baselineMs;
    },
    [],
  );

  const openBookmarkConflict = useCallback(
    (
      candidate: ReaderConflictCandidate,
      currentProgress: number,
      remoteProgress: number,
      mode: "paged" | "scroll",
      curPage?: number,
      remPage?: number,
    ): void => {
      clearBookmarkDebounceTimer();
      hasPendingBookmarkRef.current = false;
      isAutoSingleScreenSavePendingRef.current = false;
      pendingSameChapterConflictRef.current = null;
      const nextConflict: InternalBookmarkConflictState = {
        currentChapterIndex: currentChapterIndexRef.current,
        remoteChapterIndex: candidate.remoteChapterIndex,
        currentScrollProgress: currentProgress,
        remoteScrollProgress: remoteProgress,
        effectivePagingMode: mode,
        ...(curPage !== undefined && remPage !== undefined
          ? { currentPage: curPage, remotePage: remPage }
          : {}),
        remoteLastReadAt: candidate.remoteLastReadAt,
        remoteTotalChapters: candidate.remoteTotalChapters,
      };
      bookmarkConflictRef.current = nextConflict;
      setBookmarkConflict(nextConflict);
    },
    [clearBookmarkDebounceTimer],
  );

  const evaluateRemoteBookmark = useCallback(
    (candidate: ReaderConflictCandidate): ActiveReaderConflictAction => {
      // 初期ロード確定前（settings / getNovelById 完了前、または novelId 切替直後の未再ロード窓）は
      // リモートが確実に古い・同値・不正日時・自己生成日時の場合は即 "apply" を返して pendingConflictBookmarks 汚染を防ぎ、
      // 新しい（または localLastReadAt 未確定の）候補のみバッファして "conflict" 保護する (R1-03, PR #435 R1)
      if (
        !isInitialLoadReadyRef.current ||
        novelRef.current?.id !== candidate.novelId
      ) {
        const remoteLastReadAt = candidate.remoteLastReadAt;
        if (
          !remoteLastReadAt ||
          selfGeneratedReadAtSetRef.current.has(remoteLastReadAt)
        ) {
          return "apply";
        }
        const remoteMs = Date.parse(remoteLastReadAt);
        if (!Number.isFinite(remoteMs)) {
          return "apply";
        }
        const localMs = parseTimestampMs(candidate.localLastReadAt);
        if (Number.isFinite(localMs) && remoteMs <= localMs) {
          return "apply";
        }
        const existing = pendingPreInitConflictCandidateRef.current;
        if (
          !existing ||
          existing.candidate.novelId !== candidate.novelId ||
          remoteMs > existing.remoteMs
        ) {
          pendingPreInitConflictCandidateRef.current = {
            candidate,
            remoteMs,
          };
        }
        return "conflict";
      }

      if (!isNewerRemoteReadAt(candidate.remoteLastReadAt)) {
        return "apply";
      }

      const currentProgress = clampProgress(scrollProgressRef.current);
      const remoteProgress = clampProgress(candidate.remoteScrollProgress);
      const mode = effectivePagingModeRef.current;

      if (candidate.remoteChapterIndex !== currentChapterIndexRef.current) {
        openBookmarkConflict(candidate, currentProgress, remoteProgress, mode);
        return "conflict";
      }

      const progressDiff = Math.abs(remoteProgress - currentProgress);
      if (
        progressDiff + SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON <
        SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD
      ) {
        return "apply";
      }

      if (mode === "scroll") {
        openBookmarkConflict(
          candidate,
          currentProgress,
          remoteProgress,
          "scroll",
        );
        return "conflict";
      }

      if (!hasMeasuredTotalPagesRef.current) {
        clearBookmarkDebounceTimer();
        hasPendingBookmarkRef.current = false;
        isAutoSingleScreenSavePendingRef.current = false;
        pendingSameChapterConflictRef.current = candidate;
        return "conflict";
      }

      const total = totalPagesRef.current;
      const curPage = Math.max(1, Math.min(total, currentPageRef.current));
      const remPage = calculatePageFromProgress(remoteProgress, total);
      if (Math.abs(remPage - curPage) >= SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF) {
        openBookmarkConflict(
          candidate,
          currentProgress,
          remoteProgress,
          "paged",
          curPage,
          remPage,
        );
        return "conflict";
      }

      return "apply";
    },
    [clearBookmarkDebounceTimer, isNewerRemoteReadAt, openBookmarkConflict],
  );

  // 非競合同一話リモートしおりの DB 永続化→clearPendingConflictBookmark→メモリ同期共通ヘルパー (R1-03, R1-06)
  const persistSilentSameChapterBookmark = useCallback(
    async (
      pending: ReaderConflictCandidate,
      targetChapterIdx: number,
      remoteProgress: number,
    ): Promise<NovelRecord | null> => {
      const targetNovelId = pending.novelId;
      try {
        await novelRepository.updateBookmark(
          targetNovelId,
          targetChapterIdx,
          remoteProgress,
        );
        await novelRepository.updateSyncMetadata?.(targetNovelId, {
          lastReadAt: pending.remoteLastReadAt,
        });
        syncEngine?.clearPendingConflictBookmark?.(targetNovelId);
        const reloaded = await novelRepository.getNovelById(targetNovelId);
        if (
          !isMountedRef.current ||
          novelRef.current?.id !== targetNovelId ||
          currentChapterIndexRef.current !== targetChapterIdx
        ) {
          return null;
        }
        if (reloaded) {
          setNovel(reloaded);
          novelRef.current = reloaded;
          sessionBaselineLastReadAtRef.current = reloaded.lastReadAt ?? null;
          return reloaded;
        }
        sessionBaselineLastReadAtRef.current = pending.remoteLastReadAt;
        return null;
      } catch {
        // サイレント反映失敗時は既存表示を維持（pendingConflictBookmarks は解除しない）
        return null;
      }
    },
    [novelRepository, syncEngine],
  );

  const applySilentSameChapterRemoteBookmark = useCallback(
    (
      pending: ReaderConflictCandidate,
      targetChapterIdx: number,
      remoteProgress: number,
      validTotalPages?: number,
    ): Promise<NovelRecord | null> | null => {
      const targetNovelId = pending.novelId;
      if (hasUserChangedPageRef.current || hasPendingBookmarkRef.current) {
        syncEngine?.clearPendingConflictBookmark?.(targetNovelId);
        return null;
      }
      setInitialScrollProgress(remoteProgress);
      initialScrollProgressRef.current = remoteProgress;
      setScrollRestoreKey((prev) => prev + 1);
      setScrollProgress(remoteProgress);
      scrollProgressRef.current = remoteProgress;
      if (validTotalPages !== undefined) {
        const nextPage = calculatePageFromProgress(
          remoteProgress,
          validTotalPages,
        );
        setCurrentPage(nextPage);
        currentPageRef.current = nextPage;
      }
      return persistSilentSameChapterBookmark(
        pending,
        targetChapterIdx,
        remoteProgress,
      );
    },
    [persistSilentSameChapterBookmark, syncEngine],
  );

  // 実効 scroll モード確定・切替時に保留中同一話競合候補を即時再評価するヘルパー (R1-06)
  const reevaluatePendingSameChapterConflictForScroll =
    useCallback((): Promise<NovelRecord | null> | null => {
      const pending = pendingSameChapterConflictRef.current;
      if (!pending || effectivePagingModeRef.current !== "scroll") {
        return null;
      }
      pendingSameChapterConflictRef.current = null;
      const targetNovelId = pending.novelId;
      const targetChapterIdx = currentChapterIndexRef.current;
      if (
        novelRef.current?.id !== targetNovelId ||
        pending.remoteChapterIndex !== targetChapterIdx
      ) {
        syncEngine?.clearPendingConflictBookmark?.(targetNovelId);
        return null;
      }
      const currentProgress = clampProgress(scrollProgressRef.current);
      const remoteProgress = clampProgress(pending.remoteScrollProgress);
      const progressDiff = Math.abs(remoteProgress - currentProgress);
      if (
        progressDiff + SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON >=
        SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD
      ) {
        openBookmarkConflict(
          pending,
          currentProgress,
          remoteProgress,
          "scroll",
        );
        return null;
      }
      return applySilentSameChapterRemoteBookmark(
        pending,
        targetChapterIdx,
        remoteProgress,
      );
    }, [
      applySilentSameChapterRemoteBookmark,
      openBookmarkConflict,
      syncEngine,
    ]);

  // しおり永続化・メモリ状態同期・クラウド同期通知の共通ヘルパー
  const persistBookmark = useCallback(
    async (
      targetNovel: NovelRecord | null,
      chapterIdx: number,
      progress: number,
      options?: { notifySync?: boolean; onPersisted?: () => void },
    ): Promise<boolean> => {
      if (!targetNovel) {
        return false;
      }
      const notifySync = options?.notifySync ?? true;
      try {
        await novelRepository.updateBookmark(
          targetNovel.id,
          chapterIdx,
          progress,
        );
        hasPendingBookmarkRef.current = false;
        isAutoSingleScreenSavePendingRef.current = false;
        options?.onPersisted?.();
        if (notifySync && syncEngine) {
          syncEngine.notifyChanged().catch(() => {});
        }
        if (!isMountedRef.current) {
          return false;
        }
        const reloadedNovel = await novelRepository.getNovelById(
          targetNovel.id,
        );
        if (!isMountedRef.current) {
          return false;
        }
        recordSelfGeneratedReadAt(reloadedNovel);
        const updatedNovel: NovelRecord = reloadedNovel ?? {
          ...targetNovel,
          bookmarkChapterIndex: chapterIdx,
          bookmarkScrollProgress: progress,
          lastReadAt: new Date().toISOString(),
        };
        setNovel(updatedNovel);
        novelRef.current = updatedNovel;
        return true;
      } catch (err: unknown) {
        if (isMountedRef.current) {
          setError(toErrorMessage(err));
        }
        return false;
      }
    },
    [novelRepository, recordSelfGeneratedReadAt, syncEngine],
  );

  // しおり最新値即時保存（未変更時は書き込まず保護: Issue #342、ref 安定化: R1-12、同時呼び出し単一フライト化: R1-15）
  const flushBookmark = useCallback(async (): Promise<void> => {
    clearBookmarkDebounceTimer();
    if (
      bookmarkConflictRef.current !== null ||
      pendingSameChapterConflictRef.current !== null
    ) {
      return;
    }
    if (activeFlushBookmarkPromiseRef.current) {
      return activeFlushBookmarkPromiseRef.current;
    }
    if (!hasPendingBookmarkRef.current) {
      return;
    }
    const flushPromise = (async () => {
      await persistBookmark(
        novelRef.current,
        currentChapterIndexRef.current,
        scrollProgressRef.current,
      );
    })().finally(() => {
      activeFlushBookmarkPromiseRef.current = null;
    });
    activeFlushBookmarkPromiseRef.current = flushPromise;
    return flushPromise;
  }, [clearBookmarkDebounceTimer, persistBookmark]);

  // novelId 切替時に競合・基準時刻・初期ロード確定・計測フラグを完全リセット (Issue #418, R1-03)
  useEffect(() => {
    if (prevNovelIdRef.current !== novelId) {
      prevNovelIdRef.current = novelId;
      isInitialLoadReadyRef.current = false;
      if (
        pendingPreInitConflictCandidateRef.current?.candidate.novelId !==
        novelId
      ) {
        pendingPreInitConflictCandidateRef.current = null;
      }
      sessionBaselineLastReadAtRef.current = null;
      selfGeneratedReadAtSetRef.current.clear();
      pendingSameChapterConflictRef.current = null;
      hasMeasuredTotalPagesRef.current = false;
      bookmarkConflictRef.current = null;
      setBookmarkConflict(null);
    }
  }, [novelId]);

  // SyncEngine へアクティブリーダー競合評価・Push 前しおりフラッシュハンドラを登録 (Issue #418, R1-15)
  useEffect(() => {
    if (!syncEngine?.registerActiveReaderHandler) {
      return;
    }
    return syncEngine.registerActiveReaderHandler({
      getActiveNovelId: () =>
        novelIdRef.current ?? novelRef.current?.id ?? null,
      evaluateRemoteBookmark,
      flushPendingBookmark: flushBookmark,
    });
  }, [evaluateRemoteBookmark, flushBookmark, syncEngine]);

  /**
   * 進行中の自動先読み処理を即座に中断する内部関数
   */
  const stopPrefetch = useCallback(() => {
    if (prefetchAbortControllerRef.current) {
      prefetchAbortControllerRef.current.abort();
      prefetchAbortControllerRef.current = null;
    }
  }, []);

  /**
   * 進行中のオンデマンド本文取得（high優先度・直接取得）を即座に中断する内部関数
   */
  const stopChapterFetch = useCallback(() => {
    if (chapterFetchAbortControllerRef.current) {
      chapterFetchAbortControllerRef.current.abort();
      chapterFetchAbortControllerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      stopPrefetch();
      stopChapterFetch();
    };
  }, [stopChapterFetch, stopPrefetch]);

  /**
   * 指定エピソードの本文をオンデマンドで取得・パースして DB に保存する共通関数
   */
  const fetchAndSaveChapterBody = useCallback(
    async (
      targetNovelId: string,
      targetChapterIndex: number,
      episodeUrl: string,
      timeoutMs: number = STANDARD_TIMEOUT_MS,
      signal?: AbortSignal,
    ): Promise<ChapterRecord | null> => {
      const parser = parserRegistry.requireParser(episodeUrl);
      const chapterRes = await httpClient.getHtml({
        url: episodeUrl,
        timeoutMs,
        signal,
      });
      if (signal?.aborted) {
        return null;
      }
      if (chapterRes.status >= 400) {
        throw new Error(
          `エピソードの取得に失敗しました (HTTP ${chapterRes.status})`,
        );
      }
      const parsedChapter = parser.parseChapterContent(
        chapterRes.html,
        episodeUrl,
      );
      await chapterRepository.saveChapterBody(
        targetNovelId,
        targetChapterIndex,
        parsedChapter,
        new Date().toISOString(),
      );
      return chapterRepository.getChapter(targetNovelId, targetChapterIndex);
    },
    [chapterRepository, httpClient, parserRegistry],
  );

  /**
   * キャッシュ鮮度ルールに基づいて本文を解決する内部関数 (AC-RD-13)
   *
   * - 7日以内の新鮮なキャッシュ: 通信なしでそのまま返す
   * - 7日経過したキャッシュ: 3秒短タイムアウトで再取得を試行。失敗時は既存キャッシュ本文へフォールバック
   * - 未キャッシュ話: 10秒標準タイムアウトで取得試行
   */
  const resolveChapterBody = useCallback(
    async (
      targetNovelId: string,
      targetChapterIndex: number,
      initialChapter: ChapterRecord,
      signal: AbortSignal,
    ): Promise<ChapterRecord | null> => {
      let resolved: ChapterRecord | null = initialChapter;
      if (cacheScheduler) {
        const isFresh = resolved.bodyHtml !== null && isChapterFresh(resolved);
        if (!isFresh) {
          const isStaleExisting = resolved.bodyHtml !== null;
          try {
            await cacheScheduler.enqueuePrefetch({
              novelId: targetNovelId,
              chapterIndexes: [targetChapterIndex],
              priority: "high",
              signal,
            });
            if (signal.aborted) {
              return null;
            }
            const refreshed = await chapterRepository.getChapter(
              targetNovelId,
              targetChapterIndex,
            );
            if (refreshed) {
              resolved = refreshed;
            }
          } catch (err: unknown) {
            if (!signal.aborted && isStaleExisting) {
              console.warn(
                `[useReader] Stale chapter refresh failed for index ${targetChapterIndex}, falling back to existing cache`,
                err,
              );
            } else {
              throw err;
            }
          }
        }
        return resolved;
      }

      if (resolved.bodyHtml !== null) {
        if (!isChapterFresh(resolved)) {
          try {
            const refreshed = await fetchAndSaveChapterBody(
              targetNovelId,
              targetChapterIndex,
              resolved.url,
              SHORT_TIMEOUT_MS,
              signal,
            );
            if (refreshed) {
              resolved = refreshed;
            }
          } catch (err: unknown) {
            if (signal.aborted) {
              throw err;
            }
            console.warn(
              `[useReader] Stale chapter refresh failed for index ${targetChapterIndex}, falling back to existing cache`,
              err,
            );
          }
        }
      } else {
        resolved = await fetchAndSaveChapterBody(
          targetNovelId,
          targetChapterIndex,
          resolved.url,
          STANDARD_TIMEOUT_MS,
          signal,
        );
      }
      return resolved;
    },
    [cacheScheduler, chapterRepository, fetchAndSaveChapterBody],
  );

  /**
   * 読書中エピソードから最大5話の自動先読みを開始する関数 (AC-RD-12)
   *
   * - 1話ごとに 1.5秒レートリミットを設けて直列実行
   * - 7日以内キャッシュが存在する話数は通信スキップ
   * - 先読みエラー時は読書画面にエラーを出さず warning ログに留める
   * - 話数移動（goToChapter）またはアンマウント時は即時 Abort
   */
  const startPrefetch = useCallback(
    (
      targetNovelId: string,
      currentChapterIdx: number,
      totalChapterCount: number,
    ) => {
      const previousPromise = activePrefetchPromiseRef.current;
      stopPrefetch();

      if (totalChapterCount <= currentChapterIdx) {
        return;
      }

      const abortController = new AbortController();
      prefetchAbortControllerRef.current = abortController;
      const signal = abortController.signal;

      if (cacheScheduler) {
        const maxTargetIdx = Math.min(
          currentChapterIdx + PREFETCH_COUNT,
          totalChapterCount,
        );
        const chapterIndexes: number[] = [];
        for (let idx = currentChapterIdx + 1; idx <= maxTargetIdx; idx++) {
          chapterIndexes.push(idx);
        }

        const currentPromise = cacheScheduler
          .enqueuePrefetch({
            novelId: targetNovelId,
            chapterIndexes,
            priority: "medium",
            signal,
          })
          .catch((err: unknown) => {
            if (signal.aborted) return;
            console.warn(
              "[useReader] Prefetch loop terminated unexpectedly",
              err,
            );
          })
          .finally(() => {
            if (activePrefetchPromiseRef.current === currentPromise) {
              activePrefetchPromiseRef.current = null;
            }
          });

        activePrefetchPromiseRef.current = currentPromise;
        return;
      }

      const runPrefetch = async () => {
        try {
          // 先行先読みタスクの完了を待機（直列化保証: R1-29）
          if (previousPromise) {
            await previousPromise;
          }
          if (signal.aborted) return;

          // 第 N 話表示完了後、初期インターバル 1.5秒待機
          await delay(PREFETCH_INTERVAL_MS, signal);

          const maxChapterIndex = Math.min(
            currentChapterIdx + PREFETCH_COUNT,
            totalChapterCount,
          );

          for (
            let targetIdx = currentChapterIdx + 1;
            targetIdx <= maxChapterIndex;
            targetIdx++
          ) {
            const targetChapter = await chapterRepository.getChapter(
              targetNovelId,
              targetIdx,
            );
            if (!targetChapter) continue;

            // 7日以内キャッシュが存在すれば通信スキップ
            if (isChapterFresh(targetChapter)) {
              continue;
            }

            const timeoutMs =
              targetChapter.bodyHtml !== null
                ? SHORT_TIMEOUT_MS
                : STANDARD_TIMEOUT_MS;

            try {
              await fetchAndSaveChapterBody(
                targetNovelId,
                targetIdx,
                targetChapter.url,
                timeoutMs,
                signal,
              );
            } catch (err: unknown) {
              if (signal.aborted) return;
              console.warn(
                `[useReader] Prefetch failed for chapter ${targetIdx}`,
                err,
              );
            }

            // 1話の取得完了ごとに 1.5秒ウェイト
            await delay(PREFETCH_INTERVAL_MS, signal);
          }
        } catch (err: unknown) {
          if (signal.aborted) return;
          console.warn(
            "[useReader] Prefetch loop terminated unexpectedly",
            err,
          );
        } finally {
          if (activePrefetchPromiseRef.current === currentPromise) {
            activePrefetchPromiseRef.current = null;
          }
        }
      };

      const currentPromise = runPrefetch();
      activePrefetchPromiseRef.current = currentPromise;
    },
    [cacheScheduler, chapterRepository, fetchAndSaveChapterBody, stopPrefetch],
  );

  // 初期ロードおよび options 変更時のデータ同期
  useEffect(() => {
    if (!isReady) return;

    const skippedChapterIndex = lastGoToChapterIndexRef.current;
    lastGoToChapterIndexRef.current = null;
    if (skippedChapterIndex === (chapterIndex ?? 1)) {
      return;
    }

    let isMounted = true;
    isInitialLoadReadyRef.current = false;
    stopPrefetch();
    stopChapterFetch();
    const fetchAbortController = new AbortController();
    chapterFetchAbortControllerRef.current = fetchAbortController;
    setIsLoading(true);
    isLoadingRef.current = true;
    setError(null);

    let targetNovel: NovelRecord | null = null;
    let targetChapter: ChapterRecord | null = null;

    async function loadInitialData() {
      try {
        // 設定読み出し
        try {
          const settings = await settingsRepository.getReaderSettings();
          if (settings) {
            setWritingMode(settings.writingMode);
            writingModeRef.current = settings.writingMode;
            setTheme(settings.theme);
            setFontSizePx(settings.fontSizePx);
            setLineHeight(settings.lineHeight);
            if (settings.fontFamily) {
              setFontFamily(settings.fontFamily);
            }
            if (typeof settings.pageMarginPx === "number") {
              setPageMarginPx(settings.pageMarginPx);
            }
            if (settings.pagingMode) {
              setPagingMode(settings.pagingMode);
              pagingModeRef.current = settings.pagingMode;
            }
            effectivePagingModeRef.current = resolveEffectivePagingMode(
              pagingModeRef.current,
              settings.writingMode,
            );
            if (typeof settings.enableVolumeKeyPaging === "boolean") {
              setEnableVolumeKeyPaging(settings.enableVolumeKeyPaging);
            }
          }
        } catch {
          // 初期行取得に失敗した場合はデフォルト値維持
        }

        const targetIndex = chapterIndex ?? 1;

        if (novelId) {
          targetNovel = await novelRepository.getNovelById(novelId);
        } else {
          const novels = await novelRepository.listNovels();
          if (novels.length > 0) {
            targetNovel = await novelRepository.getNovelById(novels[0].id);
          }
        }
        if (!isMounted) return;

        if (!targetNovel) {
          pendingPreInitConflictCandidateRef.current = null;
          setNovel(null);
          novelRef.current = null;
          setChapter(null);
          chapterRef.current = null;
          setCurrentChapterIndex(targetIndex);
          resetPaginationState(0, 0);
          return;
        }

        // 新着更新フラグの自動解除 (AC-RD-11)
        if (targetNovel.hasNewUpdate) {
          await novelRepository.clearNewUpdate(targetNovel.id);
          targetNovel = {
            ...targetNovel,
            hasNewUpdate: false,
          };
        }

        // resolveChapterBody 実行前に基準時刻・話数・進捗・作品参照を初期化 (Issue #418, R1-03)
        const initialProgressForConflict =
          targetNovel.bookmarkChapterIndex === targetIndex
            ? clampProgress(targetNovel.bookmarkScrollProgress)
            : 0;
        novelRef.current = targetNovel;
        currentChapterIndexRef.current = targetIndex;
        scrollProgressRef.current = initialProgressForConflict;
        sessionBaselineLastReadAtRef.current = targetNovel.lastReadAt ?? null;
        hasMeasuredTotalPagesRef.current = false;
        isInitialLoadReadyRef.current = true;

        // 初期ロード確定前にバッファされたリモート候補を再評価 (R1-03)
        const bufferedEntry = pendingPreInitConflictCandidateRef.current;
        pendingPreInitConflictCandidateRef.current = null;
        if (bufferedEntry) {
          const bufferedCandidate = bufferedEntry.candidate;
          if (bufferedCandidate.novelId !== targetNovel.id) {
            syncEngine?.clearPendingConflictBookmark?.(
              bufferedCandidate.novelId,
            );
          } else {
            const isNewerBuffered = isNewerRemoteReadAt(
              bufferedCandidate.remoteLastReadAt,
            );
            const bufferedAction = evaluateRemoteBookmark(bufferedCandidate);
            if (bufferedAction === "apply") {
              if (isNewerBuffered) {
                const remoteProgress = clampProgress(
                  bufferedCandidate.remoteScrollProgress,
                );
                const updatedAfterBuffered =
                  await persistSilentSameChapterBookmark(
                    bufferedCandidate,
                    targetIndex,
                    remoteProgress,
                  );
                if (!isMounted) return;
                if (updatedAfterBuffered) {
                  targetNovel = updatedAfterBuffered;
                  scrollProgressRef.current = remoteProgress;
                }
              } else {
                syncEngine?.clearPendingConflictBookmark?.(targetNovel.id);
              }
            }
          }
        }

        // 設定確定時に実効モードが scroll かつ保留同一話候補が残存していれば即時再評価 (R1-06)
        const scrollReevalPromise =
          reevaluatePendingSameChapterConflictForScroll();
        if (scrollReevalPromise) {
          const updatedAfterScrollReeval = await scrollReevalPromise;
          if (!isMounted) return;
          if (updatedAfterScrollReeval) {
            targetNovel = updatedAfterScrollReeval;
          }
        }

        targetChapter = await chapterRepository.getChapter(
          targetNovel.id,
          targetIndex,
        );

        // キャッシュ鮮度・オンデマンド本文取得
        if (targetChapter) {
          const resolved = await resolveChapterBody(
            targetNovel.id,
            targetIndex,
            targetChapter,
            fetchAbortController.signal,
          );
          if (resolved) {
            targetChapter = resolved;
            const reloadedNovel = await novelRepository.getNovelById(
              targetNovel.id,
            );
            if (reloadedNovel) {
              targetNovel = reloadedNovel;
            }
          }
        }

        // R1-29 / R1-13: 初期通信（resolveChapterBody）完了・中断後にアンマウントまたは別取得へ切り替わっていた場合は DB 更新・同期をスキップ
        if (!isMounted || fetchAbortController.signal.aborted) return;

        // 既読自動更新
        if (
          targetChapter &&
          targetChapter.bodyHtml !== null &&
          !targetChapter.isRead
        ) {
          await chapterRepository.markChapterRead(
            targetNovel.id,
            targetIndex,
            true,
          );
          targetChapter = { ...targetChapter, isRead: true };
          if (syncEngine) {
            syncEngine.notifyChanged().catch(() => {});
          }
        }

        // しおり・スクロール進捗率の復元・自動更新
        let nextInitialProgress = 0;
        let nextScrollProgress = 0;
        const hasDetectedConflict =
          bookmarkConflictRef.current !== null ||
          pendingSameChapterConflictRef.current !== null;
        if (targetNovel.bookmarkChapterIndex === targetIndex) {
          nextInitialProgress = targetNovel.bookmarkScrollProgress;
          nextScrollProgress = targetNovel.bookmarkScrollProgress;
        } else if (hasDetectedConflict) {
          clearBookmarkDebounceTimer();
          hasPendingBookmarkRef.current = false;
          isAutoSingleScreenSavePendingRef.current = false;
        } else {
          await novelRepository.updateBookmark(targetNovel.id, targetIndex, 0);
          if (!isMounted) return;
          if (syncEngine) {
            syncEngine.notifyChanged().catch(() => {});
          }
          const reloadedNovel = await novelRepository.getNovelById(
            targetNovel.id,
          );
          if (!isMounted) return;
          recordSelfGeneratedReadAt(reloadedNovel);
          targetNovel = reloadedNovel ?? {
            ...targetNovel,
            bookmarkChapterIndex: targetIndex,
            bookmarkScrollProgress: 0,
          };
        }

        resetPaginationState(nextInitialProgress, nextScrollProgress);
        setNovel(targetNovel);
        novelRef.current = targetNovel;
        setChapter(targetChapter);
        chapterRef.current = targetChapter;
        setCurrentChapterIndex(targetIndex);
        currentChapterIndexRef.current = targetIndex;

        // 本文取得完了時に自動先読みを開始
        if (targetChapter && targetChapter.bodyHtml !== null) {
          startPrefetch(targetNovel.id, targetIndex, targetNovel.totalChapters);
        }
      } catch (err: unknown) {
        if (isMounted && !fetchAbortController.signal.aborted) {
          setError(toErrorMessage(err));
          // エラー時も内蔵ブラウザ連携 (TR-10) のために対象作品・対象話メタデータを設定
          if (targetNovel) {
            setNovel(targetNovel);
            novelRef.current = targetNovel;
          }
          if (targetChapter) {
            setChapter(targetChapter);
            chapterRef.current = targetChapter;
          }
        }
      } finally {
        if (chapterFetchAbortControllerRef.current === fetchAbortController) {
          chapterFetchAbortControllerRef.current = null;
        }
        if (isMounted && !fetchAbortController.signal.aborted) {
          setIsLoading(false);
          isLoadingRef.current = false;
        }
      }
    }

    loadInitialData();

    return () => {
      isMounted = false;
      stopChapterFetch();
    };
  }, [
    isReady,
    novelId,
    chapterIndex,
    novelRepository,
    chapterRepository,
    clearBookmarkDebounceTimer,
    evaluateRemoteBookmark,
    isNewerRemoteReadAt,
    persistSilentSameChapterBookmark,
    reevaluatePendingSameChapterConflictForScroll,
    settingsRepository,
    recordSelfGeneratedReadAt,
    resolveChapterBody,
    resetPaginationState,
    startPrefetch,
    stopChapterFetch,
    stopPrefetch,
    syncEngine,
  ]);

  // 縦書き・横書き組み方向切替
  const toggleWritingMode = useCallback(async (): Promise<void> => {
    const prevEffectiveMode = effectivePagingModeRef.current;
    const nextMode: WritingMode =
      writingMode === "vertical-rl" ? "horizontal-tb" : "vertical-rl";
    setWritingMode(nextMode);
    writingModeRef.current = nextMode;
    const nextEffectiveMode = resolveEffectivePagingMode(
      pagingModeRef.current,
      nextMode,
    );
    effectivePagingModeRef.current = nextEffectiveMode;
    if (prevEffectiveMode !== nextEffectiveMode) {
      hasMeasuredTotalPagesRef.current = false;
      if (nextEffectiveMode === "scroll") {
        void reevaluatePendingSameChapterConflictForScroll();
      }
    }
    try {
      await settingsRepository.updateReaderSettings({ writingMode: nextMode });
    } catch (err: unknown) {
      setError(toErrorMessage(err));
    }
  }, [
    writingMode,
    settingsRepository,
    reevaluatePendingSameChapterConflictForScroll,
  ]);

  // カラーテーマ切替
  const changeTheme = useCallback(
    async (nextTheme: ReaderTheme): Promise<void> => {
      setTheme(nextTheme);
      try {
        await settingsRepository.updateReaderSettings({ theme: nextTheme });
      } catch (err: unknown) {
        setError(toErrorMessage(err));
      }
    },
    [settingsRepository],
  );

  // 文字サイズ変更（12〜32px クランプ）
  const changeFontSize = useCallback(
    async (nextFontSizePx: number): Promise<void> => {
      const clamped = Math.max(12, Math.min(32, nextFontSizePx));
      setFontSizePx(clamped);
      try {
        await settingsRepository.updateReaderSettings({ fontSizePx: clamped });
      } catch (err: unknown) {
        setError(toErrorMessage(err));
      }
    },
    [settingsRepository],
  );

  // 行間変更（1.4〜2.4 クランプ・小数第1位丸め）
  const changeLineHeight = useCallback(
    async (nextLineHeight: number): Promise<void> => {
      const clamped =
        Math.round(Math.max(1.4, Math.min(2.4, nextLineHeight)) * 10) / 10;
      setLineHeight(clamped);
      try {
        await settingsRepository.updateReaderSettings({ lineHeight: clamped });
      } catch (err: unknown) {
        setError(toErrorMessage(err));
      }
    },
    [settingsRepository],
  );

  // ページ送りモード変更
  const changePagingMode = useCallback(
    async (nextPagingMode: ReaderPagingMode): Promise<void> => {
      const prevEffectiveMode = effectivePagingModeRef.current;
      setPagingMode(nextPagingMode);
      pagingModeRef.current = nextPagingMode;
      const nextEffectiveMode = resolveEffectivePagingMode(
        nextPagingMode,
        writingModeRef.current,
      );
      effectivePagingModeRef.current = nextEffectiveMode;
      if (prevEffectiveMode !== nextEffectiveMode) {
        hasMeasuredTotalPagesRef.current = false;
        if (nextEffectiveMode === "scroll") {
          void reevaluatePendingSameChapterConflictForScroll();
        }
      }
      try {
        await settingsRepository.updateReaderSettings({
          pagingMode: nextPagingMode,
        });
      } catch (err: unknown) {
        setError(toErrorMessage(err));
      }
    },
    [settingsRepository, reevaluatePendingSameChapterConflictForScroll],
  );

  // スクロール進捗率更新（0.0〜1.0 クランプ）および DB 自動保存（300ms デバウンス: R1-12）
  const scheduleBookmarkProgressSave = useCallback(
    (progress: number, isAutoSingleScreen: boolean): void => {
      if (
        bookmarkConflictRef.current !== null ||
        pendingSameChapterConflictRef.current !== null
      ) {
        clearBookmarkDebounceTimer();
        isAutoSingleScreenSavePendingRef.current = false;
        return;
      }
      const clamped = Math.max(
        0,
        Math.min(1, Number.isFinite(progress) ? progress : 0),
      );
      isAutoSingleScreenSavePendingRef.current = isAutoSingleScreen;
      hasPendingBookmarkRef.current = true;
      setScrollProgress(clamped);
      scrollProgressRef.current = clamped;

      clearBookmarkDebounceTimer();

      bookmarkDebounceTimerRef.current = setTimeout(() => {
        bookmarkDebounceTimerRef.current = null;
        void persistBookmark(
          novelRef.current,
          currentChapterIndexRef.current,
          clamped,
        );
      }, 300);
    },
    [clearBookmarkDebounceTimer, persistBookmark],
  );

  const updateScrollProgress = useCallback(
    async (progress: number): Promise<void> => {
      scheduleBookmarkProgressSave(progress, false);
    },
    [scheduleBookmarkProgressSave],
  );

  const triggerAutoSingleScreenSave = useCallback((): void => {
    if (
      isLoadingRef.current ||
      !novelRef.current ||
      !chapterRef.current ||
      chapterRef.current.bodyHtml === null ||
      bookmarkConflictRef.current !== null ||
      pendingSameChapterConflictRef.current !== null ||
      isBookmarkAtEnd(scrollProgressRef.current)
    ) {
      return;
    }
    scheduleBookmarkProgressSave(1.0, true);
  }, [scheduleBookmarkProgressSave]);

  const rollbackAutoSingleScreenSave = useCallback((): void => {
    if (
      !isAutoSingleScreenSavePendingRef.current ||
      hasUserChangedPageRef.current
    ) {
      return;
    }
    clearBookmarkDebounceTimer();
    isAutoSingleScreenSavePendingRef.current = false;
    hasPendingBookmarkRef.current = false;
    const restoredProgress = initialScrollProgressRef.current;
    setScrollProgress(restoredProgress);
    scrollProgressRef.current = restoredProgress;
  }, [clearBookmarkDebounceTimer]);

  // 総ページ数設定および初期復元／クランプ／1ページ完了保存／保留中同一話競合再評価 (Issue #375, #418, R1-06)
  const setTotalPages = useCallback(
    (total: number): void => {
      const validTotal = Math.max(
        1,
        Math.floor(Number.isFinite(total) ? total : 1),
      );
      const wasMeasured = hasMeasuredTotalPagesRef.current;
      hasMeasuredTotalPagesRef.current = true;
      setTotalPagesState(validTotal);
      totalPagesRef.current = validTotal;

      if (validTotal > 1) {
        rollbackAutoSingleScreenSave();
      }

      if (
        !hasUserChangedPageRef.current &&
        initialScrollProgressRef.current > 0
      ) {
        const restoredPage = calculatePageFromProgress(
          initialScrollProgressRef.current,
          validTotal,
        );
        setCurrentPage(restoredPage);
        currentPageRef.current = restoredPage;
      } else {
        setCurrentPage((prevPage) => {
          if (prevPage > validTotal) {
            currentPageRef.current = validTotal;
            return validTotal;
          }
          return prevPage;
        });
      }

      if (
        !wasMeasured &&
        pendingSameChapterConflictRef.current !== null &&
        effectivePagingModeRef.current === "paged"
      ) {
        const pending = pendingSameChapterConflictRef.current;
        pendingSameChapterConflictRef.current = null;
        const targetNovelId = pending.novelId;
        const targetChapterIdx = currentChapterIndexRef.current;
        if (
          novelRef.current?.id !== targetNovelId ||
          pending.remoteChapterIndex !== targetChapterIdx
        ) {
          // 別話・別作品へ遷移済み等の不一致候補は SyncEngine 側の保護も解除し、単一画面自動保存判定へフォールスルー (R1-06)
          syncEngine?.clearPendingConflictBookmark?.(targetNovelId);
        } else {
          const currentProgress = clampProgress(scrollProgressRef.current);
          const remoteProgress = clampProgress(pending.remoteScrollProgress);
          const curPage = Math.max(
            1,
            Math.min(validTotal, currentPageRef.current),
          );
          const remPage = calculatePageFromProgress(remoteProgress, validTotal);
          const progressDiff = Math.abs(remoteProgress - currentProgress);

          if (
            progressDiff + SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON >=
              SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD &&
            Math.abs(remPage - curPage) >= SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF
          ) {
            openBookmarkConflict(
              pending,
              currentProgress,
              remoteProgress,
              "paged",
              curPage,
              remPage,
            );
            return;
          }

          const silentApplyPromise = applySilentSameChapterRemoteBookmark(
            pending,
            targetChapterIdx,
            remoteProgress,
            validTotal,
          );
          if (silentApplyPromise) {
            void silentApplyPromise;
            return;
          }
        }
      }

      if (validTotal === 1 && effectivePagingModeRef.current === "paged") {
        triggerAutoSingleScreenSave();
      }
    },
    [
      applySilentSameChapterRemoteBookmark,
      openBookmarkConflict,
      rollbackAutoSingleScreenSave,
      syncEngine,
      triggerAutoSingleScreenSave,
    ],
  );

  // スクロールモードの1画面収まり計測通知による短文完了自動保存／ロールバック (AC-RD-36)
  const markSingleScreenContentMeasured = useCallback(
    (isSingleScreen: boolean): void => {
      if (effectivePagingModeRef.current !== "scroll") {
        return;
      }
      if (isSingleScreen) {
        triggerAutoSingleScreenSave();
      } else {
        rollbackAutoSingleScreenSave();
      }
    },
    [rollbackAutoSingleScreenSave, triggerAutoSingleScreenSave],
  );

  // 指定ページへの遷移およびしおり自動保存
  const goToPage = useCallback(
    (targetPage: number): void => {
      hasUserChangedPageRef.current = true;
      const total = totalPagesRef.current;
      const rawTarget = Number.isFinite(targetPage)
        ? Math.round(targetPage)
        : 1;
      const clampedPage = Math.max(1, Math.min(total, rawTarget));

      setCurrentPage(clampedPage);
      currentPageRef.current = clampedPage;

      const progress = calculateProgressFromPage(clampedPage, total);
      void updateScrollProgress(progress);
    },
    [updateScrollProgress],
  );

  // 次のページへ遷移
  const nextPage = useCallback((): void => {
    goToPage(currentPageRef.current + 1);
  }, [goToPage]);

  // 前のページへ遷移
  const prevPage = useCallback((): void => {
    goToPage(currentPageRef.current - 1);
  }, [goToPage]);

  // 画面ロック・バックグラウンド移行時に未保存進捗を即時 SQLite フラッシュ (Issue #342, #418, R1-15)
  // ※ クラウド Push（syncEngine.flushDebouncedPush）は useBackgroundAutoPull 側へ一本化し、
  //   SyncEngine.flushDebouncedPush() 先頭で flushPendingBookmark() を先行待機することで単一 Push に統合する。
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        if (
          bookmarkConflictRef.current !== null ||
          pendingSameChapterConflictRef.current !== null
        ) {
          clearBookmarkDebounceTimer();
          return;
        }
        if (hasPendingBookmarkRef.current) {
          void flushBookmark();
        }
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [clearBookmarkDebounceTimer, flushBookmark]);

  // クラウド同期 Pull 完了時の非破壊メタデータ反映・非競合しおり同期 (Issue #342, #375, #418)
  useEffect(() => {
    if (!syncEngine?.subscribePullCompleted) {
      return;
    }
    return syncEngine.subscribePullCompleted((result) => {
      if (!result.pulled || !novelRef.current) {
        return;
      }
      const targetNovelId = novelRef.current.id;
      void (async () => {
        try {
          const latestNovel = await novelRepository.getNovelById(targetNovelId);
          const currentInMemoryNovel = novelRef.current;
          if (
            !isMountedRef.current ||
            !latestNovel ||
            !currentInMemoryNovel ||
            currentInMemoryNovel.id !== targetNovelId
          ) {
            return;
          }

          if (
            bookmarkConflictRef.current !== null ||
            pendingSameChapterConflictRef.current !== null ||
            hasPendingBookmarkRef.current
          ) {
            const syncedMetaNovel: NovelRecord = {
              ...currentInMemoryNovel,
              totalChapters: latestNovel.totalChapters,
              latestEpisodePublishedAt: latestNovel.latestEpisodePublishedAt,
              hasNewUpdate: latestNovel.hasNewUpdate,
              isFavorite: latestNovel.isFavorite,
              updatedAt: latestNovel.updatedAt,
            };
            novelRef.current = syncedMetaNovel;
            setNovel(syncedMetaNovel);
            return;
          }

          const prevLastReadAt = currentInMemoryNovel.lastReadAt;
          const nextLastReadAt = latestNovel.lastReadAt ?? null;
          const isSelfGeneratedReadAt =
            nextLastReadAt !== null &&
            selfGeneratedReadAtSetRef.current.has(nextLastReadAt);
          novelRef.current = latestNovel;
          setNovel(latestNovel);
          if (!isSelfGeneratedReadAt) {
            sessionBaselineLastReadAtRef.current = nextLastReadAt;
          }

          if (
            !isSelfGeneratedReadAt &&
            latestNovel.bookmarkChapterIndex ===
              currentChapterIndexRef.current &&
            latestNovel.lastReadAt !== prevLastReadAt &&
            !hasUserChangedPageRef.current
          ) {
            const nextProgress = clampProgress(
              latestNovel.bookmarkScrollProgress,
            );
            setInitialScrollProgress(nextProgress);
            initialScrollProgressRef.current = nextProgress;
            setScrollRestoreKey((prev) => prev + 1);
            setScrollProgress(nextProgress);
            scrollProgressRef.current = nextProgress;
            if (effectivePagingModeRef.current === "paged") {
              const nextPage = calculatePageFromProgress(
                nextProgress,
                totalPagesRef.current,
              );
              setCurrentPage(nextPage);
              currentPageRef.current = nextPage;
            }
          }
        } catch {
          // 同期反映用 DB 読み取り失敗時は既存表示を維持
        }
      })();
    });
  }, [novelRepository, syncEngine]);

  // バックグラウンド更新／目次再取得完了時に作品メタデータのみサイレント同期 (Issue #395, AC-RD-38)
  useEffect(() => {
    if (!isReady || !cacheScheduler) {
      return;
    }
    return cacheScheduler.subscribeNovelUpdated((event) => {
      const currentNovel = novelRef.current;
      if (!currentNovel || event.novelId !== currentNovel.id) {
        return;
      }
      const targetNovelId = currentNovel.id;
      void (async () => {
        try {
          const latestNovel = await novelRepository.getNovelById(targetNovelId);
          const latestInMemory = novelRef.current;
          if (
            !isMountedRef.current ||
            !latestNovel ||
            !latestInMemory ||
            latestInMemory.id !== targetNovelId
          ) {
            return;
          }
          const updatedMetaNovel: NovelRecord = {
            ...latestInMemory,
            title: latestNovel.title,
            author: latestNovel.author,
            synopsis: latestNovel.synopsis,
            totalChapters: latestNovel.totalChapters,
            latestEpisodePublishedAt: latestNovel.latestEpisodePublishedAt,
            lastCheckedAt: latestNovel.lastCheckedAt,
            hasNewUpdate: latestNovel.hasNewUpdate,
          };
          novelRef.current = updatedMetaNovel;
          setNovel(updatedMetaNovel);
        } catch {
          // バックグラウンド更新反映時の DB 読み取り失敗時は既存表示を維持
        }
      })();
    });
  }, [cacheScheduler, isReady, novelRepository]);

  // 前後エピソード遷移
  const goToChapter = useCallback(
    async (
      targetChapterIndex: number,
      options?: GoToChapterOptions,
    ): Promise<boolean> => {
      // 多重遷移防止ガード (AC-RD-06)
      if (isNavigatingChapterRef.current) {
        return false;
      }

      const currentNovel = novelRef.current;
      if (
        !currentNovel ||
        targetChapterIndex < 1 ||
        targetChapterIndex > currentNovel.totalChapters
      ) {
        return false;
      }

      stopPrefetch();
      stopChapterFetch();

      const fetchAbortController = new AbortController();
      chapterFetchAbortControllerRef.current = fetchAbortController;
      const { signal } = fetchAbortController;

      let isSuccess = false;
      isNavigatingChapterRef.current = true;
      setIsLoading(true);
      isLoadingRef.current = true;
      setError(null);

      try {
        // R1-06: 話移動時は旧話の保留中同一話競合候補をクリアし自動保存永久停止・保護残留を防止
        const pendingSameChapter = pendingSameChapterConflictRef.current;
        if (pendingSameChapter) {
          pendingSameChapterConflictRef.current = null;
          syncEngine?.clearPendingConflictBookmark?.(
            pendingSameChapter.novelId,
          );
        }
        // R1-17 / R1-18: 遷移前の未保存タイマーを停止し、競合未発生時のみ旧話の未保存進捗をフラッシュ
        clearBookmarkDebounceTimer();
        if (
          hasPendingBookmarkRef.current &&
          bookmarkConflictRef.current === null
        ) {
          await flushBookmark();
          if (!isMountedRef.current) return false;
        }
        hasPendingBookmarkRef.current = false;
        isAutoSingleScreenSavePendingRef.current = false;

        // 1. 遷移前の表示済み現在話に対して既読更新（初期ロード中断中の未表示話を誤って既読化しない）
        const previousDisplayedChapterIndex =
          chapterRef.current?.chapterIndex ?? currentChapterIndexRef.current;
        await chapterRepository.markChapterRead(
          currentNovel.id,
          previousDisplayedChapterIndex,
          true,
        );
        if (!isMountedRef.current) return false;

        // 2. 対象話エピソード取得
        let targetChapter = await chapterRepository.getChapter(
          currentNovel.id,
          targetChapterIndex,
        );
        if (!isMountedRef.current) return false;

        // 3. キャッシュ鮮度・オンデマンド本文取得
        if (targetChapter) {
          // 未キャッシュ話への遷移時は通信開始前に本文をクリアして中央ローディング表示 (AC-RD-06, AC-RD-28)
          // R1-01: preserveChapterOnError 指定時は失敗後のフォールバック継続のため現話表示を保持
          if (
            targetChapter.bodyHtml === null &&
            !options?.preserveChapterOnError
          ) {
            setChapter(null);
            chapterRef.current = null;
          }
          try {
            const resolved = await resolveChapterBody(
              currentNovel.id,
              targetChapterIndex,
              targetChapter,
              signal,
            );
            if (!isMountedRef.current || signal.aborted) return false;
            if (resolved) {
              targetChapter = resolved;
            }
          } catch (fetchErr) {
            // エラー時も内蔵ブラウザ連携 (TR-10) のために対象話メタデータ・目標話数を保持 (R1-27)
            // R2-01: 旧話のスクロール進捗が残ったまま新話のしおりへ誤保存されないようリセット
            if (
              isMountedRef.current &&
              !signal.aborted &&
              !options?.preserveChapterOnError
            ) {
              setChapter(targetChapter);
              chapterRef.current = targetChapter;
              setCurrentChapterIndex(targetChapterIndex);
              currentChapterIndexRef.current = targetChapterIndex;
              resetPaginationState(0, 0);
            }
            throw fetchErr;
          }
        }

        // 4. 表示完了時の既読更新
        if (
          targetChapter &&
          targetChapter.bodyHtml !== null &&
          !targetChapter.isRead
        ) {
          await chapterRepository.markChapterRead(
            currentNovel.id,
            targetChapterIndex,
            true,
          );
          if (!isMountedRef.current) return false;
          targetChapter = { ...targetChapter, isRead: true };
        }

        // 5. 新エピソードへのしおり更新（initialProgress > startAt === "end" > 0.0）
        const nextProgress =
          options?.initialProgress !== undefined
            ? clampProgress(options.initialProgress)
            : options?.startAt === "end"
              ? 1.0
              : 0.0;
        await novelRepository.updateBookmark(
          currentNovel.id,
          targetChapterIndex,
          nextProgress,
        );
        if (!isMountedRef.current) return false;

        if (options?.preserveLastReadAt !== undefined) {
          await novelRepository.updateSyncMetadata?.(currentNovel.id, {
            lastReadAt: options.preserveLastReadAt,
          });
          if (!isMountedRef.current) return false;
        }

        let reloadedNovel = await novelRepository.getNovelById(currentNovel.id);
        if (!isMountedRef.current) return false;

        if (options?.preserveLastReadAt === undefined) {
          recordSelfGeneratedReadAt(reloadedNovel);
        }

        // 5.5. 新着更新フラグの自動解除 (AC-RD-11, R1-15)
        if (
          targetChapter &&
          targetChapter.bodyHtml !== null &&
          reloadedNovel?.hasNewUpdate
        ) {
          try {
            await novelRepository.clearNewUpdate(currentNovel.id);
            if (!isMountedRef.current) return false;
            reloadedNovel = {
              ...reloadedNovel,
              hasNewUpdate: false,
            };
          } catch {
            if (!isMountedRef.current) return false;
          }
        }

        if (syncEngine && options?.preserveLastReadAt === undefined) {
          syncEngine.notifyChanged().catch(() => {});
        }

        // 6. State 更新
        lastGoToChapterIndexRef.current = targetChapterIndex;
        setCurrentChapterIndex(targetChapterIndex);
        currentChapterIndexRef.current = targetChapterIndex;
        setChapter(targetChapter);
        chapterRef.current = targetChapter;
        setNovel(reloadedNovel);
        novelRef.current = reloadedNovel;
        resetPaginationState(nextProgress, nextProgress);
        isSuccess = true;

        if (targetChapter && targetChapter.bodyHtml !== null && reloadedNovel) {
          startPrefetch(
            reloadedNovel.id,
            targetChapterIndex,
            reloadedNovel.totalChapters,
          );
        }
      } catch (err: unknown) {
        if (isMountedRef.current && !signal.aborted) {
          setError(toErrorMessage(err));
          if (!options?.preserveChapterOnError) {
            // R1-27: 取得失敗時でも目標話数 index を保持して表示・遷移パラメータが食い違わないよう是正
            // R2-01: 話移動失敗時に旧話のスクロール進捗が新話しおりへ保存されないようリセット
            setCurrentChapterIndex(targetChapterIndex);
            currentChapterIndexRef.current = targetChapterIndex;
            resetPaginationState(0, 0);
          }
        }
        isSuccess = false;
      } finally {
        isNavigatingChapterRef.current = false;
        if (chapterFetchAbortControllerRef.current === fetchAbortController) {
          chapterFetchAbortControllerRef.current = null;
        }
        if (isMountedRef.current && !signal.aborted) {
          setIsLoading(false);
          isLoadingRef.current = false;
        }
      }
      return isSuccess;
    },
    [
      chapterRepository,
      clearBookmarkDebounceTimer,
      flushBookmark,
      novelRepository,
      recordSelfGeneratedReadAt,
      resetPaginationState,
      resolveChapterBody,
      startPrefetch,
      stopChapterFetch,
      stopPrefetch,
      syncEngine,
    ],
  );

  // 手動作品取得・更新パイプライン
  const fetchNovelFromUrl = useCallback(async (): Promise<void> => {
    stopPrefetch();

    const targetUrl = novelRef.current?.canonicalUrl ?? initialWorkUrl;
    if (!targetUrl) {
      setError("対象作品のURLが指定されていません");
      return;
    }

    let parser;
    let normalizedWorkUrl: string;
    try {
      parser = parserRegistry.requireParser(targetUrl);
      normalizedWorkUrl = parser.normalizeWorkUrl(targetUrl);
    } catch (err: unknown) {
      setError(toErrorMessage(err));
      return;
    }

    setIsLoading(true);
    isLoadingRef.current = true;
    setError(null);

    try {
      const novelIndex = await fetchFullNovelIndex(
        httpClient,
        parser,
        normalizedWorkUrl,
      );
      if (!isMountedRef.current) return;

      const savedNovel = await novelRepository.upsertNovelWithToc(
        novelIndex,
        new Date().toISOString(),
      );
      if (!isMountedRef.current) return;

      if (novelIndex.chapters.length > 0) {
        const targetIdx = currentChapterIndexRef.current;
        const targetEpisodeToc =
          novelIndex.chapters.find((ch) => ch.chapterIndex === targetIdx) ??
          novelIndex.chapters[0];
        const targetChapterIdx = targetEpisodeToc.chapterIndex;

        const savedChapter = await fetchAndSaveChapterBody(
          savedNovel.id,
          targetChapterIdx,
          targetEpisodeToc.url,
        );
        if (!isMountedRef.current) return;

        if (savedChapter) {
          await chapterRepository.markChapterRead(
            savedNovel.id,
            targetChapterIdx,
            true,
          );
          if (!isMountedRef.current) return;
        }
        await novelRepository.updateBookmark(
          savedNovel.id,
          targetChapterIdx,
          0,
        );
        if (!isMountedRef.current) return;
        if (syncEngine) {
          syncEngine.notifyChanged().catch(() => {});
        }

        const reloadedNovel = await novelRepository.getNovelById(savedNovel.id);
        if (!isMountedRef.current) return;
        recordSelfGeneratedReadAt(reloadedNovel);

        const nextChapter = savedChapter
          ? { ...savedChapter, isRead: true }
          : null;
        setNovel(reloadedNovel);
        novelRef.current = reloadedNovel;
        setChapter(nextChapter);
        chapterRef.current = nextChapter;
        setCurrentChapterIndex(targetChapterIdx);
        currentChapterIndexRef.current = targetChapterIdx;
        resetPaginationState(0, 0);

        if (savedChapter && reloadedNovel) {
          startPrefetch(
            savedNovel.id,
            targetChapterIdx,
            reloadedNovel.totalChapters,
          );
        }
      } else {
        setNovel(savedNovel);
        novelRef.current = savedNovel;
        setChapter(null);
        chapterRef.current = null;
        resetPaginationState(0, 0);
      }
    } catch (err: unknown) {
      if (isMountedRef.current) {
        setError(toErrorMessage(err));
      }
    } finally {
      if (isMountedRef.current) {
        setIsLoading(false);
        isLoadingRef.current = false;
      }
    }
  }, [
    initialWorkUrl,
    parserRegistry,
    httpClient,
    novelRepository,
    chapterRepository,
    fetchAndSaveChapterBody,
    recordSelfGeneratedReadAt,
    resetPaginationState,
    startPrefetch,
    stopPrefetch,
    syncEngine,
  ]);

  const totalChapters = novel ? novel.totalChapters : 0;
  const hasPrevChapter = novel !== null && currentChapterIndex > 1;
  const hasNextChapter = novel !== null && currentChapterIndex < totalChapters;
  const effectivePagingMode = resolveEffectivePagingMode(
    pagingMode,
    writingMode,
  );

  // しおり競合解決（"move": 同一話 in-place 復元 / 異話は必要時目次補完＋進捗復元、"keep": 現在位置を明示保存、R1-01, #418）
  const resolveBookmarkConflict = useCallback(
    async (action: "move" | "keep"): Promise<boolean> => {
      if (isResolvingConflictRef.current) {
        return false;
      }
      const conflict = bookmarkConflictRef.current;
      const currentNovel = novelRef.current;
      if (!conflict || !currentNovel) {
        return false;
      }

      isResolvingConflictRef.current = true;
      try {
        clearBookmarkDebounceTimer();
        hasPendingBookmarkRef.current = false;
        isAutoSingleScreenSavePendingRef.current = false;

        if (action === "keep") {
          let dbSaved = false;
          const ok = await persistBookmark(
            currentNovel,
            currentChapterIndexRef.current,
            scrollProgressRef.current,
            {
              notifySync: false,
              onPersisted: () => {
                dbSaved = true;
              },
            },
          );
          // R1-13: DB 保存成功時（getNovelById 待機中アンマウント含む）は必ず clearPendingConflictBookmark -> notifyChanged の順で実行
          if (dbSaved) {
            syncEngine?.clearPendingConflictBookmark?.(currentNovel.id);
            if (syncEngine) {
              void syncEngine.notifyChanged().catch(() => {});
            }
          }
          if (ok) {
            sessionBaselineLastReadAtRef.current =
              novelRef.current?.lastReadAt ?? null;
            setError(null);
            bookmarkConflictRef.current = null;
            setBookmarkConflict(null);
          }
          return ok;
        }

        const clampedRemoteProgress = clampProgress(
          Number(conflict.remoteScrollProgress),
        );

        // 同一話数: HTTP 再取得や章再ロードなしの in-place 復元
        if (conflict.remoteChapterIndex === currentChapterIndexRef.current) {
          try {
            await novelRepository.updateBookmark(
              currentNovel.id,
              currentChapterIndexRef.current,
              clampedRemoteProgress,
            );
            if (conflict.remoteLastReadAt !== undefined) {
              await novelRepository.updateSyncMetadata?.(currentNovel.id, {
                lastReadAt: conflict.remoteLastReadAt,
              });
            }
            const reloaded = await novelRepository.getNovelById(
              currentNovel.id,
            );
            if (!isMountedRef.current) {
              return false;
            }
            setInitialScrollProgress(clampedRemoteProgress);
            initialScrollProgressRef.current = clampedRemoteProgress;
            setScrollRestoreKey((prev) => prev + 1);
            setScrollProgress(clampedRemoteProgress);
            scrollProgressRef.current = clampedRemoteProgress;
            if (effectivePagingModeRef.current === "paged") {
              const nextPage = calculatePageFromProgress(
                clampedRemoteProgress,
                totalPagesRef.current,
              );
              setCurrentPage(nextPage);
              currentPageRef.current = nextPage;
            }
            hasUserChangedPageRef.current = false;
            if (reloaded) {
              setNovel(reloaded);
              novelRef.current = reloaded;
            }
            sessionBaselineLastReadAtRef.current = reloaded
              ? (reloaded.lastReadAt ?? null)
              : conflict.remoteLastReadAt;
            setError(null);
            bookmarkConflictRef.current = null;
            setBookmarkConflict(null);
            syncEngine?.clearPendingConflictBookmark?.(currentNovel.id);
            return true;
          } catch (err: unknown) {
            if (isMountedRef.current) {
              setError(toErrorMessage(err));
            }
            return false;
          }
        }

        // 異なる話数: 目次不足時は先に最新目次を補完（cacheScheduler 注入時は refreshNovelIndex 優先: R1-17）
        if (conflict.remoteChapterIndex > currentNovel.totalChapters) {
          try {
            if (cacheScheduler) {
              const refreshedIndex = await cacheScheduler.refreshNovelIndex(
                currentNovel.id,
              );
              if (
                !isMountedRef.current ||
                novelRef.current?.id !== currentNovel.id ||
                !refreshedIndex
              ) {
                return false;
              }
              const updatedNovel = await novelRepository.getNovelById(
                currentNovel.id,
              );
              if (
                !isMountedRef.current ||
                novelRef.current?.id !== currentNovel.id
              ) {
                return false;
              }
              if (updatedNovel) {
                setNovel(updatedNovel);
                novelRef.current = updatedNovel;
              }
            } else {
              const parser = parserRegistry.requireParser(
                currentNovel.canonicalUrl,
              );
              const normalizedUrl = parser.normalizeWorkUrl(
                currentNovel.canonicalUrl,
              );
              const novelIndex = await fetchFullNovelIndex(
                httpClient,
                parser,
                normalizedUrl,
              );
              if (
                !isMountedRef.current ||
                novelRef.current?.id !== currentNovel.id
              ) {
                return false;
              }
              const updatedNovel = await novelRepository.upsertNovelWithToc(
                novelIndex,
                new Date().toISOString(),
                { updateOnly: true },
              );
              if (
                !isMountedRef.current ||
                novelRef.current?.id !== currentNovel.id
              ) {
                return false;
              }
              if (updatedNovel) {
                setNovel(updatedNovel);
                novelRef.current = updatedNovel;
              }
            }
          } catch (err: unknown) {
            if (isMountedRef.current) {
              setError(toErrorMessage(err));
            }
            return false;
          }
        }

        const ok = await goToChapter(conflict.remoteChapterIndex, {
          initialProgress: clampedRemoteProgress,
          preserveChapterOnError: true,
          preserveLastReadAt: conflict.remoteLastReadAt,
        });

        if (ok) {
          const refreshed = await novelRepository.getNovelById(currentNovel.id);
          if (
            !isMountedRef.current ||
            novelRef.current?.id !== currentNovel.id
          ) {
            return true;
          }
          if (refreshed) {
            setNovel(refreshed);
            novelRef.current = refreshed;
          }
          sessionBaselineLastReadAtRef.current = refreshed
            ? (refreshed.lastReadAt ?? null)
            : conflict.remoteLastReadAt;
          syncEngine?.clearPendingConflictBookmark?.(currentNovel.id);
          setError(null);
          bookmarkConflictRef.current = null;
          setBookmarkConflict(null);
        }
        return ok;
      } finally {
        isResolvingConflictRef.current = false;
      }
    },
    [
      cacheScheduler,
      clearBookmarkDebounceTimer,
      goToChapter,
      httpClient,
      novelRepository,
      parserRegistry,
      persistBookmark,
      syncEngine,
    ],
  );

  return {
    novel,
    chapter,
    chapterIndex: currentChapterIndex,
    totalChapters,
    writingMode,
    theme,
    fontSizePx,
    lineHeight,
    fontFamily,
    pageMarginPx,
    initialScrollProgress,
    scrollRestoreKey,
    scrollProgress,
    pagingMode,
    effectivePagingMode,
    enableVolumeKeyPaging,
    currentPage,
    totalPages,
    isLoading,
    error,
    hasPrevChapter,
    hasNextChapter,
    toggleWritingMode,
    changeTheme,
    changeFontSize,
    changeLineHeight,
    changePagingMode,
    goToPage,
    nextPage,
    prevPage,
    setTotalPages,
    markSingleScreenContentMeasured,
    updateScrollProgress,
    flushBookmark,
    goToChapter,
    fetchNovelFromUrl,
    bookmarkConflict,
    resolveBookmarkConflict,
  };
}
