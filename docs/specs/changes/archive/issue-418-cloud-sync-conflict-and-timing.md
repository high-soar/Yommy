---
type: spec-delta
title: "Google Drive同期前の読書開始時におけるしおり上書き防止（進捗競合ダイアログ選択）と同期タイミング・順序の改善"
description: "Issue #418 に対する差分仕様。リーダー表示中のしおり進捗競合ダイアログ選択（話数差または同一話20%以上かつpaged時2ページ以上）、SyncEngine 2段階Pull/双方向Push・ActiveReaderConflictHandler・CacheScheduler.runRateLimitedTask 連携、アプリルート統一自動Pull（起動時・visible 60sクールダウン）と hidden/exitApp Push フラッシュ保護、テスト計画、Sub-issue 3本分割計画、および実機検証計画（HO-44）。"
issue: "#418"
status: "Completed (Archived)"
updated: "2026-12-27"
tags:
  - delta
  - cloud-sync
  - google-drive
  - bookmark
  - conflict-dialog
  - cache-scheduler
  - reader
  - bookshelf
  - novel-detail
  - settings
  - ho-44
  - milestone-v1.5
related_specs:
  - docs/specs/requirements.md
  - docs/specs/architecture.md
  - docs/specs/screen-transitions.md
  - docs/specs/db-schema.md
  - docs/specs/features/bookshelf.md
  - docs/specs/features/novel-detail.md
  - docs/specs/features/reader-view.md
  - docs/specs/features/settings.md
  - docs/quality/bug-and-handover-log.md
related_tests:
  - src/shared/constants/bookmark.test.ts
  - src/features/cache/services/cacheScheduler.test.ts
  - src/features/cloud-sync/services/syncEngine.test.ts
  - src/features/cloud-sync/hooks/useBackgroundAutoPull.test.ts
  - src/app/ServiceProvider.test.tsx
  - src/App.test.tsx
  - src/features/bookshelf/hooks/useBookshelf.test.ts
  - src/features/bookshelf/components/BookshelfContainer.test.tsx
  - src/features/novel-detail/hooks/useNovelDetail.test.ts
  - src/features/settings/hooks/useStorageCache.test.tsx
  - src/features/reader/components/BookmarkConflictDialog.test.tsx
  - src/features/reader/components/ReaderPage.test.tsx
  - src/features/reader/components/ReaderContainer.test.tsx
  - src/features/reader/hooks/useReader.test.ts
  - test/vrt/vrt.spec.ts
  - test/it/scenarios/scn05-cloud-sync.spec.ts
---

# Google Drive同期前の読書開始時におけるしおり上書き防止（進捗競合ダイアログ選択）と同期タイミング・順序の改善（Issue #418）

## 1. 背景・目的・スコープ・リリース種別

### 1.1 背景と課題

タブレットで読み進めた直後にスマホでアプリを起動し、Google Drive 同期（Pull）が完了する前に同じ作品を開いて読み始めた場合、現行実装（`v1.4.0`）には以下のリスクが存在する。

1. **起動直後のしおり・`last_read_at` 上書きと trailing Push 逆流**:
   - `useReader` の初期ロード時、未読作品（`bookmarkChapterIndex === null` → 本棚から `1` 話起動）や別話数を開いた際に即座に `updateBookmark`（`last_read_at = now`）が書き込まれる。
   - ページめくり・スクロール操作（300ms デバウンス）や 1 ページ完結短文エピソードの自動保存（`1.0`）でも `last_read_at = now` が書き込まれ、`pullAndMerge()` 完了直後の trailing Push（`hasUnsyncedChanges === true`）がタブレットの進捗をスマホ側の進捗で上書きし得る。
2. **同一話内の大きな進捗乖離の見逃しと移動先位置の不足**:
   - 現行 `useReader` の競合判定は `remoteBookmarkChapterIndex !== currentChapterIndex` のみで、同一話内の `bookmarkScrollProgress` の大きなズレを検知しない。また `"move"` 選択時に話数先頭（`0%`）へ移動するため途中位置を復元できない。
3. **Pull 順序・ロック競合・双方向 Push の欠落**:
   - `SyncEngine.mergeNovels()` が新規作品や既存作品の `fetchFullNovelIndex` を排他ロック内で直列 `await` しており、既存ローカル作品のしおり反映が遅延し、`CacheScheduler` の 1.5 秒レート制限・優先度調停の外で動作していた。
   - `doPushCurrentState()` はリモート取得・Tombstone 反映を行うが `remoteState.novels` のローカル DB 反映と `subscribePullCompleted` 通知を行っていなかった。
4. **ライフサイクル同期タイミングの漏れ・重複**:
   - `useBackgroundAutoPull` は 5 分（`300,000ms`）以上の連続 `hidden` 後復帰に限定され、起動直後 Pull は `useBookshelf` マウントごとに分散していた。
   - `visibilitychange -> "hidden"` 時は `flushBookmark()` が 2.5 秒デバウンスの `notifyChanged()` を呼ぶだけで、`syncEngine.flushDebouncedPush()` が本番コードから呼ばれていなかった。`App.tsx` の `TR-13` 2 回バックキー終了時もフラッシュせずに `exitApp()` していた。

### 1.2 目的・解決方針

Step 1 合意事項（`/grill-me` 完了）に基づき、Web / TypeScript 層のみで以下を実装する。

