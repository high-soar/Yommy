---
type: quality-log
title: 品質記録・バグ記録票 ＆ 申し送り管理シート（Bug & Handover Log）
description: 製品コードと支援成果物を分離したバグ記録（原因5分類 L/S/D/B/A）および後続タスクへの申し送り事項（HO-xx）を追跡する正本シート。
status: "Approved"
updated: "2026-12-13"
tags: [quality, bug-log, handover, dre, kaizen]
related_specs:
  - docs/specs/changes/archive/issue-395-background-update-check-queue.md
  - docs/specs/changes/archive/issue-394-reader-seekbar-ux.md
  - docs/quality/archive/v1.3-release-automation-and-bookmark-advance-log.md
  - docs/quality/reports/v1.3-release-automation-and-bookmark-advance.md
  - docs/specs/changes/archive/issue-375-bookmark-advance-on-update.md
  - docs/specs/changes/archive/issue-371-version-release-automation.md
  - docs/quality/archive/v1.2-non-blocking-priority-cache-scheduler-log.md
  - docs/quality/reports/v1.2-non-blocking-priority-cache-scheduler.md
  - docs/quality/archive/v1.1-cloud-sync-bookmark-and-detail-header-ux-log.md
  - docs/quality/reports/v1.1-cloud-sync-bookmark-and-detail-header-ux.md
  - docs/specs/changes/archive/issue-342-cloud-sync-bookmark-protection.md
  - docs/specs/changes/archive/issue-343-novel-detail-header-menu.md
  - docs/specs/changes/archive/issue-344-priority-cache-scheduler.md
  - docs/quality/archive/v1.0-release-audit-log.md
  - docs/quality/reports/v1.0-full-system-quality-audit.md
  - docs/specs/changes/archive/issue-304-v1-release-readiness.md
  - docs/quality/archive/v0.9-persistent-queue-and-webview-fallback-log.md
  - docs/quality/reports/v0.9-persistent-queue-and-webview-fallback.md
  - docs/specs/changes/archive/issue-269-webview-fallback-and-dom-import.md
  - docs/specs/features/webview-import.md
  - docs/specs/changes/archive/issue-268-persistent-download-queue.md
  - docs/quality/archive/v0.8-discovery-filter-and-bookshelf-favorite-ux-log.md
  - docs/quality/reports/v0.8-discovery-filter-and-bookshelf-favorite-ux.md
  - docs/specs/changes/archive/issue-266-bookshelf-favorite-and-sync.md
  - docs/specs/changes/archive/issue-265-work-variation-filter.md
  - docs/specs/changes/archive/issue-264-advanced-search-filter.md
  - docs/quality/archive/v0.7-narou-site-support-and-loading-ux-log.md
  - docs/quality/reports/v0.7-narou-site-support-and-loading-ux.md
  - docs/specs/changes/archive/issue-240-narou-search-ranking-and-site-selector.md
  - docs/specs/changes/archive/issue-239-narou-parser-and-multi-page-toc.md
  - docs/specs/parsers/narou.md
  - docs/specs/changes/archive/issue-238-loading-ux-clarification.md
  - docs/specs/changes/archive/issue-203-volume-key-paging.md
  - docs/specs/changes/archive/issue-202-reader-top-overlay-and-seekbar.md
  - docs/specs/changes/archive/issue-201-reader-page-slide-animation.md
  - docs/specs/changes/archive/issue-169-font-and-margin-customization.md
  - docs/specs/changes/archive/issue-170-cache-management-and-capacity-visualization.md
  - docs/specs/changes/archive/issue-168-reader-pagination-and-touch-refinement.md
  - docs/specs/changes/archive/issue-122-reader-page-turning.md
  - docs/specs/changes/archive/issue-123-reader-bottom-overlay-ui-improvement.md
  - docs/specs/changes/archive/issue-124-settings-back-button-navigation.md
  - docs/specs/changes/archive/issue-120-cloud-sync-google-drive.md
  - docs/quality/archive/v0.4-cloud-sync-reader-ux-log.md
  - docs/quality/archive/v0.5-reader-customization-and-cache-log.md
  - docs/quality/archive/v0.6-reader-animation-overlay-and-volume-key-log.md
  - docs/quality/reports/v0.4-cloud-sync-reader-ux.md
  - docs/quality/reports/v0.5-reader-customization-and-cache.md
  - docs/quality/reports/v0.6-reader-animation-overlay-and-volume-key.md
  - docs/index.md
  - docs/guidelines/workflow.md
  - docs/guidelines/testing.md
related_tests: []
---

# 品質記録・バグ記録票 ＆ 申し送り管理シート（Bug & Handover Log）

本ドキュメントは、Yommy の開発プロセス（TDD 実装、単体テスト、VRT、結合テスト、独立 AI レビュー、節目横断レビュー）において検出された不備の記録、および後続タスクへの申し送り事項（Handover Items）を追跡管理する正本シートです。

---

## 1. バグ記録の記入ルール

1. **記録対象と除外基準**:
   - **記録対象**: 実装後のテスト失敗、AI レビュー（`pr-reviewer` / `phase-final-reviewer`）での指摘事項、VRT 差分検知、IT（結合テスト）や実機確認で発覚した仕様違反・バグ・設計不整合を 1 件として記録します。
   - **除外対象**: TDD の初回 Red ステップ（未実装機能に対する意図的なテスト失敗）や、作業中の単純なタイポ・フォーマッタ自動整形は除外します。
2. **成果物区分の厳格分離**:
   - **`製品コード`**: `src/` 配下の本番アプリケーションコードの不備（製品バグ密度および欠陥除去率 DRE の分子として集計）。
   - **`支援成果物`**: テストコード（`*.test.*`, `test/it/`）、Storybook（`*.stories.tsx`）、HTML フィクスチャ、モック、設計ドキュメント単体の記述ミス、CI/設定ファイルの不備。
3. **原因分類コード（5分類）**:
   - **`L` (Logic)**: 条件分岐・アルゴリズム・DOM セレクタ抽出等のロジック誤り
   - **`S` (State)**: React State・キャッシュ状態・しおり位置等の状態遷移誤り
   - **`D` (Design)**: 仕様・設計書（`docs/specs/`）の誤認、インターフェース契約や DB スキーマとの不一致、設計考慮漏れ
   - **`B` (Boundary)**: 空文字、0件、長大テキスト、不正 HTML、特殊文字等の境界値・エッジケース考慮漏れ
   - **`A` (Async)**: 非同期競合（Race Condition）、レートリミット・キュー制御、AbortController 未連携、二重実行防止漏れ
4. **【重要】原因分類 `D` の設計書即時同期義務**:
   - 原因が **`D`** の場合、**コードのみを修正して設計書を放置することは厳禁**です。必ず対応する `docs/specs/` の設計書（App 全体正本および進行中の差分仕様）も同時修正し、下表の是正内容欄に **コード修正コミットと設計書同期コミットの双方** を記録してください。
5. **【運用】Milestone 完了時のアーカイブ移動ルール**:
   - 各ミニリリース Milestone（`v0.1`, `v0.2` 等）や Phase 完了の節目（Step 3：品質分析 Kaizen・ログアーカイブ・一括 `Approved` 化 PR）において、当該マイルストーンで検出されたバグ記録一覧および解決済み（`Resolved`）の申し送り事項を `docs/quality/archive/<milestone>-log.md`（OKF `type: quality-log`, `status: Completed (Archived)`）へ移動しアーカイブ化します。
   - 本シート（`docs/quality/bug-and-handover-log.md`）には、平時は「現在作業中マイルストーンのバグ記録」「作業中マイルストーンで解決した申し送り事項」「未解決（`Open`）の申し送り事項」のみを保持し、ドキュメントの肥大化を防止して高い一覧性とメンテナンス性を維持します。

---

## 2. バグ記録一覧（Bug Log）

> [!NOTE]
> **完了済みマイルストーンのアーカイブ記録**:
> 過去のマイルストーンで完了したバグ記録は、以下のアーカイブファイルへ移動・保存されています：
>
> - **Phase 3（PoC 実証、No. 1〜31）**: [docs/quality/archive/phase3-poc-log.md](archive/phase3-poc-log.md)
> - **Milestone `v0.1`（カクヨム MVP、No. 32〜70）**: [docs/quality/archive/v0.1-mvp-log.md](archive/v0.1-mvp-log.md)
> - **Milestone `v0.2`（UI/UX 刷新 ＆ 開発基盤整備、No. 71〜99）**: [docs/quality/archive/v0.2-ui-ux-log.md](archive/v0.2-ui-ux-log.md)
> - **Milestone `v0.3`（検索/ランキング・先読みキャッシュ・更新チェック ＆ 実機基盤改善、No. 100〜132）**: [docs/quality/archive/v0.3-search-prefetch-log.md](archive/v0.3-search-prefetch-log.md)
> - **Milestone `v0.4`（クラウド同期・ページめくり・リーダーUI改善、No. 133〜168）**: [docs/quality/archive/v0.4-cloud-sync-reader-ux-log.md](archive/v0.4-cloud-sync-reader-ux-log.md)
> - **Milestone `v0.5`（縦書きリーダー組版・ページめくり抜本改善・カスタマイズUI・キャッシュ管理、No. 169〜180）**: [docs/quality/archive/v0.5-reader-customization-and-cache-log.md](archive/v0.5-reader-customization-and-cache-log.md)
> - **Milestone `v0.6`（リーダーページ送り水平スライドアニメーション・上下連動オーバーレイ＆シークバー・ハードウェア音量キー操作、No. 181〜201）**: [docs/quality/archive/v0.6-reader-animation-overlay-and-volume-key-log.md](archive/v0.6-reader-animation-overlay-and-volume-key-log.md)
> - **Milestone `v0.7`（小説家になろう［narou］対応 ＆ Web アクセス時ローディング UX 改善、No. 202〜233）**: [docs/quality/archive/v0.7-narou-site-support-and-loading-ux-log.md](archive/v0.7-narou-site-support-and-loading-ux-log.md)
> - **Milestone `v0.8`（探索フィルタ高度化 ＆ 本棚お気に入り管理、No. 234〜279）**: [docs/quality/archive/v0.8-discovery-filter-and-bookshelf-favorite-ux-log.md](archive/v0.8-discovery-filter-and-bookshelf-favorite-ux-log.md)
> - **Milestone `v0.9`（永続ダウンロードキュー ＆ 内蔵WebViewインポート、No. 280〜306）**: [docs/quality/archive/v0.9-persistent-queue-and-webview-fallback-log.md](archive/v0.9-persistent-queue-and-webview-fallback-log.md)
> - **Milestone `v1.0`（リリース準備 ＆ システム全体横断品質監査、No. 307〜388）**: [docs/quality/archive/v1.0-release-audit-log.md](archive/v1.0-release-audit-log.md)
> - **Milestone `v1.1`（クラウド同期しおり保護 ＆ 作品詳細ヘッダーUX改善、No. 389〜446）**: [docs/quality/archive/v1.1-cloud-sync-bookmark-and-detail-header-ux-log.md](archive/v1.1-cloud-sync-bookmark-and-detail-header-ux-log.md)
> - **Milestone `v1.2`（非ブロッキング一括キャッシュ ＆ 優先度スケジューラ統合、No. 447〜490）**: [docs/quality/archive/v1.2-non-blocking-priority-cache-scheduler-log.md](archive/v1.2-non-blocking-priority-cache-scheduler-log.md)
> - **Milestone `v1.3`（リリース自動化 ＆ 最新話末尾しおり新着自動進行、No. 491〜545）**: [docs/quality/archive/v1.3-release-automation-and-bookmark-advance-log.md](archive/v1.3-release-automation-and-bookmark-advance-log.md)

