import { fetchFullNovelIndex as defaultFetchFullNovelIndex } from "../../../parsers/fetchFullNovelIndex";
import type { ParsedNovelIndex } from "../../../parsers/types";
import {
  PREFETCH_INTERVAL_MS,
  SHORT_TIMEOUT_MS,
  STANDARD_TIMEOUT_MS,
} from "../../../shared/constants/cache";
import {
  delay,
  isChapterFresh,
  isUpdateCheckTarget,
  toErrorMessage,
} from "../../../shared/utils/cache";
import type { ChapterRecord, ChapterSummary } from "../../../storage/types";
import type {
  CacheBatchStatus,
  CacheNovelProgress,
  CacheScheduler,
  CacheSchedulerDeps,
  NovelUpdatedEvent,
  UpdateCheckProgress,
  UpdateCheckStatus,
} from "../types";

type InternalAbortReason = "preempted" | "cancelled";

interface PrefetchTask {
  kind: "prefetch";
  priority: "high" | "medium";
  novelId: string;
  chapterIndexes: number[];
  callerSignal?: AbortSignal;
  aborted: boolean;
  detachCallerSignal: () => void;
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface RefreshNovelIndexTask {
  kind: "refreshIndex";
  priority: "high";
  novelId: string;
  callerSignal?: AbortSignal;
  aborted: boolean;
  detachCallerSignal: () => void;
  resolve: (index: ParsedNovelIndex | null) => void;
  reject: (err: unknown) => void;
}

type HighPriorityTask =
  (PrefetchTask & { priority: "high" }) | RefreshNovelIndexTask;

interface UpdateQueueEntry {
  novelId: string;
  force: boolean;
  seq: number;
}

interface RateLimitedTask {
  novelId?: string;
  seq: number;
  aborted: boolean;
  fn: (signal: AbortSignal) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface UpdateCheckState {
  status: UpdateCheckStatus;
  current: number;
  total: number;
  pausedReason: "none" | "preempted";
}

interface NovelBatchState {
  novelId: string;
  total: number;
  current: number;
  remainingChapterIndexes: number[];
  failedChapterIndexes: Set<number>;
  status: CacheBatchStatus;
  isBatchCaching: boolean;
  pausedReason: "none" | "preempted";
}

type WorkUnit =
  | { kind: "high"; task: HighPriorityTask }
  | { kind: "medium"; task: PrefetchTask & { priority: "medium" } }
  | { kind: "update"; entry: UpdateQueueEntry }
  | { kind: "rateLimited"; task: RateLimitedTask }
  | { kind: "low"; batch: NovelBatchState };

function toProgressSnapshot(batch: NovelBatchState): CacheNovelProgress {
  const failedChapterIndexes = Array.from(batch.failedChapterIndexes).sort(
    (a, b) => a - b,
  );
  return {
    novelId: batch.novelId,
    isBatchCaching: batch.isBatchCaching,
    status: batch.status,
    current: batch.current,
    total: batch.total,
    failedCount: failedChapterIndexes.length,
    failedChapterIndexes,
    pausedReason: batch.pausedReason,
  };
}

function toUpdateCheckProgress(state: UpdateCheckState): UpdateCheckProgress {
  return {
    isCheckingUpdates:
      state.status === "running" || state.status === "preempted",
    status: state.status,
    current: state.current,
    total: state.total,
    pausedReason: state.pausedReason,
  };
}

function createAbortError(signal?: AbortSignal): unknown {
  return (
    signal?.reason ??
    new DOMException("This operation was aborted", "AbortError")
  );
}

export function createCacheScheduler(deps: CacheSchedulerDeps): CacheScheduler {
  const {
    novelRepository,
    chapterRepository,
    queueRepository,
    httpClient,
    parserRegistry,
    fetchFullNovelIndex = defaultFetchFullNovelIndex,
    maxRetryCount,
    prefetchIntervalMs = PREFETCH_INTERVAL_MS,
    timeoutMs = STANDARD_TIMEOUT_MS,
    shortTimeoutMs = SHORT_TIMEOUT_MS,
  } = deps;

  let disposed = false;
  let workerRunning = false;

  const highQueue: HighPriorityTask[] = [];
  const mediumQueue: PrefetchTask[] = [];
  const updateQueue: UpdateQueueEntry[] = [];
  const rateLimitedQueue: RateLimitedTask[] = [];
  const batches = new Map<string, NovelBatchState>();
  const lowNovelOrder: string[] = [];
  const listenersByNovel = new Map<
    string,
    Set<(progress: CacheNovelProgress) => void>
  >();
  const updateListeners = new Set<(progress: UpdateCheckProgress) => void>();
  const novelUpdatedListeners = new Set<(event: NovelUpdatedEvent) => void>();

  const updateState: UpdateCheckState = {
    status: "idle",
    current: 0,
    total: 0,
    pausedReason: "none",
  };

  let activeHighOrMediumTask: HighPriorityTask | PrefetchTask | null = null;
  let activeUpdateNovelId: string | null = null;
  let activeUpdateSupersededByRefresh = false;
  let activeUpdateSleeping = false;
  let activeRateLimitedTask: RateLimitedTask | null = null;
  let activeRateLimitedSleeping = false;
  let activeLowNovelId: string | null = null;
  let activeLowSleeping = false;
  let activeAbortController: AbortController | null = null;
  let activeAbortReason: InternalAbortReason | null = null;
  let activeWorkPromise: Promise<void> | null = null;
  let lastNetworkRequestCompletedAt: number | null = null;
  let nextUpdateTierSeq = 0;
  let globalCancelEpoch = 0;
  const novelCancelEpochs = new Map<string, number>();
  const pendingEnqueues = new Map<string, Promise<void>>();
  let pendingUpdateEnqueue: Promise<void> | null = null;

  const bumpNovelCancelEpoch = (novelId: string): void => {
    novelCancelEpochs.set(novelId, (novelCancelEpochs.get(novelId) ?? 0) + 1);
  };

  const emitProgress = (batch: NovelBatchState): void => {
    const listeners = listenersByNovel.get(batch.novelId);
    if (!listeners || listeners.size === 0) {
      return;
    }
    const snapshot = toProgressSnapshot(batch);
    for (const listener of Array.from(listeners)) {
      listener(snapshot);
    }
  };

  const emitUpdateProgress = (): void => {
    if (updateListeners.size === 0) {
      return;
    }
    const snapshot = toUpdateCheckProgress(updateState);
    for (const listener of Array.from(updateListeners)) {
      listener(snapshot);
    }
  };

  const emitNovelUpdated = (event: NovelUpdatedEvent): void => {
    if (novelUpdatedListeners.size === 0) {
      return;
    }
    const snapshot: NovelUpdatedEvent = { ...event };
    for (const listener of Array.from(novelUpdatedListeners)) {
      listener(snapshot);
    }
  };

  const isUpdateActive = (): boolean =>
    updateState.status === "running" || updateState.status === "preempted";

  const hasHigherPriorityForUpdate = (): boolean =>
    highQueue.length > 0 ||
    mediumQueue.length > 0 ||
    activeHighOrMediumTask !== null;

  const hasHigherPriorityForLow = (): boolean =>
    hasHigherPriorityForUpdate() ||
    updateQueue.length > 0 ||
    activeUpdateNovelId !== null ||
    rateLimitedQueue.length > 0 ||
    activeRateLimitedTask !== null;

  const hasRefreshTaskForNovel = (novelId: string): boolean =>
    (activeHighOrMediumTask?.kind === "refreshIndex" &&
      activeHighOrMediumTask.novelId === novelId) ||
    highQueue.some((t) => t.kind === "refreshIndex" && t.novelId === novelId);

  const syncUpdateStatus = (preempted: boolean): void => {
    if (!isUpdateActive()) {
      return;
    }
    const nextStatus: UpdateCheckStatus = preempted ? "preempted" : "running";
    const nextReason: "none" | "preempted" = preempted ? "preempted" : "none";
    if (
      updateState.status !== nextStatus ||
      updateState.pausedReason !== nextReason
    ) {
      updateState.status = nextStatus;
      updateState.pausedReason = nextReason;
      emitUpdateProgress();
    }
  };

  const syncActiveBatchesStatus = (preempted: boolean): void => {
    const nextStatus: CacheBatchStatus = preempted ? "preempted" : "running";
    const nextReason: "none" | "preempted" = preempted ? "preempted" : "none";
    for (const batch of batches.values()) {
      if (
        batch.isBatchCaching &&
        (batch.status !== nextStatus || batch.pausedReason !== nextReason)
      ) {
        batch.status = nextStatus;
        batch.pausedReason = nextReason;
        emitProgress(batch);
      }
    }
  };

  const removeNovelFromUpdateQueue = (novelId: string): number => {
    let removed = 0;
    for (let i = updateQueue.length - 1; i >= 0; i--) {
      if (updateQueue[i].novelId === novelId) {
        updateQueue.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  };

  const removeFromLowOrder = (novelId: string): void => {
    const idx = lowNovelOrder.indexOf(novelId);
    if (idx >= 0) {
      lowNovelOrder.splice(idx, 1);
    }
  };

  const settlePrefetchTask = (task: PrefetchTask): void => {
    task.detachCallerSignal();
    task.resolve();
  };

  const rejectPrefetchTask = (task: PrefetchTask, err: unknown): void => {
    task.detachCallerSignal();
    task.reject(err);
  };

  const cancelQueuedPrefetches = (novelId?: string): void => {
    for (let i = highQueue.length - 1; i >= 0; i--) {
      if (novelId === undefined || highQueue[i].novelId === novelId) {
        const [removed] = highQueue.splice(i, 1);
        removed.aborted = true;
        removed.detachCallerSignal();
        if (removed.kind === "prefetch") {
          removed.resolve();
        } else {
          removed.resolve(null);
        }
      }
    }
    for (let i = mediumQueue.length - 1; i >= 0; i--) {
      if (novelId === undefined || mediumQueue[i].novelId === novelId) {
        const [removed] = mediumQueue.splice(i, 1);
        removed.aborted = true;
        settlePrefetchTask(removed);
      }
    }
  };

  const cancelQueuedRateLimited = (novelId?: string): void => {
    for (let i = rateLimitedQueue.length - 1; i >= 0; i--) {
      if (novelId === undefined || rateLimitedQueue[i].novelId === novelId) {
        const [removed] = rateLimitedQueue.splice(i, 1);
        removed.aborted = true;
        removed.resolve(null);
      }
    }
  };

  const handleTombstoneDeletion = (novelId: string): void => {
    bumpNovelCancelEpoch(novelId);
    cancelQueuedPrefetches(novelId);

    const removedUpdate = removeNovelFromUpdateQueue(novelId);
    if (removedUpdate > 0) {
      updateState.total = Math.max(
        updateState.current,
        updateState.total - removedUpdate,
      );
      if (updateQueue.length === 0) {
        updateState.status = "completed";
        updateState.pausedReason = "none";
      }
      emitUpdateProgress();
    }

    const batch = batches.get(novelId);
    if (batch) {
      batch.remainingChapterIndexes = [];
      removeFromLowOrder(novelId);
      batch.status = "cancelled";
      batch.isBatchCaching = false;
      batch.pausedReason = "none";
      emitProgress(batch);
    }
  };

  const clearCompletedQueueRows = async (novelId: string): Promise<void> => {
    const remainingQueue = await queueRepository.listByNovelId(novelId);
    const nonFailedIndexes = remainingQueue
      .filter((item) => item.status !== "failed")
      .map((item) => item.chapterIndex);
    if (nonFailedIndexes.length === remainingQueue.length) {
      await queueRepository.clearNovelQueue(novelId);
    } else if (nonFailedIndexes.length > 0) {
      await queueRepository.deleteByNovelAndChapters(novelId, nonFailedIndexes);
    }
  };

  const finalizeBatchCompletedIfDone = async (
    batch: NovelBatchState,
  ): Promise<void> => {
    if (!batch.isBatchCaching || batch.remainingChapterIndexes.length > 0) {
      return;
    }
    removeFromLowOrder(batch.novelId);
    batch.status = "completed";
    batch.isBatchCaching = false;
    batch.pausedReason = "none";
    await clearCompletedQueueRows(batch.novelId);
  };

  const markChapterCompletedInBatch = async (
    novelId: string,
    chapterIndex: number,
  ): Promise<void> => {
    const batch = batches.get(novelId);
    if (!batch) {
      return;
    }
    if (!batch.isBatchCaching) {
      if (batch.failedChapterIndexes.delete(chapterIndex)) {
        emitProgress(batch);
      }
      return;
    }
    const idx = batch.remainingChapterIndexes.indexOf(chapterIndex);
    if (idx >= 0) {
      batch.remainingChapterIndexes.splice(idx, 1);
      batch.current = Math.min(batch.total, batch.current + 1);
    }
    batch.failedChapterIndexes.delete(chapterIndex);
    await finalizeBatchCompletedIfDone(batch);
    emitProgress(batch);
  };

  const advanceUpdateProgressAfterStep = (): void => {
    updateState.current = Math.min(updateState.total, updateState.current + 1);
    if (updateQueue.length === 0) {
      updateState.status = "completed";
      updateState.pausedReason = "none";
    }
    emitUpdateProgress();
  };

  const decrementUpdateTotalAfterTombstone = (): void => {
    updateState.total = Math.max(updateState.current, updateState.total - 1);
    if (updateQueue.length === 0) {
      updateState.status = "completed";
      updateState.pausedReason = "none";
    }
    emitUpdateProgress();
  };

  const downloadAndPersistChapter = async (
    novelId: string,
    chapter: ChapterRecord,
    signal: AbortSignal,
  ): Promise<"saved" | "aborted" | "tombstone"> => {
    const hasExistingCache = chapter.bodyHtml !== null;
    const requestTimeoutMs = hasExistingCache ? shortTimeoutMs : timeoutMs;

    let response: Awaited<ReturnType<typeof httpClient.getHtml>>;
    try {
      response = await httpClient.getHtml({
        url: chapter.url,
        timeoutMs: requestTimeoutMs,
        signal,
      });
    } finally {
      if (!signal.aborted) {
        lastNetworkRequestCompletedAt = Date.now();
      }
    }

    if (signal.aborted) {
      return "aborted";
    }

    const postChapter = await chapterRepository.getChapter(
      novelId,
      chapter.chapterIndex,
    );
    if (signal.aborted) {
      return "aborted";
    }
    if (postChapter === null) {
      handleTombstoneDeletion(novelId);
      return "tombstone";
    }

    if (response.status >= 400) {
      throw new Error(
        `エピソードの取得に失敗しました (HTTP ${response.status})`,
      );
    }

    const parser = parserRegistry.requireParser(chapter.url);
    const parsed = parser.parseChapterContent(response.html, chapter.url);
    await chapterRepository.saveChapterBody(
      novelId,
      chapter.chapterIndex,
      parsed,
      new Date().toISOString(),
    );
    await queueRepository.deleteByNovelAndChapters(novelId, [
      chapter.chapterIndex,
    ]);
    await markChapterCompletedInBatch(novelId, chapter.chapterIndex);
    return "saved";
  };

  const abortActiveIf = (
    reason: InternalAbortReason,
    predicate: () => boolean,
  ): void => {
    if (!activeAbortController || !predicate()) {
      return;
    }
    if (reason === "preempted" && activeAbortReason === "cancelled") {
      return;
    }
    activeAbortReason = reason;
    activeAbortController.abort(reason);
  };

  const runPrefetchTask = async (task: PrefetchTask): Promise<void> => {
    if (task.aborted || task.callerSignal?.aborted) {
      settlePrefetchTask(task);
      return;
    }

    const controller = new AbortController();
    activeHighOrMediumTask = task;
    activeAbortController = controller;
    activeAbortReason = null;

    const onTaskCallerAbort = () => {
      activeAbortReason = "cancelled";
      controller.abort();
    };
    task.callerSignal?.addEventListener("abort", onTaskCallerAbort, {
      once: true,
    });

    let hasFetchedAny = false;
    let currentIndexPosition = 0;
    let handledTerminalOutcome = false;

    try {
      try {
        if (task.priority === "medium") {
          await delay(prefetchIntervalMs, controller.signal);
        }

        for (
          ;
          currentIndexPosition < task.chapterIndexes.length;
          currentIndexPosition++
        ) {
          const chapterIndex = task.chapterIndexes[currentIndexPosition];

          if (task.priority === "medium" && hasFetchedAny) {
            await delay(prefetchIntervalMs, controller.signal);
          }

          const chapter = await chapterRepository.getChapter(
            task.novelId,
            chapterIndex,
          );
          if (controller.signal.aborted) {
            break;
          }
          if (chapter === null) {
            handleTombstoneDeletion(task.novelId);
            settlePrefetchTask(task);
            handledTerminalOutcome = true;
            break;
          }
          if (isChapterFresh(chapter)) {
            continue;
          }

          const hasExistingCache = chapter.bodyHtml !== null;
          if (task.priority === "medium") {
            hasFetchedAny = true;
          }

          try {
            const outcome = await downloadAndPersistChapter(
              task.novelId,
              chapter,
              controller.signal,
            );
            if (outcome === "tombstone") {
              settlePrefetchTask(task);
              handledTerminalOutcome = true;
              break;
            }
            if (outcome === "aborted") {
              break;
            }
          } catch (err: unknown) {
            if (controller.signal.aborted) {
              break;
            }

            const latestOnErr = await chapterRepository.getChapter(
              task.novelId,
              chapterIndex,
            );
            if (latestOnErr === null) {
              handleTombstoneDeletion(task.novelId);
              settlePrefetchTask(task);
              handledTerminalOutcome = true;
              break;
            }

            if (task.priority === "high") {
              if (hasExistingCache) {
                console.warn(
                  `[CacheScheduler] Stale chapter refresh failed for ${task.novelId}#${chapterIndex}, falling back to existing cache`,
                  err,
                );
              } else {
                rejectPrefetchTask(task, err);
                handledTerminalOutcome = true;
                break;
              }
            } else {
              console.warn(
                `[CacheScheduler] Medium prefetch failed for ${task.novelId}#${chapterIndex}`,
                err,
              );
            }
          }
        }
      } catch {
        // delay() rejects when aborted by preemption or cancellation
      }

      if (!handledTerminalOutcome) {
        if (
          task.priority === "medium" &&
          activeAbortReason === "preempted" &&
          !task.aborted &&
          !disposed &&
          currentIndexPosition < task.chapterIndexes.length
        ) {
          task.chapterIndexes = task.chapterIndexes.slice(currentIndexPosition);
          mediumQueue.unshift(task);
        } else {
          settlePrefetchTask(task);
        }
      }
    } finally {
      task.callerSignal?.removeEventListener("abort", onTaskCallerAbort);
      activeHighOrMediumTask = null;
      activeAbortController = null;
      activeAbortReason = null;
    }
  };

  const runRefreshNovelIndexTask = async (
    task: RefreshNovelIndexTask,
  ): Promise<void> => {
    const controller = new AbortController();
    activeHighOrMediumTask = task;
    activeAbortController = controller;
    activeAbortReason = null;

    const finishIfAborted = (): boolean => {
      if (task.callerSignal?.aborted) {
        task.detachCallerSignal();
        task.reject(createAbortError(task.callerSignal));
        return true;
      }
      if (controller.signal.aborted) {
        task.detachCallerSignal();
        task.resolve(null);
        return true;
      }
      return false;
    };

    try {
      const preNovel = await novelRepository.getNovelById(task.novelId);
      if (finishIfAborted()) {
        return;
      }
      if (preNovel === null) {
        handleTombstoneDeletion(task.novelId);
        task.resolve(null);
        return;
      }

      const parser = parserRegistry.requireParser(preNovel.canonicalUrl);
      const normalizedUrl = parser.normalizeWorkUrl(preNovel.canonicalUrl);

      let parsedIndex: ParsedNovelIndex;
      try {
        parsedIndex = await fetchFullNovelIndex(
          httpClient,
          parser,
          normalizedUrl,
          {
            signal: controller.signal,
            timeoutMs,
          },
        );
      } finally {
        if (!controller.signal.aborted) {
          lastNetworkRequestCompletedAt = Date.now();
        }
      }
      if (finishIfAborted()) {
        return;
      }

      const postNovel = await novelRepository.getNovelById(task.novelId);
      if (finishIfAborted()) {
        return;
      }
      if (postNovel === null) {
        handleTombstoneDeletion(task.novelId);
        task.resolve(null);
        return;
      }

      const upserted = await novelRepository.upsertNovelWithToc(
        parsedIndex,
        new Date().toISOString(),
        { updateOnly: true },
      );
      if (finishIfAborted()) {
        return;
      }
      if (upserted === null) {
        handleTombstoneDeletion(task.novelId);
        task.resolve(null);
        return;
      }

      emitNovelUpdated({
        novelId: task.novelId,
        totalChapters: upserted.totalChapters,
        hasNewUpdate: Boolean(upserted.hasNewUpdate),
        source: "manual_refresh",
      });
      task.resolve(parsedIndex);
    } catch (err: unknown) {
      if (finishIfAborted()) {
        return;
      }
      task.reject(err);
    } finally {
      task.detachCallerSignal();
      activeHighOrMediumTask = null;
      activeAbortController = null;
      activeAbortReason = null;
    }
  };

  const runUpdateStep = async (entry: UpdateQueueEntry): Promise<void> => {
    const { novelId } = entry;
    const controller = new AbortController();
    activeUpdateNovelId = novelId;
    activeUpdateSupersededByRefresh = false;
    activeAbortController = controller;
    activeAbortReason = null;

    let shouldRequeueOnPreempt = false;

    const checkAborted = (): boolean => {
      if (!controller.signal.aborted) {
        return false;
      }
      if (
        activeAbortReason === "preempted" &&
        !activeUpdateSupersededByRefresh
      ) {
        shouldRequeueOnPreempt = true;
      }
      return true;
    };

    try {
      syncActiveBatchesStatus(true);
      syncUpdateStatus(false);
      if (checkAborted()) {
        return;
      }

      if (prefetchIntervalMs > 0 && lastNetworkRequestCompletedAt !== null) {
        const remainingMs =
          prefetchIntervalMs - (Date.now() - lastNetworkRequestCompletedAt);
        if (remainingMs > 0) {
          activeUpdateSleeping = true;
          try {
            await delay(remainingMs, controller.signal);
          } catch {
            checkAborted();
            return;
          } finally {
            activeUpdateSleeping = false;
          }
        }
      }

      const preNovel = await novelRepository.getNovelById(novelId);
      if (checkAborted()) {
        return;
      }
      if (preNovel === null) {
        handleTombstoneDeletion(novelId);
        decrementUpdateTotalAfterTombstone();
        return;
      }
      if (!entry.force && !isUpdateCheckTarget(preNovel, Date.now())) {
        advanceUpdateProgressAfterStep();
        return;
      }

      const parser = parserRegistry.requireParser(preNovel.canonicalUrl);
      const normalizedUrl = parser.normalizeWorkUrl(preNovel.canonicalUrl);
      let parsedIndex: ParsedNovelIndex;
      try {
        parsedIndex = await fetchFullNovelIndex(
          httpClient,
          parser,
          normalizedUrl,
          {
            signal: controller.signal,
            timeoutMs,
          },
        );
      } finally {
        if (!controller.signal.aborted) {
          lastNetworkRequestCompletedAt = Date.now();
        }
      }

      const postNovel = await novelRepository.getNovelById(novelId);
      if (checkAborted()) {
        return;
      }
      if (postNovel === null) {
        handleTombstoneDeletion(novelId);
        decrementUpdateTotalAfterTombstone();
        return;
      }

      const upserted = await novelRepository.upsertNovelWithToc(
        parsedIndex,
        new Date().toISOString(),
        { updateOnly: true },
      );
      if (
        disposed ||
        activeAbortReason === "cancelled" ||
        activeUpdateSupersededByRefresh
      ) {
        return;
      }
      if (upserted === null) {
        handleTombstoneDeletion(novelId);
        decrementUpdateTotalAfterTombstone();
        return;
      }

      emitNovelUpdated({
        novelId,
        totalChapters: upserted.totalChapters,
        hasNewUpdate: Boolean(upserted.hasNewUpdate),
        source: "background_update",
      });
      if (
        !disposed &&
        activeAbortReason !== "cancelled" &&
        isUpdateActive() &&
        !activeUpdateSupersededByRefresh
      ) {
        advanceUpdateProgressAfterStep();
      }
    } catch (err: unknown) {
      if (checkAborted()) {
        return;
      }
      console.error(
        `[CacheScheduler] Update check failed for ${novelId}:`,
        err,
      );
      advanceUpdateProgressAfterStep();
    } finally {
      if (shouldRequeueOnPreempt) {
        updateQueue.unshift(entry);
      }
      activeUpdateNovelId = null;
      activeUpdateSupersededByRefresh = false;
      activeUpdateSleeping = false;
      activeAbortController = null;
      activeAbortReason = null;
    }
  };

  const runRateLimitedStep = async (task: RateLimitedTask): Promise<void> => {
    if (task.aborted || disposed) {
      task.resolve(null);
      return;
    }

    const controller = new AbortController();
    activeRateLimitedTask = task;
    activeAbortController = controller;
    activeAbortReason = null;

    let shouldRequeueOnPreempt = false;
    let settled = false;

    const resolveNull = (): void => {
      if (!settled) {
        settled = true;
        task.resolve(null);
      }
    };

    const checkAborted = (): boolean => {
      if (!controller.signal.aborted) {
        return false;
      }
      if (activeAbortReason === "preempted" && !task.aborted && !disposed) {
        shouldRequeueOnPreempt = true;
      }
      return true;
    };

    try {
      syncActiveBatchesStatus(true);
      if (checkAborted()) {
        return;
      }

      if (prefetchIntervalMs > 0 && lastNetworkRequestCompletedAt !== null) {
        const remainingMs =
          prefetchIntervalMs - (Date.now() - lastNetworkRequestCompletedAt);
        if (remainingMs > 0) {
          activeRateLimitedSleeping = true;
          try {
            await delay(remainingMs, controller.signal);
          } catch {
            checkAborted();
            return;
          } finally {
            activeRateLimitedSleeping = false;
          }
        }
      }

      if (checkAborted()) {
        return;
      }
      if (task.aborted || disposed) {
        resolveNull();
        return;
      }

      let result: unknown;
      try {
        result = await task.fn(controller.signal);
      } finally {
        if (!controller.signal.aborted) {
          lastNetworkRequestCompletedAt = Date.now();
        }
      }

      if (checkAborted()) {
        return;
      }
      if (task.aborted || disposed) {
        resolveNull();
        return;
      }
      settled = true;
      task.resolve(result);
    } catch (err: unknown) {
      if (checkAborted()) {
        return;
      }
      if (task.aborted || disposed) {
        resolveNull();
        return;
      }
      settled = true;
      task.reject(err);
    } finally {
      if (shouldRequeueOnPreempt && !task.aborted && !disposed) {
        rateLimitedQueue.unshift(task);
      } else {
        resolveNull();
      }
      activeRateLimitedTask = null;
      activeRateLimitedSleeping = false;
      activeAbortController = null;
      activeAbortReason = null;
    }
  };

  const runLowStep = async (batch: NovelBatchState): Promise<void> => {
    const chapterIndex = batch.remainingChapterIndexes[0];
    const controller = new AbortController();
    activeLowNovelId = batch.novelId;
    activeAbortController = controller;
    activeAbortReason = null;

    try {
      if (prefetchIntervalMs > 0 && lastNetworkRequestCompletedAt !== null) {
        const remainingMs =
          prefetchIntervalMs - (Date.now() - lastNetworkRequestCompletedAt);
        if (remainingMs > 0) {
          activeLowSleeping = true;
          try {
            await delay(remainingMs, controller.signal);
          } catch {
            return;
          } finally {
            activeLowSleeping = false;
          }
        }
      }

      const chapter = await chapterRepository.getChapter(
        batch.novelId,
        chapterIndex,
      );
      if (controller.signal.aborted) {
        return;
      }
      if (chapter === null) {
        handleTombstoneDeletion(batch.novelId);
        return;
      }

      if (isChapterFresh(chapter)) {
        await queueRepository.deleteByNovelAndChapters(batch.novelId, [
          chapterIndex,
        ]);
        await markChapterCompletedInBatch(batch.novelId, chapterIndex);
        return;
      }

      await queueRepository.updateStatus(
        batch.novelId,
        chapterIndex,
        "downloading",
      );

      if (controller.signal.aborted) {
        await queueRepository.resetInterruptedToPending(batch.novelId);
        return;
      }

      const hasStaleCache = chapter.bodyHtml !== null;

      try {
        const outcome = await downloadAndPersistChapter(
          batch.novelId,
          chapter,
          controller.signal,
        );
        if (outcome === "aborted") {
          await queueRepository.resetInterruptedToPending(batch.novelId);
          return;
        }
        if (outcome === "tombstone") {
          return;
        }
      } catch (err: unknown) {
        if (controller.signal.aborted) {
          await queueRepository.resetInterruptedToPending(batch.novelId);
          return;
        }

        const latestOnErr = await chapterRepository.getChapter(
          batch.novelId,
          chapterIndex,
        );
        if (latestOnErr === null) {
          handleTombstoneDeletion(batch.novelId);
          return;
        }

        if (hasStaleCache) {
          await queueRepository.deleteByNovelAndChapters(batch.novelId, [
            chapterIndex,
          ]);
          batch.failedChapterIndexes.delete(chapterIndex);
        } else {
          const errorMessage = toErrorMessage(err, "通信エラー");
          await queueRepository.updateStatus(
            batch.novelId,
            chapterIndex,
            "failed",
            {
              lastError: errorMessage,
              incrementRetry: true,
            },
          );
          batch.failedChapterIndexes.add(chapterIndex);
        }

        if (controller.signal.aborted) {
          return;
        }
        const idx = batch.remainingChapterIndexes.indexOf(chapterIndex);
        if (idx >= 0) {
          batch.remainingChapterIndexes.splice(idx, 1);
          batch.current = Math.min(batch.total, batch.current + 1);
        }
        await finalizeBatchCompletedIfDone(batch);
        emitProgress(batch);
      }
    } finally {
      activeLowNovelId = null;
      activeAbortController = null;
      activeAbortReason = null;
    }
  };

  const pickNextWork = (): WorkUnit | null => {
    if (highQueue.length > 0) {
      return { kind: "high", task: highQueue.shift()! };
    }
    if (mediumQueue.length > 0) {
      return {
        kind: "medium",
        task: mediumQueue.shift()! as PrefetchTask & { priority: "medium" },
      };
    }
    if (updateQueue.length > 0 && rateLimitedQueue.length > 0) {
      if (updateQueue[0].seq <= rateLimitedQueue[0].seq) {
        return { kind: "update", entry: updateQueue.shift()! };
      }
      return { kind: "rateLimited", task: rateLimitedQueue.shift()! };
    }
    if (updateQueue.length > 0) {
      return { kind: "update", entry: updateQueue.shift()! };
    }
    if (rateLimitedQueue.length > 0) {
      return { kind: "rateLimited", task: rateLimitedQueue.shift()! };
    }
    if (lowNovelOrder.length > 0) {
      const batch = batches.get(lowNovelOrder[0])!;
      return { kind: "low", batch };
    }
    return null;
  };

  const kickWorker = (): void => {
    if (workerRunning) {
      return;
    }
    workerRunning = true;

    void (async () => {
      try {
        while (!disposed) {
          const next = pickNextWork();
          if (!next) {
            break;
          }

          try {
            if (next.kind === "high") {
              if (next.task.kind === "prefetch") {
                syncActiveBatchesStatus(true);
                syncUpdateStatus(true);
                activeWorkPromise = runPrefetchTask(next.task);
              } else {
                activeWorkPromise = runRefreshNovelIndexTask(next.task);
              }
            } else if (next.kind === "medium") {
              syncActiveBatchesStatus(true);
              syncUpdateStatus(true);
              activeWorkPromise = runPrefetchTask(next.task);
            } else if (next.kind === "update") {
              activeWorkPromise = runUpdateStep(next.entry);
            } else if (next.kind === "rateLimited") {
              activeWorkPromise = runRateLimitedStep(next.task);
            } else {
              syncActiveBatchesStatus(false);
              activeWorkPromise = runLowStep(next.batch);
            }
            await activeWorkPromise;
          } catch (err: unknown) {
            console.error(
              "[CacheScheduler] Worker step failed unexpectedly:",
              err,
            );
          } finally {
            activeWorkPromise = null;
          }
        }
      } finally {
        activeWorkPromise = null;
        workerRunning = false;
      }
    })();
  };

  const enqueuePrefetch: CacheScheduler["enqueuePrefetch"] = async (
    options,
  ) => {
    const { novelId, chapterIndexes, priority, signal } = options;
    if (disposed || chapterIndexes.length === 0 || signal?.aborted) {
      return;
    }

    return await new Promise<void>((resolve, reject) => {
      let detached = false;
      const task: PrefetchTask = {
        kind: "prefetch",
        priority,
        novelId,
        chapterIndexes: [...chapterIndexes],
        callerSignal: signal,
        aborted: false,
        detachCallerSignal: () => {
          if (!detached && signal) {
            detached = true;
            signal.removeEventListener("abort", onSignalAbort);
          }
        },
        resolve,
        reject,
      };

      const onSignalAbort = () => {
        task.aborted = true;
        if (activeHighOrMediumTask === task) {
          activeAbortReason = "cancelled";
          activeAbortController?.abort();
          return;
        }
        if (priority === "high") {
          const idx = highQueue.indexOf(task as HighPriorityTask);
          if (idx >= 0) {
            highQueue.splice(idx, 1);
            settlePrefetchTask(task);
          }
        } else {
          const idx = mediumQueue.indexOf(task);
          if (idx >= 0) {
            mediumQueue.splice(idx, 1);
            settlePrefetchTask(task);
            if (!hasHigherPriorityForUpdate()) {
              syncUpdateStatus(false);
            }
          }
        }
      };

      signal?.addEventListener("abort", onSignalAbort, { once: true });

      if (priority === "high") {
        highQueue.push(task as PrefetchTask & { priority: "high" });
        abortActiveIf(
          "preempted",
          () =>
            activeHighOrMediumTask?.priority === "medium" ||
            activeUpdateNovelId !== null ||
            activeRateLimitedTask !== null ||
            activeLowNovelId !== null,
        );
      } else {
        mediumQueue.push(task);
        abortActiveIf(
          "preempted",
          () =>
            activeLowSleeping ||
            activeUpdateSleeping ||
            activeRateLimitedSleeping,
        );
      }

      syncActiveBatchesStatus(true);
      syncUpdateStatus(true);
      kickWorker();
    });
  };

  const enqueueUpdateCheck: CacheScheduler["enqueueUpdateCheck"] = async (
    novelIds,
    options,
  ) => {
    if (disposed || novelIds.length === 0) {
      return;
    }

    const force = options?.force === true;
    const uniqueNovelIds = Array.from(new Set(novelIds));
    const startGlobalEpoch = globalCancelEpoch;
    const startNovelEpochs = new Map<string, number>();
    for (const id of uniqueNovelIds) {
      startNovelEpochs.set(id, novelCancelEpochs.get(id) ?? 0);
    }
    const isNovelStale = (id: string): boolean =>
      disposed ||
      globalCancelEpoch !== startGlobalEpoch ||
      (novelCancelEpochs.get(id) ?? 0) !== startNovelEpochs.get(id);

    const previousUpdateEnqueue = pendingUpdateEnqueue;
    const currentUpdateEnqueue: Promise<void> = (async () => {
      if (previousUpdateEnqueue) {
        await Promise.allSettled([previousUpdateEnqueue]);
      }

      if (disposed || globalCancelEpoch !== startGlobalEpoch) {
        return;
      }

      const added: UpdateQueueEntry[] = [];
      for (const novelId of uniqueNovelIds) {
        if (
          isNovelStale(novelId) ||
          hasRefreshTaskForNovel(novelId) ||
          activeUpdateNovelId === novelId
        ) {
          continue;
        }

        const existingQueued = updateQueue.find((e) => e.novelId === novelId);
        if (existingQueued) {
          if (force && !existingQueued.force) {
            existingQueued.force = true;
          }
          continue;
        }

        const latestNovel = await novelRepository.getNovelById(novelId);
        if (
          isNovelStale(novelId) ||
          hasRefreshTaskForNovel(novelId) ||
          activeUpdateNovelId === novelId ||
          latestNovel === null
        ) {
          continue;
        }

        if (!force && !isUpdateCheckTarget(latestNovel, Date.now())) {
          continue;
        }

        added.push({ novelId, force, seq: nextUpdateTierSeq++ });
      }

      const validAdded = added.filter(
        (entry) =>
          !isNovelStale(entry.novelId) &&
          !hasRefreshTaskForNovel(entry.novelId),
      );
      if (validAdded.length === 0) {
        return;
      }

      if (!isUpdateActive()) {
        updateState.current = 0;
        updateState.total = validAdded.length;
      } else {
        updateState.total += validAdded.length;
      }

      updateQueue.push(...validAdded);

      const preempted = hasHigherPriorityForUpdate();
      updateState.status = preempted ? "preempted" : "running";
      updateState.pausedReason = preempted ? "preempted" : "none";

      abortActiveIf("preempted", () => activeLowNovelId !== null);
      syncActiveBatchesStatus(true);

      if (
        disposed ||
        globalCancelEpoch !== startGlobalEpoch ||
        updateQueue.length === 0
      ) {
        return;
      }

      emitUpdateProgress();
      kickWorker();
    })().finally(() => {
      if (pendingUpdateEnqueue === currentUpdateEnqueue) {
        pendingUpdateEnqueue = null;
      }
    });

    pendingUpdateEnqueue = currentUpdateEnqueue;
    await currentUpdateEnqueue;
  };

  const refreshNovelIndex: CacheScheduler["refreshNovelIndex"] = async (
    novelId,
    options,
  ) => {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (disposed) {
      return null;
    }

    return await new Promise<ParsedNovelIndex | null>((resolve, reject) => {
      let detached = false;
      const task: RefreshNovelIndexTask = {
        kind: "refreshIndex",
        priority: "high",
        novelId,
        callerSignal: signal,
        aborted: false,
        detachCallerSignal: () => {
          if (!detached && signal) {
            detached = true;
            signal.removeEventListener("abort", onSignalAbort);
          }
        },
        resolve,
        reject,
      };

      const onSignalAbort = () => {
        task.aborted = true;
        if (activeHighOrMediumTask === task) {
          activeAbortReason = "cancelled";
          activeAbortController?.abort();
          return;
        }
        const idx = highQueue.indexOf(task);
        if (idx >= 0) {
          highQueue.splice(idx, 1);
          task.detachCallerSignal();
          task.reject(createAbortError(signal));
        }
      };

      signal?.addEventListener("abort", onSignalAbort, { once: true });

      const removedFromQueue = removeNovelFromUpdateQueue(novelId);
      const removedActive = activeUpdateNovelId === novelId;
      if (removedActive) {
        activeUpdateSupersededByRefresh = true;
      }

      const totalRemoved = removedFromQueue + (removedActive ? 1 : 0);
      if (isUpdateActive() && totalRemoved > 0) {
        updateState.total = Math.max(
          updateState.current,
          updateState.total - totalRemoved,
        );
        const hasRemainingUpdateWork =
          updateQueue.length > 0 ||
          (activeUpdateNovelId !== null &&
            !removedActive &&
            !activeUpdateSupersededByRefresh);
        if (!hasRemainingUpdateWork) {
          updateState.status = "completed";
          updateState.pausedReason = "none";
          emitUpdateProgress();
        } else if (updateState.status === "preempted") {
          emitUpdateProgress();
        }
      }

      highQueue.push(task);
      abortActiveIf(
        "preempted",
        () =>
          activeHighOrMediumTask?.priority === "medium" ||
          activeUpdateNovelId !== null ||
          activeRateLimitedTask !== null ||
          activeLowNovelId !== null,
      );
      syncActiveBatchesStatus(true);
      syncUpdateStatus(true);
      kickWorker();
    });
  };

  const enqueueBatchCache: CacheScheduler["enqueueBatchCache"] = async (
    novelId,
    chapterIndexes,
  ) => {
    const startGlobalEpoch = globalCancelEpoch;
    const startNovelEpoch = novelCancelEpochs.get(novelId) ?? 0;
    const isStaleInit = (): boolean =>
      disposed ||
      globalCancelEpoch !== startGlobalEpoch ||
      (novelCancelEpochs.get(novelId) ?? 0) !== startNovelEpoch;

    const previousEnqueue = pendingEnqueues.get(novelId);
    const currentEnqueue: Promise<void> = (async () => {
      if (previousEnqueue) {
        await Promise.allSettled([previousEnqueue]);
      }

      if (isStaleInit()) {
        return;
      }
      const currentBatch = batches.get(novelId);
      if (currentBatch?.isBatchCaching) {
        return;
      }

      await queueRepository.resetInterruptedToPending(novelId);
      if (isStaleInit()) {
        return;
      }
      const [allChapters, existingQueue] = await Promise.all([
        chapterRepository.listChaptersByNovelId(novelId),
        queueRepository.listByNovelId(novelId),
      ]);
      if (isStaleInit()) {
        return;
      }

      const now = Date.now();
      const freshIndexes = allChapters
        .filter((ch) => isChapterFresh(ch, now))
        .map((ch) => ch.chapterIndex);
      if (freshIndexes.length > 0) {
        await queueRepository.deleteByNovelAndChapters(novelId, freshIndexes);
        if (isStaleInit()) {
          return;
        }
      }

      const chapterByIndex = new Map<number, ChapterSummary>(
        allChapters.map((ch) => [ch.chapterIndex, ch]),
      );
      const queueByIndex = new Map(
        existingQueue.map((item) => [item.chapterIndex, item]),
      );

      const uniqueSorted = Array.from(new Set(chapterIndexes)).sort(
        (a, b) => a - b,
      );
      const targets = uniqueSorted
        .map((idx) => chapterByIndex.get(idx))
        .filter((ch): ch is ChapterSummary => {
          if (!ch || isChapterFresh(ch, now)) {
            return false;
          }
          if (maxRetryCount === undefined) {
            return true;
          }
          const queueItem = queueByIndex.get(ch.chapterIndex);
          return (queueItem?.retryCount ?? 0) < maxRetryCount;
        });

      const targetIndexSet = new Set(targets.map((ch) => ch.chapterIndex));
      const retainedFailedIndexes = existingQueue
        .filter(
          (item) =>
            item.status === "failed" &&
            !targetIndexSet.has(item.chapterIndex) &&
            chapterByIndex.get(item.chapterIndex)?.downloadedAt === null,
        )
        .map((item) => item.chapterIndex);

      if (targets.length === 0) {
        await clearCompletedQueueRows(novelId);
        if (isStaleInit()) {
          return;
        }

        const completedBatch: NovelBatchState = {
          novelId,
          total: retainedFailedIndexes.length,
          current: 0,
          remainingChapterIndexes: [],
          failedChapterIndexes: new Set(retainedFailedIndexes),
          status: "completed",
          isBatchCaching: false,
          pausedReason: "none",
        };
        batches.set(novelId, completedBatch);
        emitProgress(completedBatch);
        return;
      }

      await queueRepository.enqueueChapters(
        novelId,
        targets.map((ch) => ({
          chapterIndex: ch.chapterIndex,
          targetUrl: ch.url,
        })),
      );
      if (isStaleInit()) {
        return;
      }

      const preempted = hasHigherPriorityForLow();
      const batch: NovelBatchState = {
        novelId,
        total: targets.length + retainedFailedIndexes.length,
        current: 0,
        remainingChapterIndexes: targets.map((ch) => ch.chapterIndex),
        failedChapterIndexes: new Set(retainedFailedIndexes),
        status: preempted ? "preempted" : "running",
        isBatchCaching: true,
        pausedReason: preempted ? "preempted" : "none",
      };

      batches.set(novelId, batch);
      removeFromLowOrder(novelId);
      lowNovelOrder.push(novelId);
      emitProgress(batch);
      kickWorker();
    })().finally(() => {
      if (pendingEnqueues.get(novelId) === currentEnqueue) {
        pendingEnqueues.delete(novelId);
      }
    });

    pendingEnqueues.set(novelId, currentEnqueue);
    await currentEnqueue;
  };

  const pauseNovelTasks: CacheScheduler["pauseNovelTasks"] = async (
    novelId,
  ) => {
    bumpNovelCancelEpoch(novelId);
    const batch = batches.get(novelId);
    if (batch) {
      batch.remainingChapterIndexes = [];
      removeFromLowOrder(novelId);
      if (batch.isBatchCaching) {
        batch.status = "paused";
        batch.isBatchCaching = false;
        batch.pausedReason = "none";
      }
    }

    abortActiveIf("cancelled", () => activeLowNovelId === novelId);
    if (activeLowNovelId === novelId && activeWorkPromise) {
      await activeWorkPromise;
    }

    const pendingEnqueue = pendingEnqueues.get(novelId);
    if (pendingEnqueue) {
      await Promise.allSettled([pendingEnqueue]);
    }

    await queueRepository.resetInterruptedToPending(novelId);

    if (batch) {
      emitProgress(batch);
    }
  };

  const cancelNovelTasks: CacheScheduler["cancelNovelTasks"] = async (
    novelId,
    options,
  ) => {
    bumpNovelCancelEpoch(novelId);
    cancelQueuedPrefetches(novelId);
    cancelQueuedRateLimited(novelId);

    const removedUpdateFromQueue = removeNovelFromUpdateQueue(novelId);
    const isActiveUpdateMatch =
      activeUpdateNovelId === novelId && !activeUpdateSupersededByRefresh;

    const batch = batches.get(novelId);
    if (batch) {
      batch.remainingChapterIndexes = [];
      removeFromLowOrder(novelId);
      batch.status = "cancelled";
      batch.isBatchCaching = false;
      batch.pausedReason = "none";
    }

    if (activeHighOrMediumTask && activeHighOrMediumTask.novelId === novelId) {
      activeHighOrMediumTask.aborted = true;
    }
    if (activeRateLimitedTask && activeRateLimitedTask.novelId === novelId) {
      activeRateLimitedTask.aborted = true;
    }

    const isMatchingActive = (): boolean =>
      activeLowNovelId === novelId ||
      activeHighOrMediumTask?.novelId === novelId ||
      activeUpdateNovelId === novelId ||
      activeRateLimitedTask?.novelId === novelId;

    abortActiveIf("cancelled", isMatchingActive);

    const totalRemovedUpdate =
      removedUpdateFromQueue + (isActiveUpdateMatch ? 1 : 0);
    if (totalRemovedUpdate > 0 && isUpdateActive()) {
      updateState.total = Math.max(
        updateState.current,
        updateState.total - totalRemovedUpdate,
      );
      const hasRemainingUpdate =
        updateQueue.length > 0 ||
        (activeUpdateNovelId !== null &&
          activeUpdateNovelId !== novelId &&
          !activeUpdateSupersededByRefresh);
      if (!hasRemainingUpdate) {
        updateState.status = "cancelled";
        updateState.pausedReason = "none";
      }
      emitUpdateProgress();
    }

    if (isMatchingActive() && activeWorkPromise) {
      await activeWorkPromise;
    }

    const pendingEnqueue = pendingEnqueues.get(novelId);
    if (pendingEnqueue) {
      await Promise.allSettled([pendingEnqueue]);
    }
    if (pendingUpdateEnqueue) {
      await Promise.allSettled([pendingUpdateEnqueue]);
    }

    if (!hasHigherPriorityForUpdate()) {
      syncUpdateStatus(false);
    }

    const shouldClearQueue = options?.clearQueue !== false;
    if (shouldClearQueue) {
      await queueRepository.clearNovelQueue(novelId);
      batch?.failedChapterIndexes.clear();
    } else {
      await queueRepository.resetInterruptedToPending(novelId);
    }

    if (batch) {
      emitProgress(batch);
    }
  };

  const cancelAllTasks: CacheScheduler["cancelAllTasks"] = async (options) => {
    globalCancelEpoch += 1;
    cancelQueuedPrefetches();
    cancelQueuedRateLimited();
    updateQueue.length = 0;
    const affectedNovelIds = Array.from(
      new Set([...batches.keys(), ...pendingEnqueues.keys()]),
    );
    for (const batch of batches.values()) {
      batch.remainingChapterIndexes = [];
      batch.status = "cancelled";
      batch.isBatchCaching = false;
      batch.pausedReason = "none";
    }
    lowNovelOrder.length = 0;

    updateState.status = "cancelled";
    updateState.pausedReason = "none";

    if (activeHighOrMediumTask) {
      activeHighOrMediumTask.aborted = true;
    }
    if (activeRateLimitedTask) {
      activeRateLimitedTask.aborted = true;
    }

    abortActiveIf("cancelled", () => true);
    if (activeWorkPromise) {
      await activeWorkPromise;
    }

    if (pendingEnqueues.size > 0) {
      await Promise.allSettled(Array.from(pendingEnqueues.values()));
    }
    if (pendingUpdateEnqueue) {
      await Promise.allSettled([pendingUpdateEnqueue]);
    }

    const shouldClearQueue = options?.clearQueue !== false;
    if (shouldClearQueue) {
      await queueRepository.clearAllQueue();
      for (const batch of batches.values()) {
        batch.failedChapterIndexes.clear();
      }
    } else {
      for (const id of affectedNovelIds) {
        await queueRepository.resetInterruptedToPending(id);
      }
    }

    for (const batch of batches.values()) {
      emitProgress(batch);
    }
    emitUpdateProgress();
  };

  const syncNovelProgress: CacheScheduler["syncNovelProgress"] = async (
    novelId,
  ) => {
    const batch = batches.get(novelId);
    if (!batch) {
      return;
    }

    const [allChapters, queueItems] = await Promise.all([
      chapterRepository.listChaptersByNovelId(novelId),
      queueRepository.listByNovelId(novelId),
    ]);

    const now = Date.now();
    const freshIndexes = new Set(
      allChapters
        .filter((ch) => isChapterFresh(ch, now))
        .map((ch) => ch.chapterIndex),
    );
    const queueByIndex = new Map(
      queueItems.map((item) => [item.chapterIndex, item]),
    );

    for (const idx of Array.from(batch.failedChapterIndexes)) {
      if (freshIndexes.has(idx)) {
        batch.failedChapterIndexes.delete(idx);
      }
    }

    if (batch.isBatchCaching) {
      const nextRemaining = batch.remainingChapterIndexes.filter(
        (idx) => !freshIndexes.has(idx) && queueByIndex.has(idx),
      );
      const removedCount =
        batch.remainingChapterIndexes.length - nextRemaining.length;
      batch.remainingChapterIndexes = nextRemaining;
      if (removedCount > 0) {
        batch.current = Math.min(batch.total, batch.current + removedCount);
      }
      await finalizeBatchCompletedIfDone(batch);
    } else if (batch.status === "paused") {
      const activeQueueCount = queueItems.filter(
        (item) =>
          item.status !== "failed" && !freshIndexes.has(item.chapterIndex),
      ).length;
      const failedCount = batch.failedChapterIndexes.size;
      batch.current = Math.max(
        batch.current,
        Math.min(batch.total, batch.total - activeQueueCount - failedCount),
      );
      if (activeQueueCount === 0 && failedCount === 0) {
        batch.status = "completed";
        await clearCompletedQueueRows(novelId);
      }
    }

    emitProgress(batch);
  };

  const isNovelBatchCaching: CacheScheduler["isNovelBatchCaching"] = (
    novelId,
  ) => {
    const batch = batches.get(novelId);
    return batch?.isBatchCaching === true;
  };

  const getNovelProgress: CacheScheduler["getNovelProgress"] = (novelId) => {
    const batch = batches.get(novelId);
    return batch ? toProgressSnapshot(batch) : null;
  };

  const subscribeProgress: CacheScheduler["subscribeProgress"] = (
    novelId,
    listener,
  ) => {
    let set = listenersByNovel.get(novelId);
    if (!set) {
      set = new Set();
      listenersByNovel.set(novelId, set);
    }
    set.add(listener);
    return () => {
      const existing = listenersByNovel.get(novelId);
      if (!existing) {
        return;
      }
      existing.delete(listener);
      if (existing.size === 0) {
        listenersByNovel.delete(novelId);
      }
    };
  };

  const getUpdateCheckProgress: CacheScheduler["getUpdateCheckProgress"] = () =>
    toUpdateCheckProgress(updateState);

  const subscribeUpdateCheckProgress: CacheScheduler["subscribeUpdateCheckProgress"] =
    (listener) => {
      updateListeners.add(listener);
      return () => {
        updateListeners.delete(listener);
      };
    };

  const subscribeNovelUpdated: CacheScheduler["subscribeNovelUpdated"] = (
    listener,
  ) => {
    novelUpdatedListeners.add(listener);
    return () => {
      novelUpdatedListeners.delete(listener);
    };
  };

  const dispose: CacheScheduler["dispose"] = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    globalCancelEpoch += 1;
    cancelQueuedPrefetches();
    cancelQueuedRateLimited();
    updateQueue.length = 0;
    for (const batch of batches.values()) {
      batch.remainingChapterIndexes = [];
      batch.isBatchCaching = false;
    }
    lowNovelOrder.length = 0;
    updateState.status = "cancelled";
    updateState.pausedReason = "none";
    if (activeHighOrMediumTask) {
      activeHighOrMediumTask.aborted = true;
    }
    if (activeRateLimitedTask) {
      activeRateLimitedTask.aborted = true;
    }
    abortActiveIf("cancelled", () => true);
    listenersByNovel.clear();
    updateListeners.clear();
    novelUpdatedListeners.clear();
  };

  const runRateLimitedTask: CacheScheduler["runRateLimitedTask"] = async <T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options?: { novelId?: string },
  ): Promise<T | null> => {
    if (disposed) {
      return null;
    }

    return await new Promise<T | null>((resolve, reject) => {
      const task: RateLimitedTask = {
        novelId: options?.novelId,
        seq: nextUpdateTierSeq++,
        aborted: false,
        fn,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      rateLimitedQueue.push(task);
      abortActiveIf("preempted", () => activeLowNovelId !== null);
      syncActiveBatchesStatus(true);
      kickWorker();
    });
  };

  return {
    enqueuePrefetch,
    enqueueBatchCache,
    enqueueUpdateCheck,
    refreshNovelIndex,
    getUpdateCheckProgress,
    subscribeUpdateCheckProgress,
    subscribeNovelUpdated,
    pauseNovelTasks,
    cancelNovelTasks,
    cancelAllTasks,
    isNovelBatchCaching,
    getNovelProgress,
    subscribeProgress,
    syncNovelProgress,
    runRateLimitedTask,
    dispose,
  };
}
