# Yommy ドキュメント全体マップ・OKF 知識バンドル規約

本ディレクトリ（`docs/`）は、Android 向け Web 小説リーダーアプリ **「Yommy」** における人間と AI エージェント双方の Single Source of Truth（SSOT：唯一の正本）であり、**OKF（Open Knowledge Format）** に準拠した知識バンドル（Knowledge Bundle）として管理されます。

---

## 1. ディレクトリ構成と3本柱

ドキュメントが陳腐化（腐敗）せず、常に「現在のアプリ全体の仕様」と「要望ごとの変更差分」を明確に区別できるよう、OKF 予約ファイルである本目次（`docs/index.md`）を起点に以下の3本柱（`guidelines` / `specs` / `quality`）で構成します。

```text
docs/
├── index.md                           # [OKF 予約名] ドキュメント全体目次・OKF 知識バンドル規約（本ファイル）
├── guidelines/                        # 【柱1：人間・AI共通の開発規約・基準の正本】
│   ├── workflow.md                    # 開発プロセス標準（マイクロWF、正本＋差分仕様の2層管理、Task Completion Gate 7条件、ミニMilestone運用）
│   ├── testing.md                     # テスト・実装規律の正本（TDD、3層責務境界、1対1 Story/UT、親子分離、縦書きVRT、C0/C1 100%、バグ記録・原因D設計同期）
│   └── review-comment-format.md       # レビューコメント記述基準（[P0]〜[P3] ＋ 4要素フォーマット、横断レビュー集約形式）
├── specs/                             # 【柱2：製品仕様・設計（App全体正本 ＋ 差分仕様の2層構成）】
│   ├── requirements.md                # [App全体正本] 全体要件定義・機能一覧・ミニMilestoneロードマップ
│   ├── architecture.md                # [App全体正本] 3層アーキテクチャと共通インターフェース契約
│   ├── db-schema.md                   # [App全体正本] SQLite 主要テーブル定義の正本
│   ├── screen-transitions.md          # [App全体正本] 主要画面一覧（SCR-xx）と画面遷移（TR-xx）の全体マップ
│   ├── features/                      # [App全体正本] 画面・機能別の現在仕様書（AC一覧・コンポーネント構成・テスト責務）
│   │   ├── bookshelf.md               # 本棚画面仕様書（SCR-01: BookshelfPage / NovelCard / useBookshelf）
│   │   ├── search.md                  # 検索画面仕様書（SCR-06: SearchPage / SearchNovelCard / useNovelSearch）
│   │   ├── ranking.md                 # ランキング画面仕様書（SCR-07: RankingPage / RankingNovelCard / useNovelRanking）
│   │   ├── novel-detail.md            # 作品詳細・目次画面仕様書（SCR-02: NovelDetailPage / EpisodeList / useNovelDetail）
│   │   ├── reader-view.md             # 小説リーダー画面仕様書（SCR-03: ReaderPage / ReaderView / ReaderTopOverlay / ReaderBottomOverlay / ReaderChapterNav / BookmarkConflictDialog / useReader / useReaderGestures）
│   │   ├── webview-import.md          # 内蔵ブラウザ・DOMインポート画面仕様書（SCR-04: WebViewImportPage / WebViewImportContainer / useWebViewImport）
│   │   └── settings.md                # 設定画面仕様書（SCR-05: SettingsPage / SettingsContainer / SampleTextPreview / useSettings）
│   ├── parsers/                       # [App全体正本] 小説サイト別の現在スクレイピング・DOM解析仕様書
│   │   ├── kakuyomu.md                # カクヨム パーサー・スクレイピング仕様書（kakuyomu.jp）
│   │   └── narou.md                   # 小説家になろう パーサー・スクレイピング仕様書（ncode.syosetu.com）
│   └── changes/                       # [差分仕様 (Delta Specs)] 要望（親Issue）ごとの設計差分・テスト計画・Sub-issue分割
│       └── archive/                   # 完了済みの差分仕様アーカイブ（親Issueクローズ時に git mv で移動）
│           ├── issue-418-cloud-sync-conflict-and-timing.md # [Archived] Google Drive同期前の読書開始時におけるしおり上書き防止（進捗競合ダイアログ選択）と同期タイミング・順序の改善の差分仕様 (#418)
│           ├── issue-394-reader-seekbar-ux.md # [Archived] リーダーのページシークバー（RTL）の既読領域塗りつぶしと視認性・操作性改善の差分仕様 (#394)
│           ├── issue-395-background-update-check-queue.md # [Archived] 作品更新確認の CacheScheduler バックグラウンドキュー統合設計 (#395)
│           ├── issue-375-bookmark-advance-on-update.md # [Archived] 最新話末尾しおり時の新着話追加に伴うしおり自動進行およびクラウド同期進捗連携の差分仕様 (#375)
│           ├── issue-371-version-release-automation.md # [Archived] バージョン管理の package.json SSOT 化と Milestone 連動 Release 自動化ルールの整備の差分仕様 (#371)
│           ├── issue-344-priority-cache-scheduler.md # [Archived] バックグラウンド一括キャッシュの非ブロッキング化とリーダー5話先読み優先度キュー統合の差分仕様 (#344)
│           ├── issue-343-novel-detail-header-menu.md # [Archived] 作品詳細ヘッダー（SCR-02）の管理アクションバー整理（お気に入り・更新のアイコン化と3点メニュー集約）の差分仕様 (#343)
│           ├── issue-342-cloud-sync-bookmark-protection.md # [Archived] 複数端末利用時（リーダー表示のまま画面ロック・復帰時）のクラウド同期しおり上書き防止と競合確認ダイアログの設計 (#342)
│           ├── issue-304-v1-release-readiness.md # [Archived] v1.0 リリース整備（バージョン1.0.0統一・設定画面バージョン表示・reference/撤去・README.md整備）の差分仕様 (#304)
│           ├── issue-269-webview-fallback-and-dom-import.md # [Archived] 内蔵ブラウザ画面（SCR-04）とWebView表示中DOM手動インポート・フォールバック遷移（TR-09〜11）の実装差分仕様 (#269)
│           ├── issue-268-persistent-download-queue.md # [Archived] 永続ダウンロードキュー（QueueRepository / download_queue）の実装と一括キャッシュ中断再開・再試行統合の差分仕様 (#268)
│           ├── issue-266-bookshelf-favorite-and-sync.md # [Archived] 作品のお気に入り（★）登録・クラウド同期連携と本棚お気に入りフィルタ機能の差分仕様 (#266)
│           ├── issue-265-work-variation-filter.md # [Archived] ランキング・検索画面（SCR-07 / SCR-06）における作品種別（長編/連載・短編）フィルタ切替対応の差分仕様 (#265)
│           ├── issue-264-advanced-search-filter.md # [Archived] 検索画面（SCR-06）の高度検索フィルタ機能（除外キーワード・複数ジャンル）の差分仕様 (#264)
│           ├── issue-240-narou-search-ranking-and-site-selector.md # [Archived] 小説家になろう検索・ランキング対応と探索画面サイト切替仕様 (#240)
│           ├── issue-239-narou-parser-and-multi-page-toc.md # [Archived] 小説家になろうパーサーおよび複数ページ目次取得・クラウド同期対応の差分仕様 (#239)
│           ├── issue-238-loading-ux-clarification.md # [Archived] Webアクセス発生時ローディング状態明示UX改善の差分仕様 (#238)
│           ├── issue-203-volume-key-paging.md # [Archived] ハードウェア音量キーによるページ送り・スクロール送り対応と設定画面ON/OFFトグルの実装設計 (#203)
│           ├── issue-202-reader-top-overlay-and-seekbar.md # [Archived] リーダー上下連動オーバーレイ＆ページシークバー（RTL）実装の差分仕様 (#202)
│           ├── issue-201-reader-page-slide-animation.md # [Archived] リーダーのページ送り水平スライドアニメーション実装の差分仕様 (#201)
│           ├── issue-169-font-and-margin-customization.md # [Archived] フォント種別と画面余白のカスタマイズUIおよびリーダー組版反映の差分仕様 (#169)
│           ├── issue-170-cache-management-and-capacity-visualization.md # [Archived] キャッシュデータ容量可視化と既読/本文キャッシュ削除機能の差分仕様 (#170)
│           ├── issue-168-reader-pagination-and-touch-refinement.md # [Archived] リーダーページめくり・スクロール実機不具合修正と横書きスクロール限定化 (#168)
│           ├── issue-12-bookshelf-and-routing.md # [Archived] 本棚画面・共通ルーティング基盤の差分仕様 (#12)
│           ├── issue-13-novel-detail-and-toc.md # [Archived] 作品詳細・目次画面・オンデマンド取得の差分仕様 (#13)
│           ├── issue-14-reader-navigation-bookmark-settings.md # [Archived] 小説リーダー・前後話ナビ・しおり・組版設定の差分仕様 (#14)
│           ├── issue-15-app-icon-setup.md     # [Archived] アプリアイコン・ブランディング設定の差分仕様 (#15)
│           ├── issue-50-fullscreen-shell-and-settings.md # [Archived] 100dvh全画面シェル・下部タブ・設定画面・論理階層遷移の差分仕様（#50）
│           ├── issue-51-novel-detail-layout-and-scroll.md # [Archived] 作品詳細・目次画面（SCR-02）レイアウト固定・あらすじトグル・内部スクロール差分仕様 (#51)
│           ├── issue-52-reader-fullscreen-and-bottom-overlay.md # [Archived] 小説リーダー画面全画面テキスト表示化・下部オーバーレイ差分仕様 (#52)
│           ├── issue-78-apk-signing-and-back-button.md # [Archived] Android APK上書きインストール修正・実機戻るボタン論理階層遷移の差分仕様 (#78)
│           ├── issue-79-four-tabs-search-ranking.md # [Archived] 下部4タブ化・カクヨム検索・ランキング画面新設の差分仕様 (#79)
│           ├── issue-80-bookshelf-update-check-and-sort.md # [Archived] 自動更新チェック（NEWバッジ表示・解除）と本棚5種ソート機能の差分仕様 (#80)
│           ├── issue-81-prefetch-and-cache-rules.md # [Archived] 読書中5話先読み・一括キャッシュ・鮮度管理ルールの差分仕様 (#81)
│           ├── issue-120-cloud-sync-google-drive.md # [Archived] Google Drive連携による本棚・しおり・既読同期の差分仕様 (#120)
│           ├── issue-122-reader-page-turning.md # [Archived] リーダーページめくり表示（タップ/スワイプ送り）とスクロール切替の差分仕様 (#122)
│           ├── issue-123-reader-bottom-overlay-ui-improvement.md # [Archived] リーダー下部オーバーレイUI改善の差分仕様 (#123)
│           ├── issue-124-settings-back-button-navigation.md # [Archived] 設定画面からのOSバックキー直前画面復帰改善の差分仕様 (#124)
│           └── .gitkeep
└── quality/                           # 【柱3：品質分析・バグ記録・申し送り管理】
    ├── bug-and-handover-log.md        # バグ記録票（製品/支援分離、原因5分類 L/S/D/B/A）＆ 申し送り事項（HO-xx）追跡シート（作業中Milestone＋未解決HO）
    ├── archive/                       # 完了した各マイルストーンのバグ記録・解決済み申し送りアーカイブ（Step 3 で移動）
    │   ├── phase3-poc-log.md          # Phase 3 PoC バグ記録（No. 1〜31）＆ 申し送りアーカイブ
    │   ├── v0.1-mvp-log.md            # Milestone v0.1 MVP バグ記録（No. 32〜70）＆ 申し送りアーカイブ
    │   ├── v0.2-ui-ux-log.md          # Milestone v0.2 UI/UX バグ記録（No. 71〜99）＆ 申し送りアーカイブ
    │   ├── v0.3-search-prefetch-log.md # Milestone v0.3 検索/先読み バグ記録（No. 100〜132）＆ 申し送りアーカイブ
    │   ├── v0.4-cloud-sync-reader-ux-log.md # Milestone v0.4 クラウド同期/リーダーUX バグ記録（No. 133〜168）＆ 申し送りアーカイブ
    │   ├── v0.5-reader-customization-and-cache-log.md # Milestone v0.5 縦書きリーダー組版/設定/キャッシュ バグ記録（No. 169〜180）＆ 申し送りアーカイブ
    │   ├── v0.6-reader-animation-overlay-and-volume-key-log.md # Milestone v0.6 リーダー水平スライド/上下オーバーレイ＆シークバー/音量キー バグ記録（No. 181〜201）＆ 申し送りアーカイブ
    │   ├── v0.7-narou-site-support-and-loading-ux-log.md # Milestone v0.7 なろう対応/WebアクセスローディングUX バグ記録（No. 202〜233）＆ 申し送りアーカイブ
    │   ├── v0.8-discovery-filter-and-bookshelf-favorite-ux-log.md # Milestone v0.8 探索フィルタ高度化/本棚お気に入り管理 バグ記録（No. 234〜279）＆ 申し送りアーカイブ
    │   ├── v0.9-persistent-queue-and-webview-fallback-log.md # Milestone v0.9 永続DLキュー/内蔵WebView バグ記録（No. 280〜306）＆ 申し送りアーカイブ
    │   ├── v1.0-release-audit-log.md          # Milestone v1.0 リリース準備/システム全体横断品質監査 バグ記録（No. 307〜388）＆ 申し送りアーカイブ
    │   ├── v1.1-cloud-sync-bookmark-and-detail-header-ux-log.md # Milestone v1.1 クラウド同期しおり保護/作品詳細ヘッダーUX バグ記録（No. 389〜446）＆ 申し送りアーカイブ
    │   ├── v1.2-non-blocking-priority-cache-scheduler-log.md # Milestone v1.2 非ブロッキング一括キャッシュ/優先度スケジューラ バグ記録（No. 447〜490）＆ 申し送りアーカイブ
    │   ├── v1.3-release-automation-and-bookmark-advance-log.md # Milestone v1.3 リリース自動化/最新話末尾しおり新着自動進行 バグ記録（No. 491〜545）＆ 申し送りアーカイブ
    │   ├── v1.4-reader-seekbar-and-background-update-queue-log.md # Milestone v1.4 リーダーシークバーUX/バックグラウンド更新キュー統合 バグ記録（No. 546〜586）＆ 申し送りアーカイブ
    │   └── v1.5-cloud-sync-conflict-and-lifecycle-timing-log.md # Milestone v1.5 クラウド同期進捗競合選択/ライフサイクル同期タイミング改善 バグ記録（No. 587〜656）＆ 申し送りアーカイブ
    └── reports/                       # ミニリリース Milestone ごとの品質分析・改善（Kaizen）レポート格納先
        ├── phase3-poc.md              # Phase 3 PoC 品質分析・改善レポート
        ├── v0.1-mvp.md                # Milestone v0.1（カクヨム MVP）品質分析・改善レポート
        ├── v0.2-ui-ux.md              # Milestone v0.2（UI/UX 刷新 ＆ 開発基盤整備）品質分析・改善レポート
        ├── v0.3-search-prefetch.md    # Milestone v0.3（検索/ランキング・先読みキャッシュ・更新チェック ＆ 実機基盤改善）品質分析・改善レポート
        ├── v0.4-cloud-sync-reader-ux.md # Milestone v0.4（クラウド同期・ページめくり・リーダーUI改善）品質分析・改善レポート
        ├── v0.5-reader-customization-and-cache.md # Milestone v0.5（縦書きリーダー組版・設定・キャッシュ管理）品質分析・改善レポート
        ├── v0.6-reader-animation-overlay-and-volume-key.md # Milestone v0.6（リーダーページ送りアニメーション・上下連動オーバーレイ＆シークバー・音量キー送り）品質分析・改善レポート
        ├── v0.7-narou-site-support-and-loading-ux.md # Milestone v0.7（小説家になろう対応 ＆ WebアクセスローディングUX改善）品質分析・改善レポート
        ├── v0.8-discovery-filter-and-bookshelf-favorite-ux.md # Milestone v0.8（探索フィルタ高度化 ＆ 本棚お気に入り管理）品質分析・改善レポート
        ├── v0.9-persistent-queue-and-webview-fallback.md # Milestone v0.9（永続ダウンロードキュー ＆ 内蔵WebViewインポート）品質分析・改善レポート
        ├── v1.0-full-system-quality-audit.md # Milestone v1.0（リリース準備 ＆ システム全体横断品質監査）品質分析・改善レポート
        ├── v1.1-cloud-sync-bookmark-and-detail-header-ux.md # Milestone v1.1（クラウド同期しおり保護 ＆ 作品詳細ヘッダーUX改善）品質分析・改善レポート
        ├── v1.2-non-blocking-priority-cache-scheduler.md # Milestone v1.2（非ブロッキング一括キャッシュ ＆ 優先度スケジューラ統合）品質分析・改善レポート
        ├── v1.3-release-automation-and-bookmark-advance.md # Milestone v1.3（リリース自動化 ＆ 最新話末尾しおり新着自動進行）品質分析・改善レポート
        ├── v1.4-reader-seekbar-and-background-update-queue.md # Milestone v1.4（リーダーシークバーUX ＆ バックグラウンド更新キュー統合）品質分析・改善レポート
        └── v1.5-cloud-sync-conflict-and-lifecycle-timing.md # Milestone v1.5（クラウド同期進捗競合選択 ＆ ライフサイクル同期タイミング改善）品質分析・改善レポート
```