次期作業中の **Milestone `v1.4`** で検出されたバグ記録は、本表へ No. 546 より連番で記入します。

| No. |     Issue / PR     | 検出フェーズ・手段                             | 成果物区分 (`製品コード` / `支援成果物`) | 対象箇所                                                                                                                      | 原因 (`L`/`S`/`D`/`B`/`A`) | 不備の概要と是正内容（原因 `D` は設計書同期コミット併記）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| :-: | :----------------: | :--------------------------------------------- | :--------------------------------------: | :---------------------------------------------------------------------------------------------------------------------------- | :------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 546 |   #394 / PR #396   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/changes/archive/issue-394-reader-seekbar-ux.md`, `docs/specs/features/reader-view.md`                             |            `D`             | `[P2]` `reader-page-seekbar-track` と子要素 `reader-page-seekbar-fill` の DOM 親子階層が未明文化だったため、両設計書へ `track-wrapper` 直下に `track` / `<input>` を並列配置し `fill` を `track` の子要素とする構造および JSX 階層例を同期追記是正（PR #396 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 547 |   #394 / PR #396   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/features/reader-view.md`, `docs/specs/changes/archive/issue-394-reader-seekbar-ux.md`                             |            `D`             | `[P2]` `SCN-01` ステップ 7 において `width: 0%` 要素に対する Playwright `isVisible() === false` との整合（「表示され」→`toBeAttached()` で存在確認）および「2ページ目＝中間ページ」表現の齟齬を正本と差分仕様双方で統一是正（PR #396 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 548 |   #394 / PR #396   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/changes/archive/issue-394-reader-seekbar-ux.md`                                                                   |            `D`             | `[P2]` Sub-issue ②（IT）のアーカイブ作業項目へ、影響正本 3 冊と `docs/quality/bug-and-handover-log.md` の `related_specs` 更新および差分仕様書内相対リンクの `archive/` 階層補正（`npm run lint:okf` PASS 確認含む）を追記是正（PR #396 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 549 |   #394 / PR #396   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/requirements.md`                                                                                                  |            `D`             | `[P3]` §4 ロードマップ（Mermaid 図および表）に含まれていた台帳未登録の `HO-43`（Issue #395）への前方参照を除去し `#395` のみの記載へ是正（`HO-43` は #395 Step 2 で登録と同時に追記、PR #396 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 550 |   #395 / PR #401   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/changes/archive/issue-395-background-update-check-queue.md`, `docs/specs/features/bookshelf.md`                   |            `D`             | `[P1]` UI ボタンクリック時の React `MouseEvent` 流入により `checkUpdates` が `{ force: MouseEvent }` を渡し `force !== true` で強制更新が無効化される恐れがあったため、`const force = forceAll !== false;` 正規化・`BookshelfContainer` ラップ・`BookshelfContainer.test.tsx`/`SCN-03` 結合検証観点を両設計書へ追記是正（PR #401 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 551 |   #395 / PR #401   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/changes/archive/issue-395-background-update-check-queue.md`                                                       |            `D`             | `[P2]` `CacheScheduler` 必須メソッド 5 件追加に伴う `tsconfig.app.json`（`test/` 含む）下の `: CacheScheduler` モック 3 ファイル（`useNovelDetail.test.ts`, `useReader.test.ts`, `useStorageCache.test.tsx`）の型互換スタブ追加を MK1 作業計画へ追記是正（PR #401 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 552 |   #395 / PR #401   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/screen-transitions.md`                                                                                            |            `D`             | `[P2]` §4 `SCN-04` マッピング行で `TR-17` / `AC-BS-17` 追記に伴い必要となる「対象画面」列への `SCR-01` 追記漏れを是正（PR #401 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 553 |   #395 / PR #401   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/features/bookshelf.md`                                                                                            |            `D`             | `[P2]` §5 `AC-BS-17` および §6 への `SCN-04` 連携追記に伴い、フロントマター `related_tests` へ既存の `test/it/scenarios/scn04-prefetch-and-cache.spec.ts` を追記して双方向トレーサビリティを是正（PR #401 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 554 |   #395 / PR #401   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/changes/archive/issue-395-background-update-check-queue.md`, `docs/specs/architecture.md`                         |            `D`             | `[P3]` `UpdateCheckProgress.isCheckingUpdates` の `status === "preempted"` 時の値契約（`"running" \| "preempted"` で `true`、`"idle" \| "completed" \| "cancelled"` で `false`）が未明記だったため両設計書へ明文化追記是正（PR #401 にて同期）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 555 |   #402 / PR #405   | AIレビュー (PR #405 Round 1)                   |               `製品コード`               | `src/features/cache/services/cacheScheduler.ts`                                                                               |            `A`             | `[P1]/[P2]` `cancelNovelTasks` で `total` 減算と残余判定・`"cancelled"` 遷移が `await` 後に遅延し後続更新と競合していた問題、`!activeUpdateSupersededByRefresh` 未確認による `refreshNovelIndex` 後 `total` 二重減算、および高・中優先除去後に `!hasHigherPriorityForUpdate()` でも `preempted` が残る問題を是正（`total` 減算・残余判定を `await` 前へ移動し `!activeUpdateSupersededByRefresh` を検査、`await` 後に `!hasHigherPriorityForUpdate()` 時 `syncUpdateStatus(false)` を追加、記録日 `2026-12-13`・コミット `1897211`）                                                                                                                                                                                                                                                                                                                          |
| 556 |   #402 / PR #405   | AIレビュー (PR #405 Round 1)                   |               `製品コード`               | `src/features/cache/services/cacheScheduler.ts`                                                                               |            `S`             | `[P2]` `enqueueUpdateCheck` の `syncActiveBatchesStatus(true)` リスナーから `cancelAllTasks()` / `dispose()` / 追加対象への `cancelNovelTasks()` が再入された場合に、後続の `updateState.status` 代入と `emitUpdateProgress()` が `"cancelled"` を上書きしていた問題を是正（状態確定を `syncActiveBatchesStatus(true)` 前へ移動し、直後に `disposed \|\| globalCancelEpoch !== startGlobalEpoch \|\| updateQueue.length === 0` ガードを追加、記録日 `2026-12-13`・コミット `1897211`）                                                                                                                                                                                                                                                                                                                                                                        |
| 557 |   #402 / PR #405   | AIレビュー (PR #405 Round 1)                   |               `製品コード`               | `src/features/cache/services/cacheScheduler.ts`                                                                               |            `S`             | `[P2]` `runUpdateStep` の `emitNovelUpdated` リスナーから `cancelAllTasks()` / `cancelNovelTasks(novelId)` / `dispose()` / `refreshNovelIndex(novelId)` が再入された場合に、直後の `advanceUpdateProgressAfterStep()` が無条件実行され `"completed"` 上書きや進捗加算を起こしていた問題を是正（`!disposed && activeAbortReason !== "cancelled" && isUpdateActive() && !activeUpdateSupersededByRefresh` ガードを追加、記録日 `2026-12-13`・コミット `1897211`）                                                                                                                                                                                                                                                                                                                                                                                               |
| 558 |   #402 / PR #405   | AIレビュー (PR #405 Round 1)                   |               `製品コード`               | `src/features/cache/services/cacheScheduler.ts`                                                                               |            `S`             | `[P2]` `preempted` 状態でキュー他作品ありのまま `refreshNovelIndex(novelId)` を呼ぶと `syncUpdateStatus(true)` が変化なしとみなし `total` 減少が通知されない問題、および先行 `runUpdateStep` が superseded 済みの場合に残余判定が `completed` へ遷移しない問題を是正（`else if (updateState.status === "preempted") { emitUpdateProgress(); }` と `hasRemainingUpdateWork` の `!activeUpdateSupersededByRefresh` 条件を追加、記録日 `2026-12-13`・コミット `1897211`）                                                                                                                                                                                                                                                                                                                                                                                        |
| 559 |     #404 / IT      | Playwright IT (`SCN-04` 結合検証)              |               `製品コード`               | `src/storage/adapter/inMemoryDb.ts`, `src/storage/adapter/inMemoryDb.test.ts`                                                 |            `L`             | `[P1]` Web / IT 環境で `ServiceProvider` が毎 DB 書込後に `InMemoryDatabaseAdapter.exportBinary()`（`sql.js` `db.export()`）を呼び出すと、`sql.js` が内部接続を再オープンして `PRAGMA foreign_keys` をデフォルト `OFF` へ初期化し、`novelRepository.deleteNovel` 時に `chapters` の `ON DELETE CASCADE` が効かず孤立話数レコードが残存する問題を検出し、`exportBinary()` 直後に `this.db.run("PRAGMA foreign_keys = ON;")` を再実行して `inMemoryDb.test.ts` に回帰 UT を追加是正（記録日 `2026-12-13`・コミット `f91ea31`）                                                                                                                                                                                                                                                                                                                                  |
| 560 |     #404 / IT      | 全体カバレッジ検証 (`test:coverage`)           |               `支援成果物`               | `src/features/novel-detail/hooks/useNovelDetail.test.ts`                                                                      |            `L`             | `[P2]` No. 559 の `PRAGMA foreign_keys = ON` 正常化に伴い、`useNovelDetail.test.ts` 内の `startBatchCache` テスト 6 件が `novelRepository`/`chapterRepository` と同一 DB の `queueRepository` を注入せず `ServiceProvider` の別空 DB へ `download_queue` を投入し `FOREIGN KEY constraint failed` となっていた潜在不備（従来は初期 DB の `exportBinary()` が外部キー制約を無効化し隠蔽）を検出し、`SqlQueueRepository(db)` 注入へ是正（記録日 `2026-12-13`・コミット `b5be9af`）                                                                                                                                                                                                                                                                                                                                                                              |
| 561 | #409 / Step 2-1 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-01) |               `製品コード`               | `src/features/cache/services/cacheScheduler.ts`, `src/features/cache/services/cacheScheduler.test.ts`                         |            `A`             | `[P1]` `runUpdateStep` で `novelRepository.getNovelById` や `upsertNovelWithToc` が例外を投げた場合、および `kickWorker` 内の `await activeWorkPromise` で未捕捉例外が発生した場合に、ワーカーループ（`workerRunning`）停止や Unhandled Rejection を引き起こす不備を是正（`runUpdateStep` 本体を `try / catch` で保護し `!checkAborted()` 時にエラーログ出力＋`advanceUpdateProgressAfterStep()` で次作品へ継続、さらに `kickWorker` 内の各 `await activeWorkPromise` を `try / catch / finally` で保護し UT を追加。記録日 `2026-12-13`・Issue #409 / Step 2-1 PR、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                                                                                                      |
| 562 | #409 / Step 2-1 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-02) |               `製品コード`               | `src/features/cache/services/cacheScheduler.ts`, `src/features/cache/services/cacheScheduler.test.ts`                         |            `A`             | `[P1]` `runUpdateStep` の `novelRepository.upsertNovelWithToc` 待機中に `high` タスクが割り込んだ場合、DB 書込確定済みにもかかわらず直後の `checkAborted()` が `"preempted"` を中断扱いとして `emitNovelUpdated` と `advanceUpdateProgressAfterStep()` をスキップし、`updateQueue.unshift` で再投入（`fetchFullNovelIndex` 重複通信）してしまう非同期競合を是正（`upsertNovelWithToc` 完了後は `disposed` または `activeAbortReason === "cancelled"` のみ中断し、`"preempted"` 時は再投入せず `emitNovelUpdated` と `advanceUpdateProgressAfterStep()` を実行する UT を追加。記録日 `2026-12-13`・Issue #409 / Step 2-1 PR、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                                              |
| 563 | #409 / Step 2-1 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-11) |               `製品コード`               | `src/features/bookshelf/hooks/useBookshelf.ts`, `src/features/bookshelf/hooks/useBookshelf.test.ts`                           |            `A`             | `[P2]` `useBookshelf.checkUpdates` の `await cacheScheduler.enqueueUpdateCheck(...)` に `catch` がなく、`BookshelfContainer` 等から `void checkUpdates(true)` で呼び出した際に reject すると Unhandled Rejection となる不備を是正（自動更新経路と整合する `catch (err: unknown)` と `console.error("Failed to enqueue manual update check:", err)` を追加し、`finally` での `isEnqueueingUpdatesRef.current = false` 解除・再実行可能性を検証する UT を追加。記録日 `2026-12-13`・Issue #409 / Step 2-1 PR、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                                                                                                                                                              |
| 564 | #409 / Step 2-1 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-15) |               `製品コード`               | `src/features/reader/hooks/useReader.ts`, `src/features/reader/hooks/useReader.test.ts`, `docs/specs/features/reader-view.md` |            `D`             | `[P2]` リーダー閲覧中にバックグラウンド更新等で `hasNewUpdate: true` となった作品について、`useReader.goToChapter` で次話等へ遷移し本文表示・既読更新を完了しても `novelRepository.clearNewUpdate` が呼ばれず `novel.hasNewUpdate` が `true` のまま残留する設計漏れを是正（`docs/specs/features/reader-view.md` §4.2 項 3・項 5 へ `goToChapter` 完了時の `clearNewUpdate` 実行・`hasNewUpdate = false` 同期仕様を設計同期追記し、`useReader.goToChapter` 実装へ `isMountedRef.current` ガード付き防御的 `clearNewUpdate` 呼び出し・State 同期および UT を追加。記録日 `2026-12-13`・Issue #409 / Step 2-1 PR にてコード是正および設計同期実施、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                          |
| 565 |   #409 / PR #413   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `製品コード`               | `src/features/cache/services/cacheScheduler.ts`, `src/features/cache/services/cacheScheduler.test.ts`                         |            `A`             | `[P2]` `runUpdateStep` の `upsertNovelWithToc` 待機中に同一作品へ `refreshNovelIndex` が割り込み `activeUpdateSupersededByRefresh = true` となった場合に後続へ進み、`upserted === null` 時の `total` 二重減算および非 null 時の `background_update` 重複発火を起こす競合を是正（完了後判定へ `activeUpdateSupersededByRefresh` を追加し、Tombstone/非 null 双方を検証する UT を追加。記録日 `2026-12-13`・Issue #409 / PR #413、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                                                                                                                                                                                                                                          |
| 566 |   #409 / PR #413   | 独立 AI レビュー (`pr-reviewer` Round 1)       |               `支援成果物`               | `docs/specs/features/reader-view.md`                                                                                          |            `D`             | `[P2]` 原因 `D` 設計同期を行った `docs/specs/features/reader-view.md` の OKF フロントマター `status` が `"Approved"` のまま残っていたため、個別作業 PR 規約（`workflow.md` §3）に従い `"Review (#409)"` へ是正（記録日 `2026-12-13`・Issue #409 / PR #413 にて同期、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 567 | #410 / Step 2-2 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-16) |               `支援成果物`               | `src/features/webview-import/components/WebViewImportContainer.test.tsx`, `src/App.test.tsx`                                  |            `A`             | `[P2]` `WebViewImportContainer.test.tsx`（132〜471 行目）で直下子 `WebViewImportPage` の `.mockImplementation(() => null)` 分離と `ServiceProvider` 非同期初期化待機が欠落し孫 `BottomTabBar` 実体描画や非同期競合余地があった不備、ならびに `App.test.tsx`（296〜567, 909〜940, 1319〜1448 行目等）で直下子（7 Container ＋ `BottomTabBar`）のスパイ分離が部分的で不要な子・孫非同期処理が裏走行していた不備を是正（`WebViewImportContainer.test.tsx` 全テストでの `WebViewImportPage` スパイ分離＋`async`/`waitFor` 初期化待機統一、`App.test.tsx` 全テストへの共通ヘルパー `spyAllAppChildren()` 統一適用と `isReady` 待機、記録日 `2026-12-13`・Issue #410 / Step 2-2 PR、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                            |
| 568 | #410 / Step 2-2 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-17) |               `支援成果物`               | `src/features/cloud-sync/services/syncEngine.test.ts`                                                                         |            `B`             | `[P2]` `syncEngine.test.ts` の `pullAndMerge` LWW 比較テスト 2 件（1283〜1320 行目、1331〜1366 行目）に固定カレンダー未来日付 `"2029-01-01T10:00:00.000Z"` が残存していた（Time-bomb）不備を是正（`Date.now()` 基準の過去方向相対タイムライン `tCreated < tLocalOlder < tRemoteNewer < now` および `novelRepo.updateSyncMetadata` を用いた決定的 LWW 検証へ置換、記録日 `2026-12-13`・Issue #410 / Step 2-2 PR、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                                                                                                                                                                                                                                                          |
| 569 | #410 / Step 2-2 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-12) |               `支援成果物`               | `src/features/reader/components/ReaderBottomOverlay.stories.tsx`, `test/vrt/vrt.spec.ts`, `test/vrt/snapshots/`               |            `L`             | `[P3]` `ReaderBottomOverlay` の OS ダーク配色対応シークバー（`prefers-color-scheme: dark`）が VRT スナップショットで未検証だった不備を是正（`ReaderBottomOverlay.stories.tsx` の Paged 系 5 ストーリーへ `tags: ["vrt-dark"]` を付与し、`test/vrt/vrt.spec.ts` で `page.emulateMedia({ colorScheme: "dark" })` による `-dark-` スナップショット撮影・`finally` での `"light"` 復元と孤児検知ガード `expectedFiles` 登録を実装、1280px / 375px ダーク画像 10 件を生成し目視・全件 VRT PASS 確認、記録日 `2026-12-13`・Issue #410 / Step 2-2 PR、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                                                                                                                           |
| 570 | #411 / Step 2-3 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-14) |               `支援成果物`               | `test/it/scenarios/scn03-bookshelf-update-and-sort.spec.ts`                                                                   |            `L`             | `[P3]` `scn03-bookshelf-update-and-sort.spec.ts`（1948〜1970 行目）に未使用の `listChaptersByNovelId` 呼び出しおよび `void chapters;` が残存していた不備を是正（不要な DB 取得呼び出し・`void chapters;`・未使用引数 `id` を削除し、あわせて `R1-15` の IT 回帰検証として新着第 3 話遷移（`TR-05`）後 `hasNewUpdate === false` 解除・本棚復帰（`TR-01b`）後 `NEW` バッジ非表示アサートを追加。記録日 `2026-12-13`・Issue #411 / Step 2-3 PR、確定 `main` SHA は Step 2-4 で補記）                                                                                                                                                                                                                                                                                                                                                                             |
| 571 | #411 / Step 2-3 PR | Milestone `v1.4` 横断レビュー (Round 1: R1-23) |               `支援成果物`               | `test/it/scenarios/scn03-bookshelf-update-and-sort.spec.ts`, `test/it/scenarios/scn01-poc-vertical-reader.spec.ts`            |            `A`             | `[P3]` `scn03-bookshelf-update-and-sort.spec.ts`（613〜627 行目）のお気に入りフィルタ ON 時手動更新テストに実時間 `setTimeout(resolve, 150)` 固定遅延が残存していた不備、および `scn01-poc-vertical-reader.spec.ts`（760〜769 行目）に `expect(touchBox).not.toBeNull()` がなく `if (touchBox)` 分岐による暗黙スキップ余地があった不備を是正（`scn03` は `window.__yommyFavRefreshLatchRelease` による明示的 Promise ラッチへ置換して進捗・`disabled` アサーション完了後の `finally` で解放する決定論的制御へ統一、`scn01` は `expect(touchBox).not.toBeNull()` と `if (!touchBox) throw` ガードへ置換し、あわせて `R1-09` 連携として `scn04-prefetch-and-cache.spec.ts` の `SCR-02` 削除ダイアログ停止テストへ `AC-ND-06` / `AC-BS-17` コメント・タイトルタグ整合を補完。記録日 `2026-12-13`・Issue #411 / Step 2-3 PR、確定 `main` SHA は Step 2-4 で補記） |

