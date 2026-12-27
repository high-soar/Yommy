---
type: spec-db-schema
title: ローカル DB スキーマ定義（App 全体正本）
description: SQLite（novels, chapters, download_queue, reader_settings, app_settings, deleted_novels）のER図、テーブル構造、およびDDL定義の正本。
status: "Review (#433)"
updated: "2026-12-27"
tags:
  [
    database,
    sqlite,
    schema,
    storage,
    settings,
    prefetch,
    batch-cache,
    download-queue,
    queue-repository,
    cache-rules,
    cache-management,
    capacity-visualization,
    cloud-sync,
    google-drive,
    tombstone,
    paging,
    pagination,
    font-family,
    page-margin,
    favorite,
    bookshelf-filter,
    ho-23,
    ho-24,
    ho-25,
    ho-32,
    ho-34,
    bookmark-advance,
    ho-41,
  ]
related_specs:
  - docs/specs/changes/archive/issue-418-cloud-sync-conflict-and-timing.md
  - docs/specs/changes/archive/issue-395-background-update-check-queue.md
  - docs/specs/changes/archive/issue-375-bookmark-advance-on-update.md
  - docs/specs/changes/archive/issue-344-priority-cache-scheduler.md
  - docs/specs/changes/archive/issue-268-persistent-download-queue.md
  - docs/specs/changes/archive/issue-266-bookshelf-favorite-and-sync.md
  - docs/specs/changes/archive/issue-169-font-and-margin-customization.md
  - docs/specs/changes/archive/issue-170-cache-management-and-capacity-visualization.md
  - docs/specs/changes/archive/issue-168-reader-pagination-and-touch-refinement.md
  - docs/specs/changes/archive/issue-122-reader-page-turning.md
  - docs/specs/changes/archive/issue-120-cloud-sync-google-drive.md
  - docs/specs/requirements.md
  - docs/specs/architecture.md
  - docs/specs/screen-transitions.md
  - docs/specs/parsers/kakuyomu.md
  - docs/specs/parsers/narou.md
  - docs/specs/features/bookshelf.md
  - docs/specs/features/search.md
  - docs/specs/features/ranking.md
  - docs/specs/features/novel-detail.md
  - docs/specs/features/reader-view.md
  - docs/specs/features/webview-import.md
  - docs/specs/features/settings.md
  - docs/specs/changes/archive/issue-80-bookshelf-update-check-and-sort.md
  - docs/specs/changes/archive/issue-81-prefetch-and-cache-rules.md
related_tests:
  - src/storage/schema.test.ts
  - src/storage/index.test.ts
  - src/storage/adapter/capacitorSqlite.test.ts
  - src/storage/adapter/inMemoryDb.test.ts
  - src/storage/repositories/novelRepository.test.ts
  - src/storage/repositories/chapterRepository.test.ts
  - src/storage/repositories/queueRepository.test.ts
  - src/storage/repositories/settingsRepository.test.ts
  - src/storage/repositories/appSettingsRepository.test.ts
---

# ローカル DB スキーマ定義（App 全体正本）

## 1. 概要・設計方針

数千話規模の連載 Web 小説の目次・本文 HTML キャッシュ・しおり位置・ダウンロードキューを高速かつオフラインで扱うため、SQLite（Android 実機では `@capacitor-community/sqlite`、テスト・Web 環境では同一スキーマ契約に従うインメモリ DB）を採用します。

- **文字コード**: UTF-8
- **日時フォーマット**: ISO 8601 UTC 文字列（例: `2026-10-25T07:30:00.000Z`）
- **真偽値（Boolean）**: SQLite の仕様に合わせ `INTEGER`（`0` = false, `1` = true）で保持する。
- **外部キー制約**: `PRAGMA foreign_keys = ON;` を有効化し、作品（`novels`）削除時に関連エピソード（`chapters`）およびキュー（`download_queue`）を `ON DELETE CASCADE` で自動削除する。

---

## 2. ER 図（テーブル関連図）