1. **リーダー表示中（`SCR-03`）限定の進捗競合ダイアログ選択**:
   - 異なる話数は常に競合。同一話数は進捗率差 `>= 20%`（`0.20`、浮動小数誤差許容 `1e-9`）、かつ実効 `"paged"` モード時はページ差 `>= 2` ページも満たす場合に競合とする。
   - リーダー外（`SCR-01` / `SCR-02` / `SCR-05` 等）では既存の `lastReadAt` ベース LWW 自動マージを維持する（遅延保留キューは導入しない）。
   - `"move"` 選択時は対象話の `remoteScrollProgress` まで正確に復元する。
2. **2 段階 `pullAndMerge()` と `CacheScheduler` 連携**:
   - Stage 1（外部 HTTP 通信 0 回・ロック内即時反映）で Tombstone・お気に入り LWW・既知既読和集合・範囲内しおり反映と `ActiveReaderConflictHandler` 判定・通知を完了させ、Stage 2（目次取得が必要な作品のみ `CacheScheduler.runRateLimitedTask` 経由）を後段に分離する。
   - `doPushCurrentState()` も同様に双方向ローカル反映・通知を行う。
3. **アプリルート統一自動 Pull（起動時 ＋ `visible` 60 秒クールダウン）と終了・休止時 Push フラッシュ保護**:
   - `useBackgroundAutoPull` をアプリルート（`AppContent`）へ一本化し、`useBookshelf` のマウントごとの重複 Pull を廃止する。
   - `hidden` 時および `TR-13` アプリ終了時に `syncEngine.flushDebouncedPush()` を呼び出す（終了時は最大 `2000ms` タイムアウト保護付き）。

### 1.3 スコープ外（Out of Scope）

- Android ネイティブ層（`CloudSyncPlugin.java` 等）の改修（Google Drive `If-Match` / `ETag` 最適化、`findSyncFileId` の `orderBy` 等）。
- SQLite テーブル定義（`docs/specs/db-schema.md`）の DDL 変更。
- クライアント端末時刻に依存しないサーバー権威タイムスタンプ・カスタムバックエンド導入。
- Google Drive 以外のクラウドストレージ、および OS `WorkManager` によるアプリ非起動時バックグラウンド同期。
- リーダー外画面で検知した競合を保持する遅延保留キュー。

### 1.4 リリース種別（Track A）

- **リリース種別**: Track A（`Milestone v1.5` / 予定バージョン `v1.5.0`、`MINOR`）
- **GitHub Milestone**: `#16` `Milestone v1.5 (Cloud Sync Conflict Choice & Lifecycle Timing)`
- **`package.json` バージョン更新**: **本 Issue `#418`（Step 2 / MK / IT）では変更しない**（現行 `"1.4.0"` を維持し、Milestone `v1.5` Step 3 の最終承認 PR で `"1.5.0"` へ更新する）。

---

## 2. 設計仕様差分（Delta Design）

### 2.1 しおり進捗競合の共有定数（`src/shared/constants/bookmark.ts`）

既存の `BOOKMARK_END_PROGRESS_THRESHOLD` / `SCROLL_END_SNAP_TOLERANCE_PX` / `isBookmarkAtEnd` に以下を追加する。

```ts
/** 同一話内しおり競合を判定する進捗率差の閾値（20%） */
export const SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD = 0.2;

/** 同一話内しおり競合の浮動小数誤差許容値 */
export const SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON = 1e-9;

/** 同一話内・実効 paged モードで競合とみなす最小ページ差 */
export const SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF = 2;
```

- **進捗差の判定式**:
  - `Math.abs(remoteProgress - currentProgress) + SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON >= SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD`
  - 実効 `"paged"` モード（かつ `totalPages` が確定済み）では、さらに `Math.abs(remotePage - currentPage) >= SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF` を満たすこと（ここで `page = totalPages > 1 ? Math.round(clamp(progress, 0, 1) * (totalPages - 1)) + 1 : 1`）。

### 2.2 `CacheScheduler.runRateLimitedTask` と `ServiceProvider` DI 順序

#### 2.2.1 `src/features/cache/types.ts` / `cacheScheduler.ts`

```ts
export interface CacheScheduler {
  // ...既存メソッド...
  /** バックグラウンド同期の目次補完など、共有1.5秒レート制限・'update'同等優先度で単発タスクを実行する（キャンセル/破棄時は null） */
  runRateLimitedTask<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options?: { novelId?: string },
  ): Promise<T | null>;
}
```

- **優先度・割り込み仕様**:
  - `updateQueue` とは独立した内部 FIFO キュー `rateLimitedQueue` で管理し、`UpdateCheckProgress`（`isCheckingUpdates`, `current`, `total`）へ一切影響させない。
  - `updateQueue` とは `'update'` 同等優先度の到着順 FIFO（`high > medium > update/rateLimited > low`）として単一スケジューラワーカーで直列化する。
  - 既存の `lastNetworkRequestCompletedAt` を共有し、直近ネットワーク完了から `PREFETCH_INTERVAL_MS`（`1500ms`）未満であれば残り時間をスリープしてから `fn(signal)` を実行する。
  - **`'high'` 割り込み時**: 実行中・待機中の試行を `AbortSignal`（`reason: "preempted"`）で 0ms 中断し、**`rateLimitedQueue` の先頭へ再投入して `'high'` / `'medium'` 完了後に新しい `AbortSignal` で自動再試行する**（呼び出し元 Promise は pending のまま維持し、`null` を返さない）。
  - **`'medium'` 割り込み時**: 1.5 秒レート制限スリープ中のみ退避・先頭再配置して後続で自動再実行し、`fn(signal)` 実行開始後は現試行完了を待つ。
  - **`null` 返却条件**: `cancelNovelTasks(novelId)`（`options?.novelId` 一致時）・`cancelAllTasks()`・`dispose()` によって明示的にキャンセルされた場合のみ例外を送出せず `null` を返す。
  - **例外伝播とタイムスタンプ更新ガード**: `fn(signal)` が非 Abort 例外を投げた／reject した場合は呼び出し元 Promise をそのまま reject する。完了時（成功・非 Abort 失敗いずれも）の `lastNetworkRequestCompletedAt = Date.now()` 更新は **`!attemptSignal.aborted` ガード下でのみ** 実行する（中断直後の不要な 1.5 秒待機を抑止）。

