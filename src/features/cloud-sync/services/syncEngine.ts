import type { CloudSyncBridge } from "../../../bridges/cloud-sync/types";
import type { HttpClientBridge } from "../../../bridges/http/types";
import type { ParserRegistry } from "../../../parsers/parserRegistry";
import type { ParsedNovelIndex } from "../../../parsers/types";
import { fetchFullNovelIndex } from "../../../parsers/fetchFullNovelIndex";
import type {
  AppSettingsRepository,
  ChapterRepository,
  NovelRecord,
  NovelRepository,
} from "../../../storage/types";
import type { SyncNovelData, YommySyncState } from "../types";
import type { CacheScheduler } from "../../cache/types";
import { isBookmarkAtEnd } from "../../../shared/constants/bookmark";

export interface SyncEngineDependencies {
  bridge: CloudSyncBridge;
  novelRepository: NovelRepository;
  chapterRepository: ChapterRepository;
  appSettingsRepository: AppSettingsRepository;
  parserRegistry: ParserRegistry;
  httpClient: HttpClientBridge;
  cacheScheduler?: CacheScheduler;
}

export interface ParsedNovelUrl {
  siteType: "kakuyomu" | "narou";
  workId: string;
  canonicalUrl: string;
}

/**
 * Pull＆マージ実行結果
 */
export interface PullMergeResult {
  pulled: boolean;
  mergedNovels: number;
}

export interface ReaderConflictCandidate {
  novelId: string;
  remoteChapterIndex: number;
  remoteScrollProgress: number;
  remoteLastReadAt: string | null;
  remoteTotalChapters: number;
  /** ローカル DB 更新前のしおり話数・進捗・最終閲覧日時 */
  localChapterIndex: number | null;
  localScrollProgress: number;
  localLastReadAt: string | null;
}

export type ActiveReaderConflictAction = "apply" | "conflict";

export interface ActiveReaderConflictHandler {
  /** 現在リーダーで開いている作品 ID を返す（対象外・未表示時は null） */
  getActiveNovelId(): string | null;
  /** Stage 1 マージ時にリモートしおりを DB へ即適用してよいか、競合ダイアログ対象かを判定する */
  evaluateRemoteBookmark(
    candidate: ReaderConflictCandidate,
  ): ActiveReaderConflictAction;
  /** Push フラッシュ前にリーダーの未保存しおり進捗を SQLite へ即時永続化する任意フック (R1-15) */
  flushPendingBookmark?: () => Promise<void>;
}

/**
 * オブジェクトおよび子孫のプロパティ名にプロトタイプ汚染の危険性がないか再帰的に検査する
 */
function assertNoPrototypePollution(obj: unknown, path = "root"): void {
  if (typeof obj !== "object" || obj === null) return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      assertNoPrototypePollution(obj[i], `${path}[${i}]`);
    }
    return;
  }
  const keys = Object.getOwnPropertyNames(obj);
  for (const key of keys) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new Error(
        `Prototype pollution detected at ${path}: disallowed key "${key}"`,
      );
    }
    assertNoPrototypePollution(
      (obj as Record<string, unknown>)[key],
      `${path}.${key}`,
    );
  }
}

function selectNewerIsoTimestamp(
  a: string | null,
  b: string | null,
): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * 受信した JSON 文字列またはオブジェクトのスキーマを厳格に検証する
 */