---

## 3. 申し送り事項追跡一覧（Handover Items: `HO-xx`）

設計時や PR 作業中に「現在の PR スコープ外だが、後続の Sub-issue や IT、実機確認で必ず検証・対応すべき事項」が発生した場合は、以下に `HO-xx` として登録し、解決ゲート（親 Issue クローズ前、または Milestone 完了前）までに確実に消化します。

> [!NOTE]
> **解決済み申し送り事項（`HO-01`〜`HO-41`）のアーカイブ**:
>
> - Phase 3 で解決済みの申し送り（`HO-01`〜`HO-03`）: [docs/quality/archive/phase3-poc-log.md](archive/phase3-poc-log.md)
> - Milestone `v0.1` で解決済みの申し送り（`HO-04`〜`HO-09`）: [docs/quality/archive/v0.1-mvp-log.md](archive/v0.1-mvp-log.md)
> - Milestone `v0.2` で解決済みの申し送り（`HO-10`〜`HO-13`）: [docs/quality/archive/v0.2-ui-ux-log.md](archive/v0.2-ui-ux-log.md)
> - Milestone `v0.3` で解決済みの申し送り（`HO-14`, `HO-16`〜`HO-21`）: [docs/quality/archive/v0.3-search-prefetch-log.md](archive/v0.3-search-prefetch-log.md)
> - Milestone `v0.5` で解決済みの申し送り（`HO-15`, `HO-22`, `HO-23`, `HO-24`, `HO-25`）: [docs/quality/archive/v0.5-reader-customization-and-cache-log.md](archive/v0.5-reader-customization-and-cache-log.md)
> - Milestone `v0.6` で解決済みの申し送り（`HO-26`〜`HO-28`）: [docs/quality/archive/v0.6-reader-animation-overlay-and-volume-key-log.md](archive/v0.6-reader-animation-overlay-and-volume-key-log.md)
> - Milestone `v0.7` で解決済みの申し送り（`HO-29`, `HO-30`）: [docs/quality/archive/v0.7-narou-site-support-and-loading-ux-log.md](archive/v0.7-narou-site-support-and-loading-ux-log.md)
> - Milestone `v0.8` で解決済みの申し送り（`HO-31`〜`HO-33`）: [docs/quality/archive/v0.8-discovery-filter-and-bookshelf-favorite-ux-log.md](archive/v0.8-discovery-filter-and-bookshelf-favorite-ux-log.md)
> - Milestone `v0.9` で解決済みの申し送り（`HO-34`, `HO-35`）: [docs/quality/archive/v0.9-persistent-queue-and-webview-fallback-log.md](archive/v0.9-persistent-queue-and-webview-fallback-log.md)
> - Milestone `v1.0` で解決済みの申し送り（`HO-36`）: [docs/quality/archive/v1.0-release-audit-log.md](archive/v1.0-release-audit-log.md)
> - Milestone `v1.1` で解決済みの申し送り（`HO-37`, `HO-38`）: [docs/quality/archive/v1.1-cloud-sync-bookmark-and-detail-header-ux-log.md](archive/v1.1-cloud-sync-bookmark-and-detail-header-ux-log.md)
> - Milestone `v1.2` で解決済みの申し送り（`HO-39`）: [docs/quality/archive/v1.2-non-blocking-priority-cache-scheduler-log.md](archive/v1.2-non-blocking-priority-cache-scheduler-log.md)
> - Milestone `v1.3` で解決済みの申し送り（`HO-40`, `HO-41`）: [docs/quality/archive/v1.3-release-automation-and-bookmark-advance-log.md](archive/v1.3-release-automation-and-bookmark-advance-log.md)

