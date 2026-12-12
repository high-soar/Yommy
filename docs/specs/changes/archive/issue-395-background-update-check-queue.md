---
type: spec-delta
title: "作品更新確認のバックグラウンドキュー（CacheScheduler）統合設計"
description: "Issue #395 に対する差分仕様、CacheScheduler 4段階優先度キュー拡張、全画面自動更新フック（useBackgroundUpdateCheck）、各画面フック（SCR-01/02/03/05）統合契約、テスト計画、Sub-issue 3本分割計画、および実機検証計画（HO-43）。"
issue: "#395"
status: "Completed (Archived)"
updated: "2026-12-13"
tags:
  - delta
  - cache-scheduler
  - priority-queue
  - update-check
  - background-update
  - bookshelf
  - novel-detail
  - reader
  - settings
  - ho-43
  - milestone-v1.4
related_specs:
  - docs/specs/architecture.md
  - docs/specs/requirements.md
  - docs/specs/screen-transitions.md
  - docs/specs/db-schema.md
  - docs/specs/features/bookshelf.md
  - docs/specs/features/novel-detail.md
  - docs/specs/features/reader-view.md
  - docs/specs/features/settings.md
  - docs/quality/bug-and-handover-log.md
related_tests:
  - src/features/cache/services/cacheScheduler.test.ts
  - src/features/cache/hooks/useBackgroundUpdateCheck.test.ts
  - src/app/ServiceProvider.test.tsx
  - src/App.test.tsx
  - src/shared/constants/cache.test.ts
  - src/shared/utils/cache.test.ts
  - src/features/bookshelf/hooks/useBookshelf.test.ts
  - src/features/bookshelf/components/BookshelfContainer.test.tsx
  - src/features/novel-detail/hooks/useNovelDetail.test.ts
  - src/features/reader/hooks/useReader.test.ts
  - src/features/settings/hooks/useStorageCache.test.tsx
  - test/it/scenarios/scn03-bookshelf-update-and-sort.spec.ts
  - test/it/scenarios/scn04-prefetch-and-cache.spec.ts
---

# 差分仕様書：作品更新確認のバックグラウンドキュー（`CacheScheduler`）統合（Issue #395）

本ドキュメントは、親 Issue #395「`作品の更新確認を各話キャッシュと同一のバックグラウンドキュー（CacheScheduler）へ統合する`」に対する差分仕様、影響する App 全体正本の一覧、UT/VRT/IT テスト計画、実装 Sub-issue 分割計画、および申し送り事項（`HO-43`）・Android 実機検証計画を定義する設計書です。

---

## 1. 変更の背景・目的・対象外スコープ・リリース種別

### 1.1 背景と課題

1. **本棚画面離脱による更新確認の中断**:
   現行の作品更新確認（`useBookshelf` 内 `runSequentialUpdateCheck`）は本棚画面（`SCR-01`）のマウント中のみ動作し、`isMountedRef.current === false`（作品詳細 `SCR-02` やリーダー `SCR-03` への画面遷移）により即座に打ち切られる。
2. **本棚画面以外での自動更新未実施**:
   アプリ起動直後にリーダー画面等へ滞在している場合や、バックグラウンド復帰時に本棚を開いていない場合、1 時間以上経過した作品の更新確認が自動実行されない。
3. **レート制限・優先順位の分散とサイト並行アクセスリスク**:
   `useBookshelf`（独自 `1.0秒` ウェイト）および作品詳細（`SCR-02`）の単体目次更新（`refreshToc`）がアプリ共有の `CacheScheduler` と独立して通信するため、リーダー即時取得（`high`）・5 話先読み（`medium`）・一括キャッシュ（`low`）との優先順位調停やスケジューラ横断のレート制限（`PREFETCH_INTERVAL_MS = 1500ms`）が効かず、同一小説サイトへの並行アクセスが発生し得る。

### 1.2 目的

1. アプリルート常駐の `CacheScheduler`（`src/features/cache/services/cacheScheduler.ts`）へ作品更新確認（`'update'` 優先度）および `SCR-02` 単体目次更新（`refreshNovelIndex`、`'high'` 優先度）を統合し、4 段階優先度キュー（`high > medium > update > low`）と単一レート制限（1.5 秒）で一元調停する。
2. 全画面共通の自動更新フック `useBackgroundUpdateCheck` を `AppContent`（`src/App.tsx`）に新設し、アプリ起動時（`isReady`）およびフォアグラウンド復帰時（`visibilitychange` → `visible`）に前回更新から 1 時間経過した全作品を自動投入し、本棚離脱後もバックグラウンドで完走させる。
3. 本棚（`SCR-01`）・作品詳細（`SCR-02`）・リーダー（`SCR-03`）へ更新結果（進捗復元、サイレント一覧/目次更新、`novel` メタデータ即時反映）を安全に伝播し、作品削除・設定画面キャッシュ削除・クラウド同期 Tombstone 削除との競合を完全に遮断する。

### 1.3 対象外スコープ（Out of Scope）とリリース種別

- **リリース種別**: **Track A**（GitHub Milestone #15 `Milestone v1.4 (Reader Seekbar UX & Background Update Check Queue)` / `v1.4.0` 向け。本 Issue では `package.json` の `version` を更新しない）。
- **対象外スコープ（今回やらないこと）**:
  - アプリ非起動時（OS タスクキル後・完全終了後）の Android OS ネイティブバックグラウンド定期実行（`WorkManager` 等）および OS プッシュ通知。
  - 不要な SQLite DB スキーマの追加・変更（既存の `novels.last_checked_at` を永続基準として利用し、更新確認キュー自体はインメモリ管理とする）。

---

## 2. 設計詳細（Delta Spec）

### 2.1 `CacheScheduler` 4 段階優先度キュー拡張契約

#### 2.1.1 ファイル構成と共有定数・ヘルパー

- **`src/shared/constants/cache.ts`**:
  - `export const UPDATE_CHECK_THRESHOLD_MS = 3600000;`（1 時間 = `60 * 60 * 1000` ms）を追加する。
- **`src/shared/utils/cache.ts`**:
  - `export function isUpdateCheckTarget(novel: { lastCheckedAt: string | null }, now: number = Date.now()): boolean` を追加する（`novel.lastCheckedAt === null`、`Date.parse(novel.lastCheckedAt)` が `NaN`、または `now - lastChecked >= UPDATE_CHECK_THRESHOLD_MS` の場合に `true`）。
  - `src/features/bookshelf/hooks/useBookshelf.ts` からも後方互換維持のため `UPDATE_CHECK_THRESHOLD_MS` および `isUpdateCheckTarget` を再エクスポートする。