---

## 2. 人間・AI共通ルール（`docs/guidelines/`）とAIスキル（`.github/skills/`）の責務分離

- **共通ルールの正本化**:
  開発フロー、テスト規律、カバレッジ基準、レビューフォーマットなど **「人間も意識・合意すべきルール」は AI スキル内に閉じ込めず、`docs/guidelines/` 配下に正本として明記** します。
- **二重管理の防止**:
  `.github/skills/` 配下の各スキル（`SKILL.md`）は `docs/guidelines/` を参照し、AI 固有の実行手順やサブエージェント委託（オーケストレーション）手順のみを記述します。

---

## 3. `docs/specs/` の 2 層管理ルール（App 全体正本 ＋ 差分仕様）

Phase 4 以降のイテレーティブ開発では、**「① App 全体の現在仕様（正本：Canonical Specs）」** と **「② 今回の要望 Issue で何を変えるか（差分仕様：Delta Specs）」** の 2 つの観点を明確に分けて管理します。

```mermaid
flowchart LR
    subgraph Step2 ["1. 設計 PR（要望着手時）"]
        Delta["<b>差分仕様を作成</b><br><code>docs/specs/changes/issue-XX-slug.md</code><br>・変更背景と差分要件<br>・テスト計画とSub-issue分割"]
        Canon["<b>App全体正本を同時更新</b><br><code>docs/specs/*.md</code>, <code>features/*.md</code> 等<br>・常に最新の全体仕様へ反映"]
        Delta <-->|"同一設計PR内でセット更新"| Canon
    end

    subgraph Step3 ["2. MK / IT 実装期間中"]
        Impl["TDD実装・単体テスト・VRT・IT<br>※原因D発覚時は差分仕様と全体正本の両方を同期修正"]
    end

    subgraph Step4 ["3. 親 Issue 完了時（最終 PR）"]
        Archive["<b>完了済みアーカイブへ移動</b><br><code>docs/specs/changes/archive/issue-XX-slug.md</code><br>（<code>changes/</code> 直下は進行中のみに保つ）"]
    end

    Step2 --> Step3 --> Step4
```