```mermaid
erDiagram
    novels ||--o{ chapters : "1対多 (ON DELETE CASCADE)"
    novels ||--o{ download_queue : "1対多 (ON DELETE CASCADE)"
    chapters ||--o| download_queue : "対象話"

    novels {
        TEXT id PK "例: kakuyomu:1177354054881162325"
        TEXT site_type "kakuyomu | narou | generic"
        TEXT remote_work_id "サイト固有の作品ID"
        TEXT canonical_url UK "正規化作品トップURL"
        TEXT title "作品タイトル"
        TEXT author "著者名"
        TEXT synopsis "あらすじ"
        INTEGER total_chapters "総エピソード数"
        INTEGER cached_chapters "本文取得済みエピソード数"
        INTEGER total_byte_size "キャッシュ合計バイト数"
        INTEGER bookmark_chapter_index "しおり話数 (1始まり, 未読時 NULL)"
        REAL bookmark_scroll_progress "しおりスクロール位置 (0.0〜1.0)"
        INTEGER is_favorite "お気に入りフラグ (0 or 1)"
        INTEGER has_new_update "新着エピソードありフラグ (0 or 1)"
        TEXT latest_episode_published_at "最新話公開日時 (ISO8601, NULL許容)"
        TEXT last_checked_at "最終更新確認日時 (ISO8601)"
        TEXT last_read_at "最終閲覧日時 (ISO8601)"
        TEXT created_at "初回登録日時 (ISO8601)"
        TEXT updated_at "レコード更新日時 (ISO8601)"
    }

    chapters {
        TEXT id PK "例: kakuyomu:117735...:1"
        TEXT novel_id FK "novels.id"
        INTEGER chapter_index "作品内の話数連番 (1始まり)"
        TEXT remote_chapter_id "サイト固有のエピソードID"
        TEXT part_title "章・部タイトル (NULL許容)"
        TEXT title "サブタイトル (各話タイトル)"
        TEXT url "エピソード正規化URL"
        TEXT body_html "サニタイズ済み本文HTML (未取得時 NULL)"
        INTEGER byte_size "本文UTF-8バイト数 (未取得時 0)"
        INTEGER is_read "既読フラグ (0 or 1)"
        TEXT published_at "サイト上の公開/更新日時 (NULL許容)"
        TEXT downloaded_at "本文キャッシュ取得日時 (未取得時 NULL)"
    }

    download_queue {
        INTEGER id PK "自動採番キューID"
        TEXT novel_id FK "novels.id"
        INTEGER chapter_index "取得対象の話数連番"
        TEXT target_url "取得対象URL"
        TEXT status "pending | downloading | completed | failed"
        INTEGER retry_count "リトライ回数 (初期値 0)"
        TEXT last_error "直近のエラーメッセージ (NULL許容)"
        TEXT created_at "キュー追加日時 (ISO8601)"
        TEXT updated_at "ステータス更新日時 (ISO8601)"
    }

    reader_settings {
        INTEGER id PK "常に 1 (単一行テーブル)"
        TEXT writing_mode "vertical-rl | horizontal-tb"
        TEXT theme "light | sepia | dark | black"
        TEXT font_family "mincho | gothic | biz-ud-mincho | biz-ud-gothic | klee"
        INTEGER font_size_px "文字サイズ (12〜32, 初期値 18)"
        REAL line_height "行間倍率 (1.4〜2.4, 初期値 1.8)"
        INTEGER page_margin_px "画面余白px (8〜48, 初期値 20)"
        INTEGER enable_tap_paging "タップ1画面送り有効 (0 or 1, 初期値 1)"
        INTEGER enable_volume_key_paging "音量キー送り有効 (0 or 1, 初期値 0)"
        TEXT paging_mode "auto | paged | scroll (初期値 auto)"
        TEXT updated_at "更新日時 (ISO8601)"
    }

    app_settings {
        TEXT key PK "設定キー (例: bookshelf_sort_order)"
        TEXT value "設定値 (文字列)"
        TEXT updated_at "更新日時 (ISO8601)"
    }

    deleted_novels {
        TEXT id PK "削除された作品ID (novels.id)"
        INTEGER deleted_at "削除日時 (ミリ秒タイムスタンプ)"
    }
```

---

## 3. 各テーブル詳細定義（DDL 正本）

### 3.1 `novels` テーブル（登録作品・しおり・集計キャッシュ）

作品のメタデータ、現在のしおり位置、および本棚画面（`SCR-01`）を高速描画するためのエピソード数・キャッシュ容量集計値を保持します。