#### 2.2.2 `src/app/ServiceProvider.tsx`

- 初期化順序を `cacheScheduler` 先行生成 → `new SyncEngine({ ..., cacheScheduler })` 注入へ変更する。
- `SyncEngineDependencies.cacheScheduler?: CacheScheduler` はオプショナルとし、未注入時（既存単体テスト等）は従来通り直接 `fetchFullNovelIndex` を実行する後方互換を維持する。

### 2.3 `SyncEngine` 拡張（`src/features/cloud-sync/services/syncEngine.ts`）

#### 2.3.1 `ActiveReaderConflictHandler` 契約と競合中リモートしおり保護

```ts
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
}
```

- **`SyncEngine` 公開メソッド契約**:
  - `registerActiveReaderHandler(handler: ActiveReaderConflictHandler): () => void`（戻り値で登録解除）
  - `clearPendingConflictBookmark(novelId: string): void`（明示解決完了時に保持中のリモートしおり保護を解除）
  - `getLastPullCompletedAt(): number | null`（直近 Pull / 双方向 Push のリモート検証完了エポック ms、未完了時は `null`）
- **競合判定・範囲外しおり保護（DB & Push）**:
  - `evaluateRemoteBookmark(candidate)` が `"conflict"` を返した場合、Stage 1 では **ローカル DB のしおり（`bookmarkChapterIndex` / `bookmarkScrollProgress` / `lastReadAt`）をリモート値へ上書きしない**。一方、`isFavorite`/`updatedAt` LWW・既知 `readChapterIds` 和集合・`totalChapters` 補完（非破壊項目）は通常通り反映する。
  - **範囲外しおりの Stage 1 暫定保護**: Stage 1 時点で `remoteChapterIndex > localNovel.totalChapters`（またはローカル該当話行が未登録で `deferredTocTargets` 送り）であっても、`activeReaderHandler?.getActiveNovelId() === novelId` であれば **Stage 1 内で即座に `evaluateRemoteBookmark(candidate)` を呼び出す**（別話競合は目次取得なしで判定可能）。`"conflict"` 返却時、またはアクティブ表示に関わらず範囲外リモートしおりの `remoteLastReadAt` がローカルより新しい場合は、Stage 1 ロック解放前に `pendingConflictBookmarks` へ暫定登録し、Stage 2 完了前の Trailing Push や `hidden`/`exitApp` `flushDebouncedPush()` によるリモートしおり上書き消失を防止する。
  - `pendingConflictBookmarks: Map<string, { bookmarkChapterIndex: number; bookmarkScrollProgress: number; lastReadAt: string | null; totalChapters: number }>` は、`buildMergedSyncNovels`（Push マージ）において対象 `novelId` が存在する限り保持中リモートしおりを優先維持する（`isFavorite` / `readChapterIds` / `totalChapters` は通常通りマージ）。
  - **ハンドラ解除時の保持・クリア境界**: `SCR-03` アンマウントや `novelId` 切替で `activeReaderHandler` が解除されても、**未解決の `pendingConflictBookmarks` は無条件削除しない**（アンマウント直後の Push によるリモート上書き防止）。解除は以下の 3 条件のいずれかでのみ行う：① ユーザー明示選択（`"move"` / `"keep"`）後の `clearPendingConflictBookmark(novelId)`、② ローカル作品削除／Tombstone 伝播、③ 対象作品がリーダーで非表示（`activeReaderHandler?.getActiveNovelId() !== novelId`）かつ範囲内の状態で後続 `pullAndMerge()`（`source: "pull"`）の Stage 1 が実行され通常 LWW で精算完了した後（`source: "push"` 時はアンマウント直後保護のため保持）。

#### 2.3.2 2 段階 `pullAndMerge()`

`pullAndMerge()` は呼び出し元の `await` 完了を待つ契約を維持しつつ（Stage 1 + Stage 2 + 保留時 trailing Push）、内部を以下の 2 段階に分離する。