現在、未解決（`Open`）の申し送り事項は **2 件** です（`HO-01`〜`HO-41` は上記アーカイブにて完了精算済み）。

|     ID      | 起票元 Issue / PR | 申し送り事項の内容                                                                                                                                                                                                                                                                                                                                                                                             | 解決先（対象 Issue / 成果物）                    |       完了ゲート        | 状態 (`Open` / `Resolved`) |
| :---------: | :---------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------- | :---------------------: | :------------------------: |
| **`HO-42`** |    Issue #394     | Android 実機（OS ライト／ダーク双方）でのリーダー下部オーバーレイ RTL ページシークバー既読領域塗りつぶし視認性（1ページ目・中間・最終ページ・単一ページ無効半透明）、ツマミ白枠/ダーク枠のコントラスト、および 24px タッチ領域での親指ドラッグ操作感のスモーク確認                                                                                                                                             | Milestone `v1.4` 実機一括検証（#395 と一括実施） | Milestone `v1.4` 完了前 |           `Open`           |
| **`HO-43`** |    Issue #395     | Android 実機（OS バックグラウンド／画面遷移含む）での本棚離脱後バックグラウンド更新確認（`'update'`）の継続動作、本棚再遷移・フォアグラウンド復帰時の進捗自動復元（`useBackgroundUpdateCheck`）、リーダー閲覧中（`'high'`/`'medium'`）の割り込み＆メタデータ更新による新着次話遷移（`AC-RD-38`）、および設定画面「すべてのキャッシュを削除」（`cancelAllTasks`）による更新確認・単体目次更新停止のスモーク確認 | Milestone `v1.4` 実機一括検証（#394 と一括実施） | Milestone `v1.4` 完了前 |           `Open`           |

---

## 4. ミニリリース Milestone 品質振り返りサマリー（定期追記）

各節目（Phase 3 完了時、および Phase 4 以降の各ミニリリース Milestone 完了時）に、上記バグ記録を集計して傾向分析とプロセス改善（Kaizen）アクションを記録します（詳細レポートは `docs/quality/reports/` 配下に `type: quality-report` として格納）。

### Phase 3: PoC（Walking Skeleton 実証、対象 Issue: #1, #2, #3, #4、記録 No. 1〜31）

- **アーカイブ記録**: [docs/quality/archive/phase3-poc-log.md](archive/phase3-poc-log.md)
- **詳細分析レポート**: [docs/quality/reports/phase3-poc.md](reports/phase3-poc.md)
- **製品コード不備件数**: 11 件（うち MK/UT/PRレビュー検出: 2 件、横断レビュー検出: 7 件、IT 流出: 0 件、Step 3-3 実機検証検出: 2 件 → **UT/レビュー段階 DRE: $9/11 \approx 81.8\%$**）
- **支援成果物不備件数**: 20 件（OKF・正本同期 13 件、テストコード・VRT 衛生 7 件）
- **原因分類内訳**: `L`: 11 件（製品 4 / 支援 7） / `S`: 1 件（製品 1） / `D`: 17 件（製品 4 / 支援 13） / `B`: 2 件（製品 2） / `A`: 0 件（計 31 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - `docs/guidelines/testing.md` のカバレッジ除外規定（`src/main.tsx`, `src/test/**`）を明文化。
  - セレクタ優先順位の厳格化（配列順次探索 `queryFirst`）と `chapters` 一意キー `(novel_id, remote_chapter_id)` の正本化。
  - ネイティブ DI 自動配線（`Capacitor.isNativePlatform()`）および共有 DDL（`src/storage/schema.ts`、`reader_settings` 初期行含む）の整備。
  - VRT の固定待機排除・アサーションベース待機化、0件空振り防止アサーションの義務化。

### Milestone `v0.1`: カクヨム MVP（3画面基本完成・アプリアイコン設定、対象 Issue: #12, #13, #14, #15, #42, #16、記録 No. 32〜70）

- **アーカイブ記録**: [docs/quality/archive/v0.1-mvp-log.md](archive/v0.1-mvp-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.1-mvp.md](reports/v0.1-mvp.md)
- **製品コード不備件数**: 7 件（うち MK/UT/PRレビュー検出: 0 件、横断コードレビュー検出: 5 件、実データ動作確認検出: 2 件［`R1-26`, `R1-27`］、リリース後流出: 0 件 → **自動テスト・コードレビュー段階 DRE: $5/7 \approx 71.4\%$、Milestone リリース前 DRE: 100%**）
- **支援成果物不備件数**: 32 件（独立 AI PR レビュー設計・レポート同期 6 件、MK/IT/CI テスト・スクリプト是正 6 件、節目横断レビュー正本/テスト/CI 是正 20 件）
- **原因分類内訳（Milestone `v0.1` 単体 39 件）**: `D`: 21 件（製品 3 / 支援 18） / `L`: 15 件（製品 2 / 支援 13） / `A`: 2 件（製品 1 / 支援 1） / `B`: 1 件（製品 1 / 支援 0） / `S`: 0 件（計 39 件、Phase 3 からの累計 70 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **実サイト HTML 構造・埋め込みデータ事前調査の義務化（`R1-27` 再発防止）**: `docs/guidelines/testing.md` §2.1 および `.github/skills/c-ut-workflow/SKILL.md` に、外部小説サイトパーサー実装時の初期表示 DOM 制限（直近7話等）・トグル非表示章・`__NEXT_DATA__` 埋め込み JSON の事前調査と 7話超・複数章フィクスチャ検証を明文化。
  - **直交フロー（縦書き `vertical-rl`）の幅制約と長文 Overflow Story / IT 検証の義務化（`R1-26` 再発防止）**: `docs/guidelines/testing.md` §2.3 および `.github/skills/c-ut-workflow/SKILL.md` に、直交フロー要素の `w-full max-w-full` 幅制約、1280px/375px 双方で Overflow する長文 Story の必須化、および実ブラウザ IT での負の `scrollLeft` 検証を明文化。
  - **OKF 検証スクリプトの強化（`R1-08` 再発防止）**: `.github/skills/sdd/scripts/validate-okf.mjs` を拡張し、`related_specs` に加えて `related_tests` 配列内のテストファイルパス実在性を機械検証するよう強化。
  - **1対1 Story/UT 原則の例外明記（`R1-14` 解消）**: `docs/guidelines/testing.md` §1.5 に `src/main.tsx`（§5.2 項4）の例外参照を明記し規約間の整合性を確立。

### Milestone `v0.2`: UI/UX 刷新 ＆ 開発基盤整備（100dvh全画面シェル・設定画面新設・全画面リーダー・CIブラウザレス化、対象 Issue: #49, #50, #51, #52, #53、記録 No. 71〜99）

- **アーカイブ記録**: [docs/quality/archive/v0.2-ui-ux-log.md](archive/v0.2-ui-ux-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.2-ui-ux.md](reports/v0.2-ui-ux.md)
- **製品コード不備件数**: 3 件（うち MK/UT/PRレビュー検出: 1 件［No. 77 / #62］、横断コードレビュー検出: 2 件［No. 98: `R1-20`, No. 99: `R1-21`］、リリース後流出: 0 件 → **マイルストーン完了前 DRE: 100%**）
- **支援成果物不備件数**: 26 件（設計同期・OKF 15 件、テスト・IT 7 件、記録・規律・VRT衛生 4 件）
- **原因分類内訳（Milestone `v0.2` 単体 29 件）**: `D`: 19 件（製品 2 / 支援 17） / `L`: 1 件（製品 1 / 支援 0） / `S`: 2 件（製品 0 / 支援 2） / `A`: 7 件（製品 0 / 支援 7） / `B`: 0 件（計 29 件、Phase 3 からの累計 99 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **VRT 孤児スナップショット検知ガードの自動化（`R1-12` 再発防止）**: `test/vrt/vrt.spec.ts` において、`storybook-static/index.json` の対象ストーリー一覧と `test/vrt/snapshots/` 内 PNG 一覧の完全一致を機械検証し、削除・名称変更されたストーリーの孤児ファイル残存を CI で阻止。
  - **非同期永続化におけるエラー通知・ロールバック規律（`R1-20` 再発防止）**: 設定変更等の非同期保存処理において、失敗時に直前の state へロールバックし、画面上に `role="alert"` でエラーを明示する UI/Container 設計規律を確立。
  - **ルーティング同一パスガード規律（`R1-21` 再発防止）**: 同一ルートへの遷移要求において重複 `pushState` を抑止するガードを導入し、OS バックキー・直前画面復帰（`TR-12` 等）の履歴破壊を防止。

### Milestone `v0.3`: 検索/ランキング・先読みキャッシュ・更新チェック ＆ 実機基盤改善（対象 Issue: #78, #79, #80, #81, #82、記録 No. 100〜132）