- **`src/features/cache/types.ts`** / **`src/features/cache/services/cacheScheduler.ts`**:
  - 4 段階優先度キュー、進捗購読、作品更新通知イベント、および単体目次更新 API を追加する。
- **`src/app/ServiceProvider.tsx`**:
  - `createCacheScheduler(...)` 呼び出し時に `fetchFullNovelIndex: services?.fetchFullNovelIndex ?? fetchFullNovelIndex` を注入する。

#### 2.1.2 拡張 TypeScript 型・メソッド契約（`src/features/cache/types.ts`）

```ts
import type { ParsedNovelIndex } from "../../parsers/types";
import type { fetchFullNovelIndex } from "../../parsers/fetchFullNovelIndex";

export type CachePriority = "high" | "medium" | "update" | "low";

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

export interface CacheSchedulerDeps {
  novelRepository: NovelRepository;
  chapterRepository: ChapterRepository;
  queueRepository: QueueRepository;
  httpClient: HttpClientBridge;
  parserRegistry: ParserRegistry;
  /** 複数ページ目次取得パイプライン（未指定時は fetchFullNovelIndex を使用） */
  fetchFullNovelIndex?: typeof fetchFullNovelIndex;
  maxRetryCount?: number;
  prefetchIntervalMs?: number;
  timeoutMs?: number;
  shortTimeoutMs?: number;
}

export interface CacheScheduler {
  // ...既存メソッド（enqueuePrefetch, enqueueBatchCache, pauseNovelTasks, cancelNovelTasks, cancelAllTasks, isNovelBatchCaching, getNovelProgress, subscribeProgress, syncNovelProgress, dispose）...

  /** バックグラウンド作品更新確認キュー（update 優先度）へ対象作品 ID を投入し、投入完了時に即時 resolve する */
  enqueueUpdateCheck(
    novelIds: string[],
    options?: { force?: boolean },
  ): Promise<void>;

  /** 作品詳細（SCR-02）からの単体目次更新を high 優先度（0ms 割り込み）で実行し、取得した目次または削除/中断時 null を返す */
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
}
```

#### 2.1.3 追加メソッドおよび優先度・割り込み・レート制限・キャンセル仕様

1. **`enqueueUpdateCheck(novelIds: string[], options?: { force?: boolean }): Promise<void>`**:
   - `disposed === true` または `novelIds.length === 0` の場合は即時 return する。
   - 入力 `novelIds` を順序保持で重複除去する。
   - **進行中・待機中タスクとの重複排除および昇格**:
     - 現在実行中の `activeUpdateNovelId`、待機中の `updateQueue`、および進行中・待機中の `high` 単体目次更新（`refreshNovelIndex`）タスクと重複排除する。
     - すでに `updateQueue` に `force: false` で待機中の `novelId` に対して `force: true` が投入された場合は、新規追加せず既存待機エントリの `force` を `true` へ昇格させる（`force: true` から `force: false` への降格は行わない）。
   - **最新 `lastCheckedAt` 再判定と世代ガード**:
     - `force !== true` の場合は `novelRepository.getNovelById(novelId)` から最新の `lastCheckedAt` を参照し、`novel !== null && isUpdateCheckTarget(novel, Date.now())` を満たす作品のみを投入対象とする（アプリ起動直後に `useBackgroundUpdateCheck` と `useBookshelf` が近接発火しても二重取得を抑止し、削除済み Tombstone 作品も除外する）。`force === true` の場合も `novelRepository.getNovelById(novelId) !== null` を確認して削除済み作品を除外する。
     - `getNovelById` の非同期待機中に `cancelNovelTasks(novelId)`・`cancelAllTasks()`・`dispose()` が呼ばれた場合を検知するため、既存の `globalCancelEpoch` / `novelCancelEpochs` による世代検証および作品/更新投入直列化（`pendingUpdateEnqueues`）を行い、キャンセル後の陳腐化した再投入を遮断する。
   - **動的バッチ加算と `low` 退避・即時 resolve**:
     - 有効な新規対象が 1 件以上残った場合、更新確認バッチが非アクティブ（`idle` / `completed` / `cancelled`）であれば `current = 0`, `total = added.length` として新規バッチを開始し、すでに実行中または `preempted` 中であれば `total += added.length` として動的に加算する。
     - `low` 一括キャッシュが現在実行中またはスリープ中（`activeLowNovelId !== null`）であれば `AbortReason = "preempted"` で即退避（`'downloading'` を `retryCount` 非増加で `'pending'` に戻し、対象 `low` バッチに `status: "preempted"`, `pausedReason: "preempted"` を通知）する。
     - 現在の優先度状況に応じた `UpdateCheckProgress`（`hasHigherPriorityWork()` 時 `isCheckingUpdates: true, status: "preempted", pausedReason: "preempted"`、それ以外 `isCheckingUpdates: true, status: "running", pausedReason: "none"`。なお `isCheckingUpdates` は `status` が `"running"` または `"preempted"` の間 `true`、`"idle"` / `"completed"` / `"cancelled"` で `false` とする）を `subscribeUpdateCheckProgress` へ配信し、`kickWorker()` を起動して **キュー投入完了時に即時 resolve** する（全作品の通信完了までは待機しない）。