- **Stage 1（排他ロック `runExclusive` 内・外部 HTTP 通信 0 回・即時ローカル反映）**:
  1. `cloudSyncBridge.getAuthState()` が `connected` 以外なら即 `{ pulled: false, mergedNovels: 0 }` を返す（`lastPullCompletedAt` は更新しない）。
  2. `pullFile()` → `validateSyncState()` → Tombstone 解決（`deletedNovels` 削除伝播・現存作品向け `purgeDeletedNovels`）を実行する。
  3. ローカル既存作品に対し、`isFavorite`/`updatedAt` LWW・ローカルに存在する `readChapterIds` の和集合・範囲内しおり（`remoteChapterIndex <= localNovel.totalChapters` かつローカル章が存在する場合）を即時反映する。
     - `activeReaderHandler?.getActiveNovelId() === novelId` の場合は `evaluateRemoteBookmark(candidate)` を呼び出し、`"conflict"` の場合は DB しおり上書きを保留し `pendingConflictBookmarks` に登録する。
     - `"apply"` またはリーダー未表示時は既存 LWW ルール（`lastReadAt` 比較・旧形式 `undefined` 互換・末尾到達時の新着自動進行 `lastReadAt` 保持）を即時適用する。
  4. 目次取得が必要な作品（未登録の新規作品、または `remoteNovel.totalChapters > localNovel.totalChapters` / 未登録 `readChapterIds` / 範囲外 `bookmarkChapterIndex` を持つ既存作品）を `deferredTocTargets` としてキューに積む（範囲外かつ新しいリモートしおりは上記 §2.3.1 に従い Stage 1 ロック解放前に `pendingConflictBookmarks` へ暫定登録済み）。
  5. `lastPullCompletedAt = Date.now()` および `cloud_sync_last_synced_at` を更新し、`notifyPullCompleted({ pulled: true, mergedNovels })` を即時発火する（これにより既存作品のしおり競合ダイアログ・本棚/詳細更新が新規作品の目次 HTTP 待ちなしで即座に表示される）。
- **Stage 2（長期 Drive ロック外・`cacheScheduler.runRateLimitedTask` 経由・`inFlightStage2NovelIds` 重複排除）**:
  1. `deferredTocTargets` の各作品について、`inFlightStage2NovelIds: Set<string>` で重複投入を防ぎつつ、`cacheScheduler?.runRateLimitedTask`（未注入時は直接実行）経由で `parseNovelUrl`（SSRF 検証）→ `fetchFullNovelIndex` を作品単位の `try/catch`（警告ログ出力して継続）で実行する。
  2. HTTP 取得前後に短い `runExclusive` ブロックで Tombstone（`deleted_novels` / `getNovelById` による削除済み復活防止）、最新 DB `lastReadAt`、および最新 `pendingConflictBookmarks` を再検証する。Stage 1〜Stage 2 間に新しい Pull/Push が完了してより新しい `lastReadAt` が DB または `pendingConflictBookmarks` に記録されていた場合は古い `remoteNovel` のしおり適用をスキップし、巻き戻しを防ぐ。
  3. 検証通過時のみ `upsertNovelWithToc(..., { updateOnly: true })`（新規は `upsertNovelWithToc` + `updateSyncMetadata`）と未反映しおり・既読マージを適用する（ここでも `activeReaderHandler` の `"conflict"` 判定を適用する）。
  4. Stage 2 で 1 件以上の DB 反映が行われた場合は、再度 `notifyPullCompleted({ pulled: true, mergedNovels: stage2Count })` を発火する。
- **Trailing Push**:
  - Stage 1・Stage 2 完了後、`hasUnsyncedChanges === true` の場合はデバウンスを解除して `pushCurrentState()` を即時実行する（ただし `pendingConflictBookmarks` に残る未解決競合作品のしおりは保持される）。

#### 2.3.3 双方向 `doPushCurrentState()` と二重通知・完了待機境界

- `doPushCurrentState()` で `pullFile()` により `remoteState` を取得・検証した上で Stage 1 ローカル DB 反映（お気に入り LWW・既知既読和集合・しおり LWW / `activeReaderHandler` 判定・範囲外暫定保護）を実行し、Stage 1 完了直後に `lastPullCompletedAt = Date.now()` を更新する（Stage 1 失敗時に 60 秒クールダウンを誤抑止しない）。
- **二重反映・二重通知の抑止**: `notifyPullCompleted({ pulled: true, mergedNovels })` は **Stage 1 で実際にローカル DB 変更または新規競合判定が 1 件以上発生した場合（`appliedLocalChangesCount > 0`）のみ** 発火する。これにより、`pullAndMerge()` 直後の Trailing Push や `sync()`（`pullAndMerge` → `pushCurrentState`）で同一 `remoteState` に対する不要な二重通知は発生しない。
- **Stage 2 の実行・エラー境界**: `pushCurrentState()` は `pushFile()` 完了後に即 resolve する（`hidden` / `TR-13` `2000ms` 終了フラッシュが外部小説サイトの目次 HTTP を待たないようにするため）。`doPushCurrentState()` で新たな `deferredTocTargets` が見つかった場合のみ、`inFlightStage2NovelIds` で重複排除した上で Stage 2 を fire-and-forget バックグラウンド実行する（作品単位 `try/catch` に加え外側にも `.catch(() => {})` を付与し UnhandledRejection を防止）。

#### 2.3.4 `flushDebouncedPush()` の拡張

- 現行は `debounceTimer !== null` のときのみ実行しているが、`this.debounceTimer !== null || this.hasUnsyncedChanges` のいずれかが真であれば即時フラッシュする（どちらも偽なら 0ms の no-op）。
- `flushDebouncedPush()` 実行中にデバウンスタイマーが存在する場合は解除してから `pushCurrentState()` を完了待機し、失敗時は例外を再スローしつつ（401 失効時を除く）`hasUnsyncedChanges = true` を保持する（呼び出し元の `hidden` / `exitApp` / `useBackgroundAutoPull` は `.catch(() => {})` で捕捉しクラッシュさせない）。

### 2.4 アプリルート統一自動 Pull・休止/終了時 Push フラッシュ

#### 2.4.1 `src/features/cloud-sync/hooks/useBackgroundAutoPull.ts`