- **`has_new_update`**: 目次更新（自動更新チェックまたは手動更新）時に話数増加・新規エピソード追加が検知された場合に `1`（NEWバッジ表示）が記録され、作品閲覧時（`SCR-02` または `SCR-03` 表示時）に `0` へ解除されます。
- **`latest_episode_published_at`**: `upsertNovelWithToc` 実行時に `index.chapters` 内の各エピソードのうち有効な `publishedAt` の最大値（最新公開/更新日時）を算出し、ISO 8601 UTC 文字列（例: `2026-01-01T20:00:00.000Z`）に正規化して保持します（サイトごとのタイムゾーン表記揺れによる文字列ソート誤差を防止）。全エピソード未設定時は `NULL` となります。本カラムにより、ソート順「作品更新日順（`latest_published`）」において `chapters` テーブルとの結合なしで高速にソートクエリを実行可能です。
- **`is_favorite` と `updated_at` 連動（`v0.8` Issue #266 / R1-01）**: 本棚画面（`SCR-01`）または作品詳細画面（`SCR-02`）からお気に入り状態がトグル操作（`novelRepository.setFavorite(novelId, isFavorite)`）された際、`novels.is_favorite`（`1` または `0`）の更新と同一の SQL 文で **`novels.updated_at` も現在時刻（ISO 8601 UTC 文字列）へ同時に更新** します。これにより Google Drive クラウド同期（`SyncEngine`）において、端末間のお気に入り変更が `updated_at` 基準の Last-Write-Wins（LWW）競合解決で双方向（Push / Pull とも）に正しく反映されます。なお、目次再取得（`upsertNovelWithToc`）時には既存の `is_favorite` 値が保持されます。
- **`updated_at` の保護規約とクラウド同期時の `created_at` / `updated_at` 復元（`v0.5` Issue #170 / `v0.8` R1-01 / R2-02 / `v1.0` R2-06）**: `novels.updated_at` はユーザーによる作品メタデータ変更（お気に入りトグル `setFavorite`、初回作品登録）およびクラウド同期での最新メタデータ適用（`updateSyncMetadata`）でのみ更新されます。また新規作品のクラウド Pull 復元時（Stage 2 `runStage2DeferredTocTargets` / `saveNewNovelFromIndex`）には、`updateSyncMetadata` により `remoteNovel.createdAt` および `remoteNovel.updatedAt` の双方をローカル DB に同期保持し、Pull 実行時のローカル現在時刻によって後続の Tombstone 削除判定が阻害されるのを防ぎます（R2-02）。定常的な目次更新チェック（`upsertNovelWithToc`）、読書時のしおり更新（`updateBookmark`）、本文キャッシュ保存・再集計（`saveChapterBody`, `recalculateNovelStats`）、キャッシュ削除（作品詳細画面での `deleteCachedBodies` または設定画面での `deleteAllCachedBodies`）では、**`novels.updated_at` は意図的に更新されず既存値が保持されます**。これらの定常処理で `updated_at` を進めてしまうと、他端末で行われたお気に入り変更（`isFavorite`）や論理削除（Tombstone `remoteDeletedAt >= localNovel.createdAt`）が LWW 判定でローカルの新しい `updated_at` により不当に上書き・消失してしまう致命的な競合を防ぐためです（R1-01, R2-06）。
- **目次更新時のしおり自動進行と `last_read_at` 保護（`v1.3` Issue #375）**: 既存作品に対する `upsertNovelWithToc` 実行時、更新前の状態が「当時の最終話（`total_chapters > 0` かつ `bookmark_chapter_index === total_chapters`）の末尾到達（`bookmark_scroll_progress >= 0.99`）」であり、かつ更新前の最終話（`remote_chapter_id` 基準）の直後に新着エピソードが追加された場合、同一トランザクション内で `bookmark_chapter_index` を直後の新着話の先頭（`newLastPos + 1`、`bookmark_scroll_progress = 0`）へ自動進行させます（過去話の途中挿入のみの場合は `newLastPos` へ追従して進捗率を維持、元最終話削除時は総話数増加なら `oldTotalChapters + 1` / 減少時は新最終話または `NULL` へクランプ）。この自動進行では移動先新着話の `chapters.is_read` は `0`（未読）のまま維持し、**`novels.last_read_at` および `novels.updated_at` は一切更新せず既存値を保持** します（起動時自動更新チェックがクラウド同期 Pull より先に走っても LWW 順序を破壊しないため）。