export function validateSyncState(jsonStringOrObj: unknown): YommySyncState {
  let parsed: unknown;
  if (typeof jsonStringOrObj === "string") {
    try {
      parsed = JSON.parse(jsonStringOrObj, (key, value) => {
        if (
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype"
        ) {
          throw new Error(
            `Prototype pollution detected: disallowed key "${key}"`,
          );
        }
        return value;
      });
    } catch (err) {
      if (err instanceof Error && err.message.includes("Prototype pollution")) {
        throw err;
      }
      throw new Error(`Invalid JSON syntax: ${String(err)}`);
    }
  } else {
    parsed = jsonStringOrObj;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid sync state: root must be a non-null object");
  }

  assertNoPrototypePollution(parsed);

  const raw = parsed as Record<string, unknown>;

  if (raw.version !== 1) {
    throw new Error(`Unsupported schema version: ${String(raw.version)}`);
  }

  if (
    typeof raw.lastSyncedAt !== "string" ||
    isNaN(Date.parse(raw.lastSyncedAt))
  ) {
    throw new Error("Invalid lastSyncedAt: must be a valid ISO 8601 string");
  }

  if (
    typeof raw.novels !== "object" ||
    raw.novels === null ||
    Array.isArray(raw.novels)
  ) {
    throw new Error("Invalid novels: must be an object");
  }

  const novels: Record<string, SyncNovelData> = {};
  for (const [novelId, novel] of Object.entries(raw.novels)) {
    if (typeof novel !== "object" || novel === null || Array.isArray(novel)) {
      throw new Error(`Invalid novel entry for key "${novelId}"`);
    }

    const n = novel as Record<string, unknown>;
    if (n.id !== novelId) {
      throw new Error(
        `ID mismatch for novel: expected "${novelId}", got "${String(n.id)}"`,
      );
    }

    if (
      n.siteType !== "kakuyomu" &&
      n.siteType !== "narou" &&
      n.siteType !== "generic"
    ) {
      throw new Error(`Invalid siteType: "${String(n.siteType)}"`);
    }

    if (typeof n.remoteWorkId !== "string" || !n.remoteWorkId) {
      throw new Error("Invalid remoteWorkId: must be a non-empty string");
    }

    if (n.id !== `${n.siteType}:${n.remoteWorkId}`) {
      throw new Error(
        `ID format mismatch for novel: expected "${n.siteType}:${n.remoteWorkId}", got "${String(n.id)}"`,
      );
    }

    if (typeof n.canonicalUrl !== "string" || !n.canonicalUrl) {
      throw new Error("Invalid canonicalUrl: must be a non-empty string");
    }

    if (
      typeof n.title !== "string" ||
      typeof n.author !== "string" ||
      typeof n.synopsis !== "string"
    ) {
      throw new Error("Invalid title, author, or synopsis: must be strings");
    }

    if (
      typeof n.totalChapters !== "number" ||
      !Number.isInteger(n.totalChapters) ||
      n.totalChapters < 0
    ) {
      throw new Error("Invalid totalChapters: must be a non-negative integer");
    }

    if (n.isFavorite !== 0 && n.isFavorite !== 1) {
      throw new Error("Invalid isFavorite: must be 0 or 1");
    }

    if (n.hasNewUpdate !== 0 && n.hasNewUpdate !== 1) {
      throw new Error("Invalid hasNewUpdate: must be 0 or 1");
    }

    if (
      n.latestEpisodePublishedAt !== null &&
      (typeof n.latestEpisodePublishedAt !== "string" ||
        isNaN(Date.parse(n.latestEpisodePublishedAt)))
    ) {
      throw new Error(
        "Invalid latestEpisodePublishedAt: must be null or valid ISO 8601 string",
      );
    }

    if (
      n.bookmarkChapterIndex !== null &&
      (typeof n.bookmarkChapterIndex !== "number" ||
        !Number.isInteger(n.bookmarkChapterIndex) ||
        n.bookmarkChapterIndex < 1)
    ) {
      throw new Error(
        "Invalid bookmarkChapterIndex: must be null or positive integer >= 1",
      );
    }

    if (
      n.bookmarkScrollProgress !== undefined &&
      (typeof n.bookmarkScrollProgress !== "number" ||
        !Number.isFinite(n.bookmarkScrollProgress) ||
        n.bookmarkScrollProgress < 0 ||
        n.bookmarkScrollProgress > 1)
    ) {
      throw new Error(
        "Invalid bookmarkScrollProgress: must be a finite number between 0.0 and 1.0",
      );
    }

    if (
      n.lastReadAt !== null &&
      (typeof n.lastReadAt !== "string" || isNaN(Date.parse(n.lastReadAt)))
    ) {
      throw new Error(
        "Invalid lastReadAt: must be null or valid ISO 8601 string",
      );
    }

    if (
      !Array.isArray(n.readChapterIds) ||
      !n.readChapterIds.every((id) => typeof id === "string")
    ) {
      throw new Error(
        "Invalid readChapterIds: must be an array of string episode IDs",
      );
    }

    if (typeof n.createdAt !== "string" || isNaN(Date.parse(n.createdAt))) {
      throw new Error("Invalid createdAt: must be a valid ISO 8601 string");
    }

    if (typeof n.updatedAt !== "string" || isNaN(Date.parse(n.updatedAt))) {
      throw new Error("Invalid updatedAt: must be a valid ISO 8601 string");
    }

    novels[novelId] = n as unknown as SyncNovelData;
  }

  if (
    typeof raw.deletedNovels !== "object" ||
    raw.deletedNovels === null ||
    Array.isArray(raw.deletedNovels)
  ) {
    throw new Error("Invalid deletedNovels: must be an object");
  }

  const deletedNovels: Record<string, string> = {};
  for (const [novelId, deletedAt] of Object.entries(raw.deletedNovels)) {
    if (
      typeof novelId !== "string" ||
      !novelId.trim() ||
      typeof deletedAt !== "string" ||
      isNaN(Date.parse(deletedAt))
    ) {
      throw new Error(
        `Invalid deletedNovels entry for "${novelId}": key must be non-empty and deletedAt must be a valid ISO 8601 string`,
      );
    }
    // novels と deletedNovels の双方に同一キーが存在する場合のタイムスタンプ競合調停:
    // novels[novelId].createdAt > deletedAt の場合は削除後の明示的な再登録が新しいため deletedNovels から除外
    // deletedAt >= novels[novelId].createdAt の場合は削除の方が新しいため novels から除去して deletedNovels を優先 (R1-05)
    if (novels[novelId]) {
      const createdAtMs = Date.parse(novels[novelId].createdAt);
      const deletedAtMs = Date.parse(deletedAt);
      if (createdAtMs > deletedAtMs) {
        continue;
      }
      delete novels[novelId];
    }
    deletedNovels[novelId] = deletedAt;
  }

  return {
    version: 1,
    lastSyncedAt: raw.lastSyncedAt as string,
    novels,
    deletedNovels,
  };
}

/**
 * 小説 URL のホワイトリスト検証（SSRF 防止）
 */