```ts
/** フォアグラウンド復帰時の自動 Pull クールダウン間隔（60秒） */
export const AUTO_PULL_COOLDOWN_MS = 60_000;

/** 後方互換エイリアス（旧 5 分定数を参照するテスト/呼び出し元の段階的移行用） */
export const BACKGROUND_SYNC_THRESHOLD_MS = AUTO_PULL_COOLDOWN_MS;
```

- `AppContent` ルートに常時マウントされ、以下のライフサイクルを統一管理する（`isReady === true` かつ `syncEngine` 存在時）。
  1. **アプリ起動時（1 回のみ）**: `isReady === true` 到達時に `cloudSyncBridge.getAuthState()` が `connected` であれば `syncEngine.pullAndMerge()` を 1 回実行する（`didStartupPullRef` で二重起動抑止）。
  2. **フォアグラウンド復帰時（`visibilitychange -> "visible"`）**: `syncEngine.getLastPullCompletedAt()` が `null`、または `Date.now() - lastPullCompletedAt >= AUTO_PULL_COOLDOWN_MS`（60 秒）を満たし、かつ `connected` であれば `syncEngine.pullAndMerge()` を実行する（`isPullingRef` で多重実行抑止）。
  3. **バックグラウンド移行時（`visibilitychange -> "hidden"`）**: `void syncEngine.flushDebouncedPush().catch(() => {})` を実行し、未送信の変更（直前のしおり・既読・お気に入り変更）を即座にフラッシュ試行する。
- **`useBookshelf.ts`**:
  - 初回マウント時に個別実行していた `syncEngine.pullAndMerge()` IIFE を削除する（`subscribePullCompleted` による `reloadNovels({ silent: true })` 購読のみ維持する）。

#### 2.4.2 `src/App.tsx`（`TR-13` 2 回バックキー終了時タイムアウト保護付きフラッシュ）

```ts
/** アプリ終了時の Push フラッシュ待機上限（ms） */
export const EXIT_PUSH_FLUSH_TIMEOUT_MS = 2000;
```

- `SCR-01` で 2 秒以内に 2 回目のバックキーが押下された際、`appBridge.exitApp()` の直前に以下を実行する（`finally` でタイマーを確実に `clearTimeout` する）。

```ts
let timeoutId: ReturnType<typeof setTimeout> | undefined;
try {
  await Promise.race([
    syncEngine?.flushDebouncedPush().catch(() => {}) ?? Promise.resolve(),
    new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, EXIT_PUSH_FLUSH_TIMEOUT_MS);
    }),
  ]);
} finally {
  if (timeoutId !== undefined) {
    clearTimeout(timeoutId);
  }
}
await appBridge.exitApp();
```

### 2.5 `useReader` / `BookmarkConflictDialog` / `ReaderPage` / `ReaderContainer`

#### 2.5.1 `src/features/reader/hooks/useReader.ts`

1. **セッション基準時刻と自己生成時刻の追跡**:
   - `sessionBaselineLastReadAtRef: React.MutableRefObject<string | null>`: リーダー表示開始時（または非競合リモート適用・`"keep"` / `"move"` 完了時）の DB `lastReadAt` を保持する。**自端末の `goToChapter` や 300ms デバウンス保存では `sessionBaselineLastReadAtRef` を進めない**。
   - `selfGeneratedReadAtSetRef: React.MutableRefObject<Set<string>>`: `novelRepository.updateBookmark()` は内部で `new Date().toISOString()` を生成するため、呼び出し前時刻ではなく **毎回 `await novelRepository.getNovelById(novelId)` で読み戻した DB 上の `lastReadAt`**（非 null）を登録し、自己書き込み由来の再通知を競合誤判定から除外する。
   - `novelId` が切り替わった際は、`sessionBaselineLastReadAtRef`, `selfGeneratedReadAtSetRef`, `pendingSameChapterConflictRef`, `hasMeasuredTotalPagesRef`, `bookmarkConflict` をすべてリセットする。
2. **起動直後の不要 `updateBookmark` 抑止**:
   - `loadInitialData` では `await resolveChapterBody` の **前に** `currentChapterIndexRef.current = targetIndex` および `sessionBaselineLastReadAtRef.current = targetNovel.lastReadAt ?? null` を初期化する。
   - `resolveChapterBody` 実行前後に `evaluateRemoteBookmark` で競合（または保留中同一話競合）を検出した場合、保留デバウンスタイマー停止・`hasPendingBookmarkRef.current = false` とした上で **初期ロード時の `updateBookmark(targetNovel.id, targetChapterIndex, 0)` をスキップ** し、`currentChapterIndex`・本文表示・競合ダイアログ表示を正常に完了させる。
   - また、競合ダイアログ表示中（`bookmarkConflictRef.current !== null`）は自動保存（300ms デバウンス）・単一画面短文自動保存（`1.0`）・`flushBookmark()` をすべて抑止する。