```sql
CREATE TABLE IF NOT EXISTS novels (
  id TEXT PRIMARY KEY,                              -- "{site_type}:{remote_work_id}"
  site_type TEXT NOT NULL,                          -- 'kakuyomu' | 'narou' | 'generic'
  remote_work_id TEXT NOT NULL,                     -- カクヨムworkId / なろうncode 等
  canonical_url TEXT NOT NULL UNIQUE,               -- 正規化された作品トップURL
  title TEXT NOT NULL,                              -- 作品タイトル
  author TEXT NOT NULL DEFAULT '',                  -- 著者名
  synopsis TEXT NOT NULL DEFAULT '',                -- あらすじ
  total_chapters INTEGER NOT NULL DEFAULT 0,        -- 総話数
  cached_chapters INTEGER NOT NULL DEFAULT 0,       -- 本文取得済み話数
  total_byte_size INTEGER NOT NULL DEFAULT 0,       -- キャッシュ済み本文の合計サイズ(Byte)
  bookmark_chapter_index INTEGER,                   -- しおり位置の話数連番 (1始まり、未設定は NULL)
  bookmark_scroll_progress REAL NOT NULL DEFAULT 0, -- しおり位置のスクロール率 (0.0 〜 1.0)
  is_favorite INTEGER NOT NULL DEFAULT 0,           -- お気に入り (0 or 1)
  has_new_update INTEGER NOT NULL DEFAULT 0,        -- 新着エピソードありフラグ (0 or 1)
  latest_episode_published_at TEXT,                 -- 最新話公開/更新日時 (ISO 8601)
  last_checked_at TEXT,                             -- 最終更新確認日時 (ISO 8601)
  last_read_at TEXT,                                -- 最終閲覧日時 (ISO 8601)
  created_at TEXT NOT NULL,                         -- 登録日時 (ISO 8601)
  updated_at TEXT NOT NULL                          -- 更新日時 (ISO 8601)
);

CREATE INDEX IF NOT EXISTS idx_novels_last_read_at ON novels(last_read_at DESC);
CREATE INDEX IF NOT EXISTS idx_novels_has_new_update ON novels(has_new_update DESC);
CREATE INDEX IF NOT EXISTS idx_novels_latest_published ON novels(latest_episode_published_at DESC);
CREATE INDEX IF NOT EXISTS idx_novels_created_at ON novels(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_novels_title ON novels(title COLLATE NOCASE ASC);
```

### 3.2 `chapters` テーブル（各話目次・本文 HTML キャッシュ）

目次取得時は `body_html = NULL`, `byte_size = 0` でレコードを作成し、本文ダウンロード完了時にサニタイズ済み HTML と `byte_size`, `downloaded_at` を保存します。各話の一意性は `(novel_id, remote_chapter_id)` で保証されるため、連載途中でエピソードが挿入・削除されて `chapter_index` がずれた場合でも、本文キャッシュが別話へ誤って引き継がれることなく安全に維持されます。なお、作品サイト側でエピソードが削除されて最新目次に含まれなくなった場合、`upsertNovelWithToc` 実行時に新しい目次に存在しない古い `remote_chapter_id` のレコードを `chapters` テーブルから削除し、該当エピソードの `download_queue` も整理・削除した上で、作品レコードの `total_chapters`, `cached_chapters`, `total_byte_size` を即時再集計して整合性を維持します（R1-03）。キャッシュ削除時（作品詳細での整理または設定画面での一括整理：`v0.5` Issue #170）は、目次情報・既読フラグ（`is_read`）・しおり位置を完全に残したまま、対象話の `body_html = NULL`, `byte_size = 0`, `downloaded_at = NULL` に更新します（既読話のみ削除時: `body_html IS NOT NULL AND is_read = 1`、全話削除時: `body_html IS NOT NULL`）。さらに同一トランザクション内で、削除対象話に対応する `download_queue` レコードも同時に削除（クリーンアップ）し、親作品レコードの `novels.cached_chapters` および `novels.total_byte_size` を即時再集計して更新します（`v0.9` Issue #268, R1-18）。個別本文キャッシュ保存時（`saveChapterBody`）にも、該当話の `download_queue` レコード（pending / failed）を自動的に解消（DELETE）します（R1-44）。この際、クラウド同期の整合性維持（LWW および Tombstone 誤判定防止）のため、`novels.updated_at` は更新せず従前の値を維持します（R1-01）。