- **アーカイブ記録**: [docs/quality/archive/v0.3-search-prefetch-log.md](archive/v0.3-search-prefetch-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.3-search-prefetch.md](reports/v0.3-search-prefetch.md)
- **製品コード不備件数**: 13 件（うち MK/UT/PRレビュー検出: 5 件［No. 108, 111, 112, 113, 117］、結合テスト段階検出: 3 件［No. 119, 120, 121］、PR レビュー検出: 1 件［No. 123］、横断レビュー検出: 4 件［No. 125, 126, 127, 128］、リリース後流出: 0 件 → **マイルストーン完了前 DRE: 100%**）
- **支援成果物不備件数**: 20 件（設計同期・OKF 13 件、テスト・IT 3 件、Storybook/定数テスト規律 4 件）
- **原因分類内訳（Milestone `v0.3` 単体 33 件）**: `D`: 21 件（製品 5 / 支援 16） / `L`: 4 件（製品 4 / 支援 0） / `S`: 3 件（製品 1 / 支援 2） / `A`: 4 件（製品 2 / 支援 2） / `B`: 1 件（製品 1 / 支援 0）（計 33 件、Phase 3 からの累計 132 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **実行時定数定義およびバレルエクスポートの1対1単体テスト配置規律徹底（`R1-09` 再発防止）**: `docs/guidelines/testing.md` §1 Rule 5 に、定数定義ファイル（`src/**/constants/*.ts`）やバレルファイル（`src/**/index.ts`）も 1対1 単体テスト（`*.test.ts`）必須であることを明記。
  - **Storybook ストーリー定義における日本語表示名（`name`）および JSDoc 義務化の徹底（`R1-08` 再発防止）**: `docs/guidelines/testing.md` §4.2 に Storybook ストーリー定義時の日本語 `name` プロパティおよび JSDoc 付与チェックリストを明確化。
  - **結合テスト（IT）新設時のシナリオ ID 衝突防止プロトコル（`R1-04` 再発防止）**: `docs/specs/screen-transitions.md` および `test/it/scenarios/` における一意採番（SCN-01〜SCN-04）を機械的に整合。
  - **非同期処理における多重呼び出しガードおよび関数型ステート更新（`R1-13`, `R1-20` 再発防止）**: 連続操作や並行処理時の `addingWorkId` 競合解除、一括キャッシュ時のフォールバックおよび中断制御の安全性を担保。

### Milestone `v0.4`: クラウド同期（Google Drive appDataFolder）・ページめくり表示・リーダーUI改善（対象 Issue: #120, #122, #123, #124, #126、記録 No. 133〜168）

- **アーカイブ記録**: [docs/quality/archive/v0.4-cloud-sync-reader-ux-log.md](archive/v0.4-cloud-sync-reader-ux-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.4-cloud-sync-reader-ux.md](reports/v0.4-cloud-sync-reader-ux.md)
- **製品コード不備件数**: **23 件**（うち MK/PRレビュー検出: 4 件［No. 135, 136, 158, 160］、CI/結合テスト段階検出: 2 件［No. 138, 140］、横断レビュー Round 1 検出: 13 件［No. 141, 143〜154］、横断レビュー Round 2・実ブラウザIT検証検出: 4 件［No. 163〜166］、リリース後流出: 0 件 → **マイルストーン完了前 DRE: 100%（23/23）**）
- **支援成果物不備件数**: **13 件**（設計同期・OKF・スキル 7 件［No. 134, 137, 142, 156, 157, 162, 168］、テスト・IT 6 件［No. 133, 139, 155, 159, 161, 167］）
- **原因分類内訳（Milestone `v0.4` 単体 36 件）**: `D`: 26 件（製品 19 / 支援 7） / `L`: 6 件（製品 2 / 支援 4） / `A`: 3 件（製品 1 / 支援 2） / `S`: 1 件（製品 1 / 支援 0） / `B`: 0 件（計 36 件、Phase 3 からの累計 168 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **新規設定カラム・DB カラム追加時の全層伝播チェック（原因 `D` 再発防止）**: `docs/guidelines/testing.md` §2.2 および `.github/skills/c-ut-workflow/SKILL.md` §1・§2 に、DDL（`schema.ts` ＋ `ServiceProvider` 既存 DB バイナリ復元時マイグレーション）→ 型定義 → Repository → Hook / Container → Page → View → Storybook / UT / IT の全層伝播チェックを明文化。
  - **Android ネイティブプラグイン ＆ 幾何学的 UI タッチゾーン実装時の検証規律（原因 `D` / `L` 再発防止）**: `docs/guidelines/testing.md` §2.3 および `.github/skills/c-ut-workflow/SKILL.md` §2 に、`ActivityResultContracts.StartIntentSenderForResult` ＋ `saveCall`/`getSavedCall`/`freeSavedCall`、401 リトライ前の `clearToken` キャッシュ破棄、`ci.yml` の `android-compile` 検証、およびフルスクリーン UI 複数タッチゾーンの幾何学的排他配置（`left-[20%] right-[20%]`）と境界座標テストを明文化。
  - **React Hooks の非同期タスク直列化・Abort ガード・参照安定性（原因 `A` / `S` 再発防止）**: `docs/guidelines/testing.md` §2.3・§3 および `.github/skills/c-ut-workflow/SKILL.md` §2 に、先行 Promise 完了待機（`activePrefetchPromiseRef`）による直列化、`AbortSignal` の下位関数伝播と DB 保存直前 `if (signal?.aborted) return` ガード、ルーター同期時の重複初期化抑止（`lastGoToChapterIndexRef`）、および結合テストのリロード後 `isReady` 待機を明文化。

### Milestone `v0.5`: 縦書きリーダー組版・ページめくり抜本改善・カスタマイズUI・キャッシュ管理（対象 Issue: #168, #169, #170, #171、記録 No. 169〜180）

- **アーカイブ記録**: [docs/quality/archive/v0.5-reader-customization-and-cache-log.md](archive/v0.5-reader-customization-and-cache-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.5-reader-customization-and-cache.md](reports/v0.5-reader-customization-and-cache.md)
- **製品コード不備件数**: **8 件**（うち MK/PRレビュー検出: 0 件、結合テスト段階検出: 1 件［No. 172］、横断レビュー Round 1 検出: 5 件［No. 174, 175, 176, 177, 178］、実機確認検出: 2 件［No. 179: `R1-28`, No. 180: `R1-29`］、リリース後流出: 0 件 → **マイルストーン完了前 DRE: 100%（8/8）**）
- **支援成果物不備件数**: **4 件**（テスト・非同期待機 2 件［No. 169, 171］、設計同期・OKF 2 件［No. 170, 173］）
- **原因分類内訳（Milestone `v0.5` 単体 12 件）**: `D`: 6 件（製品 4 / 支援 2） / `L`: 3 件（製品 3 / 支援 0） / `S`: 1 件（製品 1 / 支援 0） / `B`: 1 件（製品 0 / 支援 1） / `A`: 1 件（製品 0 / 支援 1）（計 12 件、Phase 3 からの累計 180 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **結合テストにおける `page.reload()` 後の決定論的 `isReady` 待機順序（`R1-24` 再発防止）**: `docs/guidelines/testing.md` §3 に、DOM アサーション前の `window.__yommyServices.isReady` 確定的待機配置を明文化。
  - **ローカルキャッシュ削除時の `novels.updated_at` 不変性テスト規約（`R1-01` 再発防止）**: `docs/guidelines/testing.md` §5 に、クラウド同期 LWW 整合性保護のためローカル本文キャッシュ削除が作品更新日時を変更しない単体テスト検証を義務化。
  - **モーダルダイアログのアクセシビリティ・例外保護規律（`R1-02`, `R1-08`, `R1-21` 再発防止）**: `.github/skills/c-ut-workflow/SKILL.md` に、処理中の Escape/背景クリック抑止、`try/finally`、および `isMountedRef` による非同期アンマウント保護を明文化。
  - **モバイル WebView における Pointer / Touch 参照分離規約（`R1-27` 再発防止）**: `.github/skills/c-ut-workflow/SKILL.md` に、連続スクロールの `touch-action: auto` 下でネイティブスクロール発生時の `pointercancel` による Touch 座標誤消去を防止する ref 分離原則を明文化。
  - **右綴じ縦書きリーダーの組版・アニメーション・スワイプラック規律（`R1-28`, `R1-29` 是正）**: `ReaderView` に各スロット内マルチカラム組版（文字切れ根絶）と静的 `translateY`（縦アニメーション排除）、および水平スワイプラック（`writing-mode: horizontal-tb`、左から右スワイプで次ページ）を確立。

### Milestone `v0.6`: リーダーページ送り水平スライドアニメーション・上下連動オーバーレイ＆シークバー・ハードウェア音量キー操作（対象 Issue: #201, #202, #203, #209, #204、記録 No. 181〜201）

- **アーカイブ記録**: [docs/quality/archive/v0.6-reader-animation-overlay-and-volume-key-log.md](archive/v0.6-reader-animation-overlay-and-volume-key-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.6-reader-animation-overlay-and-volume-key.md](reports/v0.6-reader-animation-overlay-and-volume-key.md)
- **製品コード不備件数**: **6 件**（うち MK/UT カバレッジ検証段階検出: 1 件［No. 185］、横断レビュー Round 1 検出: 4 件［No. 192, 193, 194, 195］、実機確認検出: 1 件［No. 201: `R1-26`］、リリース後流出: 0 件 → **マイルストーン完了前 DRE: 100%（6/6）**）
- **支援成果物不備件数**: **15 件**（TDD/CI/IT/テスト・スクリプト整備 11 件［No. 181, 182, 183, 184, 186, 188, 190, 191, 196, 197, 198］、設計同期・OKF・台帳管理 4 件［No. 187, 189, 199, 200］）
- **原因分類内訳（Milestone `v0.6` 単体 21 件）**: `A`: 6 件（製品 2 / 支援 4） / `D`: 6 件（製品 2 / 支援 4） / `S`: 5 件（製品 2 / 支援 3） / `L`: 3 件（製品 0 / 支援 3） / `B`: 1 件（製品 0 / 支援 1）（計 21 件、Phase 3 からの累計 201 件：製品 71 件 / 支援 130 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **中間 PR の AI 自律マージ（Issue #209）の効果実証**: 全 8 本の中間 MK Sub-issue PR（`#211`, `#212`, `#219`, `#220`, `#221`, `#228`, `#229`, `#230`）を完了ゲート 1〜6 通過後にオーケストレーター AI が自律マージし、人間承認待ちタッチポイントを 14 回から 6 回（入口の設計 PR 3 本＋出口の最終 IT PR 3 本）へ **57.1% 削減** しつつ、完了前 DRE 100% を維持。
  - **テストにおける実時間依存（固定日付 Time-bomb）の排除規律（`R1-01` 再発防止）**: `docs/guidelines/testing.md` §3.4 および `.github/skills/c-ut-workflow/SKILL.md` §2 に、`Date.now()` と比較する保持期限（Tombstone GC・TTL 等）のテストでの固定過去日付ハードコード禁止と `Date.now()` 相対日時計算（または `vi.setSystemTime`）の使用を明文化。
  - **Capacitor ネイティブプラグインの `static` フラグ解放と契約テスト義務化（`R1-03`, `R1-04`, `R1-08`, `R1-12` 再発防止）**: `docs/guidelines/testing.md` §2.3 および `.github/skills/c-ut-workflow/SKILL.md` §2 に、ネイティブプラグイン `static` 状態の `load()` / `handleOnDestroy()` リセット、`scripts/android-build-config.test.ts` での契約検証、および Web 側での `add*Listener` 先行登録＋Promise `.catch()` 保護を明文化。
  - **アニメーションタイマーおよびスクロール境界 Ref の話数・モード切替時クリーンアップと操作開始時境界同期（`R1-18`, `R1-19` 再発防止）**: `.github/skills/c-ut-workflow/SKILL.md` §2 に、`chapterIndex` / `isPaged` 変化時の遅延タイマー・境界フラグ破棄および操作開始時の `syncScrollBoundaryState()`（実 DOM 座標・`maxScroll <= 0` 1画面短文判定）によるスクロール端到達判定同期を明文化。
  - **マルチパス DOM 計測時の初期ページ位置復元維持と中間ページ再遷移テスト（`R1-26` 再発防止）**: `docs/guidelines/testing.md` §3.4 および `.github/skills/c-ut-workflow/SKILL.md` §2 に、初回マウント・rAF・`document.fonts.ready` 等で複数回 `setTotalPages` が呼ばれる組版 UI で単発フラグにより初期復元を打ち切らず、ユーザー操作（`goToPage`）まで `initialScrollProgress` からのページ再復元を維持する規律および 3 ページ超の中間ページ再遷移テストを明文化。
  - **Container / Page 単体テストの親子分離（`vi.spyOn` / `vi.mock`）と `SCN-01`〜`SCN-06` 正本トレーサビリティ（`R1-05`, `R1-11`, `R1-23` 再発防止）**: `docs/guidelines/testing.md` §1・§3 および `.github/skills/c-ut-workflow/SKILL.md` §2 に、親テストでの直下の子 Props・コールバック検証徹底と新規 `SCN-xx` 追加時の `screen-transitions.md` / `features/*.md` 登録義務を明文化。