3. **`ActiveReaderConflictHandler` 登録・`subscribePullCompleted` 責務分離・競合判定ルール**:
   - マウント中、`syncEngine?.registerActiveReaderHandler(...)` で以下を登録し、アンマウント時に解除する。
   - **`getActiveNovelId()`**: 初期ロード中（`resolveChapterBody` 待機中）の取りこぼしを防ぐため、`novelId ?? novelRef.current?.id ?? null` を返す。
   - **`evaluateRemoteBookmark` と `subscribePullCompleted` の責務分離**: `evaluateRemoteBookmark` 内で競合 state（`bookmarkConflict` / `pendingSameChapterConflictRef`）更新・デバウンスタイマー停止・`hasPendingBookmarkRef.current = false` を直接実行する。既存 `subscribePullCompleted` にあった旧競合判定および旧 `else { bookmarkConflictRef.current = null; setBookmarkConflict(null); }` クリア処理は撤廃し、`subscribePullCompleted` は「非破壊メタデータ（`totalChapters`, `latestEpisodePublishedAt`, `hasNewUpdate`, `isFavorite`, `updatedAt`）反映」および「`bookmarkConflictRef.current === null && pendingSameChapterConflictRef.current === null && !hasPendingBookmarkRef.current` の場合のみの非競合しおり同期」に限定する。
   - **話数が異なる場合**: `remoteChapterIndex !== currentChapterIndex` かつ `remoteLastReadAt` が `sessionBaselineLastReadAtRef` より新しく（`Date.parse` 比較、`NaN` ガード、`selfGeneratedReadAtSetRef` 非包含）→ 常に `"conflict"`。
   - **話数が同じ場合**: `remoteLastReadAt` が `sessionBaselineLastReadAtRef` より新しく（自己生成除外）、かつ：
     - `Math.abs(remoteScrollProgress - currentScrollProgress) + SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON >= SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD`（`0.20`）
     - 実効 `"paged"` モードの場合（明示フラグ `hasMeasuredTotalPagesRef: boolean` を使用。初期値 `false`、章/モード/作品切替で `false` リセット、`setTotalPages(validTotal)` 呼び出し時に `validTotal === 1` でも `true` 化）:
       - `hasMeasuredTotalPagesRef.current === true` であれば、`Math.abs(remotePage - currentPage) >= SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF`（`2`）を満たす場合のみ `"conflict"`（確定 `totalPages === 1` の短文話はページ差 `0 < 2` のため非競合）。
       - `hasMeasuredTotalPagesRef.current === false`（初回レイアウト計測前）の場合は `"conflict"` を返して `pendingConflictBookmarks` を保護しつつ、ダイアログはまだ開かず `pendingSameChapterConflictRef` に候補を保持する。最初の `setTotalPages(validTotal)` 通知時点で再評価し、ページ差 `>= 2` なら `BookmarkConflictDialog` を開き、`< 2`（`validTotal === 1` 含む）なら `pendingSameChapterConflictRef = null`・`syncEngine?.clearPendingConflictBookmark(novelId)` を実行し、`!hasUserChangedPageRef.current && !hasPendingBookmarkRef.current` の場合に限りサイレント反映（`updateBookmark` → `updateSyncMetadata({ lastReadAt: remoteLastReadAt })`、`notifyChanged()` 非実行）する。
4. **`visibilitychange -> "hidden"` 連携**:
   - `hasPendingBookmarkRef.current === true` のとき `await flushBookmark()` を完了させた後に `void syncEngine?.flushDebouncedPush().catch(() => {})` を実行する（未保存変更がなくても `syncEngine` 側の `hasUnsyncedChanges` はアプリルート `useBackgroundAutoPull` の `hidden` リスナーでもフラッシュされる）。
5. **型契約拡張（`GoToChapterOptions` / `BookmarkConflictState`）**:

```ts
export interface GoToChapterOptions {
  startAt?: "start" | "end";
  /** 指定時は startAt より優先して初期進捗率（0.0〜1.0）を復元する（競合移動復元用） */
  initialProgress?: number;
  /** 本文取得失敗時に現在表示中の chapter・currentChapterIndex・ページ位置を破棄せず維持する */
  preserveChapterOnError?: boolean;
  /** 指定時は updateBookmark による now 上書きを行わず、指定の lastReadAt を復元維持する */
  preserveLastReadAt?: string | null;
}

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
```

6. **`resolveBookmarkConflict("move" | "keep")`**:
   - **`"move"`**（DB 書込順序統一：`updateBookmark` → `updateSyncMetadata({ lastReadAt })`、`notifyChanged()` は呼ばない）:
     - **同一話数の場合（in-place 復元）**: HTTP 再取得や章再ロードを行わず、現在表示中の本文のまま `initialScrollProgress` / `scrollProgress` を `remoteScrollProgress` へ更新（実効 `"paged"` 時は `targetPage` を再算出して `currentPage` へ反映、`hasUserChangedPageRef.current = false`）し、`await novelRepository.updateBookmark(novelId, currentChapterIndex, clampedProgress)` 実行後に `remoteLastReadAt !== undefined` であれば `await novelRepository.updateSyncMetadata(novelId, { lastReadAt: remoteLastReadAt })` を実行してリモート `lastReadAt` を維持する（既存 `updateSyncMetadata` は `bookmark_scroll_progress` を更新しないため必ず 2 ステップで実行）。続けて `getNovelById(novelId)` で再同期し、`sessionBaselineLastReadAtRef` 更新・`bookmarkConflict` クリア・`syncEngine?.clearPendingConflictBookmark(novelId)` を実行する。
     - **異なる話数の場合**: `remoteChapterIndex > totalChapters` の場合は先に `refreshNovelIndex` / `fetchFullNovelIndex` で最新目次を補完し、その後 `goToChapter(remoteChapterIndex, { initialProgress: remoteScrollProgress ?? 0, preserveChapterOnError: true, preserveLastReadAt: remoteLastReadAt })`（内部で `updateBookmark` → `preserveLastReadAt !== undefined` 時に `updateSyncMetadata({ lastReadAt: preserveLastReadAt })`、`notifyChanged()` 非実行）を呼び出す。成功（`true`）時のみ `getNovelById(novelId)` 再同期・`sessionBaselineLastReadAtRef` 更新・`bookmarkConflict` クリア・`syncEngine?.clearPendingConflictBookmark(novelId)` を行う（失敗時はダイアログを開いたまま現在話を維持）。
   - **`"keep"`**:
     - 現在表示中の話数・進捗率で `persistBookmark(novelRef.current, currentChapterIndexRef.current, scrollProgressRef.current)` を実行し、`getNovelById(novelId)` で読み戻した `lastReadAt` を `selfGeneratedReadAtSetRef` に登録・`sessionBaselineLastReadAtRef` 更新・`syncEngine?.clearPendingConflictBookmark(novelId)`・`syncEngine?.notifyChanged()`・`bookmarkConflict` クリアを実行する。