なお、`downloaded_at` はキャッシュ鮮度管理（TTL 7日間判定：`now - downloaded_at < 7 days` での通信スキップ、7日経過後の 3秒短タイムアウト再取得と既存キャッシュフォールバック）の判定基準日時として利用されます（`v0.3` Issue #81）。

```sql
CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY,                              -- "{novel_id}:{remote_chapter_id}"
  novel_id TEXT NOT NULL,                           -- novels.id
  chapter_index INTEGER NOT NULL,                   -- 1始まりの話数連番
  remote_chapter_id TEXT NOT NULL,                  -- サイト固有のエピソードID
  part_title TEXT,                                  -- 章・部タイトル（ない場合は NULL）
  title TEXT NOT NULL,                              -- サブタイトル（各話タイトル）
  url TEXT NOT NULL,                                -- エピソードURL
  body_html TEXT,                                   -- サニタイズ済み本文HTML（未取得時は NULL）
  byte_size INTEGER NOT NULL DEFAULT 0,             -- UTF-8 バイトサイズ（未取得時は 0）
  is_read INTEGER NOT NULL DEFAULT 0,               -- 既読フラグ (0 or 1)
  published_at TEXT,                                -- 公開・更新日時
  downloaded_at TEXT,                               -- 本文キャッシュ取得日時（未取得時は NULL）
  FOREIGN KEY (novel_id) REFERENCES novels(id) ON DELETE CASCADE,
  UNIQUE (novel_id, remote_chapter_id)
);

CREATE INDEX IF NOT EXISTS idx_chapters_novel_index ON chapters(novel_id, chapter_index ASC);
```

### 3.3 `download_queue` テーブル（永続ダウンロードキュー：`v0.3` スキーマ定義 / `v0.9` Issue #268 統合 / `v1.2` Issue #344 優先度スケジューラ統合）

作品詳細画面（`SCR-02`）を起点とする複数話一括取得時のレートリミット制御（1.5秒ウェイト）、途中話エラー時のスキップ継続、上位優先度（`'high'` / `'medium'` / `'update'`［作品更新確認および `'update'` 同等優先度のクラウド同期遅延目次補完 `runRateLimitedTask`］）割り込み退避・再開、`SCR-02` 画面離脱後のバックグラウンド継続、および中断・アプリ再起動後の再開・失敗話再試行を永続管理します（`QueueRepository` 経由でアクセス）。

- **ステータス遷移（`status`）**:
  - `'pending'`: キュー登録直後、明示的中断（`pauseNovelTasks`）、上位優先度割り込み退避（`'high'` / `'medium'` / `'update'`［作品更新確認および `'update'` 同等優先度のクラウド同期遅延目次補完 `runRateLimitedTask`］による中断）、またはアプリ再起動時に未完了（旧 `'downloading'` 含む）として待機中の状態（割り込み退避・中断時は `retry_count` を増加させない）。
  - `'downloading'`: 現在 `CacheScheduler`（またはフォールバック直列ループ）が HTTP 取得・パース実行中の状態。`SCR-02` アンマウント時は `'low'` バッチをアプリ起動中バックグラウンド継続するため `resetInterruptedToPending` を呼ばず `'downloading'` を維持し、`SCR-02` マウント時は **`cacheScheduler.isNovelBatchCaching(novelId) === false` の場合のみ**（および一括キャッシュ開始・再起動復帰時）に `resetInterruptedToPending` により残存 `'downloading'` 行が自動的に `'pending'` へ戻される（`AC-ND-30`）。
  - `'completed'`: 旧仕様互換の型値。現行実装（`v1.2`）では本文保存時に `saveChapterBody` トランザクション内で対象話レコードを即時 `DELETE` 削除するため、通常運用で `'completed'` 行はDB上に残留しない。
  - `'failed'`: 通信エラー・タイムアウト・パース失敗等により取得失敗した状態（`retry_count` が `+1` 加算され、`last_error` にエラーメッセージが記録される）。再試行（`enqueueChapters`）時には `retry_count` を保持したまま `status = 'pending'`, `last_error = NULL` にリセットされる（既定では再試行回数上限による除外を行わず、手動再試行時に `retryCount >= 3` も対象化）。