| 区分                                     | 配置先                                                                       | 役割・記載内容                                                                                                                                                                                                                                                                                                                          | ライフサイクル                                                                                                     |
| :--------------------------------------- | :--------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| **App 全体正本**<br>（Canonical Specs）  | `docs/specs/*.md`<br>`docs/specs/features/*.md`<br>`docs/specs/parsers/*.md` | **「今この瞬間のアプリ全体の仕様」** を表す唯一の正本。<br>タスク分割や一時的な移行手順は書かず、恒久的な仕様（要件、3層契約、DB定義、画面遷移、各機能の `AC-xx` と構成）のみを記載する。                                                                                                                                               | Phase 2 で初期骨格を作成し、Phase 4 以降の各設計 PR で常に最新状態へ更新し続ける。                                 |
| **差分仕様**<br>（Delta / Change Specs） | `docs/specs/changes/issue-XX-<slug>.md`<br>（完了後: `changes/archive/`）    | **「特定の要望 Issue（`#XX`）で何をどう追加・変更するか」** を定義する設計計画書。<br>変更背景、リリース種別（Track A: Milestone `vX.Y` / Track B: Hotfix `vX.Y.(Z+1)`）、影響する全体正本ファイル一覧、追加・変更・廃止する仕様の差分、UT/VRT/IT テスト観点、Sub-issue 分割計画、申し送り（`HO-xx`）・Android 実機検証計画を記載する。 | 要望 Issue の設計 PR で `changes/` 直下に作成し、親 Issue 完了時（最終 PR）に **`changes/archive/` へ移動** する。 |