#### 2.5.2 `src/features/reader/components/BookmarkConflictDialog.tsx`

```ts
export interface BookmarkConflictDialogProps {
  isOpen: boolean;
  currentChapterIndex: number;
  remoteChapterIndex: number;
  currentScrollProgress?: number;
  remoteScrollProgress?: number;
  effectivePagingMode?: "paged" | "scroll";
  currentPage?: number;
  remotePage?: number;
  isResolving?: boolean;
  onMoveToRemote?: () => void;
  onKeepCurrent?: () => void;
}
```

- **位置ラベルフォーマット（`formatConflictPositionLabel`）**:
  - 進捗情報（`scrollProgress` 等）が省略された既存呼び出し（レガシー互換）:
    - 本文: `"別の端末で第{remoteChapterIndex}話まで読み進められています（現在は第{currentChapterIndex}話を表示中）。どちらの話から読みますか？"`（既存 UT `BookmarkConflictDialog.test.tsx` 完全互換）
    - ボタン: `"第{remoteChapterIndex}話へ移動する"` ／ `"第{currentChapterIndex}話のまま読む"`
  - 進捗情報ありの場合:
    - 同一話数かつ `effectivePagingMode === "paged"`（かつページ番号指定あり）:
      - `第{ch}話 {page}ページ目（{percent}%）`（`percent = Math.round(clamp(progress, 0, 1) * 100)`）
    - `"scroll"` モードまたは異なる話数:
      - `第{ch}話（{percent}%）`
    - 本文: `"別の端末で{remoteLabel}まで読み進められています（現在は{currentLabel}を表示中）。どちらの位置から読みますか？"`
    - ボタン: `"{remoteLabel}へ移動する"` ／ `"{currentLabel}のまま読む"`

#### 2.5.3 `ReaderPage.tsx` / `ReaderContainer.tsx`

- `ReaderPage` は `bookmarkConflict` から拡張プロパティ（`currentScrollProgress`, `remoteScrollProgress`, `effectivePagingMode`, `currentPage`, `remotePage`）を `BookmarkConflictDialog` へそのまま配線する。
- `ReaderContainer` は `resolveBookmarkConflict("move")` が `true` を返した場合、**話数が変化した場合のみ** URL 同期（`onNavigateChapter` または `navigateToReader(..., { replace: true })`）を行う（同一話数の in-place 移動では不要なルーター再遷移を行わない）。

---

## 3. テスト計画（UT / VRT / IT）

### 3.1 単体テスト（UT / 100% C0・C1・Functions）

- `src/shared/constants/bookmark.test.ts`: 新規定数と閾値境界（`0.1999`, `0.2`, `0.2 - 1e-10`, ページ差 `1` vs `2`）を検証。
- `src/features/cache/services/cacheScheduler.test.ts`: `runRateLimitedTask` の共有 1.5 秒レート制限、`rateLimitedQueue` 独立管理、`'high'` 割り込み先頭再投入・`'medium'` スリープ中退避、`cancelNovelTasks` / `cancelAllTasks` / `dispose` 時の `null` 返却、非 Abort 例外 reject 伝播、`!attemptSignal.aborted` タイムスタンプガードを検証。あわせて MK1 では既存 `: CacheScheduler` 型モック（`useNovelDetail.test.ts`, `useReader.test.ts`, `useStorageCache.test.tsx` 等）へ `runRateLimitedTask` スタブを追加する。
- `src/app/ServiceProvider.test.tsx`: `cacheScheduler` 先行生成および `SyncEngine` への DI 注入を検証。
- `src/features/cloud-sync/services/syncEngine.test.ts`: 2 段階 `pullAndMerge()`（Stage 1 即時通知・Stage 2 `runRateLimitedTask` 遅延補完・Tombstone 再検証）、`registerActiveReaderHandler`（`"conflict"` 時 DB しおり保護と `pendingConflictBookmarks` による Push 上書き防止）、双方向 `doPushCurrentState()`、`flushDebouncedPush()`（タイマーなし＋`hasUnsyncedChanges === true` 時の送信／偽時 no-op）を検証。
- `src/features/cloud-sync/hooks/useBackgroundAutoPull.test.ts`: 起動時 1 回 Pull、`visible` 60 秒クールダウン判定、`hidden` 時 `flushDebouncedPush()` 呼び出しを検証。
- `src/App.test.tsx`: `TR-13` 2 回バックキー終了時の `flushDebouncedPush()` 待機と `2000ms` タイムアウト・タイマー解除を検証。
- `src/features/bookshelf/hooks/useBookshelf.test.ts`: マウントごとの重複 `pullAndMerge()` 撤去と `subscribePullCompleted` サイレント再読込維持を検証。
- `src/features/reader/components/BookmarkConflictDialog.test.tsx`: 既存レガシー文言互換、同一話 `"paged"` フォーマット、`"scroll"` / 別話フォーマット、ボタン文言を検証。
- `src/features/reader/components/ReaderPage.test.tsx` / `ReaderContainer.test.tsx`: 拡張 Props 配線、同一話 `"move"` 時の URL 再遷移抑止・異話 `"move"` 時の URL 同期を検証。
- `src/features/reader/hooks/useReader.test.ts`: 起動直後競合時の初期 `updateBookmark` スキップ、異話常時競合、同一話 `>= 20%`（`"paged"` 時さらにページ差 `>= 2`）、初回 `setTotalPages` 確定前ペンディング評価、自己生成 `lastReadAt` 除外、同一話 `"move"` in-place 進捗復元、異話 `"move"` 目次補完＋進捗復元、`"keep"` による `lastReadAt` 更新と保留解除、`hidden` 時 `flushBookmark` → `flushDebouncedPush` 順序を検証。