### Milestone `v0.7`: 小説家になろう対応 ＆ WebアクセスローディングUX改善（対象 Issue: #238, #239, #240, #241, #259, #261、記録 No. 202〜233）

- **アーカイブ記録**: [docs/quality/archive/v0.7-narou-site-support-and-loading-ux-log.md](archive/v0.7-narou-site-support-and-loading-ux-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.7-narou-site-support-and-loading-ux.md](reports/v0.7-narou-site-support-and-loading-ux.md)
- **製品コード不備件数**: **5 件**（うち MK/PRレビュー検出: 0 件、横断レビュー Round 1 検出: 4 件［No. 209, 212, 226, 227］、CI/是正段階検出: 1 件［No. 233］、リリース後流出: 0 件 → **マイルストーン完了前 DRE: 100%（5/5）**）
- **支援成果物不備件数**: **27 件**（設計同期・OKF 15 件、テストコード・契約是正 12 件）
- **原因分類内訳（Milestone `v0.7` 単体 32 件）**: `D`: 15 件（製品 0 / 支援 15） / `S`: 11 件（製品 0 / 支援 11） / `L`: 4 件（製品 4 / 支援 0） / `A`: 2 件（製品 1 / 支援 1） / `B`: 0 件（計 32 件、Phase 3 からの累計 233 件：製品 76 件 / 支援 157 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **`useReader` における非同期参照・同期反映規律（No. 233, `R1-18`, `R1-19` 再発防止）**: `loadInitialData` / `fetchNovelFromUrl` での `novelRef.current` インライン同期設定、`novelRef.current ?? novel` フォールバック、`isMountedRef` による画面離脱時 DB 更新遮断、および `fetchFullNovelIndex` への取得 API 統一。
  - **非同期探索・ページネーションにおけるリクエスト世代ガードと UI 相互排他（No. 209: `R1-01` 再発防止）**: 各探索 Hook への `requestIdRef`（世代カウンタ）導入による旧リクエスト結果の上書き防止、および通信中のセレクター・ピル非活性化（`isInteractingDisabled`）。
  - **結合テスト（IT）における実体アサーション徹底（No. 206, 207, 210, 216, 232 再発防止）**: 条件分岐スキップの禁止、`toHaveAttribute` / `toHaveValue` による選択状態反映検証、およびルビ・傍点・区切り線等の実体検証。
  - **正本仕様書・OKF フロントマターの 3 点双方向トレーサビリティ同期（No. 202, 204, 211, 217, 218 等再発防止）**: 要件定義・画面遷移・機能仕様書の 3 点セット同時更新規律の確立。

### Milestone `v0.8`: 探索フィルタ高度化 ＆ 本棚お気に入り管理（対象 Issue: #264, #265, #266, #267, #288, #290、記録 No. 234〜279）

- **アーカイブ記録**: [docs/quality/archive/v0.8-discovery-filter-and-bookshelf-favorite-ux-log.md](archive/v0.8-discovery-filter-and-bookshelf-favorite-ux-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.8-discovery-filter-and-bookshelf-favorite-ux.md](reports/v0.8-discovery-filter-and-bookshelf-favorite-ux.md)
- **製品コード不備件数**: **16 件**（うち MK/PRレビュー検出: 0 件、横断レビュー Round 1 検出: 7 件［No. 236, 242, 243, 244, 245, 253, 254］、横断レビュー Round 2 検出: 6 件［No. 260, 266, 267, 268, 274, 275］、Android 実機検証検出: 3 件［No. 276: `R2-18`, No. 277: `R2-19`, No. 278: `R2-20`］、リリース後流出: 0 件 → **自動テスト・横断レビュー段階 DRE: $13/16 \approx 81.25\%$、マイルストーン完了前 DRE: 100%（16/16）**）
- **支援成果物不備件数**: **30 件**（設計同期・OKF・コメント整合 14 件［No. 234, 235, 240, 247, 250, 252, 257, 258, 259, 262, 270, 272, 273, 279］、テスト・IT 10 件［No. 238, 239, 241, 249, 251, 255, 256, 263, 264, 269］、台帳・コードコメント整合 6 件［No. 237, 246, 248, 261, 265, 271］）
- **原因分類内訳（Milestone `v0.8` 単体 46 件）**: `D`: 21 件（製品 7 / 支援 14） / `L`: 17 件（製品 3 / 支援 14） / `A`: 6 件（製品 4 / 支援 2） / `S`: 2 件（製品 2 / 支援 0） / `B`: 0 件（計 46 件、Phase 3 からの累計 279 件：製品 92 件 / 支援 187 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **クラウド同期 LWW タイムスタンプ保護と Pull 初回復元・IT 時系列検証規律（No. 236, 254, 260, 263, 274 再発防止）**: `novels.updated_at` をユーザー設定変更時のみ更新して定常処理（目次更新・しおり・本文キャッシュ・再集計・`useNovelDetail.startBatchCache`）での汚染を禁止し、`mergeNewNovel` で `createdAt` / `updatedAt` をともに復元、さらに結合テストを `T1 < T2 < now` タイムラインで検証する規律を確立。
  - **外部小説サイト検索パラメータ複合条件の事前調査と確定クエリスナップショット・IT URL 検証（No. 238, 242, 268, 269, 276 再発防止）**: カクヨム短編検索での `serial_status=completed&total_character_count_range=-20000` 複合指定、`useNovelSearch` の `committedQueryRef` による次ページ条件固定、および `SCN-02` での `expect.poll` URL クエリ実体検証を確立。
  - **モバイル狭幅（375px）ヘッダーの省スペース設計とトグルボタンの寸法不変性・排他ロック・動的 `aria-controls` 規律（No. 244, 245, 266, 267, 277, 278 再発防止）**: 本棚ヘッダーお気に入りフィルタの `★`/`☆` アイコン化（`R2-20`）、作品詳細トグルの常時 1px `border` ＋固定文字数ラベル（`R2-19`）、`useId()` ＋展開時のみ `aria-controls` 出力、および作品 ID 単位/操作単位の非同期連打排他ロック（`togglingFavoriteIdsRef` 等）を確立。
  - **Markdown 表のパイプ記号（`|`）禁止と原因 `D` 厳格分類・設計同期 SHA 明記（No. 234, 246, 261, 265 再発防止）**: GFM 表セル内での `|` 使用禁止と、原因 `D` 項目への設計書同期コミット SHA 必須記載を徹底。

### Milestone `v0.9`: 永続ダウンロードキュー ＆ 内蔵WebViewインポート（対象 Issue: #268, #269, #270, #309, #311、記録 No. 280〜306）

- **アーカイブ記録**: [docs/quality/archive/v0.9-persistent-queue-and-webview-fallback-log.md](archive/v0.9-persistent-queue-and-webview-fallback-log.md)
- **詳細分析レポート**: [docs/quality/reports/v0.9-persistent-queue-and-webview-fallback.md](reports/v0.9-persistent-queue-and-webview-fallback.md)
- **製品コード不備件数**: **12 件**（うち結合テスト実装検出: 1 件［No. 283］、横断レビュー Round 1 検出: 10 件［No. 284, 285, 287, 293, 294, 295, 297, 301, 302, 303］、Android 実機検証検出: 1 件［No. 306］、リリース後流出: 0 件 → **自動テスト・コードレビュー段階 DRE: $11/12 \approx 91.7\%$、Milestone 完了前 DRE: 100%（12/12）**）
- **支援成果物不備件数**: **15 件**（設計同期・OKF 8 件［No. 280, 282, 288, 289, 298, 299, 300, 304］、テストコード・CI 7 件［No. 281, 286, 290, 291, 292, 296, 305］）
- **原因分類内訳（Milestone `v0.9` 単体 27 件）**: `L`: 16 件（製品 5 / 支援 11） / `D`: 6 件（製品 2 / 支援 4） / `S`: 5 件（製品 5 / 支援 0） / `A`: 0 件 / `B`: 0 件（計 27 件、Phase 3 からの累計 306 件：製品 104 件 / 支援 202 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **WebView DOM インポートにおける作品 URL 照合・エピソード一致検証と画面離脱保護（No. 284, 294, 295: `R1-01`, `R1-11`, `R1-12` 再発防止）**: `useWebViewImport` において、`canonicalUrl` の作品 URL 完全一致検証と話数解決の安全ガード（見つからない場合の安全エラー）、アンマウント時フラグ `isMountedRef` による画面離脱時の非同期 State 更新遮断および Bridge クリーンアップ（`close()`）呼び出し、`httpClient` 未渡下時の non-null アサーション排除と防御的フォールバックを規定。
  - **Android ネイティブプラグインのセキュリティ強化とライフサイクル連動破棄（No. 293, 303: `R1-10`, `R1-20` 再発防止）**: `WebViewDomPlugin.java` において、ローカルファイルおよび Content URI への不正アクセスを遮断する `setAllowFileAccess(false)`, `setAllowContentAccess(false)` の明示的設定、URL スキームの大文字小文字非依存判定、および Dialog 閉鎖時・破棄時の WebView インスタンス解放（`destroy()`）と JavaScript リスナー（`domCaptured`）の確実なバインド・クリーンアップを規定。
  - **一括キャッシュ進行中の失敗件数リアルタイム表示と前回の失敗状態クリア（No. 287, 306: `R1-04` 再発防止）**: 一括キャッシュ実行中に通信エラー等で各話取得失敗が発生した場合、ヘッダーの進捗表示に `[失敗 N話]` を警告色（アンバー）で即座にリアルタイム反映し、裏で失敗しているにもかかわらず正常進行しているように見える UX 誤認を防止。さらに `startBatchCache` 実行開始時に前回の失敗状態（`failedCacheCount`, `failedChapterIndexes`）を確実にリセットし、再試行時に誤った失敗数が残存しない状態管理規律を確立。
  - **結合テスト（IT）における固定待機排除と状態駆動（`expect.poll`）アサーション（No. 292: `R1-09` 再発防止）**: 非同期永続化（SQLite 一括キャッシュ、再試行、ダウンロードキュー更新）を検証する E2E 結合テストにおいて、固定ミリ秒待機（`page.waitForTimeout` 等）による flake を排除し、`expect.poll` による決定論的状態収束待ち（キュー空、ステータス変更）を義務化。
  - **UI コンポーネント単体テストにおける親子分離の徹底（No. 297: `R1-14` 再発防止）**: 複数画面共通の下部タブバー（`BottomTabBar`）等の子コンポーネントを配置する親コンポーネントのテストにおいて、不要な隠し要素（`browser-go-button` 等）による裏技的テストを排除し、親は「子コンポーネントへの Props 配線（`currentTab="browser"` 等）」のみを検証する親子分離規約を徹底。