---

## 4. OKF（Open Knowledge Format）YAML フロントマター規約

`docs/` 配下のすべてのコンセプトファイル（`index.md` を除く `.md` ファイル）は、本文冒頭に Markdown のメタデータ表を置かず、**ファイル先頭の YAML フロントマターにメタデータを一本化** します。

### 4.1 必須・標準フィールド定義

> [!IMPORTANT]
> **YAML 特殊文字のエスケープ規約**:
> フロントマター内のスカラー値（`title`, `status`, `description` など）にコロン＋空白（`: `）、ハッシュ（`#`）、または記号が含まれる場合、クォートなしでは YAML 仕様上マッピングやコメントと誤解釈され構文エラーとなります。**必ずダブルクォート（`"..."`）で囲んでください**（機械検証スクリプト `validate-okf.mjs` で自動チェックされます）。

| フィールド名        |   必須   | 型         | 説明・記載ルール                                                                                                                                                                                                                                  |
| :------------------ | :------: | :--------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`type`**          | **必須** | `string`   | OKF 必須の概念種別。下表「4.2 `type` タクソノミー一覧」のいずれかを指定する。                                                                                                                                                                     |
| **`title`**         | **必須** | `string`   | ドキュメントの人間向け表示タイトル。**コロン（`: `）や記号を含む場合は YAML 構文エラー防止のため必ずダブルクォートで囲む（例: `"本棚画面仕様書（SCR-01: Bookshelf）"`）**。                                                                       |
| **`description`**   | **必須** | `string`   | AI エージェントや検索がコンテキストを即座に把握するための 1 行要約。**コロン（`: `）を含む場合は必ずダブルクォートで囲む**。                                                                                                                      |
| **`status`**        | **必須** | `string`   | 成果物の状態（`Draft` / `Review (#N)` / `Approved (Phase N)` / `Approved (#N)` / `Completed (Archived)` / 恒久運用文書は `Approved`。完了差分仕様および完了品質記録アーカイブは `Completed (Archived)`）。記号 `#` を含むためダブルクォート推奨。 |
| **`updated`**       | **必須** | `string`   | 最終更新日（`"YYYY-MM-DD"` 形式）。                                                                                                                                                                                                               |
| **`tags`**          |   推奨   | `string[]` | 関連領域を表すタグ配列（例: `[parser, kakuyomu, tdd]`）。                                                                                                                                                                                         |
| **`related_specs`** |   推奨   | `string[]` | 関連する仕様書・ガイドラインのリポジトリルートからのパス配列（該当なしは `[]`）。                                                                                                                                                                 |
| **`related_tests`** |   推奨   | `string[]` | 関連する単体テストや Playwright IT シナリオのパス配列（該当なしは `[]`）。                                                                                                                                                                        |
| **`issue`**         |   任意   | `string`   | 差分仕様（`spec-delta`）における対象親 Issue 番号（例: `"#10"`）。                                                                                                                                                                                |