### 3.2 Storybook VRT（1280px / 375px）

- `BookmarkConflictDialog.stories.tsx` に以下ストーリーを追加・スナップショット更新（`npm run test:vrt:update` → `npm run test:vrt`）。
  - 同一話・ページめくりモード（`第3話 12ページ目（60%）` vs `第3話 2ページ目（10%）`）
  - 同一話・スクロールモードまたは別話（`第15話（40%）` vs `第10話（0%）`）

### 3.3 システム結合テスト（Playwright `SCN-05`）

- `test/it/scenarios/scn05-cloud-sync.spec.ts` を更新・追加：
  - 旧 `60s` 非発動 / `305s` 発動アサーションを新 `60s` クールダウン仕様へ更新（例: `30s` 非発動 / `61s` 発動）。
  - 起動直後（同期完了前）にタブレットで読んだ作品をスマホで開き、Pull 完了時に競合ダイアログが表示され、`"move"` でタブレットの進捗率まで復元されること、`"keep"` でスマホ位置が採用されること。
  - 同一話内の 20% 以上ズレ（`paged` 時 2 ページ以上差含む）で競合ダイアログが表示され、19% ズレ／1 ページ差ではダイアログなしで自動適用されること。
  - 本棚とリーダー間の画面往復で重複 Pull が走らず、`hidden` / `TR-13` 終了で未送信変更がフラッシュされること。

---

## 4. Sub-issue 分割計画（3 本）

| Sub-issue | 種別 | タイトル案                                                                                                        | 主な対象ファイル                                                                                                                                                                                                                                                                                                                                                            | マージ区分         |
| :-------: | :--: | :---------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------- |
| **MK 1**  |  MK  | しおり競合閾値定数・`CacheScheduler.runRateLimitedTask`・2段階Pull/双方向Push・アプリルート統一自動Pull/終了Flush | `src/shared/constants/bookmark.ts`, `src/features/cache/*`, `src/app/ServiceProvider.tsx`, `src/features/cloud-sync/*`, `src/App.tsx`, `src/features/bookshelf/hooks/useBookshelf.ts` (+ 各 `.test.*`)                                                                                                                                                                      | AI 自律マージ可    |
| **MK 2**  |  MK  | リーダー進捗競合ダイアログ（同一話20%＋paged 2p差・進捗復元・初期上書き抑止）とVRT                                | `src/features/reader/hooks/useReader.ts`, `src/features/reader/components/BookmarkConflictDialog.*`, `ReaderPage.*`, `ReaderContainer.*` (+ 各 `.test.*`, VRT スナップショット)                                                                                                                                                                                             | AI 自律マージ可    |
|  **IT**   |  IT  | `SCN-05` 結合テスト拡充・差分仕様アーカイブ（`#418` 完了ゲート）                                                  | `test/it/scenarios/scn05-cloud-sync.spec.ts`, `git mv` による `docs/specs/changes/issue-418-cloud-sync-conflict-and-timing.md` → `docs/specs/changes/archive/` 移動（`status: "Completed (Archived)"` 更新・相対リンク補正）, 参照元正本・`docs/index.md`・`docs/quality/bug-and-handover-log.md` の `related_specs` 更新（`npm run lint:okf` PASS、HO-44は実機一括時精算） | **人間承認マージ** |

※全 Sub-issue に `--milestone "Milestone v1.5 (Cloud Sync Conflict Choice & Lifecycle Timing)"` を継承付与する。

---

## 5. 申し送り事項（`HO-44`）と Android 実機検証方針

- **判定**: **判定 B（`Milestone v1.5 完了前` 実機一括検証）**
  - 本機能は Web / TypeScript 層のみの変更でありネイティブ Java 変更・新規権限追加を含まないため、親 Issue `#418` クローズ後、`Milestone v1.5` の Step 2 にて他変更とあわせて実機一括検証を行う。
- **`HO-44` 検証項目（予定）**:
  1. タブレットで数話・途中ページまで進めた直後、スマホでアプリを起動し同期完了前に同作品を開いた際、進捗競合ダイアログが表示され `"move"` で対象話・途中ページへ正確に復元されること。
  2. 同一話内の 20% 以上かつ 2 ページ以上のズレでダイアログ表示され、1 ページ差では表示されないこと。
  3. 画面ロック（ホーム移行）直後の Google Drive へのフラッシュ、および 60 秒以上休止後復帰での自動 Pull 発動・60 秒未満での非発動（不要通信抑止）が体感遅延なく動作すること。
  4. 本棚での 2 回バックキー終了（`TR-13`）が最大 2 秒待機以内に必ず完了し、未送信しおりが Drive に反映されること。