- **クリーンアップ（削除）契機**:
  - **`saveChapterBody` トランザクション内でのアトミック削除**: リーダー即時取得（`'high'`）・5話先読み（`'medium'`）・一括キャッシュ（`'low'`）・DOM インポートの経路を問わず、本文保存時に同一 SQLite トランザクション内で対象 `(novel_id, chapter_index)` 行を即時 `DELETE` 削除する。
  - **内蔵ブラウザ DOM インポート完了時（`SCR-04`）**: `useWebViewImport` が各話エピソードまたはなろう短編本文を取り込み保存した際、`queueRepository.deleteByNovelAndChapters(novelId, [chapterIndex])` により明示的にキュー行を削除した上で `cacheScheduler.syncNovelProgress(novelId)` で重複取得を抑止・同期する。
  - **バッチ完了・再投入時の非 `'failed'` 行整理（`clearCompletedQueueRows`）**: 一括キャッシュ完了時・対象 0 件時（失敗話残存時含む）に `CacheScheduler` 内の非失敗行整理により `status !== 'failed'` 行を `deleteByNovelAndChapters`（全行非失敗時は `clearNovelQueue`）で削除しつつ `'failed'` 行を保持する（失敗 0 件時は作品キュー完全削除）。7 日経過キャッシュの再取得タイムアウトフォールバック（既存本文維持時）でも `deleteByNovelAndChapters` で対象行を削除する。
  - 画面ロード時や一括キャッシュ開始時に、リーダー閲覧・先読み等により既に有効キャッシュ済み（`isChapterFresh === true`）と判定された話数（`deleteByNovelAndChapters`）。
  - 作品単位またはアプリ全体の本文キャッシュ削除（`deleteCachedBodies` / `deleteAllCachedBodies` — なお `onlyRead: true` 時は `clearQueue: false` により未読 `'pending'`/`'failed'` キューを保持）実行時、および作品削除（`ON DELETE CASCADE`）時。

```sql
CREATE TABLE IF NOT EXISTS download_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  novel_id TEXT NOT NULL,
  chapter_index INTEGER NOT NULL,
  target_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',           -- 'pending' | 'downloading' | 'completed' | 'failed'
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (novel_id) REFERENCES novels(id) ON DELETE CASCADE,
  UNIQUE (novel_id, chapter_index)
);

CREATE INDEX IF NOT EXISTS idx_download_queue_status ON download_queue(status, id ASC);
```

### 3.4 `reader_settings` テーブル（リーダー表示・操作設定）

アプリ全体のリーダー組版・テーマ設定を保持する単一行（`id = 1`）テーブルです。スキーマ初期化（`initializeDatabaseSchema`）時に自動的に初期行（`id = 1`）が挿入され、常に安全に読み出し・更新が可能です。

```sql
CREATE TABLE IF NOT EXISTS reader_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  writing_mode TEXT NOT NULL DEFAULT 'vertical-rl', -- 'vertical-rl' | 'horizontal-tb'
  theme TEXT NOT NULL DEFAULT 'light',              -- 'light' | 'sepia' | 'dark' | 'black'
  font_family TEXT NOT NULL DEFAULT 'biz-ud-mincho',-- 'mincho' | 'gothic' | 'biz-ud-mincho' | 'biz-ud-gothic' | 'klee'
  font_size_px INTEGER NOT NULL DEFAULT 18,         -- 12 〜 32
  line_height REAL NOT NULL DEFAULT 1.8,            -- 1.4 〜 2.4
  page_margin_px INTEGER NOT NULL DEFAULT 20,       -- 8 〜 48
  enable_tap_paging INTEGER NOT NULL DEFAULT 1,     -- 0 or 1
  enable_volume_key_paging INTEGER NOT NULL DEFAULT 0, -- 0 or 1
  paging_mode TEXT NOT NULL DEFAULT 'auto' CHECK (paging_mode IN ('auto', 'paged', 'scroll')), -- 'auto' | 'paged' | 'scroll' (v0.4 Issue #122, v0.5 Issue #168: 'auto'/'paged'は縦書き時ページめくり、横書き時はスクロール固定として透過処理)
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO reader_settings (
  id, writing_mode, theme, font_family, font_size_px, line_height, page_margin_px, enable_tap_paging, enable_volume_key_paging, paging_mode, updated_at
) VALUES (
  1, 'vertical-rl', 'light', 'biz-ud-mincho', 18, 1.8, 20, 1, 0, 'auto', '2026-01-01T00:00:00.000Z'
);
```