2. **`refreshNovelIndex(novelId: string, options?: { signal?: AbortSignal }): Promise<ParsedNovelIndex | null>`**:
   - **`high` 優先度（0ms 割り込み）での単一ワーカー実行**:
     - `highQueue` に投入され、リーダー現在話即時取得（`enqueuePrefetch({ priority: "high" })`）と単一の `highQueue` で FIFO 調停され、すべての `medium` / `update` / `low` タスクより優先して 0ms で実行される。
   - **`updateQueue` 重複除外および実行中 `update` の非再配置補正**:
     - 呼び出し時に対象 `novelId` が待機中の `updateQueue` に含まれている場合は除去し、`updateState.total = Math.max(updateState.current, updateState.total - removedCount)` と補正する。
     - 現在実行中の `update` タスク（`activeUpdateNovelId`）が存在する場合は `AbortReason = "preempted"` で即中断するが、**`activeUpdateNovelId === novelId`（同一作品）の場合は割り込み時に `updateQueue` 先頭へ再配置せず除去** し、`updateState.total = Math.max(updateState.current, updateState.total - 1)`（`current` 非加算）と補正する。補正の結果 `updateQueue` が空かつ残処理がなくなった場合は `update` バッチを `status: "completed"`, `isCheckingUpdates: false`, `pausedReason: "none"` へ遷移させて進捗通知を配信する（他作品が残っていれば `preempted` として `high` 完了後に再開する）。
   - **Tombstone 検証・`fetchFullNovelIndex` 実行・イベント配信・エラー契約**:
     - 開始前または待機中に呼び出し元の `options?.signal` が abort された場合は `AbortError`（`signal.reason ?? new DOMException("This operation was aborted", "AbortError")`）で reject する。`cancelNovelTasks(novelId)`・`cancelAllTasks()`・`dispose()` によるスケジューラ側中断時は DB 書き込みを行わず `null` を返して安全終了する。
     - HTTP 通信前に `const preNovel = await novelRepository.getNovelById(novelId)` を検証し、`null` の場合は `handleTombstoneDeletion(novelId)` を呼んで `null` を返す。
     - `parserRegistry.requireParser(preNovel.canonicalUrl)` → `parser.normalizeWorkUrl(preNovel.canonicalUrl)` の上で、`fetchFullNovelIndex(httpClient, parser, normalizedUrl, { signal: combinedSignal, timeoutMs })` を実行する（複数ページ目次間の `DEFAULT_TOC_PAGE_INTERVAL_MS = 500ms` を維持し、`finally` 内で通信試行後の `!combinedSignal.aborted` 時に `lastNetworkRequestCompletedAt = Date.now()` を更新する）。
     - 通信完了後かつ DB 保存前に再度 `await novelRepository.getNovelById(novelId) !== null` を検証し、`null`（通信中の Tombstone 削除）の場合は `handleTombstoneDeletion(novelId)` を呼んで書き込みを行わず `null` を返す。
     - `const upserted = await novelRepository.upsertNovelWithToc(parsedIndex, new Date().toISOString(), { updateOnly: true })` を実行し、`null` の場合は `null` を返す。
     - 保存成功時、`NovelUpdatedEvent { novelId, totalChapters: upserted.totalChapters, hasNewUpdate: Boolean(upserted.hasNewUpdate), source: "manual_refresh" }` を `subscribeNovelUpdated` リスナーへ配信し、`parsedIndex` を返却する。
     - 通信・パース・DB エラー発生時は（`AbortSignal` 中断や Tombstone 削除を除き）呼び出し元へそのまま reject する。

3. **4 段階優先度・割り込み・レート制限・エラー継続ルール**:

| 優先度       | 用途                                                                                                  | レート制限（1.5 秒）     | 割り込み・競合・エラー時の振る舞い                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| :----------- | :---------------------------------------------------------------------------------------------------- | :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`high`**   | リーダー表示話即時取得・リトライ（`enqueuePrefetch`）<br>`SCR-02` 単体目次更新（`refreshNovelIndex`） | **即時開始（0ms 待機）** | `medium` / `update` / `low` が進行中の場合、`AbortController` で 0ms 即中断。`high` 同士は `highQueue` 内で FIFO 実行。完了後、他タスクのレート制限保護のため `lastNetworkRequestCompletedAt` を更新し、未処理の `medium` → `update` → `low` 順に自動再開。                                                                                                                                                                                                                                                                                                                                                                                  |
| **`medium`** | リーダー次の 5 話先読み（`enqueuePrefetch`）                                                          | **適用**（1.5 秒）       | `update` または `low` が**レート制限ウェイト中**（`activeUpdateSleeping` / `activeLowSleeping`）なら即中断・退避し、`medium` を優先実行。`update` / `low` が**HTTP 通信中**（`activeUpdateSleeping === false`）なら現作品/現話の完了後に `medium` を優先実行。                                                                                                                                                                                                                                                                                                                                                                               |
| **`update`** | バックグラウンド作品更新確認（`enqueueUpdateCheck`）                                                  | **適用**（1.5 秒）       | `high` 割り込み（または `activeUpdateSleeping` 中の `medium` 割り込み）で中断された場合、`refreshNovelIndex` による同一作品除去を除き **`updateQueue` 先頭へ再配置（`current` 非加算）** し、`isCheckingUpdates: true, status: "preempted", pausedReason: "preempted"` を通知する。通信前後の `getNovelById !== null` で Tombstone 削除を検知した場合は書き込みせず破棄。`fetchFullNovelIndex` 失敗時はエラーログ出力してスキップ・`current` を `+1` 加算し、次作品へ継続する。成功時は `upsertNovelWithToc(..., { updateOnly: true })` 保存後に `NovelUpdatedEvent { source: "background_update" }` を配信して `current` を `+1` 加算する。 |
| **`low`**    | バックグラウンド一括キャッシュ（`enqueueBatchCache`）                                                 | **適用**（1.5 秒）       | `high` / `medium` / `update` のいずれかが実行中または待機中の間は `preempted` 状態（`pausedReason: "preempted"`）に維持され、上位キューがすべて空になった時点で残 `'pending'` 話から自動再開する。                                                                                                                                                                                                                                                                                                                                                                                                                                           |

- **スケジューラ横断単一レート制限（`lastNetworkRequestCompletedAt`）**:
  - `high` / `medium` / `update` / `low` の全タスクで単一の `lastNetworkRequestCompletedAt` を共有し、`update` ステップ開始前および `low` ステップ開始前に `elapsed = Date.now() - lastNetworkRequestCompletedAt < prefetchIntervalMs` であれば残り時間 `prefetchIntervalMs - elapsed` をウェイト（`activeUpdateSleeping = true` / `activeLowSleeping = true`）してからリクエストを発行する。
  - `fetchFullNovelIndex` 内部の複数ページ目次取得におけるページ間 500ms 間隔（`DEFAULT_TOC_PAGE_INTERVAL_MS`）は従来通り維持し、全ページ取得完了後に `lastNetworkRequestCompletedAt` を更新する。

4. **キャンセル・一時停止・破棄の停止範囲**:
   - **`pauseNovelTasks(novelId)`**: 従来通り対象作品の `low` 一括キャッシュのみ一時停止し、`'downloading'` を `retryCount` 非増加で `'pending'` に戻す（アプリ全体の `update` 更新確認キューや `high` 単体目次更新は停止しない）。
   - **`cancelNovelTasks(novelId, options)`**: 対象作品の `high`（`enqueuePrefetch` および `refreshNovelIndex`）・`medium`・`low` に加え、待機中（`updateQueue`）および実行中（`activeUpdateNovelId === novelId`）の **`update` タスクも安全中断・完了待機・除去** し、`updateState.total` を補正する（全件消失時は `isCheckingUpdates: false` として通知）。
   - **`cancelAllTasks(options)`**: 設定画面（`SCR-05`）のキャッシュ一括削除前等に呼び出され、`high` / `medium` / `low` に加え、待機中・実行中の **`update`（作品更新確認）および `high` 単体目次更新（`refreshNovelIndex`）を含む全タスクを即中断・完了待機・キュー破棄** し、`updateState` を `status: "cancelled", isCheckingUpdates: false, pausedReason: "none"` として通知する。
   - **`dispose()`**: 全キュー・タイマー・進行中リクエストを停止し、進捗リスナーおよび `subscribeNovelUpdated` リスナーをすべて解放する。

