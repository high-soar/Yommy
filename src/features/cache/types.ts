import type { HttpClientBridge } from "../../bridges/http/types";
import type { fetchFullNovelIndex } from "../../parsers/fetchFullNovelIndex";
import type { ParserRegistry } from "../../parsers/parserRegistry";
import type { ParsedNovelIndex } from "../../parsers/types";
import type {
  ChapterRepository,
  NovelRepository,
  QueueRepository,
} from "../../storage/types";

export type CachePriority = "high" | "medium" | "update" | "low";

export type CacheBatchStatus =
  "idle" | "running" | "preempted" | "paused" | "completed" | "cancelled";

export interface CacheNovelProgress {
  novelId: string;
  isBatchCaching: boolean;
  status: CacheBatchStatus;
  current: number;
  total: number;
  failedCount: number;
  failedChapterIndexes: number[];
  pausedReason: "none" | "preempted";
}

export type UpdateCheckStatus =
  "idle" | "running" | "preempted" | "completed" | "cancelled";

export interface UpdateCheckProgress {
  /** 更新確認が実行中または上位割り込み退避中か（status が "running" | "preempted" のとき true、"idle" | "completed" | "cancelled" のとき false） */
  isCheckingUpdates: boolean;
  status: UpdateCheckStatus;
  current: number;
  total: number;
  pausedReason: "none" | "preempted";
}

export interface NovelUpdatedEvent {
  novelId: string;
  totalChapters: number;
  hasNewUpdate: boolean;
  source: "background_update" | "manual_refresh";
}

export interface CacheScheduler {
  /** 指定優先度（high: 0ms割り込み［既存キャッシュ無ければ失敗時reject］ / medium: 1.5s先読み［失敗時は警告ログのみでrejectしない］）で単話/複数話を取得する */
  enqueuePrefetch(options: {
    novelId: string;
    chapterIndexes: number[];
    priority: "high" | "medium";
    signal?: AbortSignal;
  }): Promise<void>;
  /** 作品の未取得話を low 優先度バッチとして download_queue 登録・スケジュールし、キュー投入完了時に即時 resolve する（全話完了までは待機しない） */
  enqueueBatchCache(novelId: string, chapterIndexes: number[]): Promise<void>;
  /** バックグラウンド作品更新確認キュー（update 優先度）へ対象作品 ID を投入し、投入完了時に即時 resolve する */
  enqueueUpdateCheck(
    novelIds: string[],
    options?: { force?: boolean },
  ): Promise<void>;
  /** 作品詳細（SCR-02）単体目次更新およびリーダー（SCR-03）競合移動時の目次補完を high 優先度（0ms 割り込み）で実行し、取得した目次または削除/中断時 null を返す */
  refreshNovelIndex(
    novelId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ParsedNovelIndex | null>;
  /** 現在のバックグラウンド作品更新確認進捗スナップショットを返す */
  getUpdateCheckProgress(): UpdateCheckProgress;
  /** バックグラウンド作品更新確認の進捗変化を購読する */
  subscribeUpdateCheckProgress(
    listener: (progress: UpdateCheckProgress) => void,
  ): () => void;
  /** 作品目次更新（background_update / manual_refresh）完了イベントを購読する */
  subscribeNovelUpdated(
    listener: (event: NovelUpdatedEvent) => void,
  ): () => void;
  /** 一時停止（実行中の 'downloading' は retryCount 非増加で 'pending' に戻し、既存キュー行を保持） */
  pauseNovelTasks(novelId: string): Promise<void>;
  /** 指定作品のタスクを中断・完了待機する（clearQueue !== false で clearNovelQueue を実行） */
  cancelNovelTasks(
    novelId: string,
    options?: { clearQueue?: boolean },
  ): Promise<void>;
  /** 全作品の全タスクを中断・完了待機する（SCR-05 設定画面キャッシュ一括整理前等に実行、clearQueue !== false で clearAllQueue） */
  cancelAllTasks(options?: { clearQueue?: boolean }): Promise<void>;
  /** 対象作品で現在バックグラウンド一括キャッシュがアクティブか判定 */
  isNovelBatchCaching(novelId: string): boolean;
  /** 対象作品の現在の進捗スナップショットを取得 */
  getNovelProgress(novelId: string): CacheNovelProgress | null;
  /** 進捗更新・完了・失敗通知を購読（アンマウント時は購読解除のみ行いタスク継続） */
  subscribeProgress(
    novelId: string,
    listener: (progress: CacheNovelProgress) => void,
  ): () => void;
  /** DOMインポート等の外部保存後にキュー・進捗を再同期 */
  syncNovelProgress(novelId: string): Promise<void>;
  /** バックグラウンド同期の目次補完など、共有1.5秒レート制限・'update'同等優先度で単発タスクを実行する（キャンセル/破棄時は null） */
  runRateLimitedTask<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options?: { novelId?: string },
  ): Promise<T | null>;
  /** ServiceProvider アンマウント時に全メモリタイマー・コントローラを破棄 */
  dispose(): void;
}

export interface CacheSchedulerDeps {
  novelRepository: NovelRepository;
  chapterRepository: ChapterRepository;
  queueRepository: QueueRepository;
  httpClient: HttpClientBridge;
  parserRegistry: ParserRegistry;
  /** 複数ページ目次取得パイプライン（未指定時は fetchFullNovelIndex を使用） */
  fetchFullNovelIndex?: typeof fetchFullNovelIndex;
  /** enqueueBatchCache で除外する累計失敗回数上限（未指定時は無制限で再試行対象に含める） */
  maxRetryCount?: number;
  prefetchIntervalMs?: number;
  timeoutMs?: number;
  shortTimeoutMs?: number;
}