> [!NOTE]
> **`font_family` / `page_margin_px` の UI 操作・組版動的反映（`v0.5` Issue #169）**:
>
> - **`font_family`**: `mincho` / `gothic` / `biz-ud-mincho` / `biz-ud-gothic` / `klee`（既定値 `'biz-ud-mincho'`）。設定画面（`SCR-05`）の 5 種ドロップダウンで選択・永続化し、サンプルプレビュー枠およびリーダー画面（`SCR-03`）へ動的反映する。
> - **`page_margin_px`**: `8 〜 48px`（既定値 `20px`、`4px` 刻み）。設定画面（`SCR-05`）のステッパーボタンで調整・永続化し、サンプルプレビュー枠およびリーダー画面（`SCR-03`）の余白・縦書きマルチカラム組版（段幅・段高・`columnGap`）へ動的反映する。

### 3.5 `app_settings` テーブル（汎用アプリケーション設定・本棚ソート順・お気に入りフィルタ）

本棚のソート順やお気に入りフィルタ状態、各種アプリ全体状態をキー・バリュー形式で柔軟に永続化する設定テーブルです。スキーマ初期化時に本棚デフォルトソート順（`bookshelf_sort_order = 'unread_first'`）および本棚お気に入りフィルタ初期値（`bookshelf_favorite_only = 'false'`）が登録されます。

```sql
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,                             -- 設定識別子キー
  value TEXT NOT NULL,                              -- 設定値文字列
  updated_at TEXT NOT NULL                          -- 更新日時 (ISO 8601)
);

INSERT OR IGNORE INTO app_settings (
  key, value, updated_at
) VALUES (
  'bookshelf_sort_order', 'unread_first', '2026-01-01T00:00:00.000Z'
);

INSERT OR IGNORE INTO app_settings (
  key, value, updated_at
) VALUES (
  'bookshelf_favorite_only', 'false', '2026-01-01T00:00:00.000Z'
);
```

#### 本棚ソート順キー仕様（`key: 'bookshelf_sort_order'`）

| 値 (`value`)       | ソート種別                           | 並び順（SQL `ORDER BY` 契約）                                                                                                                 |
| :----------------- | :----------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| `unread_first`     | 更新あり優先＋最近読んだ順（既定値） | `novels.has_new_update DESC, CASE WHEN novels.last_read_at IS NOT NULL THEN 0 ELSE 1 END, novels.last_read_at DESC, novels.created_at DESC`   |
| `last_read`        | 最近読んだ順                         | `CASE WHEN novels.last_read_at IS NOT NULL THEN 0 ELSE 1 END, novels.last_read_at DESC, novels.created_at DESC`                               |
| `latest_published` | 作品更新日順                         | `CASE WHEN novels.latest_episode_published_at IS NOT NULL THEN 0 ELSE 1 END, novels.latest_episode_published_at DESC, novels.updated_at DESC` |
| `created_at`       | 登録日順                             | `novels.created_at DESC`                                                                                                                      |
| `title`            | タイトル順                           | `novels.title COLLATE NOCASE ASC`                                                                                                             |

#### 本棚お気に入りフィルタキー仕様（`key: 'bookshelf_favorite_only'`、`v0.8` Issue #266 新設）