---

### 2.2 全画面共通自動更新フック（`useBackgroundUpdateCheck` ＋ `App.tsx`）

- **新規フック**: `src/features/cache/hooks/useBackgroundUpdateCheck.ts`（1対1単体テスト: `src/features/cache/hooks/useBackgroundUpdateCheck.test.ts`、MK1 にて作成・登録済み）
- **マウント位置**: `src/App.tsx` の `AppContent` 内に `useBackgroundAutoPull()` と並置マウントする。
- **トリガー仕様**:
  1. **アプリ起動時**: `ServiceProvider` の `isReady === true` 到達時に自動スキャンを実行する。
  2. **フォアグラウンド復帰時**: `document` の `visibilitychange` イベントを監視し、`document.visibilityState === "visible"` へ復帰するたびに自動スキャンを実行する（`useBackgroundAutoPull` の 5 分休止閾値とは異なり、前回更新からの 1 時間判定自体を DB の `novels.last_checked_at` 基準で行うため休止時間閾値は設けず、フォアグラウンド復帰ごとに DB 上の stale 作品のみを判定する）。
- **スキャン・エンキュー手順と安全ガード**:
  - `cacheScheduler` 未注入時（テスト環境等）は何もしない。
  - `isScanningRef` により非同期スキャンの多重実行を排他ガードし、`isMountedRef.current` でアンマウント後の投入を抑止する。
  - `const novels = await novelRepository.listNovels()` を呼び出し、`isUpdateCheckTarget(novel, Date.now())` を満たす全作品 ID（`staleIds`）を抽出する。
  - `staleIds.length > 0` の場合のみ `await cacheScheduler.enqueueUpdateCheck(staleIds, { force: false })` を呼び出す（0 件時はスキップ）。
  - 例外発生時はアプリ継続のため安全に捕捉し、`finally` で `isScanningRef.current = false` を確実に解放する。

---

### 2.3 各画面フックとの統合契約

1. **本棚画面（`SCR-01`: `src/features/bookshelf/hooks/useBookshelf.ts`）**:
   - **`UseBookshelfResult` インターフェースは不変** とし、外部コンポーネント（`BookshelfContainer`, `BookshelfPage`）の Props 契約を変更しない。
   - **`cacheScheduler` 注入時のマウント・購読・離脱継続**:
     - マウント時（`isReady === true`）に `cacheScheduler.getUpdateCheckProgress()` を確認し、`isCheckingUpdates === true` であれば直ちに `isCheckingUpdates = true` / `updateCheckProgress = { current, total }`（および `isCheckingUpdatesRef.current = true`）を復元する。
     - `cacheScheduler.subscribeUpdateCheckProgress` を購読し、進行状況の変化をリアルタイムで `isCheckingUpdates` / `updateCheckProgress` へ反映し、`isCheckingUpdates === false` となった時点で `updateCheckProgress = null` に戻す。
     - `cacheScheduler.subscribeNovelUpdated` を購読し、1 作品の目次更新完了ごとに `void reloadNovels({ silent: true })` を呼び出して一覧（`NEW` バッジ、全話数、自動進行済みしおり位置、`unread_first` ソート順）をリアルタイム最新化する。
     - `SCR-01` アンマウント時は購読解除のみを行い、`CacheScheduler` の更新確認タスクは中断せずバックグラウンドで継続させる。
   - **初回ロード時自動投入**:
     - 初回 `novelRepository.listNovels(resolvedOrder)` 完了後、`isUpdateCheckTarget(novel, Date.now())` を満たす全作品 ID を抽出し、1 件以上あれば `void cacheScheduler.enqueueUpdateCheck(autoTargetIds, { force: false })` を呼び出す（`cacheScheduler` 側で `useBackgroundUpdateCheck` との二重発火を抑止）。
   - **手動更新チェック（`checkUpdates(forceAll = true)`）および UI イベント流入防止**:
     - `isCheckingUpdatesRef.current || cacheScheduler?.getUpdateCheckProgress().isCheckingUpdates` が `true` の場合は二重起動をガードして即 return する。
     - `BookshelfContainer`（`onCheckUpdates={() => { void checkUpdates(true); }}`）側で DOM イベントを遮断するほか、`checkUpdates` 内でも React `MouseEvent` 等の真値オブジェクト流入による `force !== true` 誤判定を防ぐため **`const force = forceAll !== false;` により厳密な `boolean` へ正規化** した上で、`favoriteOnlyRef.current === true` の場合はお気に入り作品のみ、`false` の場合は全登録作品を対象に `force ? baseList : baseList.filter((n) => isUpdateCheckTarget(n, Date.now()))` で対象 ID を抽出し、`await cacheScheduler.enqueueUpdateCheck(targetIds, { force })` を実行する（`force: false` 待機中の同一作品は `force: true` へ昇格）。
   - **作品削除（`deleteNovel(novelId)`）時の先行キャンセル**:
     - `await novelRepository.deleteNovel(novelId)` より前に `await cacheScheduler?.cancelNovelTasks(novelId, { clearQueue: true })` を実行し、削除対象作品の更新確認・キャッシュ保存とのレースコンディションを遮断する（`await` 後に `isMountedRef.current` を確認）。
   - **未注入フォールバック互換**:
     - `cacheScheduler` 未注入環境では既存の `runSequentialUpdateCheck`（`intervalMs` 待機付き直列更新）を維持する。