### Milestone `v1.0`: リリース準備 ＆ システム全体横断品質監査（対象 Issue: #304, #305, #329, #338、記録 No. 307〜388）

- **アーカイブ記録**: [docs/quality/archive/v1.0-release-audit-log.md](archive/v1.0-release-audit-log.md)
- **詳細分析レポート**: [docs/quality/reports/v1.0-full-system-quality-audit.md](reports/v1.0-full-system-quality-audit.md)
- **製品コード不備件数**: **50 件**（うち MK/PRレビュー検出: 1 件［No. 331］、横断レビュー Round 1 検出: 35 件［No. 308〜328, 330, 332〜344, 347］、横断レビュー Round 2 検出: 11 件［No. 359〜366, 368, 370, 371］、横断レビュー Round 3 検出: 2 件［No. 381, 382］、実機確認・本番流出: 0 件 → **横断監査・コードレビュー段階 DRE: 100%（50/50）、Milestone 完了前 DRE: 100%（50/50）**）
- **支援成果物不備件数**: **33 件**（設計同期・OKF 16 件［No. 307, 329, 345, 346, 350, 351, 353, 357, 367, 369, 376, 377, 378, 379, 380, 384］、テストコード・CI 12 件［No. 347, 348, 349, 355, 356, 372, 374, 375, 386, 388］、台帳・フォーマット管理 5 件［No. 352, 354, 358, 373, 383, 385, 387、うち No.347 は製品と重複］）
- **原因分類内訳（Milestone `v1.0` 単体 82 件）**: `D`: 34 件（製品 18 / 支援 16） / `L`: 28 件（製品 16 / 支援 12） / `S`: 10 件（製品 7 / 支援 3） / `B`: 7 件（製品 6 / 支援 1） / `A`: 3 件（製品 3 / 支援 0）（計 82 件、Phase 3 からの累計 388 件：製品 154 件 / 支援 234 件）
- **プロセス・スキル改善アクション（Kaizen）**:
  - **Android ネイティブ REST メソッドオーバーライド規律（`R3-01` 再発防止）**: `HttpURLConnection` は `PATCH` メソッドをネイティブサポートしないため、Google Drive REST API 等で PATCH 送信を行う際は `POST` ＋ `X-HTTP-Method-Override: PATCH` ヘッダーを用いることを義務化し、`scripts/android-build-config.test.ts` で契約検証を実施。
  - **Database Adapter 並行実行排他制御・トランザクション分離の同等性保証（`R3-02` 再発防止）**: `InMemoryDatabaseAdapter` においても実機 `CapacitorSqliteAdapter` と同等の Promise チェーン排他 mutex（`opMutex`）を導入し、並行クエリ割り込みを遮断。トランザクションコールバックには分離された `txAdapter` を提供しネストトランザクションを明示的エラー遮断。
  - **親コンポーネント単体テストにおける直下の子コンポーネント分離規律（`R3-06` 再発防止）**: Container / Page レベルの単体テストにおいて、子・孫コンポーネントの内部 DOM を直接探索・クリックすることをリポジトリ全域で排除し、直下の子モジュールに対する `vi.spyOn` 経由での Props / コールバック配線検証に統一。
  - **GitHub Actions CI における外部ネットワーク・APT ミラー耐性設計（No. 388 再発防止）**: CI ランナー環境におけるパッケージ取得の不安定性を解消するため、外部ミラー置換を廃止し、Azure ネイティブミラー維持、タイムアウト緩和（60秒）、再試行回数増加（5回）、`--fix-missing` オプションを追加してビルドを安定化。
  - **正本仕様書・単体テスト双方向トレーサビリティおよび品質記録台帳の原因分類適正化（`R3-03`, `R3-04`, `R3-07` 再発防止）**: 新規テスト追加時の正本フロントマター `related_tests` への即時登録、バグ記録における原因 `D` と設計書同期コミット SHA の 1 対 1 紐付けを徹底。

### Milestone v1.1: クラウド同期しおり保護 ＆ 作品詳細ヘッダーUX改善（対象 Issue: #342, #343, #345, #358、記録 No. 389〜446）

- **アーカイブ記録**: [docs/quality/archive/v1.1-cloud-sync-bookmark-and-detail-header-ux-log.md](archive/v1.1-cloud-sync-bookmark-and-detail-header-ux-log.md)
- **詳細分析レポート**: [docs/quality/reports/v1.1-cloud-sync-bookmark-and-detail-header-ux.md](reports/v1.1-cloud-sync-bookmark-and-detail-header-ux.md)
- **製品コード不備件数**: **14 件**（うち MK / Step 2 PR 独立レビュー検出: 3 件［`No. 389`, `No. 394`, `No. 438`］、Milestone 横断レビュー Round 1 検出: 11 件［`No. 406`, `No. 407`, `No. 417`, `No. 422〜424`, `No. 426〜429`, `No. 436`］、Android 実機検証（`HO-37`, `HO-38`）・リリース後流出: 0 件 → **実機前（自動検証・AI レビュー）段階 DRE: 100%（14/14）、Milestone 完了前 DRE: 100%（14/14）**／**Phase 3〜`v1.1` 累計 DRE: $160/168 \approx 95.2%$（完了前 DRE 100%: 168/168）**）
- **支援成果物不備件数**: **44 件**（PR 独立レビュー検出: 22 件［`No. 390〜393`, `No. 396〜405`, `No. 439〜446`］、CI IT 検出: 1 件［`No. 395`］、Milestone 横断レビュー Round 1 検出: 21 件［`No. 408〜416`, `No. 418〜421`, `No. 425`, `No. 430〜435`, `No. 437`］、重複計上なし）
- **原因分類内訳（Milestone `v1.1` 単体 58 件）**: `D`: 22 件（製品 5 / 支援 17） / `L`: 23 件（製品 2 / 支援 21） / `S`: 6 件（製品 4 / 支援 2） / `A`: 5 件（製品 3 / 支援 2） / `B`: 2 件（製品 0 / 支援 2）（計 58 件、Phase 3 からの累計 446 件：製品 168 件 / 支援 278 件）
- **申し送り事項（`HO-37`〜`HO-38`）清算**: `HO-37`（`#343` 作品詳細ヘッダー 1 行アイコンバー・3 点メニュー）および `HO-38`（`#342` 5 分画面ロック復帰自動 Pull・しおり競合ダイアログ・未操作離脱保護）はいずれも `2026-11-14` Android 実機検証にて全項目 OK（不具合 0 件）で `Resolved`・アーカイブ化完了（残 `Open` 0 件）。
- **プロセス・ガイドライン・スキル改善アクション（Kaizen 5 施策、`testing.md` §3.9 / `c-ut-workflow` へ反映）**:
  - **モーダル競合解決の非同期状態維持・タイマー解除・未操作離脱保護・背面 `inert` 規律（`No. 406, 422, 423, 426`: `R1-01, R1-17, R1-18, R1-21` 再発防止）**: `resolveBookmarkConflict` の `async Promise<boolean>` 化と保存成功後クローズ徹底、競合中および取得失敗・既読再閲覧時の 300ms デバウンス／`hasPendingBookmarkRef` 誤発火抑止、確認・競合モーダルへの背面 `inert` 化・フォーカストラップ・OS バックキー/背景タップ抑止を標準化。
  - **バックグラウンド自動 Pull 購読の全画面網羅・サイレント再読込・排他処理遅延調停・差分目次補完（`No. 389, 424, 427, 428, 436`: `R1-19, R1-22, R1-23, R1-31` 再発防止）**: 設定画面等を含む全画面への `subscribePullCompleted` 接続、`{ silent: true }` 再読込時の `!silent` ガードによるエラー画面遷移防止、排他処理中通知の `pendingSilentReloadRef` 遅延実行、他端末新着話の目次自動補完と範囲外しおり保護を義務化。
  - **DI Provider 初期フォールバック参照安定化と非同期 `await` 境界アンマウント保護・派生 State 原則（`No. 407, 429, 438`: `R1-02, R1-24` 再発防止）**: `ServiceProvider` 等の非ネイティブデフォルト生成の参照安定化（再レンダーごとの再生成禁止）および `await` 境界直後での `isMountedRef.current`・Abort 再検証を必須化。
  - **VRT 全件スナップショット更新（`--update-snapshots=all`）＆ 許容閾値 `0.001`・IT 仮想時計（`window.Date` `Proxy`）統一規律（`No. 395, 408, 425, 430`: `R1-03, R1-20, R1-25` 再発防止）**: `npm run test:vrt:update`（`--update-snapshots=all`）による 1280px/375px 全件更新・`0.001` 閾値厳守、IT における固定待機（`waitForTimeout`）・固定未来日排除および `window.Date` `Proxy` 仮想時計＋`expect.poll` への統一を義務化。
  - **単体テストの `vi.spyOn` 確実復元（`afterEach` / `try-finally`）と Step 2 設計更新 PR レビュー指摘の台帳即時記録（`No. 397, 415, 416, 442`: `R1-10, R1-11` 再発防止）**: `vi.spyOn` の `afterEach` / `try-finally` 復元徹底および Step 2 設計更新 PR 指摘事項の同一 PR 内即時台帳記録を定着。

### Milestone `v1.2`: 非ブロッキング一括キャッシュ ＆ 優先度スケジューラ統合（対象 Issue: #344, #367, #368、記録 No. 447〜490）