| 値 (`value`) | フィルタ状態                             | 挙動・復元ルール                                                                                                                                          |
| :----------- | :--------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'false'`    | すべての登録作品を表示（既定値）         | `listNovels(sortOrder)` の全件をそのまま本棚一覧に表示する（未設定・`'true'` 以外の値も `'false'` として扱う）。                                          |
| `'true'`     | お気に入り作品のみを表示（フィルタ有効） | `novels.filter((n) => n.isFavorite)` で絞り込んで本棚一覧に表示し、手動更新チェック時はお気に入り作品のみを対象とする（バックグラウンド自動更新は全件）。 |

#### クラウド同期設定キー仕様（v0.4 新設: Issue #120）

| キー名 (`key`)              | 設定値の意味                                         | 例 / 初期状態                              |
| :-------------------------- | :--------------------------------------------------- | :----------------------------------------- |
| `cloud_sync_last_synced_at` | 最終同期完了日時（ミリ秒タイムスタンプ文字列）       | `'1730376000000'`（未同期 NULL/未登録）    |
| `cloud_sync_account_email`  | 連携中の Google アカウントのメールアドレス（表示用） | `'user@example.com'`（未連携 NULL/未登録） |

---

### 3.6 `deleted_novels` テーブル（削除済み作品の Tombstone 追跡：v0.4〜）

複数端末間でのクラウド同期（Google Drive `appDataFolder`、Issue #120）において、端末 A で削除された作品が端末 B で再度復活してしまう現象を防止するため、ローカルで削除された作品 ID と削除日時（`deleted_at`）を Tombstone として記録・保持するテーブルです。

- **記録契機**: `novelRepository.deleteNovel(novelId)` 呼び出し時に、該当 ID と現在時刻（ミリ秒タイムスタンプ `Date.now()`）を本テーブルへ `INSERT OR REPLACE` します。
- **再登録時の自動消去**: 同一作品が再度本棚に追加された場合（`upsertNovelWithToc`）、本テーブルから該当作品 ID のレコードを即座に削除（`DELETE FROM deleted_novels WHERE id = ?;`）し、過去の削除状態による誤削除・同期遮断を防止します（R1-28）。
- **クラウド同期連携と定期パージ**: 次回 Push 時に、本テーブルのレコードをリモートの `yommy-sync-state.json` 内 `deletedNovels` マップへ結合します。Pull 時には、リモート `deletedNovels` の削除日時がローカル作品の登録日時以降（`remoteDeletedAt >= localNovel.createdAt`）である場合にローカル作品をカスケード削除し、本テーブルにも反映します（再登録作品はリモート `createdAt > remoteDeletedAt` により復元を許可、R1-05, R1-06, R2-02, R2-06）。また、削除から30日以上経過したレコードは `purgeExpiredDeletedNovels` により自動パージされ、容量肥大化を防止します（R1-28）。

```sql
CREATE TABLE IF NOT EXISTS deleted_novels (
  id TEXT PRIMARY KEY,                             -- 削除された作品ID (novels.id)
  deleted_at INTEGER NOT NULL                      -- 削除日時 (ミリ秒タイムスタンプ)
);

CREATE INDEX IF NOT EXISTS idx_deleted_novels_deleted_at ON deleted_novels(deleted_at DESC);
```

---

### 3.7 スキーママイグレーション方針（v0.2 / v0.3 からの移行）

既存データベース（v0.3 以前）に対して `initializeDatabaseSchema` が呼び出された場合：

1. `PRAGMA table_info(novels)` を参照し、`has_new_update` および `latest_episode_published_at` カラムが存在しない場合に `ALTER TABLE novels ADD COLUMN ...` を実行して既存データを保持したままカラムを追加します。
2. `PRAGMA table_info(reader_settings)` を参照し、`paging_mode` カラムが存在しない場合に `ALTER TABLE reader_settings ADD COLUMN paging_mode TEXT NOT NULL DEFAULT 'auto' CHECK (paging_mode IN ('auto', 'paged', 'scroll'));` を実行して既存設定を維持したまま追加します（`v0.4` Issue #122）。
3. `CREATE TABLE IF NOT EXISTS app_settings` および `CREATE TABLE IF NOT EXISTS deleted_novels` を実行し、新規テーブルおよびインデックスを追加作成します。

これにより、v0.2 / v0.3 からのバージョンアップ時でも既存の作品データ・キャッシュ・しおり位置を完全に維持したまま安全にスキーマ移行が完了します。