2. **作品詳細画面（`SCR-02`: `src/features/novel-detail/hooks/useNovelDetail.ts`）**:
   - **単体目次更新（`refreshToc`）の `CacheScheduler` `'high'` 統合**:
     - `isAnyExclusiveOperationActive()` 通過、`isRefreshingRef.current = true` / `isRefreshing = true` 設定、`wasBatchCaching` 記録、および `await cacheScheduler?.pauseNovelTasks(novelId)` 完了後、`cacheScheduler` が注入されている場合は **`const novelIndex = await cacheScheduler.refreshNovelIndex(novelId)`** を呼び出す（`high` 優先度 0ms 割り込み＋`update` キュー重複除外＋`fetchFullNovelIndex`＋`upsertNovelWithToc(..., { updateOnly: true })`＋`NovelUpdatedEvent { source: "manual_refresh" }` 配信を一貫実行）。
     - `novelIndex === null`（削除済み Tombstone・キャンセル時）は `isSuccess = false` で安全終了する。
     - `cacheScheduler` 未注入時のみレガシー経路（`parserRegistry.requireParser` → `fetchFullNovelIndex` → `upsertNovelWithToc(..., { updateOnly: true })`）へフォールバックする。
     - 通信・パース失敗時は既存の `novel` / `chapters` 表示を維持したまま `error` を設定し `false` を返す。すべての `await` 境界直後で `isMountedRef.current` を確認し、アンマウント後の State 更新を抑止する。
     - `finally` 内の `resumePausedBatchCacheIfNeeded()` による `wasBatchCaching` 時の一括キャッシュ自動再開は従来通り維持する。
   - **バックグラウンド更新完了時のサイレント自動反映（`subscribeNovelUpdated`、`AC-ND-32`）**:
     - `isReady && cacheScheduler` の間、`cacheScheduler.subscribeNovelUpdated` を購読する。
     - `event.novelId === novelId && event.source === "background_update"` 受信時、`isDeletedRef.current` なら無視し、`isAnyExclusiveOperationActive() === true`（`refreshToc` / `confirmDeleteNovel` / `confirmClearCache` 実行中）であれば `pendingSilentReloadRef.current = true` に遅延して完了時の `finally`（`flushPendingSilentReload()`）で回収し、通常時は即座に `void reloadDetail({ silent: true })` を実行する。
     - `reloadDetail({ silent: true })` により `isLoading` を切り替えず一覧 DOM・スクロール位置を維持したまま、最新目次・話数・しおり自動進行状態を反映し、`SCR-02` 表示中閲覧として `hasNewUpdate` を解除する。

3. **小説リーダー画面（`SCR-03`: `src/features/reader/hooks/useReader.ts`）**:
   - **読書中のバックグラウンド更新完了時のメタデータ限定サイレント更新（`subscribeNovelUpdated`、`AC-RD-38`）**:
     - `isReady && cacheScheduler` の間、`cacheScheduler.subscribeNovelUpdated` を購読する。
     - `event.novelId === novelRef.current?.id` を受信した際、`novelRepository.getNovelById(targetNovelId)` で最新作品レコードを取得する（`await` 後に `isMountedRef.current` を検証し、`!latestNovel` または別作品へ切り替わり済みであれば反映しない）。
     - 取得成功時、現在表示中の `novel` State（および `novelRef.current`）について **メタデータのみ（`title`, `author`, `synopsis`, `totalChapters`, `latestEpisodePublishedAt`, `lastCheckedAt`, `hasNewUpdate`）** をサイレント更新する。
     - **厳格保護対象（変更禁止）**: 閲覧中のしおり・ページ進捗・未操作保護に関する状態（`bookmarkChapterIndex`, `bookmarkScrollProgress`, `lastReadAt`, `currentPage`, `scrollProgress`, `hasPendingBookmarkRef`, `hasUserChangedPageRef`, `bookmarkConflict`, `isAutoSingleScreenSavePendingRef`）は一切変更・上書きしない。これにより、最新話閲覧中に裏で新着話が検知された場合も読書位置や未操作離脱保護を乱さず、その場で `hasNextChapter === true` となり「次の話へ」または端遷移から新着エピソードへ進める。

---

### 2.4 影響を受ける正本仕様書一覧と新規受入条件

| 正本仕様書                                                                       | 区分         | 変更概要                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| :------------------------------------------------------------------------------- | :----------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/specs/architecture.md](../../architecture.md)                              | App 全体正本 | ・§2.1 ツリーへ `src/features/cache/hooks/useBackgroundUpdateCheck.ts` を追記し `cache/` を 4 段階優先度へ最新化<br>・§3.7 に `CacheScheduler` 4 段階優先度契約（`CachePriority`, `UpdateCheckStatus`, `UpdateCheckProgress`, `NovelUpdatedEvent`, 5 メソッド, `CacheSchedulerDeps.fetchFullNovelIndex`）・`UPDATE_CHECK_THRESHOLD_MS` / `isUpdateCheckTarget`・共有レート制限・キャンセル規則・`useBackgroundUpdateCheck` / `ServiceProvider` 注入を反映 |
| [docs/specs/requirements.md](../../requirements.md)                              | App 全体正本 | ・§3.1 `SYS-REQ-03`, `SYS-REQ-04` に #395 4 段階優先度・全画面自動更新確認・詳細/リーダー統合および `AC-BS-17`, `AC-ND-32`, `AC-RD-38` を反映<br>・§4 ロードマップ Mermaid 図・表の `Milestone v1.4` 行へ `#395 / HO-43` を整合反映                                                                                                                                                                                                                       |
| [docs/specs/screen-transitions.md](../../screen-transitions.md)                  | App 全体正本 | ・§1 `SCR-01`/`02`/`03`、§2/§3 `TR-17`、§4 `SCN-03`/`SCN-04` マッピングへ `CacheScheduler` `'update'`/`'high'` 統合・`AC-BS-17`, `AC-ND-32`, `AC-RD-38` を反映                                                                                                                                                                                                                                                                                            |
| [docs/specs/features/bookshelf.md](../../features/bookshelf.md)                  | App 全体正本 | ・§1・§4（ウェイト 1.0 秒 → `CacheScheduler` 1.5 秒統一、画面離脱継続・再訪問進捗復元、`deleteNovel` 前 `cancelNovelTasks` 追記、`UseBookshelfResult` 不変整合）を更新<br>・§5 `AC-BS-10` を 1.5 秒・`CacheScheduler` 統合へ調整し **`AC-BS-17`** を新設<br>・§6 `SCN-03`/`SCN-04` を更新                                                                                                                                                                 |
| [docs/specs/features/novel-detail.md](../../features/novel-detail.md)            | App 全体正本 | ・§1・§4.2 項 1/2（`refreshToc` の `cacheScheduler.refreshNovelIndex` `'high'` 統合と `subscribeNovelUpdated` サイレント自動更新）を更新<br>・§5 **`AC-ND-32`** を新設し、§6 を更新                                                                                                                                                                                                                                                                       |
| [docs/specs/features/reader-view.md](../../features/reader-view.md)              | App 全体正本 | ・§1・§4.2（4 段階優先度および `useReader` の `subscribeNovelUpdated` メタデータ限定更新）を更新<br>・§6 `AC-RD-35` を 4 段階優先度へ整合調整し **`AC-RD-38`** を新設<br>・§7 `SCN-03` / `SCN-04` 検証観点を更新                                                                                                                                                                                                                                          |
| [docs/specs/features/settings.md](../../features/settings.md)                    | App 全体正本 | ・§4.4 項 2 ＆ `AC-ST-16` の `cancelAllTasks` 停止対象に `update`（作品更新確認）および `high` 単体目次更新（`refreshNovelIndex`）を追加記載                                                                                                                                                                                                                                                                                                              |
| [docs/quality/bug-and-handover-log.md](../../../quality/bug-and-handover-log.md) | 品質記録正本 | ・`related_specs` へ本差分仕様を追加し、§3 に **`HO-43`**（完了ゲート: `Milestone v1.4 完了前`）を登録                                                                                                                                                                                                                                                                                                                                                    |
| [docs/index.md](../../../index.md)                                               | OKF 全体索引 | ・§1 `docs/specs/changes/` ツリーへ本差分仕様を登録                                                                                                                                                                                                                                                                                                                                                                                                       |