- **アーカイブ記録**: [docs/quality/archive/v1.2-non-blocking-priority-cache-scheduler-log.md](archive/v1.2-non-blocking-priority-cache-scheduler-log.md)
- **詳細分析レポート**: [docs/quality/reports/v1.2-non-blocking-priority-cache-scheduler.md](reports/v1.2-non-blocking-priority-cache-scheduler.md)
- **製品コード不備件数**: **18 件**（うち MK PR 独立レビュー検出: 9 件［`No. 452〜458`, `No. 460`, `No. 461`］、Milestone 横断レビュー Round 1 検出: 9 件［`No. 462`, `No. 472〜477`, `No. 483`, `No. 484`］、CI 検出・Android 実機検証（`HO-39`: `2026-11-15` `DV-01〜DV-07`）・リリース後流出: 0 件 → **実機前（自動検証・AI レビュー）段階 DRE: 100%（18/18）、Milestone 完了前 DRE: 100%（18/18）**／**Phase 3〜`v1.2` 累計 DRE: $178/186 \approx 95.7\%$（完了前 DRE 100%: 186/186）**）
- **支援成果物不備件数**: **26 件**（PR 独立レビュー検出: 8 件［`No. 447〜451`, `No. 488`, `No. 489`, `No. 490`］、CI UT 検出: 1 件［`No. 459`］、Milestone 横断レビュー Round 1 検出: 17 件［`No. 463〜471`, `No. 478〜482`, `No. 485〜487`］）
- **原因分類内訳（Milestone `v1.2` 単体 44 件）**: `D`: 19 件（製品 7 / 支援 12） / `A`: 10 件（製品 8 / 支援 2） / `L`: 10 件（製品 0 / 支援 10） / `B`: 3 件（製品 2 / 支援 1） / `S`: 2 件（製品 1 / 支援 1）（計 44 件、Phase 3 からの累計 490 件：製品 186 件 / 支援 304 件）
- **申し送り事項（`HO-39`）清算**: `HO-39`（`#344` 長編一括キャッシュ実行中の即時リーダー遷移・先読み統合、手動中断・再開、作品別/全体キャッシュ整理時の安全停止整合確認）は `2026-11-15` Android 実機検証（`DV-01〜DV-07` 全 7 項目 OK・不具合 0 件）で `Resolved`・アーカイブ化完了（残 `Open` 0 件）。
- **プロセス・ガイドライン・スキル改善アクション（Kaizen 5 施策、`testing.md` §3.10 / `c-ut-workflow` へ反映）**:
  - **`CacheScheduler` 複数 `await` 初期化のエポック・直列化ガード、保存後クリーンアップ完遂、および優先度跨ぎ 1.5 秒レート制限（`No. 453, 454, 456, 458, 473, 477, 483`: `R1-12, R1-16, R1-22` 再発防止）**: `globalCancelEpoch`・`novelCancelEpochs`・`pendingEnqueues` による初期化競合遮断、`saveChapterBody` 完了後の `deleteByNovelAndChapters`／進捗確定完遂、および `lastNetworkRequestCompletedAt` による優先度跨ぎ 1.5 秒レート制限維持を規約化。
  - **失敗キュー（`'failed'`）永続保護・排他世代カウンタ・アンマウント非依存再開・高優先度 `AbortSignal` 伝播（`No. 452, 460, 461, 462, 472, 474, 475, 476, 484`: `R1-01, R1-11, R1-13, R1-14, R1-15, R1-23` 再発防止）**: `clearCompletedQueueRows` による `'failed'` 保護・手動無制限再試行と自動再開時除外、`progressSyncSeqRef`＋`isAnyExclusiveOperationActive` ガード、`resumePausedBatchCacheIfNeeded` によるアンマウント非依存再開、`useWebViewImport` の `onImportComplete` マウントガード、`useReader` `'high'` `AbortSignal` 伝播を標準化。
  - **親コンポーネント単体テストの `.mockImplementation(() => null)` 完全分離・非同期初期化待機・`afterEach(vi.restoreAllMocks)` 徹底（`No. 466, 467, 489`: `R1-05, R1-06` 再発防止）**: 直下子コンポーネントスパイへの `.mockImplementation(() => null)` 強制（子 `data-testid`・タイマー依存根絶）、Hook/Provider 非同期初期化 `waitFor` 完了待機、および `vi.spyOn` 使用全ファイルの冒頭（describe 先頭等）での `afterEach(vi.restoreAllMocks)` を徹底。
  - **`tsconfig.app.json` による `test/` 常時型検査、Playwright ワークツリー排他ポート分離・`isReady` 待機、および境界・競合モック条件一致（`No. 465, 479, 481, 482, 485, 488`: `R1-04, R1-18, R1-20, R1-21, R1-24` 再発防止）**: `"include": ["src", "test"]` による IT 型検査常時化（`ChapterSummary` と `ChapterRecord` 混同防止）、FNV-1a 固有ポート＋`reuseExistingServer: false`、`page.goto()`／`page.reload()` 直後の `waitForServicesReady(page)`、および境界・競合テストモック（`deletedNovels` マップ等）での対象エンティティ ID・現行分岐条件（`createdAt > deletedAt` 等）・`Date.now()` 相対時刻の一致確認を義務化。
  - **PR クローズ前 1 対 1 仕様・契約・双方向トレーサビリティ完全照合（`No. 463, 464, 471, 478, 480, 486, 487`: `R1-02, R1-03, R1-10, R1-17, R1-19, R1-25, R1-26` 再発防止）**: Hook Options/Result 型、`db-schema.md` 遷移、公開型名、および `SYS-REQ-xx` ⇔ `AC-xx`／OKF `related_specs` 双方向対称性の PR 前照合を定着。

### Milestone `v1.3`: リリース自動化 ＆ 最新話末尾しおり新着自動進行（対象 Issue: #371, #375, #384, #385〜#388、記録 No. 491〜545）

- **アーカイブ記録**: [docs/quality/archive/v1.3-release-automation-and-bookmark-advance-log.md](archive/v1.3-release-automation-and-bookmark-advance-log.md)
- **詳細分析レポート**: [docs/quality/reports/v1.3-release-automation-and-bookmark-advance.md](reports/v1.3-release-automation-and-bookmark-advance.md)
- **製品コード不備件数**: **8 件**（うち MK PR 独立レビュー検出: 2 件［`No. 503, 505` on PR `#382`］、Milestone 横断レビュー Round 1 検出: 5 件［`No. 511, 512, 513, 515, 516`］、Step 2 結合テスト検証中検出: 1 件［`No. 525` on PR `#391`］、CI 検出・Android 実機検証（`HO-40`, `HO-41`: `2026-11-20` `DEV-01〜DEV-08`）・リリース後流出: 0 件 → **実機前（自動検証・AI レビュー）段階 DRE: 100%（8/8）、Milestone 完了前 DRE: 100%（8/8）**／**Phase 3〜`v1.3` 累計 DRE: $186/194 \approx 95.9\%$（完了前 DRE 100%: 194/194）**）
- **支援成果物不備件数**: **47 件**（要望 PR 独立レビュー検出: 16 件［`No. 491〜495, 497〜501, 504, 506, 507〜510`］、実装時ローカルテスト / `pre-push` 検出: 2 件［`No. 496, 502`］、Milestone 横断レビュー Round 1 検出: 19 件［`No. 514, 517〜519, 520〜524, 529〜538`］、Step 2 PR 独立レビュー検出: 7 件［`No. 526〜528, 539〜542`］、Step 3 PR 独立レビュー検出: 3 件［`No. 543〜545`］）
- **原因分類内訳（Milestone `v1.3` 単体 55 件）**: `D`: 25 件（製品 4 / 支援 21） / `L`: 20 件（製品 2 / 支援 18） / `A`: 6 件（製品 1 / 支援 5） / `B`: 2 件（製品 1 / 支援 1） / `S`: 2 件（製品 0 / 支援 2）（計 55 件、Phase 3 からの累計 545 件：製品 194 件 / 支援 351 件）
- **申し送り事項（`HO-40`, `HO-41`）清算**: `HO-40`（`#371` Android 実機 APK `versionName` ＆ `SCR-05` フッター表示一致）および `HO-41`（`#375` 高 DPI 連続スクロール 5px 丸め・1 画面短文完了＆再訪保護・新着追加時しおり自動進行・Google Drive 進捗率同期・Push 末尾自動進行マージ）は `2026-11-20` Android 実機検証（`DEV-01〜DEV-08` 全 8 項目 OK・不具合 0 件）で `Resolved`・アーカイブ化完了（残 `Open` 0 件）。
- **プロセス・ガイドライン・スキル改善アクション（Kaizen 5 施策、`testing.md` §3.11 / `c-ut-workflow` へ反映）**:
  - **連続スクロール実ブラウザレイアウト計測・`chapterIndex` 再計測依存配列・`updateBookmark` DB 時刻同期（`No. 503, 505, 513, 525`: `R1-20` 再発防止）**: `ReaderView` 横書き時 `reader-content` への不要な `h-full` 排除（`w-full` のみ）と実ブラウザ 1 画面短文 `maxScroll <= 0` 計測確認、組版・初期復元 `useEffect` 依存配列への `chapterIndex` 追加、`updateBookmark` 後 `getNovelById` 実値同期＋`isMountedRef` 保護、および `Date.parse` `NaN` 境界ガードを規約化。
  - **クラウド同期 Push/Pull 対称マージ・データ型整合（`No. 504, 511`: `R1-18` 再発防止）**: `SyncEngine.buildMergedSyncNovels` Push マージと Pull マージ双方での `mergedTotalChapters > winner.totalChapters` 末尾読了自動進行（`lastReadAt` 維持）の対称実装、および後方互換オプショナルフィールドの旧形式フォールバック 1 対 1 明文化を標準化。
  - **一覧・探索フックのアンマウント後遷移遮断 ＆ `useRef` 連打排他ガード・動的サイト表示（`No. 512, 515, 516`: `R1-13, R1-14, R1-19` 再発防止）**: `useNovelRanking` / `useNovelSearch` 全非同期分岐での `isMountedRef.current` 保護（アンマウント後 State 更新・強制詳細遷移遮断）、`addingWorkIdsRef`（`Set<string>` ref）による同期連打排他、および `SEARCH_SITES` 連動の動的案内文出し分けを義務化。
  - **親テスト `.mockImplementation(() => null)` 全件分離・`act(...)` 警告ゼロ・楽観更新後の DB 永続化待機・静的配信境界防御（`No. 502, 506, 507, 517〜521, 523, 526, 527, 545`: `R1-02〜04, R1-15, R1-16, R1-21` 再発防止）**: 親 UT 直下子スパイへの `.mockImplementation(() => null)` 全数適用、UT `act(...)` 警告 0 件・実時間スリープ排除・`vi.spyOn` を使用する全テストファイル（`scripts/*.test.ts` を含む）への `afterEach(vi.restoreAllMocks)`、IT 全 `goto`/`reload` 直後 `waitForServicesReady` と楽観更新後 `isUpdating` 解除＋DB 反映待機、宣言 `AC` の E2E 実装、および `serve-storybook.mjs` 厳格境界遮断を徹底。
  - **正本・スキル・PR テンプレート・バグ台帳の双方向トレーサビリティと厳格分類（`No. 491〜495, 500, 501, 508〜510, 514, 522, 524, 528〜544`: `R1-01, R1-06〜12, R1-17, R1-22〜24` 再発防止）**: ガイドライン・PR テンプレ・スキル要約・`docs/specs/`・`docs/index.md`・アーカイブ参照の双方向一体同期、台帳の `main` 確定祖先 SHA のみ記載、および原因 `D` の `docs/specs/` 修正限定を定着。