### 4.2 `type` タクソノミー（全10種）

> [!TIP]
> **機械的バリデーションの実行**:
> `docs/` 配下のファイルを追加・編集した際は、必ず以下のコマンド（実体: `node .github/skills/sdd/scripts/validate-okf.mjs`、`package.json` スクリプト定義済み）を実行して OKF フロントマターとリンク切れの機械検証を行ってください（CI / `.githooks/pre-commit` にも組み込み済み）：
>
> ```sh
> npm run lint:okf
> ```

| `type` 値                | 対象ディレクトリ / ファイル                                           | 用途                                                                                         |
| :----------------------- | :-------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- |
| `guideline`              | `docs/guidelines/*.md`                                                | 人間・AI 共通の開発プロセス・テスト・レビュー規約の正本                                      |
| `spec-requirements`      | `docs/specs/requirements.md`                                          | App 全体の要件定義・機能一覧・ロードマップの正本                                             |
| `spec-architecture`      | `docs/specs/architecture.md`                                          | 3層アーキテクチャと共通インターフェース契約の正本                                            |
| `spec-db-schema`         | `docs/specs/db-schema.md`                                             | SQLite ローカル DB スキーマ定義の正本                                                        |
| `spec-screen-transition` | `docs/specs/screen-transitions.md`                                    | 主要画面一覧（`SCR-xx`）と画面遷移（`TR-xx`）の正本                                          |
| `spec-feature`           | `docs/specs/features/*.md`                                            | 各画面・機能の現在仕様（外部設計 `AC-xx` ＋ 詳細設計）の正本                                 |
| `spec-parser`            | `docs/specs/parsers/*.md`                                             | 各小説サイトのスクレイピング・DOM 解析仕様の正本                                             |
| `spec-delta`             | `docs/specs/changes/**/*.md`                                          | 要望 Issue ごとの差分仕様・テスト計画・Sub-issue 分割計画                                    |
| `quality-log`            | `docs/quality/bug-and-handover-log.md`<br>`docs/quality/archive/*.md` | バグ記録票および申し送り事項（`HO-xx`）追跡シート（正本台帳および Milestone 完了アーカイブ） |
| `quality-report`         | `docs/quality/reports/*.md`                                           | ミニリリース Milestone ごとの品質分析・Kaizen レポート                                       |