#### 新規受入条件（`AC-BS-17`, `AC-ND-32`, `AC-RD-38`）

| AC ID          | 対象画面 / 機能                                                               | 検証条件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 関連要件 / 遷移                                                  |
| :------------- | :---------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------- |
| **`AC-BS-17`** | 本棚・全画面自動更新確認の離脱継続・復帰復元・削除競合遮断（v1.4 Issue #395） | アプリ起動時（`isReady`）およびフォアグラウンド復帰時（`visibilitychange` → `visible`）に全画面共通フック（`useBackgroundUpdateCheck`）が 1 時間経過作品を `CacheScheduler`（`'update'` 優先度）へ重複なく自動投入すること。また本棚（`SCR-01`）で自動または手動更新確認を実行中に別画面（`SCR-02` / `SCR-03` 等）へ遷移してもバックグラウンド更新確認が打ち切られず継続・完走し、再度 `SCR-01` に戻った際、進行中であれば現在の進捗（`bookshelf-refresh-progress`）が即座に復元され、完了済みであれば最新話数・`NEW` バッジ・自動進行しおり位置が反映されること。さらに本棚からの作品削除（`deleteNovel`）前に `cancelNovelTasks(novelId, { clearQueue: true })` により待機中・実行中の更新確認が安全停止されること。                                                                                                                                                                                              | `SYS-REQ-03, 04` / `TR-01`, `TR-02`, `TR-17`, `SCN-03`, `SCN-04` |
| **`AC-ND-32`** | 単体目次更新の `high` キュー統合と詳細サイレント自動反映（v1.4 Issue #395）   | `SCR-02` の目次更新ボタン（`refresh-toc-button` / `refreshToc`）実行時、`CacheScheduler` が注入されている場合は `pauseNovelTasks(novelId)` 後に `refreshNovelIndex(novelId)` により `high` 優先度（0ms 割り込み・他 `high` タスクとは FIFO）で目次再取得が実行され、バックグラウンド更新キュー（`update`）に同一作品があれば重複除去（実行中なら先頭戻しせず除去し `total` を矛盾なく補正）されること。また `SCR-02` 表示中にバックグラウンド更新確認（`source: "background_update"`）により表示中作品の更新が完了した際は、排他操作中（`refreshToc` / `confirmDeleteNovel` / `confirmClearCache`）であれば完了後へ遅延し、通常時は `isLoading` を切り替えずスクロール位置を保持したまま `reloadDetail({ silent: true })` で最新目次・話数・しおり自動進行状態を自動反映すること（`SCR-02` 表示中閲覧として `hasNewUpdate` は解除されること）。                                                                     | `SYS-REQ-03, 04` / `TR-02`, `SCN-03`, `SCN-04`                   |
| **`AC-RD-38`** | 読書中の更新確認割り込み保護と新着話メタデータ即時反映（v1.4 Issue #395）     | リーダー画面（`SCR-03`）で最新話（例: 第 2 話）を閲覧中に、バックグラウンドで動作中の作品更新確認（`'update'` 優先度）に対してリーダーの即時読込（`'high'`）は 0ms で即割り込み、5 話先読み（`'medium'`）はウェイト中なら即退避・通信中なら現作品完了後に優先実行されること。また、リーダー表示中に表示中作品の更新確認が完了（`subscribeNovelUpdated`）した際、`useReader` は読書位置・しおり状態・既読操作・未操作離脱保護フラグ（`bookmarkChapterIndex`, `bookmarkScrollProgress`, `lastReadAt`, `currentPage`, `scrollProgress`, `hasPendingBookmarkRef`, `hasUserChangedPageRef`, `bookmarkConflict`, `isAutoSingleScreenSavePendingRef`）を一切変更せず、`novel` メタデータ（`title`, `author`, `synopsis`, `totalChapters`, `latestEpisodePublishedAt`, `lastCheckedAt`, `hasNewUpdate`）のみをサイレント更新して即座に `hasNextChapter === true` とし、その場から「次の話へ」で新着エピソードへ進めること。 | `SYS-REQ-03, 04` / `TR-05`, `SCN-03`, `SCN-04`                   |

---

## 3. テスト計画（UT / VRT / IT の検証観点）

### 3.1 単体テスト（Vitest）