export function parseNovelUrl(url: string): ParsedNovelUrl | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === "kakuyomu.jp" || hostname === "www.kakuyomu.jp") {
      const match = parsed.pathname.match(/^\/works\/(\d+)\/?$/);
      if (!match) {
        return null;
      }
      return {
        siteType: "kakuyomu",
        workId: match[1],
        canonicalUrl: `https://kakuyomu.jp/works/${match[1]}`,
      };
    }
    if (hostname === "ncode.syosetu.com") {
      const match = parsed.pathname.match(/^\/(n\d+[a-z0-9]*)\/?$/i);
      if (!match) {
        return null;
      }
      const lowerNcode = match[1].toLowerCase();
      return {
        siteType: "narou",
        workId: lowerNcode,
        canonicalUrl: `https://ncode.syosetu.com/${lowerNcode}/`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * エラーが 401 Unauthorized に該当するか判定する (R1-13)
 */
export function isUnauthorizedError(err: unknown): boolean {
  if (!err) return false;
  if (
    typeof err === "object" &&
    "status" in err &&
    (err as { status: number }).status === 401
  ) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return (
    /\b401\s+Unauthorized\b/i.test(message) ||
    /\bHTTP\s+401\b/i.test(message) ||
    /\bstatus(?:\s*code)?\s*[:=]?\s*401\b/i.test(message) ||
    /\bUnauthorized\b/i.test(message)
  );
}

type PendingConflictBookmarkKind =
  "reader_conflict" | "out_of_range_provisional";

interface PendingConflictBookmark {
  kind: PendingConflictBookmarkKind;
  bookmarkChapterIndex: number;
  bookmarkScrollProgress: number;
  lastReadAt: string | null;
  totalChapters: number;
}

interface DeferredTocTarget {
  novelId: string;
  remoteNovel: SyncNovelData;
  kind: "new" | "existing";
}

interface Stage1Result {
  appliedLocalChangesCount: number;
  deferredTocTargets: DeferredTocTarget[];
}

interface PullStage1Outcome {
  result: PullMergeResult;
  deferredTocTargets: DeferredTocTarget[];
}

/**
 * クラウド同期エンジン
 */
export class SyncEngine {
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private hasUnsyncedChanges = false;
  private pendingPromise: Promise<void> | null = null;
  private pendingResolve: (() => void) | null = null;
  private pendingReject: ((err: unknown) => void) | null = null;

  private activeOperations = 0;
  private syncLock: Promise<void> = Promise.resolve();
  private activeSync: Promise<PullMergeResult> | null = null;
  private activeFlushPromise: Promise<void> | null = null;
  private pullCompletedListeners = new Set<(result: PullMergeResult) => void>();
  private activeReaderHandler: ActiveReaderConflictHandler | null = null;
  private pendingConflictBookmarks = new Map<string, PendingConflictBookmark>();
  private inFlightStage2Tasks = new Map<string, Promise<boolean>>();
  private lastPullCompletedAt: number | null = null;

  constructor(private readonly deps: SyncEngineDependencies) {}

  get isSyncing(): boolean {
    return this.activeOperations > 0;
  }

  /**
   * pullAndMerge の正常終了時に呼ばれるリスナーを登録し、解除関数を返す。
   */
  subscribePullCompleted(
    listener: (result: PullMergeResult) => void,
  ): () => void {
    this.pullCompletedListeners.add(listener);
    return () => {
      this.pullCompletedListeners.delete(listener);
    };
  }

  registerActiveReaderHandler(
    handler: ActiveReaderConflictHandler,
  ): () => void {
    this.activeReaderHandler = handler;
    return () => {
      if (this.activeReaderHandler === handler) {
        this.activeReaderHandler = null;
      }
    };
  }

  clearPendingConflictBookmark(novelId: string): void {
    this.pendingConflictBookmarks.delete(novelId);
  }

  getLastPullCompletedAt(): number | null {
    return this.lastPullCompletedAt;
  }

  private parseTimestamp(iso: string | null): number {
    if (!iso) return 0;
    const parsed = Date.parse(iso);
    return Number.isNaN(parsed) ? 0 : parsed;
  }

  private isSamePendingBookmark(
    a: PendingConflictBookmark | undefined,
    b: PendingConflictBookmark,
  ): boolean {
    return (
      a !== undefined &&
      a.kind === b.kind &&
      a.bookmarkChapterIndex === b.bookmarkChapterIndex &&
      a.bookmarkScrollProgress === b.bookmarkScrollProgress &&
      a.lastReadAt === b.lastReadAt &&
      a.totalChapters === b.totalChapters
    );
  }

  private isOutOfRangeProvisionalSuperseded(
    pending: PendingConflictBookmark | undefined,
    localLastReadMs: number,
  ): boolean {
    return (
      pending?.kind === "out_of_range_provisional" &&
      localLastReadMs > this.parseTimestamp(pending.lastReadAt)
    );
  }

  private notifyPullCompleted(result: PullMergeResult): void {
    for (const listener of Array.from(this.pullCompletedListeners)) {
      try {
        listener(result);
      } catch (err) {
        console.warn("[SyncEngine] Pull completion listener failed:", err);
      }
    }
  }

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previousLock = this.syncLock;
    let release: () => void;
    this.syncLock = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previousLock;

    this.activeOperations++;
    try {
      return await fn();
    } finally {
      this.activeOperations--;
      release!();
    }
  }

  private async runExclusiveAbortable<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | null> {
    if (!signal) {
      return this.runExclusive(fn);
    }
    if (signal.aborted) {
      return null;
    }

    const previousLock = this.syncLock;
    let release!: () => void;
    this.syncLock = new Promise<void>((resolve) => {
      release = resolve;
    });

    let onAbort!: () => void;
    const abortPromise = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([previousLock, abortPromise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }

    if (signal.aborted) {
      void previousLock.then(release);
      return null;
    }

    this.activeOperations++;
    try {
      return await fn();
    } finally {
      this.activeOperations--;
      release();
    }
  }

  private async handleUnauthorized(err: unknown): Promise<void> {
    if (isUnauthorizedError(err)) {
      this.hasUnsyncedChanges = false;
      await this.deps.bridge.signOut();
      await this.deps.appSettingsRepository.setCloudSyncAccountEmail?.(null);
    }
  }

  private extractPendingHandlers(): {
    resolve: (() => void) | null;
    reject: ((err: unknown) => void) | null;
  } {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const resolve = this.pendingResolve;
    const reject = this.pendingReject;
    this.pendingPromise = null;
    this.pendingResolve = null;
    this.pendingReject = null;
    return { resolve, reject };
  }

  private async propagateTombstones(
    deletedNovels: Record<string, string>,
    remoteNovels?: Record<string, SyncNovelData>,
  ): Promise<number> {
    let deletedCount = 0;
    for (const [novelId, deletedAtStr] of Object.entries(deletedNovels)) {
      const remoteDeletedAt = Date.parse(deletedAtStr);
      if (remoteNovels && remoteNovels[novelId]) {
        const remoteNovelCreatedAt = Date.parse(
          remoteNovels[novelId].createdAt,
        );
        if (remoteNovelCreatedAt > remoteDeletedAt) {
          continue; // リモート再登録作品と判定してローカル削除伝播をスキップ (R1-05)
        }
      }
      const localNovel = await this.deps.novelRepository.getNovelById(novelId);
      if (localNovel) {
        const localCreated = Date.parse(localNovel.createdAt);
        if (remoteDeletedAt >= localCreated) {
          this.pendingConflictBookmarks.delete(novelId);
          await this.deps.novelRepository.deleteNovel(novelId, remoteDeletedAt);
          deletedCount++;
        }
      }
    }
    return deletedCount;
  }

  private async fetchVerifiedNovelIndex(
    canonicalUrl: string,
    expectedSiteType: string,
    expectedWorkId: string,
    signal?: AbortSignal,
  ): Promise<ParsedNovelIndex | null> {
    const parsedUrl = parseNovelUrl(canonicalUrl);
    if (
      !parsedUrl ||
      parsedUrl.workId !== expectedWorkId ||
      parsedUrl.siteType !== expectedSiteType
    ) {
      return null;
    }

    const parser = this.deps.parserRegistry.getParser(parsedUrl.canonicalUrl);
    if (!parser) {
      return null;
    }

    if (signal) {
      return fetchFullNovelIndex(
        this.deps.httpClient,
        parser,
        parsedUrl.canonicalUrl,
        { signal },
      );
    }

    return fetchFullNovelIndex(
      this.deps.httpClient,
      parser,
      parsedUrl.canonicalUrl,
    );
  }

  private async saveNewNovelFromIndex(
    novelId: string,
    remoteNovel: SyncNovelData,
    parsedIndex: ParsedNovelIndex,
  ): Promise<void> {
    await this.deps.novelRepository.upsertNovelWithToc(
      parsedIndex,
      new Date().toISOString(),
    );

    if (remoteNovel.bookmarkChapterIndex !== null) {
      const remoteProgress = remoteNovel.bookmarkScrollProgress ?? 0.0;
      const shouldAutoAdvance =
        remoteNovel.totalChapters > 0 &&
        remoteNovel.bookmarkChapterIndex === remoteNovel.totalChapters &&
        isBookmarkAtEnd(remoteProgress) &&
        parsedIndex.chapters.length > remoteNovel.totalChapters;
      const targetChapterIndex = shouldAutoAdvance
        ? remoteNovel.totalChapters + 1
        : remoteNovel.bookmarkChapterIndex;
      const targetProgress = shouldAutoAdvance ? 0.0 : remoteProgress;
      await this.deps.novelRepository.updateBookmark(
        novelId,
        targetChapterIndex,
        targetProgress,
      );
    }

    // 新規取込時にお気に入り、最終読了日時、登録日時、および更新日時を復元 (R1-12, R1-19, R2-02)
    await this.deps.novelRepository.updateSyncMetadata?.(novelId, {
      isFavorite: remoteNovel.isFavorite === 1,
      lastReadAt: remoteNovel.lastReadAt,
      createdAt: remoteNovel.createdAt,
      updatedAt: remoteNovel.updatedAt,
    });

    if (remoteNovel.readChapterIds.length > 0) {
      const chapters =
        await this.deps.chapterRepository.listChaptersByNovelId(novelId);
      const readSet = new Set(remoteNovel.readChapterIds);
      for (const ch of chapters) {
        if (readSet.has(ch.remoteChapterId)) {
          await this.deps.chapterRepository.markChapterRead(
            novelId,
            ch.chapterIndex,
            true,
          );
        }
      }
    }
  }

  private async applyExistingNovelFields(
    novelId: string,
    remoteNovel: SyncNovelData,
    currentLocalNovel: NovelRecord,
    chapters: Awaited<ReturnType<ChapterRepository["listChaptersByNovelId"]>>,
    skipBookmark: boolean,
    source: "pull" | "push",
  ): Promise<number> {
    let changes = 0;

    // 1. お気に入りおよび更新日時の LWW 判定
    const isRemoteUpdatedNewer =
      this.parseTimestamp(remoteNovel.updatedAt) >
      this.parseTimestamp(currentLocalNovel.updatedAt);

    // 2. 既存作品のしおり・ActiveReaderConflictHandler 判定
    if (!skipBookmark) {
      const localChapterIndexSet = new Set(
        chapters.map((ch) => ch.chapterIndex),
      );
      const isBookmarkChapterInLocal =
        remoteNovel.bookmarkChapterIndex === null ||
        (remoteNovel.bookmarkChapterIndex <= currentLocalNovel.totalChapters &&
          localChapterIndexSet.has(remoteNovel.bookmarkChapterIndex));
      const remoteLastRead = this.parseTimestamp(remoteNovel.lastReadAt);
      const localLastRead = this.parseTimestamp(currentLocalNovel.lastReadAt);
      const isRemoteReadNewer = remoteLastRead > localLastRead;
      const isActiveInReader =
        this.activeReaderHandler?.getActiveNovelId() === novelId;

      let conflictDetected = false;
      if (isActiveInReader && remoteNovel.bookmarkChapterIndex !== null) {
        const action = this.activeReaderHandler!.evaluateRemoteBookmark({
          novelId,
          remoteChapterIndex: remoteNovel.bookmarkChapterIndex,
          remoteScrollProgress: remoteNovel.bookmarkScrollProgress ?? 0.0,
          remoteLastReadAt: remoteNovel.lastReadAt,
          remoteTotalChapters: remoteNovel.totalChapters,
          localChapterIndex: currentLocalNovel.bookmarkChapterIndex,
          localScrollProgress: currentLocalNovel.bookmarkScrollProgress,
          localLastReadAt: currentLocalNovel.lastReadAt,
        });
        if (action === "conflict") {
          conflictDetected = true;
          const nextPending: PendingConflictBookmark = {
            kind: "reader_conflict",
            bookmarkChapterIndex: remoteNovel.bookmarkChapterIndex,
            bookmarkScrollProgress: remoteNovel.bookmarkScrollProgress ?? 0.0,
            lastReadAt: remoteNovel.lastReadAt,
            totalChapters: remoteNovel.totalChapters,
          };
          const prevPending = this.pendingConflictBookmarks.get(novelId);
          this.pendingConflictBookmarks.set(novelId, nextPending);
          if (!this.isSamePendingBookmark(prevPending, nextPending)) {
            changes++;
          }
        }
      }

      if (!conflictDetected) {
        if (isRemoteReadNewer) {
          if (
            remoteNovel.bookmarkChapterIndex !== null &&
            !isBookmarkChapterInLocal
          ) {
            // 範囲外リモートしおりを Stage 2 完了前の Trailing Push / hidden flush から暫定保護する
            // 同一作品に既に reader_conflict が登録されている場合は格下げしない (R1-02)
            const prevPending = this.pendingConflictBookmarks.get(novelId);
            const nextKind: PendingConflictBookmarkKind =
              prevPending?.kind === "reader_conflict"
                ? "reader_conflict"
                : "out_of_range_provisional";
            this.pendingConflictBookmarks.set(novelId, {
              kind: nextKind,
              bookmarkChapterIndex: remoteNovel.bookmarkChapterIndex,
              bookmarkScrollProgress: remoteNovel.bookmarkScrollProgress ?? 0.0,
              lastReadAt: remoteNovel.lastReadAt,
              totalChapters: remoteNovel.totalChapters,
            });
          } else {
            if (remoteNovel.bookmarkChapterIndex !== null) {
              const remoteProgress = remoteNovel.bookmarkScrollProgress;
              const shouldAutoAdvance =
                remoteNovel.totalChapters > 0 &&
                remoteNovel.bookmarkChapterIndex ===
                  remoteNovel.totalChapters &&
                remoteProgress !== undefined &&
                isBookmarkAtEnd(remoteProgress) &&
                currentLocalNovel.totalChapters > remoteNovel.totalChapters;

              if (shouldAutoAdvance) {
                await this.deps.novelRepository.updateBookmark(
                  novelId,
                  remoteNovel.totalChapters + 1,
                  0.0,
                );
              } else if (
                remoteNovel.bookmarkChapterIndex !==
                currentLocalNovel.bookmarkChapterIndex
              ) {
                await this.deps.novelRepository.updateBookmark(
                  novelId,
                  remoteNovel.bookmarkChapterIndex,
                  remoteProgress ?? 0.0,
                );
              } else if (
                remoteProgress !== undefined &&
                remoteProgress !== currentLocalNovel.bookmarkScrollProgress
              ) {
                await this.deps.novelRepository.updateBookmark(
                  novelId,
                  remoteNovel.bookmarkChapterIndex,
                  remoteProgress,
                );
              }
            }
            // updateBookmark による lastReadAt のローカル現在時刻上書きを防ぎ、リモートの lastReadAt を復元 (R1-07)
            await this.deps.novelRepository.updateSyncMetadata?.(novelId, {
              lastReadAt: remoteNovel.lastReadAt,
            });
            this.pendingConflictBookmarks.delete(novelId);
            changes++;
          }
        } else if (
          (source === "pull" &&
            !isActiveInReader &&
            (remoteNovel.bookmarkChapterIndex === null ||
              isBookmarkChapterInLocal) &&
            this.pendingConflictBookmarks.has(novelId)) ||
          this.isOutOfRangeProvisionalSuperseded(
            this.pendingConflictBookmarks.get(novelId),
            localLastRead,
          )
        ) {
          // 非アクティブ状態の Pull Stage 1 でローカル最新を正として通常 LWW 精算完了したか、
          // 範囲外暫定保護（out_of_range_provisional）よりローカル読書が進行したため保護を解除 (R1-02)
          // （reader_conflict は source === "push" ではアンマウント直後 Push によるリモート上書き防止のため保持する）
          this.pendingConflictBookmarks.delete(novelId);
        }
      }
    }

    // 3. リモートの updatedAt が新しい場合（LWW）、isFavorite と updatedAt を反映
    if (isRemoteUpdatedNewer) {
      await this.deps.novelRepository.updateSyncMetadata?.(novelId, {
        isFavorite: remoteNovel.isFavorite === 1,
        updatedAt: remoteNovel.updatedAt,
      });
      changes++;
    }

    // 4. 既読エピソードの和集合マージ
    const remoteReadSet = new Set(remoteNovel.readChapterIds);
    for (const ch of chapters) {
      if (!ch.isRead && remoteReadSet.has(ch.remoteChapterId)) {
        await this.deps.chapterRepository.markChapterRead(
          novelId,
          ch.chapterIndex,
          true,
        );
        changes++;
      }
    }

    return changes;
  }

  private async isBlockedByLocalTombstone(
    novelId: string,
    remoteNovel: SyncNovelData,
    localTombstoneMap: Map<string, number>,
  ): Promise<boolean> {
    const localDeletedAt = localTombstoneMap.get(novelId);
    if (localDeletedAt === undefined) {
      return false;
    }
    const remoteCreatedAt = Date.parse(remoteNovel.createdAt);
    return isNaN(remoteCreatedAt) || localDeletedAt >= remoteCreatedAt;
  }

  private async applyRemoteStateStage1(
    remoteState: YommySyncState,
    source: "pull" | "push",
  ): Promise<Stage1Result> {
    // 1. Tombstone 削除伝播（Remote -> Local）
    const deletedCount = await this.propagateTombstones(
      remoteState.deletedNovels,
      remoteState.novels,
    );

    const localTombstones =
      (await this.deps.novelRepository.getDeletedNovels?.()) ?? [];
    const localTombstoneMap = new Map(
      localTombstones.map((t) => [t.id, t.deletedAt]),
    );

    const deferredTocTargets: DeferredTocTarget[] = [];
    let appliedLocalChangesCount = deletedCount;

    // 2. Stage 1（外部 HTTP 通信 0 回）で既存作品反映・競合判定・deferred 収集
    for (const [novelId, remoteNovel] of Object.entries(remoteState.novels)) {
      try {
        if (
          await this.isBlockedByLocalTombstone(
            novelId,
            remoteNovel,
            localTombstoneMap,
          )
        ) {
          this.pendingConflictBookmarks.delete(novelId);
          continue;
        }

        const localNovel =
          await this.deps.novelRepository.getNovelById(novelId);
        if (!localNovel) {
          deferredTocTargets.push({ novelId, remoteNovel, kind: "new" });
          continue;
        }

        const chapters =
          await this.deps.chapterRepository.listChaptersByNovelId(novelId);
        const localChapterIdSet = new Set(
          chapters.map((ch) => ch.remoteChapterId),
        );
        const localChapterIndexSet = new Set(
          chapters.map((ch) => ch.chapterIndex),
        );
        const isBookmarkChapterInLocal =
          remoteNovel.bookmarkChapterIndex === null ||
          (remoteNovel.bookmarkChapterIndex <= localNovel.totalChapters &&
            localChapterIndexSet.has(remoteNovel.bookmarkChapterIndex));
        const needsTocRefresh =
          remoteNovel.totalChapters > localNovel.totalChapters ||
          !isBookmarkChapterInLocal ||
          remoteNovel.readChapterIds.some((id) => !localChapterIdSet.has(id));

        appliedLocalChangesCount += await this.applyExistingNovelFields(
          novelId,
          remoteNovel,
          localNovel,
          chapters,
          false,
          source,
        );

        if (needsTocRefresh) {
          deferredTocTargets.push({ novelId, remoteNovel, kind: "existing" });
        }
      } catch (err) {
        console.warn(
          `[SyncEngine] Failed to merge novel ${novelId}, skipping:`,
          err,
        );
      }
    }

    // 3. 現存作品の古いローカル Tombstone を清掃
    const localNovels = await this.deps.novelRepository.listNovels();
    if (localNovels.length > 0) {
      await this.deps.novelRepository.purgeDeletedNovels?.(
        localNovels.map((n) => n.id),
      );
    }

    return { appliedLocalChangesCount, deferredTocTargets };
  }

  private async isTargetBlockedByLocalTombstone(
    target: DeferredTocTarget,
  ): Promise<boolean> {
    const tombstones =
      (await this.deps.novelRepository.getDeletedNovels?.()) ?? [];
    const tombstoneMap = new Map(tombstones.map((t) => [t.id, t.deletedAt]));
    if (
      await this.isBlockedByLocalTombstone(
        target.novelId,
        target.remoteNovel,
        tombstoneMap,
      )
    ) {
      this.pendingConflictBookmarks.delete(target.novelId);
      return true;
    }
    return false;
  }

  private async applyStage2ReconciledFields(
    target: DeferredTocTarget,
    reloaded: NovelRecord,
    source: "pull" | "push",
  ): Promise<number> {
    const chapters = await this.deps.chapterRepository.listChaptersByNovelId(
      target.novelId,
    );
    const pending = this.pendingConflictBookmarks.get(target.novelId);
    const isOlderThanPending =
      pending !== undefined &&
      this.parseTimestamp(pending.lastReadAt) >
        this.parseTimestamp(target.remoteNovel.lastReadAt);
    const isOlderThanLocal =
      this.parseTimestamp(reloaded.lastReadAt) >
      this.parseTimestamp(target.remoteNovel.lastReadAt);

    if (
      this.isOutOfRangeProvisionalSuperseded(
        pending,
        this.parseTimestamp(reloaded.lastReadAt),
      )
    ) {
      // HTTP 待機中にローカル読書が進んだ場合は範囲外暫定保護を解除し、後続 Push の巻き戻しを防止 (R1-02)
      this.pendingConflictBookmarks.delete(target.novelId);
    }

    const isActiveInReader =
      this.activeReaderHandler?.getActiveNovelId() === target.novelId;
    const skipBookmark =
      isOlderThanPending || (isOlderThanLocal && isActiveInReader);

    return this.applyExistingNovelFields(
      target.novelId,
      target.remoteNovel,
      reloaded,
      chapters,
      skipBookmark,
      source,
    );
  }

  private async reconcileJoinedStage2Target(
    target: DeferredTocTarget,
    source: "pull" | "push",
  ): Promise<boolean> {
    try {
      return await this.runExclusive(async () => {
        if (await this.isTargetBlockedByLocalTombstone(target)) {
          return false;
        }

        const currentLocal = await this.deps.novelRepository.getNovelById(
          target.novelId,
        );
        if (!currentLocal) {
          this.pendingConflictBookmarks.delete(target.novelId);
          return false;
        }

        const applied = await this.applyStage2ReconciledFields(
          target,
          currentLocal,
          source,
        );
        return applied > 0;
      });
    } catch (err) {
      console.warn(
        `[SyncEngine] Stage 2 joined reconciliation failed for novel ${target.novelId}, skipping:`,
        err,
      );
      return false;
    }
  }

  private async runSingleStage2Target(
    target: DeferredTocTarget,
    source: "pull" | "push",
  ): Promise<boolean> {
    try {
      const executeFetch = async (
        signal?: AbortSignal,
      ): Promise<ParsedNovelIndex | null> => {
        const stillValid = await this.runExclusiveAbortable(async () => {
          if (await this.isTargetBlockedByLocalTombstone(target)) {
            return false;
          }
          if (target.kind === "existing") {
            const cur = await this.deps.novelRepository.getNovelById(
              target.novelId,
            );
            return cur !== null;
          }
          return true;
        }, signal);

        if (!stillValid || signal?.aborted) {
          return null;
        }

        return this.fetchVerifiedNovelIndex(
          target.remoteNovel.canonicalUrl,
          target.remoteNovel.siteType,
          target.remoteNovel.remoteWorkId,
          signal,
        );
      };

      const parsedIndex = this.deps.cacheScheduler
        ? await this.deps.cacheScheduler.runRateLimitedTask(
            (signal) => executeFetch(signal),
            { novelId: target.novelId },
          )
        : await executeFetch();

      if (!parsedIndex) {
        return false;
      }

      return await this.runExclusive(async () => {
        if (await this.isTargetBlockedByLocalTombstone(target)) {
          return false;
        }

        const currentLocal = await this.deps.novelRepository.getNovelById(
          target.novelId,
        );
        if (target.kind === "new" && !currentLocal) {
          await this.saveNewNovelFromIndex(
            target.novelId,
            target.remoteNovel,
            parsedIndex,
          );
          return true;
        }

        if (!currentLocal) {
          this.pendingConflictBookmarks.delete(target.novelId);
          return false;
        }

        const upserted = await this.deps.novelRepository.upsertNovelWithToc(
          parsedIndex,
          new Date().toISOString(),
          { updateOnly: true },
        );
        const reloaded =
          upserted ??
          (await this.deps.novelRepository.getNovelById(target.novelId));
        if (!reloaded) {
          this.pendingConflictBookmarks.delete(target.novelId);
          return false;
        }

        await this.applyStage2ReconciledFields(target, reloaded, source);
        return true;
      });
    } catch (err) {
      console.warn(
        `[SyncEngine] Stage 2 TOC sync failed for novel ${target.novelId}, skipping:`,
        err,
      );
      return false;
    }
  }

  private async runStage2DeferredTocTargets(
    targets: DeferredTocTarget[],
    source: "pull" | "push",
  ): Promise<void> {
    let stage2MergedCount = 0;

    for (const target of targets) {
      const existingTask = this.inFlightStage2Tasks.get(target.novelId);
      if (existingTask) {
        if (source === "pull") {
          const merged = await existingTask;
          if (merged) {
            const appliedAny = await this.reconcileJoinedStage2Target(
              target,
              source,
            );
            if (appliedAny) {
              stage2MergedCount++;
            }
          }
        }
        continue;
      }

      const taskPromise = this.runSingleStage2Target(target, source).finally(
        () => {
          this.inFlightStage2Tasks.delete(target.novelId);
        },
      );
      this.inFlightStage2Tasks.set(target.novelId, taskPromise);

      const merged = await taskPromise;
      if (merged) {
        stage2MergedCount++;
      }
    }

    if (stage2MergedCount > 0) {
      await this.runExclusive(async () => {
        const localNovels = await this.deps.novelRepository.listNovels();
        if (localNovels.length > 0) {
          await this.deps.novelRepository.purgeDeletedNovels?.(
            localNovels.map((n) => n.id),
          );
        }
      });
      this.notifyPullCompleted({
        pulled: true,
        mergedNovels: stage2MergedCount,
      });
    }
  }

  private async doPullAndMergeStage1(): Promise<PullStage1Outcome> {
    const authState = await this.deps.bridge.getAuthState();
    if (authState.status !== "connected") {
      this.hasUnsyncedChanges = false;
      const result: PullMergeResult = { pulled: false, mergedNovels: 0 };
      this.notifyPullCompleted(result);
      return { result, deferredTocTargets: [] };
    }

    let rawContent: string | null;
    try {
      rawContent = await this.deps.bridge.pullFile();
    } catch (err) {
      await this.handleUnauthorized(err);
      throw err;
    }

    if (rawContent === null) {
      this.lastPullCompletedAt = Date.now();
      const result: PullMergeResult = { pulled: false, mergedNovels: 0 };
      this.notifyPullCompleted(result);
      return { result, deferredTocTargets: [] };
    }

    const remoteState = validateSyncState(rawContent);
    const { deferredTocTargets } = await this.applyRemoteStateStage1(
      remoteState,
      "pull",
    );

    const now = Date.now();
    this.lastPullCompletedAt = now;
    await this.deps.appSettingsRepository.setCloudSyncLastSyncedAt?.(now);

    const result: PullMergeResult = {
      pulled: true,
      mergedNovels: Object.keys(remoteState.novels).length,
    };
    this.notifyPullCompleted(result);
    return { result, deferredTocTargets };
  }

  async pullAndMerge(): Promise<PullMergeResult> {
    const { result, deferredTocTargets } = await this.runExclusive(() =>
      this.doPullAndMergeStage1(),
    );

    if (deferredTocTargets.length > 0) {
      await this.runStage2DeferredTocTargets(deferredTocTargets, "pull");
    }

    // 未同期のローカル変更が残っている場合（タイマー保留中や前回オフライン失敗後）、Pull マージ後に追撃 Push を実行する (R1-23)
    if (this.hasUnsyncedChanges) {
      const { resolve } = this.extractPendingHandlers();
      try {
        await this.pushCurrentState();
      } catch (err) {
        // オフライン等の Push 失敗時は hasUnsyncedChanges を保持し pullAndMerge 自体は失敗させない
        console.warn(
          "[SyncEngine] pullAndMerge 後の保留 Push に失敗しました:",
          err,
        );
      } finally {
        if (resolve) resolve();
      }
    }
    return result;
  }

  private async buildSyncNovels(): Promise<Record<string, SyncNovelData>> {
    const novels = await this.deps.novelRepository.listNovels();
    const syncNovels: Record<string, SyncNovelData> = {};

    for (const n of novels) {
      const full = await this.deps.novelRepository.getNovelById(n.id);
      if (!full) continue;

      const chapters = await this.deps.chapterRepository.listChaptersByNovelId(
        n.id,
      );
      const readChapterIds = chapters
        .filter((c) => c.isRead)
        .map((c) => c.remoteChapterId);

      syncNovels[n.id] = {
        id: full.id,
        siteType: full.siteType,
        remoteWorkId: full.remoteWorkId,
        canonicalUrl: full.canonicalUrl,
        title: full.title,
        author: full.author,
        synopsis: full.synopsis,
        totalChapters: full.totalChapters,
        isFavorite: full.isFavorite ? 1 : 0,
        hasNewUpdate: full.hasNewUpdate ? 1 : 0,
        latestEpisodePublishedAt: full.latestEpisodePublishedAt ?? null,
        bookmarkChapterIndex: full.bookmarkChapterIndex,
        bookmarkScrollProgress: full.bookmarkScrollProgress,
        lastReadAt: full.lastReadAt,
        readChapterIds,
        createdAt: full.createdAt,
        updatedAt: full.updatedAt,
      };
    }
    return syncNovels;
  }

  private buildMergedSyncNovels(
    localNovels: Record<string, SyncNovelData>,
    localTombstoneMap: Map<string, number>,
    remoteState: YommySyncState | null,
  ): Record<string, SyncNovelData> {
    const merged: Record<string, SyncNovelData> = { ...localNovels };
    if (remoteState) {
      // リモート Tombstone に存在する作品がローカルに残っている場合、削除優先なら除外 (R1-43)
      for (const [id, deletedAtStr] of Object.entries(
        remoteState.deletedNovels,
      )) {
        if (merged[id]) {
          const remoteDeletedAt = Date.parse(deletedAtStr);
          const localCreatedAt = Date.parse(merged[id].createdAt);
          if (remoteDeletedAt >= localCreatedAt) {
            delete merged[id];
          }
        }
      }

      for (const [id, remoteNovel] of Object.entries(remoteState.novels)) {
        const localDeletedAt = localTombstoneMap.get(id);
        if (localDeletedAt !== undefined) {
          const remoteCreatedAt = Date.parse(remoteNovel.createdAt);
          if (isNaN(remoteCreatedAt) || localDeletedAt >= remoteCreatedAt) {
            continue;
          }
        }
        const local = merged[id];
        if (!local) {
          merged[id] = remoteNovel;
        } else {
          const localLastRead = local.lastReadAt
            ? Date.parse(local.lastReadAt)
            : 0;
          const remoteLastRead = remoteNovel.lastReadAt
            ? Date.parse(remoteNovel.lastReadAt)
            : 0;
          const isRemoteReadNewer = remoteLastRead > localLastRead;
          const isRemoteUpdateNewer =
            Date.parse(remoteNovel.updatedAt) > Date.parse(local.updatedAt);

          const mergedTotalChapters = Math.max(
            local.totalChapters,
            remoteNovel.totalChapters,
          );
          const useRemoteBookmark =
            isRemoteReadNewer && remoteNovel.bookmarkChapterIndex !== null;
          const bookmarkWinner = useRemoteBookmark ? remoteNovel : local;
          const baseBookmarkChapterIndex = bookmarkWinner.bookmarkChapterIndex;
          const baseBookmarkScrollProgress = useRemoteBookmark
            ? remoteNovel.bookmarkScrollProgress !== undefined
              ? remoteNovel.bookmarkScrollProgress
              : remoteNovel.bookmarkChapterIndex === local.bookmarkChapterIndex
                ? local.bookmarkScrollProgress
                : 0.0
            : local.bookmarkScrollProgress;
          const shouldAutoAdvance =
            bookmarkWinner.totalChapters > 0 &&
            baseBookmarkChapterIndex === bookmarkWinner.totalChapters &&
            bookmarkWinner.bookmarkScrollProgress !== undefined &&
            isBookmarkAtEnd(bookmarkWinner.bookmarkScrollProgress) &&
            mergedTotalChapters > bookmarkWinner.totalChapters;

          merged[id] = {
            ...local,
            totalChapters: mergedTotalChapters,
            latestEpisodePublishedAt: selectNewerIsoTimestamp(
              local.latestEpisodePublishedAt,
              remoteNovel.latestEpisodePublishedAt,
            ),
            readChapterIds: Array.from(
              new Set([...local.readChapterIds, ...remoteNovel.readChapterIds]),
            ),
            lastReadAt: isRemoteReadNewer
              ? remoteNovel.lastReadAt
              : local.lastReadAt,
            bookmarkChapterIndex: shouldAutoAdvance
              ? bookmarkWinner.totalChapters + 1
              : baseBookmarkChapterIndex,
            bookmarkScrollProgress: shouldAutoAdvance
              ? 0.0
              : baseBookmarkScrollProgress,
            updatedAt: isRemoteUpdateNewer
              ? remoteNovel.updatedAt
              : local.updatedAt,
            isFavorite: isRemoteUpdateNewer
              ? remoteNovel.isFavorite
              : local.isFavorite,
          };
        }
      }
    }
    for (const [id, pending] of Array.from(
      this.pendingConflictBookmarks.entries(),
    )) {
      if (
        localNovels[id] &&
        this.isOutOfRangeProvisionalSuperseded(
          pending,
          this.parseTimestamp(localNovels[id].lastReadAt),
        )
      ) {
        // 範囲外暫定保護より新しいローカル読書進捗が存在するため暫定保護を解除してローカル最新を Push (R1-02)
        this.pendingConflictBookmarks.delete(id);
        continue;
      }
      if (merged[id]) {
        merged[id] = {
          ...merged[id],
          totalChapters: Math.max(
            merged[id].totalChapters,
            pending.totalChapters,
          ),
          bookmarkChapterIndex: pending.bookmarkChapterIndex,
          bookmarkScrollProgress: pending.bookmarkScrollProgress,
          lastReadAt: pending.lastReadAt,
        };
      }
    }
    return merged;
  }

  private async buildMergedTombstones(
    syncNovels: Record<string, SyncNovelData>,
    remoteState: YommySyncState | null,
  ): Promise<Record<string, string>> {
    const cutoffTime = Date.now() - TOMBSTONE_RETENTION_MS;
    // ローカルの期限切れ Tombstone をパージ (R1-28)
    await this.deps.novelRepository.purgeExpiredDeletedNovels?.(cutoffTime);

    const localTombstones =
      (await this.deps.novelRepository.getDeletedNovels?.()) ?? [];
    const mergedDeletedNovels: Record<string, string> = {};
    for (const t of localTombstones) {
      if (t.deletedAt >= cutoffTime) {
        mergedDeletedNovels[t.id] = new Date(t.deletedAt).toISOString();
      }
    }

    // リモートの既存 Tombstone と和集合をとる（期限切れは除外）
    if (remoteState) {
      for (const [id, dateStr] of Object.entries(remoteState.deletedNovels)) {
        const parsedTime = Date.parse(dateStr);
        if (isNaN(parsedTime) || parsedTime < cutoffTime) {
          continue;
        }
        if (
          !mergedDeletedNovels[id] ||
          parsedTime > Date.parse(mergedDeletedNovels[id])
        ) {
          mergedDeletedNovels[id] = dateStr;
        }
      }
    }

    // 本棚に現存する作品は Tombstone から除外
    for (const id of Object.keys(syncNovels)) {
      delete mergedDeletedNovels[id];
    }

    return mergedDeletedNovels;
  }

  private async doPushCurrentState(
    deferredTocTargetsOut: DeferredTocTarget[],
  ): Promise<void> {
    const authState = await this.deps.bridge.getAuthState();
    if (authState.status !== "connected") {
      this.hasUnsyncedChanges = false;
      return;
    }

    let appliedLocalChangesCount = 0;
    try {
      let remoteState: YommySyncState | null = null;
      const remoteRaw = await this.deps.bridge.pullFile();
      if (remoteRaw) {
        remoteState = validateSyncState(remoteRaw);
        // Stage 1 ローカル反映（Tombstone・お気に入り LWW・既知既読和集合・しおり LWW / 競合保護）
        const stage1 = await this.applyRemoteStateStage1(remoteState, "push");
        this.lastPullCompletedAt = Date.now();
        appliedLocalChangesCount = stage1.appliedLocalChangesCount;
        deferredTocTargetsOut.push(...stage1.deferredTocTargets);
      }

      const localSyncNovels = await this.buildSyncNovels();
      const localTombstones =
        (await this.deps.novelRepository.getDeletedNovels?.()) ?? [];
      const localTombstoneMap = new Map(
        localTombstones.map((t) => [t.id, t.deletedAt]),
      );
      const syncNovels = this.buildMergedSyncNovels(
        localSyncNovels,
        localTombstoneMap,
        remoteState,
      );

      const existingNovelIds = Object.keys(syncNovels);
      if (existingNovelIds.length > 0) {
        await this.deps.novelRepository.purgeDeletedNovels?.(existingNovelIds);
      }
      const mergedDeletedNovels = await this.buildMergedTombstones(
        syncNovels,
        remoteState,
      );

      const state: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date().toISOString(),
        novels: syncNovels,
        deletedNovels: mergedDeletedNovels,
      };

      await this.deps.bridge.pushFile(JSON.stringify(state));
      this.hasUnsyncedChanges = false;

      const now = Date.now();
      await this.deps.appSettingsRepository.setCloudSyncLastSyncedAt?.(now);
    } catch (err) {
      await this.handleUnauthorized(err);
      throw err;
    } finally {
      if (appliedLocalChangesCount > 0) {
        this.notifyPullCompleted({
          pulled: true,
          mergedNovels: appliedLocalChangesCount,
        });
      }
    }
  }

  async pushCurrentState(): Promise<void> {
    const deferredTocTargets: DeferredTocTarget[] = [];
    try {
      await this.runExclusive(() =>
        this.doPushCurrentState(deferredTocTargets),
      );
    } finally {
      if (deferredTocTargets.length > 0) {
        void this.runStage2DeferredTocTargets(deferredTocTargets, "push").catch(
          () => {},
        );
      }
    }
  }

  async sync(): Promise<PullMergeResult> {
    if (this.activeSync) {
      return this.activeSync;
    }
    this.activeSync = (async () => {
      this.activeOperations++;
      try {
        const pullResult = await this.pullAndMerge();
        await this.pushCurrentState();
        return pullResult;
      } finally {
        this.activeOperations--;
        this.activeSync = null;
      }
    })();
    return this.activeSync;
  }

  scheduleDebouncedPush(delayMs = 2500): Promise<void> {
    this.hasUnsyncedChanges = true;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (!this.pendingPromise) {
      this.pendingPromise = new Promise<void>((resolve, reject) => {
        this.pendingResolve = resolve;
        this.pendingReject = reject;
      });
      // 外部が未監視の場合でも unhandledRejection が漏洩しないよう内部で catch ハンドラを登録
      this.pendingPromise.catch(() => {});
    }

    this.debounceTimer = setTimeout(async () => {
      const { resolve, reject } = this.extractPendingHandlers();

      try {
        await this.pushCurrentState();
        if (resolve) resolve();
      } catch (err) {
        if (reject) reject(err);
      }
    }, delayMs);

    return this.pendingPromise;
  }

  cancelDebouncedPush(): void {
    this.hasUnsyncedChanges = false;
    const { resolve } = this.extractPendingHandlers();
    if (resolve) {
      resolve();
    }
  }

  async flushDebouncedPush(): Promise<void> {
    if (this.activeFlushPromise) {
      return this.activeFlushPromise;
    }

    const run = (async () => {
      if (this.debounceTimer !== null) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
        this.hasUnsyncedChanges = true;
      }

      if (this.activeReaderHandler?.flushPendingBookmark) {
        try {
          await this.activeReaderHandler.flushPendingBookmark();
        } catch (err) {
          console.error(
            "[SyncEngine] Active reader flushPendingBookmark failed:",
            err,
          );
        }
      }

      if (this.debounceTimer !== null || this.hasUnsyncedChanges) {
        const { resolve, reject } = this.extractPendingHandlers();

        try {
          await this.pushCurrentState();
          if (resolve) resolve();
        } catch (err) {
          if (!isUnauthorizedError(err)) {
            this.hasUnsyncedChanges = true;
          }
          if (reject) reject(err);
          throw err;
        }
      }
    })().finally(() => {
      this.activeFlushPromise = null;
    });

    this.activeFlushPromise = run;
    return run;
  }

  notifyChanged(delayMs = 2500): Promise<void> {
    return this.scheduleDebouncedPush(delayMs);
  }
}