### 4.3 記述テンプレート例

#### A. App 全体正本（`docs/specs/features/*.md` 等）の例

```markdown
---
type: spec-feature
title: 本棚画面仕様（SCR-01）
description: 登録済み小説の一覧表示、URLからの新規作品登録、しおり位置からの読書再開を提供する本棚画面の正本仕様。
status: Review (#10)
updated: "2026-10-25"
tags: [bookshelf, scr-01, ui]
related_specs:
  - docs/specs/requirements.md
  - docs/specs/screen-transitions.md
  - docs/specs/db-schema.md
related_tests:
  - src/features/bookshelf/BookshelfPage.test.tsx
  - test/it/scenarios/scn01-bookshelf.spec.ts
---

# 本棚画面仕様（SCR-01）

...
```

#### B. 差分仕様（`docs/specs/changes/issue-XX-<slug>.md`）の例

```markdown
---
type: spec-delta
title: カクヨム作品登録と本棚一覧表示の実装
description: Issue #10 に対する差分仕様、影響する全体正本、テスト計画、および実装Sub-issue分割計画。
issue: "#10"
status: Review (#10)
updated: "2026-10-25"
tags: [delta, kakuyomu, bookshelf]
related_specs:
  - docs/specs/features/bookshelf.md
  - docs/specs/parsers/kakuyomu.md
related_tests: []
---

# 差分仕様書：カクヨム作品登録と本棚一覧表示（Issue #10）

## 1. 変更の背景・目的（Why）

## 2. 仕様・設計の差分（What Changes）

## 3. テスト計画（UT / VRT / IT の検証観点）

## 4. 実装 Sub-issue 分割計画

## 5. 申し送り事項（Handover Items: `HO-xx`）・実機検証計画
```