| 対象ファイル                                                                                                                        | 主な検証観点（100% C0 / C1 / Functions カバレッジ必須）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| :---------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/constants/cache.test.ts`<br>`src/shared/utils/cache.test.ts`                                                            | ・`UPDATE_CHECK_THRESHOLD_MS === 3600000` の定数検証<br>・`isUpdateCheckTarget` の境界値（`lastCheckedAt === null`、不正日付、`3599999ms` 経過で `false`、`3600000ms` 経過で `true`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/features/cache/services/cacheScheduler.test.ts`                                                                                | ・4 段階優先度順序（`high > medium > update > low`）<br>・`high`（即時読込 / `refreshNovelIndex`）による `update` 0ms 割り込み・先頭再配置・`current` 非加算・`preempted` 通知と `high` 完了後自動再開<br>・`medium` による `activeUpdateSleeping` 時即退避 vs 通信中時現作品完了後優先<br>・`update` 実行中・待機中の `low` 一括キャッシュ `preempted` 退避と `update` 空後の自動再開<br>・スケジューラ横断 `lastNetworkRequestCompletedAt` 1.5s レート制限、複数ページ目次 500ms 維持＋完了後 1.5s ガード<br>・`enqueueUpdateCheck`: 重複排除、`force: false` 時最新 DB 再判定、`force: true` への待機中昇格、進行中バッチへの動的 `total` 加算、投入即時 resolve、エポック競合ガード<br>・`refreshNovelIndex`: FIFO 調停、`updateQueue` / 実行中同一作品除去＆`total` 補正（全空時 `completed` 遷移）、通信前後 Tombstone `null` 返却、エラー reject、`manual_refresh` イベント配信、caller `AbortSignal` reject<br>・`update` 1 作品失敗時スキップ・`current++` 継続、通信前後 Tombstone 保護<br>・`cancelNovelTasks` / `cancelAllTasks` / `dispose` での `update`・`refreshNovelIndex` 安全停止（`pauseNovelTasks` は `low` のみ） |
| `src/app/ServiceProvider.test.tsx`<br>`src/features/cache/hooks/useBackgroundUpdateCheck.test.ts`（MK1 新規）<br>`src/App.test.tsx` | ・`ServiceProvider` が `createCacheScheduler` へ `fetchFullNovelIndex` を渡すこと<br>・`useBackgroundUpdateCheck`: `isReady` 起動時スキャン、`visibilitychange → visible` 毎のスキャン（休止閾値なし）、0 件スキップ、多重スキャン抑止、例外安全捕捉、アンマウント保護<br>・`AppContent` への `useBackgroundUpdateCheck` 並置マウント検証                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `src/features/bookshelf/hooks/useBookshelf.test.ts`<br>`src/features/bookshelf/components/BookshelfContainer.test.tsx`              | ・マウント時 `getUpdateCheckProgress` 復元（進行中/非進行中）、`subscribeUpdateCheckProgress` 追従、`subscribeNovelUpdated` サイレント最新化<br>・初回ロード自動投入、`checkUpdates(forceAll)` 二重起動ガード・お気に入りフィルタ限定・`MouseEvent` 等の非 boolean 引数渡下時における `force === true` 正規化（1 時間以内更新済み作品の強制再チェック保証）<br>・`BookshelfContainer`: `bookshelf-refresh-button` クリック時に `MouseEvent` を渡さず `checkUpdates(true)` を実行すること<br>・アンマウント時にタスク継続、`deleteNovel` 前 `cancelNovelTasks(novelId, { clearQueue: true })` 先行呼び出し<br>・`cacheScheduler` 未注入フォールバック互換、定数/ヘルパー再エクスポート互換                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `src/features/novel-detail/hooks/useNovelDetail.test.ts`                                                                            | ・`refreshToc`: `pauseNovelTasks` 後の `refreshNovelIndex` 呼び出し、`null` 返却時安全終了、エラー時画面維持、post-`await` `isMountedRef` ガード、`wasBatchCaching` 自動再開、未注入フォールバック<br>・`subscribeNovelUpdated`: `source === "background_update"` 受信時の即時 `reloadDetail({ silent: true })`、排他操作中の `pendingSilentReloadRef` 遅延回収、`manual_refresh` 時二重リロード抑止                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `src/features/reader/hooks/useReader.test.ts`<br>`src/features/settings/hooks/useStorageCache.test.tsx`                             | ・`useReader`: `subscribeNovelUpdated` 受信時に `novel` メタデータのみ更新し、`bookmarkChapterIndex` / `bookmarkScrollProgress` / `lastReadAt` / `currentPage` / `scrollProgress` / `hasPendingBookmarkRef` / `hasUserChangedPageRef` / `bookmarkConflict` / `isAutoSingleScreenSavePendingRef` を一切変更しないこと、最新話閲覧中の `hasNextChapter === true` 化<br>・`useStorageCache`: `clearCache` 前 `cancelAllTasks` による `update` / `refreshNovelIndex` 停止整合                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

### 3.2 Storybook ＆ VRT（1280px / 375px）

- 本要望はバックグラウンドスケジューラ・カスタムフック層の統合が中心であり、Presentational UI コンポーネント（`BookshelfPage`, `NovelDetailPage`, `ReaderPage`, `SettingsPage`）の DOM 構造・CSS スタイル変更は予定していない（既存の `updateCheckProgress` 表示およびエラー/通知表示契約を維持）。MK2 完了後に `npm run test:vrt` で既存全ストーリー（1280px / 375px）のリグレッション 0 件を確認する。

### 3.3 Playwright システム結合テスト（`SCN-03`, `SCN-04`）

- **`SCN-03`（`test/it/scenarios/scn03-bookshelf-update-and-sort.spec.ts`）**:
  - 本棚画面（`SCR-01`）で更新確認を開始した直後に別画面（`SCR-02` 等）へ遷移しても更新確認が中断せず完走し、再度 `SCR-01` に戻ると進行中進捗の復元または完了済み結果（`NEW` バッジ・最新話数・しおり自動進行）が反映されること（`AC-BS-17`）。
  - 1 時間以内に更新確認済み（`isUpdateCheckTarget === false`）の作品が存在する状態でヘッダーの `bookshelf-refresh-button` をクリックした際、`MouseEvent` 流入によるスキップを起こさず強制更新（`force: true`）が実行され `last_checked_at` が更新されること（`AC-BS-10`, `TR-17`）。
  - リーダー画面（`SCR-03`）や他画面表示中にフォアグラウンド復帰（`visibilitychange` → `visible`）またはアプリ起動をトリガーとして 1 時間経過作品の自動更新確認が走り、リーダー閲覧中の最新話からその場で「次の話へ」進めること（`AC-BS-17`, `AC-RD-38`）、および `SCR-02` 表示中に裏で完了した更新で目次一覧がサイレント更新されること（`AC-ND-32`）。
- **`SCN-04`（`test/it/scenarios/scn04-prefetch-and-cache.spec.ts`）**:
  - `CacheScheduler` 4 段階優先度（`high > medium > update > low`）調停：作品更新確認（`update`）実行中に `SCR-02` 目次更新（`refreshToc`、`high` 0ms 割り込み＋同一作品 `update` 重複除去）または `SCR-03` 未キャッシュ話読込（`high` 0ms 割り込み）と 5 話先読み（`medium`）が優先完了し、その後 `update` → `low` の順で自動再開すること（`AC-ND-32`, `AC-RD-35`, `AC-RD-38`）。
  - 設定画面（`SCR-05`）のキャッシュ一括削除（`TR-20`）で実行中の `update` / `refreshNovelIndex` / `low` タスクが競合なく停止すること（`AC-ST-16`）。

> [!IMPORTANT]
> **テスト実装規律（`docs/guidelines/testing.md` §3.9〜§3.11 準拠）**:
>
> - 非同期 `await` 境界直後は必ず `isMountedRef.current` / `AbortSignal.aborted` を検証し、アンマウント済み State 更新やキャンセル済み DB 書き込みを遮断する。
> - `vi.spyOn` を使用するテストファイルでは冒頭に `afterEach(() => { vi.restoreAllMocks(); })` を配置する。
> - Playwright IT では固定待機（`page.waitForTimeout`）を使用せず、`waitForServicesReady(page)` ＋ `expect.poll` ＋ `window.Date` `Proxy` 仮想時計を用いて決定論的に検証する。

---

## 4. Sub-issue 分割計画（3 本：MK1 / MK2 / IT）

Step 2 設計更新 PR が人間によりマージされた後、Milestone 15（`Milestone v1.4 (Reader Seekbar UX & Background Update Check Queue)`）を継承して以下の **3 本の Sub-issue** を起票し、順次実装します。

| Sub-issue | 種別 | タイトル（案）                                                                                                           | 主な作業内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 推定規模 |
| :-------- | :--: | :----------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------: |
| **① MK1** |  MK  | `[v1.4][#395-MK1] CacheScheduler 4段階優先度更新キュー拡張・useBackgroundUpdateCheck 新設と UT (#395)`                   | ・`src/shared/constants/cache.ts`（`UPDATE_CHECK_THRESHOLD_MS`）および `src/shared/utils/cache.ts`（`isUpdateCheckTarget`）＋各 UT 追加<br>・`src/features/cache/types.ts`・`cacheScheduler.ts`・`cacheScheduler.test.ts` の TDD 実装（4段階優先度、共有レート制限、5 メソッド、Tombstone 保護、キャンセル拡張、C0/C1/Functions 100%）<br>・`ServiceProvider.tsx`（`fetchFullNovelIndex` 注入）＋ `ServiceProvider.test.tsx` 更新、および `tsconfig.app.json`（`"include": ["src", "test"]`）下での型コンパイル互換維持のため既存 `: CacheScheduler` モック定義 3 ファイル（`src/features/novel-detail/hooks/useNovelDetail.test.ts`, `src/features/reader/hooks/useReader.test.ts`, `src/features/settings/hooks/useStorageCache.test.tsx`）へ新規 5 メソッドの `vi.fn()` スタブを追加<br>・`src/features/cache/hooks/useBackgroundUpdateCheck.ts`・`useBackgroundUpdateCheck.test.ts` 新規作成（同時に本差分仕様・`architecture.md`・`bookshelf.md` の `related_tests`・構成図へ登録）、`src/App.tsx` マウント＋ `App.test.tsx` 検証（Gate 1〜6 完了後 AI 自律マージ） | ~370 行  |
| **② MK2** |  MK  | `[v1.4][#395-MK2] useBookshelf / useNovelDetail / useReader の CacheScheduler 更新キュー統合と UT (#395)`                | ・`src/features/bookshelf/hooks/useBookshelf.ts`＋`BookshelfContainer.tsx`（`onCheckUpdates` の DOM イベント遮断）＋`useBookshelf.test.ts`・`BookshelfContainer.test.tsx` 更新（進捗復元、リアルタイム追従、自動/手動 `enqueueUpdateCheck` と `force` boolean 正規化、離脱継続、`deleteNovel` 前 `cancelNovelTasks`、定数/ヘルパー再エクスポート）<br>・`src/features/novel-detail/hooks/useNovelDetail.ts`＋`useNovelDetail.test.ts` 更新（`refreshToc` の `refreshNovelIndex` `high` 統合、`subscribeNovelUpdated` `background_update` サイレントリロード／排他遅延）<br>・`src/features/reader/hooks/useReader.ts`＋`useReader.test.ts` 更新（`subscribeNovelUpdated` メタデータ限定サイレント更新・読書位置保護）<br>・`src/features/settings/hooks/useStorageCache.test.tsx` への `update` / `refreshNovelIndex` 停止整合機能テスト補強、VRT 全件 PASS 確認（Gate 1〜6 完了後 AI 自律マージ）                                                                                                                                                                       | ~310 行  |
| **③ IT**  |  IT  | `[v1.4][#395-IT] Playwright SCN-03 / SCN-04 更新確認バックグラウンドキュー統合検証・全体回帰確認と仕様アーカイブ (#395)` | ・`test/it/scenarios/scn03-bookshelf-update-and-sort.spec.ts` および `scn04-prefetch-and-cache.spec.ts` の拡充（`AC-BS-17`, `AC-ND-32`, `AC-RD-35`, `AC-RD-38`, `AC-ST-16`）<br>・Playwright IT 全シナリオ（`SCN-01`〜`SCN-07`）100% PASS 確認<br>・本差分仕様書の `status: "Completed (Archived)"` 更新と `docs/specs/changes/archive/issue-395-background-update-check-queue.md` への `git mv` 移動、本ファイル内相対リンクの `archive/` 階層補正（`../` → `../../`、`../../` → `../../../`）、`docs/index.md`・影響正本 7 冊・`docs/quality/bug-and-handover-log.md` の `related_specs` 更新、および正本 7 冊の `status: "Approved"` 復帰（`npm run lint:okf` PASS 確認）<br>・`Closes #395`（および `Closes #<IT-Sub-issue>`）を設定し人間承認・マージで親 Issue クローズ                                                                                                                                                                                                                                                                                            | ~200 行  |

---

## 5. 申し送り事項（Handover Items: `HO-43`）・Android 実機検証計画

[docs/guidelines/workflow.md §2.2](../../../guidelines/workflow.md#22-android-実機検証の実施判断基準と試験項目表フォーマット) の判断基準に基づき、本要望の実機検証タイミングを以下の通り決定します。

- **実施区分**: **B. Milestone 最終レビュー後に一括で実機検証を実施**（完了ゲート: **`Milestone v1.4 完了前`**）
- **判断理由**:
  - Android ネイティブ層（Java / Capacitor Plugin / WebView ブリッジ / OS 権限・インテント）の新設・変更を伴わない（`WorkManager`・OS 通知は対象外）。
  - 物理ジェスチャーやハードウェアキー制御の変更を含まず、TypeScript のスケジューラ調停・React Hooks・SQLite リポジトリ統合が中心であり、4 段階優先度・`AbortSignal` 割り込み・レース保護は Vitest UT および Playwright IT で決定論的に検証可能。
  - 実機環境では、アプリ起動/フォアグラウンド復帰時の更新確認・本棚離脱後の継続と復帰復元・リーダー読書中の割り込みと新着話遷移・キャッシュ整理停止の最終スモーク確認に留まるため、同一 Milestone 内の `#394`（`HO-42`）と一括で実機検証する。
- **登録する申し送り事項（[docs/quality/bug-and-handover-log.md](../../../quality/bug-and-handover-log.md) へ登録）**:

|     ID      | 申し送り事項の内容                                                                                                                                                                                                                                                                                                                                          | 解決先                                           |       完了ゲート        |  状態  |
| :---------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------- | :---------------------: | :----: |
| **`HO-43`** | Android 実機における本棚画面（`SCR-01`）離脱後のバックグラウンド作品更新確認（`CacheScheduler` `'update'` 優先度）継続・復帰時進捗復元、アプリ起動/フォアグラウンド復帰時自動更新確認、リーダー（`SCR-03`）閲覧中の割り込み調停および新着話検知時のその場での次話遷移、ならびに作品削除・設定画面（`SCR-05`）キャッシュ整理時のタスク安全停止のスモーク確認 | Milestone `v1.4` 実機一括検証（#394 と一括実施） | Milestone `v1.4` 完了前 | `Open` |
