---
type: guideline
title: テスト・実装規律の正本（SSOT）
description: Yommyの3層テスト体系（Parser/Storage/Viewer）、TDDコミット規約、1対1 Story/UT、親子分離、C0/C1 100%、縦書きVRT、および原因D設計同期ルールの正本。
status: "Approved"
updated: "2026-12-13"
tags: [testing, tdd, vrt, storybook, vitest, playwright, coverage]
related_specs:
  - docs/index.md
  - docs/guidelines/workflow.md
  - docs/specs/architecture.md
  - docs/quality/bug-and-handover-log.md
related_tests: []
---

# テスト・実装規律の正本（SSOT）

本ドキュメントは、Yommy（React + TypeScript + Vite + Capacitor）における TDD（テスト駆動開発）、3層アーキテクチャのテスト責務境界、Storybook / Portable Stories / VRT 規約、カバレッジ基準、およびバグ記録・設計書同期ルールの正本（Single Source of Truth）です。

---

## 1. 基本原則（9つの鉄則）

1. **仕様・設計正本（SSOT）準拠**:
   `docs/specs/` 配下の設計書（`architecture.md`, `db-schema.md`, `features/*.md`, `parsers/*.md`）に定義された契約・受け入れ条件（`AC-xx`）を忠実に実装する。未定義の仕様を推測で実装してはならない。
2. **テストファースト（TDD）の徹底**:
   すべての機能実装・バグ修正は、単体テストを先に書く **Red（失敗確認） → Green（最小実装） → Refactor（構造改善）** のサイクルで進め、各ステップで個別にコミットを刻む。
3. **3層アーキテクチャと Capacitor Bridge の抽象化分離**:
   `Parser Layer`、`Storage Layer`、`Viewer & Bridge Layer` の責務を明確に分離し、Capacitor ネイティブ機能（`CapacitorHttp`, SQLite プラグイン, WebView インジェクション等）は薄いアダプター／インターフェース層で抽象化して、Node.js（Vitest）やブラウザ（Storybook / Playwright）上で決定論的にテスト可能にする。
4. **テスト配置の統一（Co-location）**:
   単体テスト（`*.test.ts`, `*.test.tsx`）および Storybook ファイル（`*.stories.tsx`）は、対象ソースファイルと同一ディレクトリに配置する。
5. **例外なしの 1 対 1 対応原則**:
   - 全 `*.tsx` ファイル（ただし §5.2 項4 に定めるブラウザ初期マウントエントリーポイント `src/main.tsx` を除く）に対して、同階層に **`*.stories.tsx`（必須）** と **`*.test.tsx`（Portable Stories `composeStories` 全件実行 ＋ ロジック補完）** を 1 対 1 で作成する。
   - 全 `*.ts` ファイル（型定義専用ファイルを除く）に対して、同階層に **`*.test.ts`（または `.test.tsx`）** を 1 対 1 で作成する。なお、実行時定数定義ファイル（`src/**/constants/*.ts` 等）およびバレルエクスポート（`src/**/index.ts` 等）も型専用ファイルに該当しないため、1 対 1 単体テスト（`*.test.ts`）を必須とする。ただし、テストや Storybook で使用する静的モックデータ定義専用の fixture ファイル（`src/**/__fixtures__/*.ts` 等）については、単体テスト・Storybook から呼び出されて検証される pure static fixtures であるため、個別の 1 対 1 単体テスト（`*.test.ts`）の作成は不要（除外対象）とする（R2-09）。
6. **親子コンポーネント分離原則（相乗りテスト禁止・`vi.spyOn` / `vi.mock` による直下の子 Props・コールバック検証徹底）**:
   親（Page / Container）のテストでは「状態管理・Loading/Error/Ready の切り替え・子への Props 渡し」のみを検証し、子コンポーネントの表示バリエーション・境界値・イベント発火は必ず子自身の `.stories.tsx` / `.test.tsx` で独立して検証する。特に非同期フックや DOM 計測（`ResizeObserver` 等）を持つ子・孫コンポーネント内部の DOM 要素を親の単体テストで重複検証すると保守性の低下や CI 高負荷下での非同期競合（Flakiness）の原因となるため、Container / Page の単体テストでは直下の子コンポーネントに対する `vi.spyOn`（または `vi.mock`）を用いて、渡された Props・コールバック配線のみを決定論的に検証すること（`R1-11`, `R1-23` 再発防止）。
7. **C0 / C1 / Functions 100% カバレッジ原則**:
   `src/` 配下の全対象ファイルにおいて、ステートメント（C0）・分岐（C1）・関数（Functions）カバレッジ **100%** を必須基準とする。
8. **日本語組版・縦書き/ルビを含む VRT の UT（Storybook）一本化**:
   視覚的回帰テスト（VRT）は Storybook の全 Story を対象として **1280px（デスクトップ/タブレット幅）および 375px（モバイル幅）** の2系統で実施する。結合テスト（Playwright IT）では VRT を行わず、画面遷移とエンドツーエンドの振る舞い検証に専念する。なお、非表示状態（`isOpen: false`）で空描画（null）となるモーダルダイアログ等のストーリーに限り、例外的に `tags: ["skip-vrt"]` の付与による VRT 除外を許可する（空要素キャプチャによる無意味なスナップショット防止、R1-33）。
9. **不備記録と原因分類 `D`（設計不備）の即時設計同期義務**:
   実装・テスト・AIレビュー中に検出された不備は製品コードと支援成果物を分離して記録する。原因が `D`（設計・仕様の誤認や不備）である場合、**コードのみを修正して設計書を放置することは厳禁**とし、必ず同一 PR 内で `docs/specs/` の設計書（App 全体正本および進行中の差分仕様）も同時修正する。

---

## 2. Yommy 3層アーキテクチャ別の SSOT とテスト規律

前プロジェクトにおける「OpenAPI ＋ MSW」の規律を、Web小説リーダー（React + Vite + Capacitor）の特性に合わせて以下の3層テスト規律として適用します。

```mermaid
flowchart TB
    subgraph L1 ["1. Parser Layer (スクレイピング・DOM解析層)"]
        P_SSOT["<b>SSOT</b>: <code>NovelParser</code> 型契約<br>＋ <code>__fixtures__/*.html</code><br>＋ <code>docs/specs/parsers/*.md</code>"]
        P_TEST["<b>UT (Vitest)</b>: 実通信なし。ローカルHTMLフィクスチャを入力し<br>タイトル・目次・ルビ/傍点付き本文HTML抽出を 100% 検証"]
    end

    subgraph L2 ["2. Storage Layer (ローカルDB・キャッシュ管理層)"]
        S_SSOT["<b>SSOT</b>: <code>docs/specs/db-schema.md</code><br>＋ Storage Repository インターフェース"]
        S_TEST["<b>UT / IT</b>: SQLiteプラグインをアダプター抽象化。<br>テスト用インメモリDB (<code>resetTestDb()</code>) で CRUD・容量計算を決定論的検証"]
    end

    subgraph L3 ["3. Viewer & Bridge Layer (表示・ブラウザ連携・UI層)"]
        V_SSOT["<b>SSOT</b>: <code>docs/specs/features/*.md</code><br>＋ Http/WebView Bridge インターフェース"]
        V_TEST["<b>UT & VRT (Storybook + Vitest)</b>: 1対1 Story/UT、親子分離、<br>縦書き (<code>vertical-rl</code>)・ルビ・テーマ表示の 1280px/375px VRT"]
    end

    L1 --> L2 --> L3
```

### 2.1 Parser Layer（スクレイピング・DOM解析層）

- **SSOT（正本）**:
  - `NovelParser` 共通インターフェース契約（`docs/specs/architecture.md`）
  - サイト別スクレイピング仕様書（`docs/specs/parsers/*.md`）
  - 各小説サイトのサンプル HTML フィクスチャ（`__fixtures__/*.html`）
- **TDD・テスト規律**:
  - 単体テストでは外部ネットワーク通信を一切行わない。
  - ローカルのサンプル HTML フィクスチャ（正常ページ、ルビ `<ruby><rb><rt><rp>` や傍点を含む本文、複数ページ目次、短編、構造変更時の異常 HTML 等）を入力として、小説タイトル・著者・目次リスト・サニタイズ＆整形済み本文 HTML が正確に抽出されることを Vitest で C0/C1 100% 網羅する。
  - **実サイト HTML 構造・動的展開制限の事前調査鉄則**: 外部小説サイトのパーサー策定・実装時は、現行サイトの初期表示 DOM 件数制限（例: カクヨム作品トップの直近7話のみ DOM 表示）やトグル非表示章、`<script id="__NEXT_DATA__">` 等の埋め込み JSON データ構造を実サイト HTML で必ず事前調査し、7話超・複数章構成を含むフィクスチャで全件取得を検証すること。
  - 小説サイト側の DOM 仕様変更が発生した際は、まず新しい HTML フィクスチャをテストに追加して Red を確認してからパーサーのセレクタ・抽出ロジックを修正する。

### 2.2 Storage Layer（ローカルDB・キャッシュ管理層）

- **SSOT（正本）**:
  - `docs/specs/db-schema.md`（`novels`, `chapters`, `download_queue`, 設定テーブル等のスキーマ・制約定義）
  - Storage Repository インターフェース（`docs/specs/architecture.md`）
- **TDD・テスト独立性規律**:
  - `@capacitor-community/sqlite` 等のネイティブプラグインを UI やフックから直接呼び出さず、必ず Storage アダプター／リポジトリ層で抽象化する。
  - UT（Vitest）、Storybook、および Playwright IT（Webブラウザ実行）では、同一のインターフェースを満たすテスト用インメモリ DB（または SQLite アダプターのインメモリ実装）を使用する。
  - テスト間でデータが漏洩しないよう、`beforeEach` / `afterEach`（および IT の各テスト開始前）に必ず **`resetTestDb()`** を呼び出し、決定論的な初期シード状態にリセットする。
  - **新規設定カラム・DB カラム追加時の全層伝播チェック（原因 `D` 再発防止）**: DDL（`schema.ts` ＋ `ServiceProvider` での既存 DB バイナリ復元時マイグレーション `initializeDatabaseSchema`）→ 型定義（`types.ts`）→ Repository → Hook / Container → Page → View → Storybook / UT / IT の全層でプロップス・コールバック・マイグレーションが途切れず伝播しているか確認すること。

### 2.3 Viewer & Bridge Layer（表示・ブラウザ連携・UIコンポーネント層）

- **Capacitor Bridge の分離**:
  - CORS 回避用のネイティブ HTTP 通信（`CapacitorHttp`）、レートリミット・ダウンロードキュー制御、および内蔵 WebView からの DOM 抽出ブリッジは薄いインターフェースとして分離し、UT / Storybook / IT ではモックまたはフィクスチャ応答を注入可能にする。
  - **Android ネイティブプラグイン実装・検証規律（原因 `D` / `L` / `S` 再発防止）**: Capacitor ネイティブプラグイン（Java）では `startActivityForResult` 等の非推奨/非互換シグネチャを避け `ActivityResultContracts.StartIntentSenderForResult` ＋ `saveCall`/`getSavedCall`/`freeSavedCall` を使用し、401 リトライ時は `clearToken` でローカルキャッシュを破棄してから再取得すること。また `MainActivity` 等と共有する `static` 状態フラグ（例: `volumeKeyPagingEnabled`）は、Activity 再生成や WebView リロード時の状態残留リークを防ぐため必ずプラグインの `load()` および `handleOnDestroy()` で初期値（`false`）にリセットし、`.github/workflows/ci.yml` の `android-compile` ジョブおよび `scripts/android-build-config.test.ts` の静的契約テストで機械検証すること（`R1-03`, `R1-12` 再発防止）。さらに Web 側でネイティブイベントを購読する際は、イベント取りこぼしと Unhandled Rejection を防ぐため **必ず `add*Listener` を先行登録してから有効化メソッドを呼び出し、Promise には `.catch(() => {})` を付与すること**（`R1-04`, `R1-08` 再発防止）。
- **小説組版 UI 単体テスト & VRT**:
  - 縦書き（`writing-mode: vertical-rl`）/ 横書き切り替え、ルビ（`<ruby>`）・傍点表示、フォント切り替え（Noto CJK / IPAex / BIZ UD明朝・ゴシック / Klee）、カラーテーマ（白 / セピア / ダーク / 純黒）、しおり位置復元などの UI 状態を Storybook の Story として網羅する。
  - **スクロール・Overflow（直交フロー）検証の必須化**: スクロール・Overflow を伴う表示コンポーネント（特に親 `horizontal-tb` 内で `writing-mode: vertical-rl` となる直交フロー要素）では、`w-full max-w-full`（および親コンテナの `min-w-0`）等の幅制約を明示するとともに、画面外にはみ出す長文データを含めた Story（1280px / 375px 双方で Overflow するケース）を必須とし、VRT と実ブラウザ IT（負の `scrollLeft` 検証）の双方でスクロール可能性を保証すること。
  - **VRT 孤児スナップショット検知ガードの義務化**: Storybook のストーリー削除・置換時に古いスナップショット PNG が孤児アセットとして残存するのを防ぐため、`test/vrt/vrt.spec.ts` において `storybook-static/index.json` の対象ストーリー一覧と `test/vrt/snapshots/` 内 PNG のファイル一覧が 1 対 1 で完全一致すること（孤児スナップショット 0 件）を機械検証すること。
  - **非同期永続化におけるロールバック ＆ `role="alert"` エラー通知規律**: 設定画面等の非同期更新において、DB/ストレージ書き込み失敗時に直前の state へ状態をロールバックし、画面上部（ヘッダー直下等）に `role="alert"`（`data-testid="*-error-alert"`）でエラーメッセージを明示すること。
  - **ルーティング同一パスガード（no-op 制御）**: 下部タブバー等のナビゲーション操作において、既に表示中の同一パスへの遷移要求は重複して `history.pushState` を行わず no-op とし、OS バックキーの直前画面復帰（`TR-12` 等）の履歴破壊を防止すること。
  - **タッチゾーン・ジェスチャーの幾何学的排他設計（R1-34 再発防止）**: 画面左右端タップ（ページ送り左右各 20% 等）と画面端タッチゾーン（最下部オーバーレイ展開用約 72px 等）が同一画面に共存する場合、物理的な領域干渉による誤動作を防ぐため、排他条件や中央 60%（`left-[20%] right-[20%]`）への制限など幾何学的排他設計を仕様書に明記し、境界座標タップの単体テストおよび Storybook/IT で検証すること。
  - **バックグラウンド非同期処理の直列化待機・Abort ガード・参照安定性（R1-29 / R2-13 / R2-04 再発防止）**: 読書中先読み（`startPrefetch`）やクラウド同期など外部通信を伴うバックグラウンド処理は、先行タスク完了を待機する直列化（`activePrefetchPromiseRef` による Promise 直列待機）を導入し多重走行・レートリミット超過（503 IP BAN）を防止すること。また `AbortSignal` の下位関数（`fetchAndSaveChapterBody`）への伝播と HTTP 完了直後・DB 保存直前の `if (signal?.aborted) return` ガードおよびマウント状態ガードを徹底し、アンマウント後の DB 更新や State 更新を遮断すること。さらにエピソード遷移直後のルーター同期による重複初期化抑止（`lastGoToChapterIndexRef`）を徹底すること。
  - DevContainer と GitHub Actions で同一の日本語フォント環境を使用し、Storybook 全 Story に対して **1280px / 375px の VRT（視覚的回帰テスト）** を実行して組版崩れを機械的に検知する。

### 2.4 Worktree 運用・環境変数依存排除と DI モック分離規律

Git Worktree を用いた並行開発やフォーク環境において、環境変数の設定漏れによるテスト失敗や開発速度の低下を防止するため、以下の原則を厳格に順守します。

1. **ゼロコンフィグでのテスト・ビルド PASS 保証**:
   - リポジトリ内のすべての自動テスト（`npm run typecheck`, `npm run lint`, `npm run test:unit`, `npm run test:coverage`, `npm run test:vrt`, `npm run test:it`）および Web 本番ビルド（`npm run build`）は、**`.env.local` が存在しない初期状態でも 100% エラーなく決定論的に PASS する設計** とする。
   - `ServiceProvider` において外部サービス連携（Google Drive クラウド同期の `VITE_GOOGLE_CLIENT_ID` 等）のモックアダプター（`MockCloudSyncBridge` 等）を適切に DI 分離し、環境変数が未設定の場合は安全なモックまたは非活性モードにフォールバックさせる。
2. **テスト実行時の環境変数非依存性**:
   - ローカル開発環境に `.env.local` が存在する場合でも、テスト実行時（Vitest / Playwright）は決定論的なモック挙動を強制し、実環境変数の有無によってテスト結果がブレないようにする。
3. **`.env.example` の保守**:
   - アプリケーションで新たに環境変数を導入する際は、必ずリポジトリルートの `.env.example` に用途・デフォルト値・設定手順を明記し、開発者への周知を怠らない。

---

## 3. 単体テスト（UT / VRT）と結合テスト（IT）の責務マトリクス

| 観点                | UT（単体テスト & VRT）                                                                                                                                 | IT（結合テスト）                                                                                                     | Android 実機 / APK 検証                                                                                        |
| :------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------- |
| **実行環境**        | Node.js（Vitest + `jsdom`/`happy-dom`）＋ Storybook                                                                                                    | Chromium 実ブラウザ（Playwright Test）                                                                               | Android Studio エミュレータ / 実機（または Actions APK ビルド）                                                |
| **外部通信・DB**    | HTML フィクスチャ ＋ モック Bridge ＋ インメモリ DB（`resetTestDb()`）                                                                                 | ローカル開発サーバー ＋ フィクスチャ通信モック ＋ インメモリ DB 初期化                                               | 実 `CapacitorHttp` ＋ 実 `@capacitor-community/sqlite` ＋ 内蔵 WebView                                         |
| **検証対象**        | ・Parser 抽出ロジック・異常系<br>・Storage CRUD・容量計算・キュー制御<br>・Hooks 状態遷移・非同期競合防止<br>・全 `.tsx` の Props 分岐・操作（`play`） | ・画面間のルーティング遷移（`TR-xx`）<br>・URL取得〜DB保存〜リーダー閲覧〜キャッシュ削除の一貫シナリオ（`SCN-01`〜） | ・ネイティブ CORS 回避通信<br>・ネイティブ SQLite 永続化<br>・WebView フォールバック連携・ハードウェアキー操作 |
| **VRT（視覚検証）** | **実施（Storybook に一本化）**: 全 Story を 1280px / 375px でスナップショット検証                                                                      | **不実施**: 画面遷移と機能結合の振る舞い検証に特化                                                                   | 節目（Phase 3 / ミニMilestone）での実機表示確認                                                                |

### システム全体回帰保証（IT の進化原則）

- 結合テスト（`test/it/`）のシナリオ（`SCN-01`〜）は、今回追加した機能だけを孤立してテストするのではなく、**これまでに実装した全機能が現在のシステム仕様のもとで一貫して動作することを保証する統合スイート** として維持・進化させる。
- 過去のテストシナリオを古い仕様のまま放置・スキップ（`.skip`）することは禁止し、常に `test/it/` 全件 100% PASS を維持する。
- **結合テストにおけるフルページ遷移・リロード後の確定的初期化待機（R1-31 / R1-24 / R1-18 再発防止）**: `page.goto(...)` によるフルページ遷移および `page.reload()` の実行直後は、DOM 要素探索やアサーションを開始する前に**必ず直後**に `waitForServicesReady(page)`（`await page.waitForFunction(() => typeof window.__yommyServices !== "undefined" && window.__yommyServices.isReady === true)`）を呼び出して DB およびサービスの初期化完了を決定論的に待機し、テストの Flakiness を根絶すること。DOM アサーション実行後に待機を置くような順序逆転は固く禁止する。
- **結合テスト（`SCN-01`〜`SCN-07`）の正本トレーサビリティ（`R1-05` 再発防止）**: `test/it/scenarios/` 配下に新規シナリオファイル（`SCN-xx`）を追加または検証範囲を拡張した際は、必ず `docs/specs/screen-transitions.md` §4 のシナリオマッピング表および対象機能仕様書（`docs/specs/features/*.md`）の E2E セクションへ対象 `SCR-xx` / `TR-xx` / `AC-xx` を登録し、仕様と E2E テストの双方向トレーサビリティを維持すること。

### 3.4 キャッシュ管理・同期整合性・イベント分離・時間非依存のテスト規約（v0.5 / v0.6 Kaizen）

1. **ローカルキャッシュ削除と同期タイムスタンプ不変性（R1-01）**:
   - `chapterRepository.deleteCachedBodies` や `deleteAllCachedBodies` 等のローカルキャッシュ削除処理は、ローカルストレージの容量整理に過ぎず作品メタデータ更新ではない。
   - `novels.updated_at` を更新してしまうと Google Drive 同期の LWW 競合調停および論理削除 Tombstone 伝播が破壊されるため、`updated_at` を更新してはならない。単体テストにおいて、キャッシュ削除実行後に `novels.updated_at` が変更されていないことを明示的にアサートすること。
2. **ページめくりモードにおける native DOM `scroll` イベント隔離（R1-22）**:
   - 実効 `paged` モードにおいて、スクロール位置リセット（`scrollLeft = 0; scrollTop = 0;`）や DOM フォーカス移動で発生する native DOM `scroll` イベントから `onScrollProgressChange` を発火させてはならない（しおり進捗が 0.0 で上書き巻き戻るバグを防止）。
   - 単体テストにおいて、実効 `paged` モード時に `scroll` イベントが発生しても `onScrollProgressChange` が呼び出されないことを検証すること。
3. **モバイル WebView における PointerEvent と TouchEvent の参照分離（R1-27）**:
   - ネイティブスクロールが共存する連続スクロールモードでは、WebView の仕様により指移動開始直後に `pointercancel` が発火する。
   - PointerEvent 用座標参照（`pointerStartRef`）と TouchEvent 用座標参照（`touchStartRef`）を別個の ref として分離管理し、`pointercancel` で Touch 座標を誤破棄しないこと。
4. **非同期ダイアログのアクセシビリティと Unhandled Rejection 防止（R1-21）**:
   - 削除中・処理中（`isClearing` / `isSubmitting`）は Escape キーや外周クリックによるダイアログ即時閉鎖を抑止（ガード）すること。
   - ダイアログ内の非同期コールバック呼び出しは `try/finally` で囲み、コールバック例外時でも Unhandled Promise Rejection を防止しつつダイアログ閉鎖等の後始末を確実に実行すること。また、Hook 側には `isMountedRef` によるアンマウント保護を徹底すること。
5. **実時間・固定過去日付依存（Time-bomb）の排除（v0.6 `R1-01` 再発防止）**:
   - 30日間 Tombstone 保持期限（`TOMBSTONE_RETENTION_MS`）や 7日間キャッシュ鮮度（`CACHE_TTL_MS`）など、実行時の `Date.now()` と比較されるロジックのテストにおいて、固定カレンダー日付（例: `"2026-10-05T00:00:00.000Z"`）をハードコードしてはならない（日数経過後にテストが突然失敗する時限爆弾となるため）。
   - 必ず `Date.now()` からの相対オフセット計算（例: `new Date(baseNow - 5 * 86_400_000).toISOString()`）または `vi.setSystemTime` を用い、いつ実行しても 100% 決定論的に PASS するよう記述すること。
6. **マルチパス DOM 計測を伴う初期位置復元の耐性保証（v0.6 `R1-26` 再発防止）**:
   - ページめくり組版のように初回マウント・コンテナ寸法反映・`requestAnimationFrame`・`document.fonts.ready` 等で総ページ数（`setTotalPages`）が複数回更新される UI では、最初の 1 回の計測コールバックだけで初期復元フラグを消費（`false` 化）してはならない（初回 0px 幅等の仮計測値に引きずられ、確定計測時に中間ページが最終ページや 1 ページ目へ化けるため）。
   - ユーザーが明示的なページ移動操作（`goToPage` 等）を行うまでの初期レイアウト確定期間中は、総ページ数が更新されるたびに保存済み進捗率（`initialScrollProgress`）から目標ページを再算出して復元し、また 3 ページ以上ある長文の中間ページ（先頭でも最終でもないページ）から別画面へ移動・再遷移するテストを UT および Playwright IT で検証すること。

### 3.5 リーダー非同期同期反映・探索世代ガード・結合テスト実体アサーション規約（v0.7 Kaizen）

1. **`useReader` における非同期参照・同期反映規律（No. 233, `R1-18`, `R1-19` 再発防止）**:
   - `loadInitialData` および `fetchNovelFromUrl` での小説データ読み込み時、`setNovel(loadedNovel)` の React State コミットを待たずに `novelRef.current` および `currentChapterIndexRef.current` を同期的（インライン）に更新すること。
   - `updateScrollProgress` および `flushBookmark` 等の非同期コールバックでは、`novelRef.current ?? novel` のフォールバック参照を行い、初期ロード直後のコミットラグによるしおり保存スキップを根絶すること。
   - 非同期 Hook では `isMountedRef` によるアンマウント後の DB 更新・State 更新遮断を徹底し、Web 小説の全話インデックス取得は必ず `fetchFullNovelIndex` に一本化すること（100話超作品の1ページ目頭打ち防止）。
2. **非同期探索・ページネーションにおけるリクエスト世代ガードと UI 相互排他（No. 209: `R1-01` 再発防止）**:
   - 検索・ランキングでの `loadMore`（次ページ取得）や通信中に、ユーザーが別サイト（`SiteSelector`）や検索条件・集計期間ピルを変更した際、遅延解決した旧リクエストの結果が新条件の一覧に混入・上書きされるのを防ぐため、各探索 Hook に `requestIdRef`（世代カウンタ）を配備して通信完了時に発行時点の最新リクエスト ID と一致するかを検証すること。
   - 画面側（`SearchPage`, `RankingPage`）では、`isLoading || isLoadingMore` 通信中は `isInteractingDisabled` フラグにより、サイトセレクターおよび条件ピル操作を UI レベルで非活性化（二重実行抑止）すること。
3. **結合テスト（IT）における実体アサーション徹底（No. 206, 207, 210, 216, 232: `R1-02`, `R1-08`, `R1-24` 再発防止）**:
   - 結合テスト（`test/it/`）での条件分岐（`if (await element.isVisible())`）による暗黙テストスキップは固く禁止し、`toBeVisible()` 等で要素の存在・可視性を決定論的にアサートすること。
   - フィルタ・ピル切替時は、一覧コンテナの可視性だけでなく `toHaveAttribute("aria-pressed", "true")` や `toHaveValue(...)` による「UI 選択状態の反映」を必ず検証すること。
   - 外部サイトパーサーの結合検証では、本文テキストだけでなくルビ（`<ruby>`）、傍点（`<em class="bouten">`）、区切り線（`<hr>`）、前書き・後書きの実レンダリングを E2E で確実に検証すること。また固定待機 `waitForTimeout` の使用を禁止し、状態アサーション（`expect.poll` 等）に一本化すること。
4. **正本仕様書・OKF フロントマターの 3 点双方向トレーサビリティ同期（No. 202, 204, 211, 217, 218 等再発防止）**:
   - 新規受入条件（`AC-NR-xx`, `AC-RD-28` 等）新設時は、「① `requirements.md`（機能一覧 ＆ ロードマップ表）」「② `screen-transitions.md`（遷移表 ＆ E2E シナリオマッピング）」「③ 個別仕様書（`features/*.md` / `parsers/*.md`）」の 3 点セットで同時に双方向リンクを更新すること。
   - OKF YAML フロントマターの `tags`, `related_specs`, `related_tests` も相互に対称性を確認し、`validate-okf.mjs` による機械検証をマージ前必須とすること。

### 3.6 クラウド同期 LWW タイムスタンプ保護・探索パラメータ実体検証・狭幅ヘッダー＆トグル寸法不変性規約（v0.8 Kaizen）

1. **クラウド同期 LWW タイムスタンプ保護と Pull 初回復元・IT 時系列検証規律（No. 236, 254, 260, 263, 274: `R1-01`, `R1-19`, `R2-02`, `R2-05`, `R2-16` 再発防止）**:
   - `novels.updated_at`（および React State 上の `novel.updatedAt`）は、作品単位の LWW（Last-Write-Wins）同期調停タイムスタンプとして保護し、ユーザーの明示的な作品設定変更（作品追加、お気に入り変更等）時のみ更新すること。定常的な目次更新チェック、しおり更新、本文キャッシュ保存・削除、キャッシュ件数再集計、`useNovelDetail.startBatchCache` のループ内進捗更新等で `updated_at` / `updatedAt` を進めてはならない。
   - `SyncEngine.mergeNewNovel` でローカル未登録作品をクラウドから初回 Pull 復元する際は、`updateSyncMetadata` に `remoteNovel.createdAt` および `remoteNovel.updatedAt` の双方を渡し、未 Push Tombstone の削除時刻判定（`deletedAt > createdAt`）および LWW 比較基準の整合性を維持すること。
   - 結合テスト（`SCN-03`, `SCN-05`）で LWW 競合解決を検証する際は、未来時刻（`now + 10s` 等）に頼らず、過去時刻 `T1 < T2 < now` のタイムライン上で定常処理（目次再取得・しおり更新・本文キャッシュ保存）を実行しても `T2` のリモート変更が勝利すること、および Push ペイロードの `updatedAt` が変更前より増加していることを直接検証すること。
2. **外部小説サイト検索パラメータ複合条件の事前調査と確定クエリスナップショット・IT URL 検証（No. 238, 242, 268, 269, 276: `R1-03`, `R1-07`, `R2-10`, `R2-11`, `R2-18` 再発防止）**:
   - 外部サイトの検索フィルタ（短編・長編・完結等）を追加する際は、単一クエリパラメータだけで意図通り絞り込まれるか実サイト仕様を事前検証すること（例: カクヨム検索の「短編」は `serial_status=completed` 単独では長編完結作品が混入するため、`total_character_count_range=-20000` の複合指定が必須）。
   - 検索 Hook（`useNovelSearch`）では、検索実行時点の条件スナップショットを `committedQueryRef` に保持し、追加入力やピル変更後に「もっと読み込む（`loadMore`）」が押された場合でも確定済み条件で次ページを取得すること。またアンマウント時は `isMountedRef` と世代カウンタ更新で遅延遷移・State 更新を遮断すること。
   - 結合テスト（`SCN-02`）および `ServiceProvider` モック分岐では、一覧の描画確認にとどまらず `expect.poll` でリクエスト URL クエリパラメータ（`genre`, `not_word`, `work_variation`, `total_character_count_range`, `type` 等）の実体を全種別で厳密にアサートすること。
3. **モバイル狭幅（375px）ヘッダーの省スペース設計とトグルボタンの寸法不変性・排他ロック・動的 `aria-controls` 規律（No. 244, 245, 266, 267, 277, 278: `R1-09`, `R1-10`, `R2-08`, `R2-09`, `R2-19`, `R2-20` 再発防止）**:
   - モバイル狭幅（360px〜375px）の画面ヘッダーに複数のアクション・進捗バッジ・セレクトボックスを並べる場合、補助トグルボタンはアイコンのみ（`★` / `☆` ＋ `aria-label`）に省スペース化し、`shrink-0 whitespace-nowrap` で改行崩れを防止すること。
   - ON/OFF トグルボタン（お気に入りボタン等）は、状態切替時の高さ 2px 変化や横幅伸縮による実機レイアウトちらつきを防ぐため、ON/OFF 双方で常時 1px `border`（OFF 時は `border-transparent` または同幅枠線）を維持し、表示ラベル文字数も固定（`★ お気に入り` / `☆ お気に入り`）とすること。また `aria-label` は状態に依存しない固定文字列とし、状態は `aria-pressed` で表現すること。
   - 折りたたみパネルを制御するトグルボタンでは、`useId()` で一意な ID を生成し、パネル展開時（対象要素が DOM に存在する時）のみ `aria-controls` 属性を出力して折りたたみ時のダングリング ID 参照を防止すること。
   - 非同期永続化を伴うトグル操作（`useBookshelf.toggleFavorite`, `toggleFavoriteFilter`, `useNovelDetail.toggleFavorite` 等）には、作品 ID 単位（`Set<string>` ref）または操作単位の排他ロック ref を必ず設け、連打・多重タップによる並行呼び出しを防止すること。
4. **Markdown テーブル内のパイプ記号（`|`）禁止と原因 `D` 厳格分類（No. 234, 246, 261, 265: `R1-11`, `R2-03`, `R2-07` 再発防止）**:
   - Markdown テーブルセル内のインラインコードや本文では、Prettier 整形時の列分割破損を防ぐためパイプ記号（`|`）を使用せず、`/` 区切りや個別バッククォート併記（`` `A` / `B` ``）を使用すること。
   - バグ記録票において `docs/specs/` の正本仕様書修正を伴わないテスト・台帳・コメント修正は原因 `L` / `A` / `S` に分類し、原因 `D` に分類した項目には必ず具体的な設計書同期コミット SHA を記載すること。

### 3.7 WebView DOM インポート・永続キュー一括キャッシュ・Android ネイティブ安全性・結合テスト状態収束規約（v0.9 Kaizen）

1. **WebView DOM インポートにおける作品 URL 照合・エピソード一致検証と画面離脱保護（No. 284, 294, 295: `R1-01`, `R1-11`, `R1-12` 再発防止）**:
   - `useWebViewImport` 等の外部 DOM インポート処理では、インポート対象作品の `canonicalUrl` 完全一致を厳密に検証し、またエピソード URL から対象話数が解決できない場合は別話の上書きを遮断して安全なエラーを返却すること。
   - カスタム Hook 内で非同期通信（目次補完や本文保存）を行う際は、`isMountedRef` による画面離脱時の State 更新遮断を徹底し、アンマウント時にはネイティブ Bridge のクリーンアップ（`bridge.close()`）を呼び出すこと。また `httpClient` 等の依存オブジェクト未渡下時にも non-null アサーション（`!`）を用いず、防御的なフォールバックを設けること。
2. **Android ネイティブプラグインのセキュリティ強化とライフサイクル連動破棄（No. 293, 303: `R1-10`, `R1-20` 再発防止）**:
   - Android ネイティブの WebView 拡張プラグイン（`WebViewDomPlugin.java` 等）では、アプリ内部リソースやローカルファイルへの不正アクセスを防ぐため、`setAllowFileAccess(false)` および `setAllowContentAccess(false)` を明示的に設定すること。
   - 読み込み URL の検証では、`isAllowedScheme()` で `"https".equalsIgnoreCase(scheme)` 等による大文字小文字非依存の `https:` / `HTTPS:` のみを許可し、平文 `http:` や `file:`、`content:`、`javascript:`、`data:`、`intent:` などの安全でないスキームを確実に遮断すること。
   - ダイアログ閉鎖と WebView 破棄を 2 段階ライフサイクルで管理すること：`btnClose` / `btnCapture` / `Dialog.onDismiss` によるダイアログ単体閉鎖時（`dismissDialogOnly()`）は後続の JavaScript 側 `captureDom()` 呼び出しを成立させるため `webView` および直近 DOM キャッシュ（`lastCaptured*`）を保持し、セッション終了の `close()`、再 `open()`、および Activity/プラグイン破棄 `handleOnDestroy()` 時（`dismissAndDestroyDialog()`）に `webView.destroy()` と直近 DOM キャッシュ破棄を確実に実行すること。また JavaScript インジェクション用リスナー（`domCaptured`）の確実なバインド・破棄を行うこと。
3. **一括キャッシュ進行中の失敗件数リアルタイム表示と前回の失敗状態クリア（No. 287, 306: `R1-04` 再発防止）**:
   - 一括キャッシュ実行中に通信エラー等で各話取得失敗が発生した場合、画面ヘッダーの進捗表示（`NovelDetailHeader`）において `キャッシュ中 (${current}/${total}) [失敗 ${failedCacheCount}話]...` とリアルタイムに警告色（アンバー）で強調表示し、裏で全話失敗しているにもかかわらず正常進行しているように見える UX 誤認を防止すること。
   - `startBatchCache` 実行開始時には、前回の失敗状態（`setFailedCacheCount(0)`, `setFailedChapterIndexes([])`）を確実にリセットし、再試行時に誤った過去の失敗数が残存しない状態管理規律を確立すること。
4. **結合テスト（IT）における固定待機排除と状態駆動（`expect.poll`）アサーション（No. 292: `R1-09` 再発防止）**:
   - 非同期永続化（SQLite 一括キャッシュ、再試行、ダウンロードキュー更新）を検証する E2E 結合テストにおいて、固定ミリ秒待機（`page.waitForTimeout` 等）による flake を排除し、`expect.poll` による決定論的状態収束待ち（キュー空、ステータス変更）を義務化すること。
5. **UI コンポーネント単体テストにおける親子分離の徹底（No. 297: `R1-14` 再発防止）**:
   - 複数画面共通の下部タブバー（`BottomTabBar`）等の子コンポーネントを配置する親コンポーネントのテストにおいて、不要な隠し要素（`browser-go-button` 等）による裏技的テストを排除し、親は「子コンポーネントへの Props 配線（`currentTab="browser"` 等）」のみを検証する親子分離規約を徹底すること。

### 3.8 Android ネイティブ REST メソッド・インメモリ DB 直列化・親子分離徹底・CI 環境耐性規約（v1.0 Kaizen）

1. **Android ネイティブ REST メソッドオーバーライド規律（No. 381: `R3-01` 再発防止）**:
   - Java / Android 標準の `HttpURLConnection` は標準で `PATCH` メソッドをサポートしないため（`ProtocolException: Invalid HTTP method: PATCH` が発生）、Google Drive REST API 等で PATCH 呼び出しを行う際は `POST` リクエスト ＋ `X-HTTP-Method-Override: PATCH` ヘッダーを用いる方式を義務化すること。
   - `scripts/android-build-config.test.ts` において、`CloudSyncPlugin.java` が上記ヘッダーを用いた安全なリクエスト構成となっていることを契約テストで検証すること。
2. **Database Adapter 並行実行排他制御・トランザクション分離の同等性保証（No. 382: `R3-02` 再発防止）**:
   - `InMemoryDatabaseAdapter` においても、実機 `CapacitorSqliteAdapter` と同等の Promise チェーン排他 mutex（`opMutex`）を導入し、`execute` / `query` / `runTransaction` / `close` の全操作を直列化すること。
   - トランザクション実行中に並行クエリが割り込むことによる競合・不整合を遮断し、トランザクションコールバックには分離された `txAdapter` を提供してネストトランザクションを明示的に禁止すること。
3. **親コンポーネント単体テストにおける直下の子コンポーネント分離規律（No. 386: `R3-06` 再発防止）**:
   - Container / Page レベルの単体テストにおいて、直下の子コンポーネントおよび孫コンポーネントの内部 DOM（ボタンやテキスト）を直接探索・操作（`user.click(screen.getByTestId(...))` 等）することをリポジトリ全域で排除すること。
   - 直下の子コンポーネントモジュールに対する `vi.spyOn` を導入し、親から渡された Props の検証およびコールバック関数の呼び出し経由での動作検証に統一し、§1-6 の親子分離原則を厳格に順守すること。
4. **GitHub Actions CI における外部ネットワーク・APT ミラー耐性設計（No. 388 再発防止）**:
   - GitHub Actions CI ランナー環境におけるパッケージ取得の不安定性を解消するため、外部ミラーへの強引な置換を廃止し、Azure ネイティブミラーを維持するとともに、タイムアウト緩和（60秒）、再試行回数増加（5回）、および `--fix-missing` オプションを導入してビルドの堅牢性を確保すること。
5. **正本仕様書・単体テスト双方向トレーサビリティおよび品質記録台帳の原因分類適正化（No. 383, 384, 387: `R3-03`, `R3-04`, `R3-07` 再発防止）**:
   - 新規テストファイル追加時は、対応する正本仕様書のフロントマター `related_tests` およびディレクトリ構成図へ即座に登録すること。
   - バグ記録台帳において、正本仕様書の更新を伴う不備は厳格に原因 `D` に分類し、具体的な是正コミットおよび設計同期コミット SHA を 1 対 1 で明記すること。

### 3.9 モーダル競合解決・全画面自動 Pull サイレント調停・DI 参照安定化・VRT 全件更新・仮想時計統一規約（`v1.1` Kaizen）

Milestone `v1.1`（Issue `#342`, `#343`, `#345`, `#358`）で検出された非同期・ライフサイクル境界・VRT/IT 安定性・台帳同期の不備（`No. 389〜442`）を再発防止するため、以下を実装・テスト標準として義務付けます。

1. **モーダル競合解決の非同期状態維持・タイマー解除・未操作離脱保護・背面 `inert` 規律（`No. 406, 422, 423, 426`: `R1-01, R1-17, R1-18, R1-21` 再発防止）**:
   - しおり競合解決等の非同期解決ハンドラ（`resolveBookmarkConflict` 等）は `async Promise<boolean>` を返し、永続化成功が確定するまでモーダル状態（`bookmarkConflict`）をクリアしてはならない（エラー時はモーダルを維持し再試行可能とする）。
   - デバウンス保存タイマー（300ms 等）やアンマウント時フラッシュは、`bookmarkConflict != null` の競合中は `clearTimeout` を含め確実に抑止・解除すること。また、未読話の取得失敗時および既読話の再閲覧のみではダーティフラグ（`hasPendingBookmarkRef`）を立てず、未操作離脱時に他端末しおりを上書きしないこと。
   - 競合ダイアログや破壊的確認モーダルでは初期フォーカス移動・`Tab`/`Shift+Tab` フォーカストラップに加え、背面 DOM ツリーへの `inert` 属性付与および Android OS 戻るキー・背景タップ抑止を標準化すること。
2. **バックグラウンド自動 Pull 購読の全画面網羅・サイレント再読込・排他処理遅延調停・差分目次補完（`No. 389, 424, 427, 428, 436`: `R1-19, R1-22, R1-23, R1-31` 再発防止）**:
   - `SyncEngine` 完了通知（`subscribePullCompleted`）は本棚（`SCR-01`）・詳細（`SCR-02`）・リーダー（`SCR-03`）に加えて設定画面（`SCR-05`）等の同期状態表示フックへも漏れなく購読接続し、自動 Pull 再読込時は `{ silent: true }` によりフルスクリーンローディングやエラー画面遷移（`!silent` ガード）を抑止すること。
   - 一括キャッシュ・削除・手動更新等の排他処理中に受信した自動 Pull 完了通知は破棄せず、`pendingSilentReloadRef` 等で予約して排他完了直後に遅延実行すること。
   - 他端末 Pull/Push マージ時にローカル存在話数を超えるリモート進捗を検出した場合は範囲外しおりを保護するとともに、他端末の新着話数・不足目次メタを自動補完する設計とすること。
3. **DI Provider 初期フォールバック参照安定化と非同期 `await` 境界アンマウント保護・派生 State 原則（`No. 407, 429, 438`: `R1-02, R1-24` 再発防止）**:
   - `ServiceProvider` 等の DI Provider が提供する非ネイティブデフォルト実装は、再レンダーごとに新規インスタンスを生成せずモジュール定数または `useMemo` で参照安定性を維持し、下流 `useEffect` タイマーの意図しないリセットを防止すること。
   - `startBatchCache`・`confirmClearCache`・`toggleFavorite` 等のすべての非同期フック処理では、各 `await` 境界の直後に `isMountedRef.current` および Abort 状態を再確認し、アンマウント後のステート更新および中断後の DB 保存（`saveChapterBody`）を遮断すること。
4. **VRT 全件スナップショット更新（`--update-snapshots=all`）＆ 許容閾値 `0.001`・IT 仮想時計（`window.Date` `Proxy`）統一規律（`No. 395, 408, 425, 430`: `R1-03, R1-20, R1-25` 再発防止）**:
   - UI・Story 変更時は `npm run test:vrt:update`（`--update-snapshots=all` 明示）で 1280px / 375px 全件スナップショットを更新し、`maxDiffPixelRatio: 0.001` の厳格閾値を維持すること。
   - Playwright IT では禁止された固定待機（`waitForTimeout`）や固定未来日・実時計依存を用いず、非同期状態待ちは `expect.poll`、時刻経過テストは `window.Date` `Proxy` ベースの決定論的仮想時計ユーティリティへ統一すること。
5. **単体テストの `vi.spyOn` 確実復元（`afterEach` / `try-finally`）と Step 2 設計更新 PR レビュー指摘の台帳即時記録（`No. 397, 415, 416, 442`: `R1-10, R1-11` 再発防止）**:
   - 単体テスト内で設定した `vi.spyOn` スパイはアサーション失敗時も確実に解放されるよう、`afterEach(() => vi.restoreAllMocks())` または `try { ... } finally { spy.mockRestore(); }` を必須とすること。
   - Step 3 MK PR に加え、**Step 2 設計更新 PR** の `pr-reviewer` 指摘事項も、是正コミットと同一 PR 内で `docs/quality/bug-and-handover-log.md` へ漏れなく即時記録すること。

### 3.10 非同期スケジューラ世代管理・保存後後始末・親子完全分離・tsconfig test 統合・仕様双方向対称規約（`v1.2` Kaizen）

Milestone `v1.2`（Issue `#344`, `#367`, `#368`）で検出された非同期スケジューラ競合・保存後後始末・親子テスト分離・型検査/IT 安定性・仕様双方向トレーサビリティの不備（`No. 447〜489`）を再発防止するため、以下を実装・テスト標準として義務付けます。

1. **マルチ `await` スケジューラ初期化のエポック・直列化ガード、保存後クリーンアップ完遂、および優先度跨ぎレート制限（`No. 453, 454, 456, 458, 473, 477, 483`: `R1-12, R1-16, R1-22` 再発防止）**:
   - `CacheScheduler.enqueueBatchCache` 等で DB 参照・登録が複数 `await` に跨る場合は、開始時の世代スナップショット（`globalCancelEpoch` / `novelCancelEpochs`）による陳腐化判定（`isStaleInit`）と未解決投入追跡（`pendingEnqueues` による作品別直列化・完了待機）を導入し、`pauseNovelTasks` / `cancelNovelTasks` / `cancelAllTasks` / `handleTombstoneDeletion` / `dispose` 競合後の復活起動を確実に遮断すること。
   - `chapterRepository.saveChapterBody` による本文保存完了後は、中断判定（`signal.aborted`）に関わらず `queueRepository.deleteByNovelAndChapters` によるキュー削除と進捗確定（`markChapterCompletedInBatch` 等、非アクティブ batch の失敗解除含む）を完遂し、保存済み本文と残存キューの不整合を防止すること。
   - 全優先度（`high` / `medium` / `low`）共通の最終ネットワーク完了時刻（`lastNetworkRequestCompletedAt`）を基準に低優先度の 1.5 秒レート制限を維持すること（`activeLowSleeping` 中の `high` / `medium` 0ms 割り込みは許容）。
2. **失敗キュー（`'failed'`）永続保護・排他世代カウンタ・アンマウント非依存再開・高優先度 `AbortSignal` 伝播（`No. 452, 460, 461, 462, 472, 474, 475, 476, 484`: `R1-01, R1-11, R1-13, R1-14, R1-15, R1-23` 再発防止）**:
   - 完了時キュー掃除では `clearCompletedQueueRows` により既存の `'failed'` 行を保護しつつ非 `'failed'` 行を無条件削除し、キャッシュ済み話の不要な `'failed'` 行は `freshIndexes` / `saveChapterBody` でのキュー削除および `extractUncachedFailedChapterIndexes` / `syncProgressFromDb` による UI 集計除外で整理すること。また手動再試行では再試行回数上限（`maxRetryCount`）なしで再挑戦可能とする一方、目次更新等の自動再開時は `'failed'` 行を除外すること。
   - `useNovelDetail` の排他操作（`refreshToc` / `confirmDeleteNovel` / `confirmClearCache` / `reloadDetail`）開始時は `progressSyncSeqRef` を加算して古い非同期進捗同期（`syncProgressFromDb` 等）による上書きを遮断し、`refreshToc` の通信失敗や `SCR-02` アンマウント時でも `finally` 内で DB ベースの `resumePausedBatchCacheIfNeeded` を実行して停止中の一括キャッシュを確実に再開すること（UI State 更新のみ `runIfMounted` で保護）。
   - `useWebViewImport.importCapturedDomInternal` の `onImportComplete` 通知には `isMountedRef.current` ガードを必須とし、`useReader` のオンデマンド `'high'` 取得（`resolveChapterBody` / `enqueuePrefetch` / `fetchAndSaveChapterBody`）には `AbortSignal` 伝播と中断後の保存・State 更新遮断を導入すること。
3. **親コンポーネント単体テストの `.mockImplementation(() => null)` 完全分離・非同期初期化待機・`afterEach(vi.restoreAllMocks)` 徹底（`No. 466, 467, 489`: `R1-05, R1-06` 再発防止）**:
   - Container / Page 等の親テストで直下の子コンポーネントに `vi.spyOn` を適用する際は、必ず `.mockImplementation(() => null)` を徹底して子・孫のレンダリング、子 `data-testid` 探索、および子側タイマー（`setTimeout` 等）の巻き込みを根絶し、Props・コールバック配線のみを検証すること。
   - 非同期初期化を伴う Hook / Provider UT では、フォールバック分岐を検証する前に `waitFor` で初期設定（`getSetting` 等）や認証状態（`getAuthState` 等）の安定完了を待機すること。
   - `vi.spyOn` を使用する全テストファイルの冒頭（`describe` 先頭等）に `afterEach(() => { vi.restoreAllMocks(); })` を配置し、アサーション失敗時を含めスパイ復元漏れを防ぐこと。
4. **`tsconfig.app.json` による `test/` 常時型検査、Playwright ワークツリー排他ポート分離・`isReady` 待機、および境界・競合モック条件一致（`No. 465, 479, 481, 482, 485, 488`: `R1-04, R1-18, R1-20, R1-21, R1-24` 再発防止）**:
   - `tsconfig.app.json` の `"include"` に `"src"` と `"test"` の双方を常時維持して E2E モックや Repository 戻り値型変更（`ChapterSummary` と `ChapterRecord` の `bodyHtml` 欠落による乖離等）を `npm run typecheck` で即時検知し、サマリー配列の実体値（`byteSize > 0`）と `getChapter` による本文長（`bodyHtml.length > 0`）の双方でアサートすること。
   - `playwright.it.config.ts` / `playwright.vrt.config.ts` は `process.cwd()` の FNV-1a ハッシュ（`computeWorkspacePort`）によるワークツリー固有ポートと `reuseExistingServer: false` で並行ワークツリー実行時のポート競合・別サーバー誤接続を防ぐこと。
   - 全 `page.goto(...)` および `page.reload()` の直後には、DOM 探索や操作に先立ち必ず `waitForServicesReady(page)`（`window.__yommyServices?.isReady === true`）の待機を義務付けること。
   - 境界・競合テスト（`syncEngine.test.ts` の `deletedNovels` マップ等）のモックデータでは、対象エンティティ ID・現行分岐条件（`createdAt > deletedAt` 等）・`Date.now()` 相対時刻を一致させ、対象外キーや旧条件による分岐空振りを防ぐこと。
5. **PR クローズ前 1対1 仕様・契約・双方向トレーサビリティ完全照合（`No. 463, 464, 471, 478, 480, 486, 487`: `R1-02, R1-03, R1-10, R1-17, R1-19, R1-25, R1-26` 再発防止）**:
   - 実装完了後（PR クローズ前）は、変更モジュールの Hook Options / Result 型（`GoToChapterOptions` や WebView インポート DI 契約等）、`docs/specs/db-schema.md` の状態遷移・削除契機、公開型名、および `docs/specs/requirements.md`（`SYS-REQ-xx`）と機能別仕様書（`AC-xx` / `related_specs` / `related_tests`）の双方向対称性を 1対1 で漏れなく照合すること。

### 3.11 連続スクロール実ブラウザレイアウト計測・Push/Pull 対称マージ・一覧フック離脱保護・テスト完全分離/IT 決定的待機・正本/台帳トレーサビリティ規約（v1.3 Kaizen）

Milestone `v1.3`（Issue `#371`, `#375`, `#384`, `#385〜#388`）で検出された実ブラウザ連続スクロール計測誤差・Push/Pull マージ非対称・一覧フックアンマウント漏れ・テスト分離/IT 待機・正本/台帳同期の不備（`No. 491〜545`）を再発防止するため、以下を実装・テスト標準として義務付けます。

1. **連続スクロール実ブラウザレイアウト計測・`chapterIndex` 再計測依存配列・`updateBookmark` DB 時刻同期（`No. 503, 505, 513, 525`: `R1-20` 再発防止）**:
   - 横書き（`horizontal-tb`）および縦書き連続スクロール（`scroll`）において、スクロール対象内側コンテナ（`reader-content` 等）へ不要な `h-full` を強制して子要素上下マージン（`my-6` 等）のマージン相殺や固定高コンテナ超過（`scrollHeight > clientHeight`）を引き起こさないこと（縦書き時のみ `h-full w-full`、横書き時は `w-full` とし、1 画面短文 `maxScroll <= 0` 自動完了を実ブラウザ Playwright IT で検証すること）。
   - キャッシュ済みエピソード間遷移（`TR-05`）では `<ReaderView>` がアンマウントされず同一 `bodyHtml` / `initialScrollProgress` で話数のみ変化するケースがあるため、組版・短文計測 `useEffect` および初期スクロール位置復元 `useEffect` の依存配列に必ず `chapterIndex` を含めること。
   - `useReader` の `updateBookmark` 実行後は `new Date().toISOString()` の別生成（`T_mem > T_db` スキュー）を避け、`novelRepository.getNovelById` の DB 実値へ同期（`await` 後の `isMountedRef.current` ガード維持）し、`Date.parse` を用いる時刻比較には `Number.isFinite` / `Number.isNaN` による `NaN` 境界ガードを設けること。
2. **クラウド同期 Push/Pull 対称マージ・データ型整合（`No. 504, 511`: `R1-18` 再発防止）**:
   - `SyncEngine.mergeNewNovel` / `mergeExistingNovel` / `buildMergedSyncNovels` の双方向マージ処理では、Pull 側と Push 側の双方で同一のビジネス不変条件（`mergedTotalChapters > winner.totalChapters` かつ勝者が旧最終話末尾到達済みなら `winner.totalChapters + 1`・`progress = 0.0` へ自動進行、かつ勝者の `lastReadAt` を維持）を対称実装し、片側経路欠落による旧最終話末尾へのしおり張り付きを防止すること。
   - `SyncNovelData` 等へ後方互換オプショナルフィールドを追加する際は、旧形式（`undefined`）のフォールバック規則（別話数時 `0.0` vs 同一話数時ローカル進捗維持）を実装・単体テスト・設計正本（`architecture.md`）で 1対1 に定義すること。
3. **一覧・探索フックのアンマウント後遷移遮断 ＆ `useRef` 連打排他ガード・動的サイト表示（`No. 512, 515, 516`: `R1-13, R1-14, R1-19` 再発防止）**:
   - `useNovelSearch`・`useNovelRanking` など非同期登録＋画面自動遷移を伴うすべての Hook において、全非同期継続箇所（`finally` / `catch` / 登録済み遷移分岐を含む）を `isMountedRef.current` でガードし、画面離脱後の State 更新および遅延 `router.navigateToNovelDetail` を遮断すること（DB 保存および `syncEngine?.notifyChanged()` 自体は完遂）。
   - 同一作品の連打・多重登録抑止は React State のクロージャ参照に頼らず作品単位の `Set<string>` ref（`addingWorkIdsRef` 等）で同期判定・`finally` 解放を行うこと（異なる作品の並行追加は維持）。また複数サイト対応画面（`SearchPage` 等）の初期案内文は選択サイト定数（`SEARCH_SITES` 等）から動的に出し分け、特定サイト名のハードコードを排除すること。
4. **親テスト `.mockImplementation(() => null)` 全件分離・`act(...)` 警告ゼロ・楽観更新後の DB 永続化待機・静的配信境界防御（`No. 502, 506, 507, 517〜521, 523, 526, 527, 545`: `R1-02〜04, R1-15, R1-16, R1-21` 再発防止）**:
   - 親コンポーネント UT で直下の子 React コンポーネントへ `vi.spyOn` を適用する際は全ファイル・全箇所で `.mockImplementation(() => null)` を徹底し、非同期 Hook UT では `waitFor` / `await act(async () => ...)` 収束により全テスト実行時の React `not wrapped in act(...)` 警告 **0 件** および実時間 `setTimeout` 排除（`updateSyncMetadata` 等の決定的更新）を義務付けること。`vi.spyOn` を使用する全テストファイル（`scripts/*.test.ts` を含む）へ `afterEach(() => { vi.restoreAllMocks(); })` を統一配置すること。
   - Playwright IT では初回 `page.goto("/")` を含む全 `goto` / `reload` 直後に `waitForServicesReady(page)` を呼び出し、さらに設定変更等の楽観 UI 更新後に `page.reload()` / `page.goBack()` を行う場合は `isUpdating` 解除（`toBeEnabled()`）および `expect.poll` による DB 反映確認（遅延モック時はバックエンド到達ゲート確認含む）を挟むこと。また仕様書で E2E 対象と宣言した `AC-xx` は実テストへ漏れなく実装し、`serve-storybook.mjs` 等のテスト支援 HTTP サーバでも先頭セパレータ除去・`path.resolve`・`path.relative` による厳格なディレクトリ境界遮断（`403 Forbidden`）を実装すること。
5. **正本・スキル・PR テンプレート・バグ台帳の双方向トレーサビリティと厳格分類（`No. 491〜495, 500, 501, 508〜510, 514, 522, 524, 528〜544`: `R1-01, R1-06〜12, R1-17, R1-22〜24` 再発防止）**:
   - 開発ルール変更・機能追加時は、① ガイドライン（`workflow.md` / `testing.md`）・PR テンプレート・AI スキル要約（`lint:okf` チェック・Track A/B・`version` エスカレーション条件）、② `requirements.md`（§3/§4/tags）・`screen-transitions.md`（`SCR`/`TR`/`SCN`）・各正本仕様書（`Props` 表・Hook 契約・`AC`・`related_tests`）・`docs/index.md` の双方向一致、③ アーカイブ移動後の `changes/archive/` パス参照更新（JSDoc・台帳含む）を一体で同期すること。
   - バグ記録台帳（`bug-and-handover-log.md`）には `main` 統合後の実在・祖先確定 SHA のみを記録し、原因分類 `D` は `docs/specs/` 仕様書の修正を伴う不備のみに厳格限定して設計同期コミット SHA を併記（ドキュメント/スキル/テストのみ是正は `L` 等へ分類）するとともに、Markdown 表末尾の列数崩れ（余剰 `|`）を残さないこと。

### 3.12 非同期スケジューラ例外保護・書込確定後分岐・sql.js 外部キー保持・ダーク配色 VRT・横断正本同期規約（v1.4 Kaizen）

Milestone `v1.4`（Issue `#394`, `#395`, `#408`, `#409〜#412`）で検出された非同期スケジューラ DB 例外/割込競合・`sql.js` 外部キー制約初期化・リーダー次話遷移時 `NEW` 残留・ダーク配色 VRT 欠落/テスト分離/確定祖先 SHA 記録の不備（`No. 546〜585`）を再発防止するため、以下を実装・テスト標準として義務付けます。

1. **非同期スケジューラ／ワーカーの DB 例外保護・`upsert` 書込確定後の `cancelled` / `superseded` vs `preempted` 分岐・手動呼び出し `enqueue` の `.catch()` 保護（`No. 555〜558, 561〜563, 565`: `R1-01, R1-02, R1-11` 再発防止）**:
   - `CacheScheduler` 等のバックグラウンドワーカー（`runUpdateStep` / `kickWorker`）は、外部通信だけでなく前後の DB 参照・保存処理（`novelRepository.getNovelById` / `upsertNovelWithToc`）を含めて `try / catch` で保護し、1 作品の DB 例外でワーカーループ（`workerRunning`）停止や Unhandled Rejection（UI 進捗表示の固着）を起こさず進捗加算して次作品へ継続すること。
   - `upsertNovelWithToc` 等の DB 書込完了後は中断要因を厳密に区別し、`disposed`・`activeAbortReason === "cancelled"`・`activeUpdateSupersededByRefresh`（同一作品の単体 `refreshNovelIndex` 等による上書き）の場合のみ後続処理を打ち切る一方、他優先度割込（`"preempted"`）時は書込確定済みデータを再キュー投入（重複通信）せず `emitNovelUpdated` と `advanceUpdateProgressAfterStep` を完遂すること。
   - リスナー再入（`syncActiveBatchesStatus` / `emitNovelUpdated` コールバック内からの `cancelAllTasks`・`cancelNovelTasks`・`refreshNovelIndex`・`dispose`）に備え、状態確定をリスナー通知前に実行し通知直後にも停止・キャンセルガードを配置すること。また UI 側から `void checkUpdates(true)` 等で呼ばれる手動エンキュー経路にも自動経路と同等の `catch` 保護を徹底すること。
2. **`sql.js` `exportBinary()` 後の `PRAGMA foreign_keys = ON` 再設定と UT での同一 DB Repository 注入（`No. 559, 560` 再発防止）**:
   - `InMemoryDatabaseAdapter.exportBinary()`（`sql.js` `db.export()`）は内部 DB 接続を再初期化して `PRAGMA foreign_keys` を既定 `OFF` へ戻すため、エクスポート直後に必ず `this.db.run("PRAGMA foreign_keys = ON;")` を再実行し `ON DELETE CASCADE` と外部キー制約を常時有効に維持すること。
   - 単体テストでも実 DB インスタンスを注入するテストでは関連 Repository（`queueRepository` 等）を同一 DB から生成して注入し、外部キー不整合の潜在隠蔽を防ぐこと。
3. **リーダー内次話遷移（`goToChapter`）時の `clearNewUpdate` 同期（`No. 564`: `R1-15` 再発防止）**:
   - リーダー（`SCR-03`）閲覧中にバックグラウンド更新等で新着話が追加され `hasNewUpdate: true` となった後、`useReader.goToChapter` でそのまま新着話へ遷移し本文表示・既読更新を完了した際は、`lastGoToChapterIndexRef` による `loadInitialData` スキップ経路に依存せず `isMountedRef.current` ガード付きで `novelRepository.clearNewUpdate` と `hasNewUpdate = false` State 同期を完遂し、作品詳細未経由での本棚直接復帰時に `NEW` バッジが残留する不整合を防止すること。
4. **OS ダーク配色対応 UI の `vrt-dark` VRT 網羅・親テスト全直下子分離＆ `ServiceProvider` 初期化収束・相対タイムライン（`T1 < T2 < now`）・IT Promise ラッチ決定論化（`No. 567〜571`: `R1-12, R1-14, R1-16, R1-17, R1-23` 再発防止）**:
   - `@media (prefers-color-scheme: dark)` 等で OS ダーク配色へ連動する UI コンポーネントでは、対象 Storybook Story に `tags: ["vrt-dark"]` を付与し、`test/vrt/vrt.spec.ts` の `page.emulateMedia({ colorScheme: "dark" })`（`finally` で `"light"` 復元＋孤児検知ガード登録）によるライト/ダーク双方の VRT 検証を必須とすること（既存の未付与 `dark:*` コンポーネント群は新規追加・改修時に段階適用し、無関係コンポーネントへの一括付与でスナップショット差分を肥大化させないこと）。
   - 親・Container 単体テスト（`App.test.tsx`, `WebViewImportContainer.test.tsx` 等）では新規・既存を問わず**全テストケース**で直下子コンポーネントへ `.mockImplementation(() => null)` スパイ（`spyAllAppChildren()` 等の共通ヘルパー化を推奨）および `ServiceProvider` 非同期初期化の `waitFor` 完了待機を適用すること。
   - 時間比較 UT の固定カレンダー未来日付（Time-bomb）を排して `Date.now()` 基準の過去方向相対タイムライン（`T1 < T2 < now`）に統一し、Playwright IT の固定 `setTimeout`・未使用 DB 取得・`if (box)` 暗黙スキップを明示的 Promise ラッチおよび `expect(box).not.toBeNull()` へ置換すること。
5. **多段階優先度変更時の全正本横断同期・`status: "Review (#N)"` 徹底・Squash マージ確定後祖先 SHA のみ台帳記録（`No. 546〜554, 566, 572〜585`: `R1-03〜10, R1-13, R1-18〜22` 再発防止）**:
   - スケジューラ優先度追加や横断的契約変更時は `docs/specs/` 全冊（`db-schema.md` 状態遷移・`architecture.md`・`features/*.md`・`screen-transitions.md` の `TR` / `AC` / `SCN` / `related_tests`）を横断検索して同期漏れを根絶し、原因 `D` 同期修正を行った正本は Step 3 完了前まで `status: "Review (#N)"` を維持すること。
   - `bug-and-handover-log.md` への SHA 記載は Squash マージ完了後に `git merge-base --is-ancestor <SHA> origin/main` を満たす確定祖先 SHA のみとし（マージ前の一時コミット SHA を残さない）、原因 `D` への `設計同期コミット：<SHA>` 併記およびテーブルセル内パイプ記号（`|`）禁止を徹底すること。

### 3.13 StrictMode 初期化隔離・2段階同期調停・リーダー初期競合窓保護・決定論テスト徹底規約（v1.5 Kaizen）

Milestone `v1.5`（Issue `#418`, `#426`, `#427〜#433`）で検出された `<React.StrictMode>` 初期化競合・2 段階クラウド同期の調停/暫定保護漏れ・リーダー初期ロード窓とモード切替での競合判定不整合・実時間タイマー/未来日付残存・親 UT 分離漏れ・IT 決定論化/台帳運用の不備（`No. 587〜656`）を再発防止するため、以下を実装・テスト標準として義務付けます。

1. **`ServiceProvider` の `await` 後アンマウント遮断・`dispose()`/`useMemo` 安定化および `App.tsx` `TR-13` 終了ガード（`No. 609, 610, 616`: `R1-16, R1-28` 再発防止）**:
   - `ServiceProvider` 等の非同期 DB / リポジトリ初期化では、各 `await`（ネイティブ SQLite・インメモリ DB・スキーマ初期化）直後に必ず `if (!isMounted) { await safeCloseDatabaseAdapter(adapter); return; }` を配置して生成済みアダプタを安全にクローズしつつ旧インスタンスからの `ownedCacheSchedulerRef` 登録・`window.__yommyServices` 上書き（Split-Brain DB）を遮断し、再初期化時は旧 `CacheScheduler` を `dispose()` して作り直すこと。あわせて `App.tsx` 等から渡す `services` オブジェクトは `useMemo` で参照を安定化すること。
   - `App.tsx` の `TR-13` 2 回バックキー終了（`flushDebouncedPush` 最大 2 秒待機）では、コンポーネント共有 `useRef` ではなく `useEffect` ローカル変数（`isEffectActive`, `isExiting`, `exitFlushTimer`, `resolveExitFlushTimeout`）で状態管理し、3 回目押下による多重 Push / `exitApp()` およびアンマウント・ルーター差替時の残留ロック・タイマー漏れ（クリーンアップでのタイマー解除＋保留 Promise 即時解決）を確実に防止すること。
2. **`SyncEngine` 2 段階同期調停・暫定保護（`out_of_range_provisional` vs `reader_conflict`）・`flushDebouncedPush` 単一 Push・`pushFile` 失敗時通知（`No. 587, 589, 592, 595〜598, 611〜615, 617, 623, 624`: `R1-01, R1-02, R1-05, R1-14, R1-15, R1-17, R1-29` 再発防止）**:
   - `pendingConflictBookmarks` には登録種別（`reader_conflict` / `out_of_range_provisional`）を持たせ、範囲外暫定保護は **Stage 2 失敗時は保護を維持** し、`local.lastReadAt > pending.lastReadAt` となった際の Stage 2 `isOlderThanLocal`・Stage 1 非アクティブ LWW・`buildMergedSyncNovels` の各経路で精算解除し、古いリモート値での Drive 上書き巻き戻しを根絶すること。
   - 実行中 Stage 2 への後続 `pullAndMerge()` / `sync()` 合流では `inFlightStage2NovelIds` スキップによる早期解決を避け、`Map<string, Promise<boolean>>`（`inFlightStage2Tasks`）で進行中 Promise を追跡して完了待機すること（`runExclusive` 待ち中の `AbortSignal` 競合・`pushFile` 失敗時の `finally` 通知＆ Stage 2 起動・Stage 1 Tombstone 削除件数の `appliedLocalChangesCount` 加算・`lastPullCompletedAt` の Stage 1 完了直後更新を含む）。
   - `visibilitychange -> "hidden"` のリスナー登録順に依存させず、`useReader` 側はローカルしおり保存のみを担当し、`SyncEngine.flushDebouncedPush()` が `debounceTimer` を先行クリアした上で `await activeReaderHandler.flushPendingBookmark()` を待機して単一 Push に収束させること。また範囲外目次補完は `CacheScheduler.refreshNovelIndex` を経由して優先度調停に統一すること。
3. **`useReader` 初期ロード窓保護・`scrollRestoreKey` 同値再復元・非競合反映／`"keep"` 解決の書込完了後順序（`No. 588, 591, 600〜603, 619〜622, 625, 626`: `R1-03, R1-06, R1-12, R1-13` 再発防止）**:
   - 基準時刻（`sessionBaselineLastReadAtRef`）や `novelId` 切替・設定読込の完了前に到達した Pull Stage 1 は、既定 `"paged"` / 初期進捗 `0` と比較して偽陽性競合・`"scroll"` 永久デッドロックを起こさないようバッファし、非 newer なリモート候補は即時 `"apply"`、初期化完了・モード切替・`goToChapter` 時に保留競合を必ず再評価・解除すること。
   - 同一話 `"move"`（in-place 復元）や非競合同期で `remoteScrollProgress === initialScrollProgress` となる境界に備え、`ReaderView` の復元 `useEffect` 依存配列に明示トークン（`scrollRestoreKey`）を含めること。
   - 非競合サイレント自動反映（`persistSilentSameChapterBookmark`）では「`updateBookmark` → `updateSyncMetadata({ lastReadAt })` → `clearPendingConflictBookmark`」（`notifyChanged()` は呼ばない）、競合 `"keep"` 解決では「DB 保存完了（`updateBookmark` → `updateSyncMetadata`）→ `clearPendingConflictBookmark` → `syncEngine.notifyChanged()`」の順序を厳守し、書込前の保護解除や通知先行による競合・巻き戻しを遮断すること。
4. **全テストでの実時間 `setTimeout`・間接未来日付排除と `*Page.test.tsx` 完全親子分離（`No. 599, 604, 628〜633`: `R1-18, R1-32, R1-33, R1-37` 再発防止）**:
   - 単体テストでは実時間スリープ待機（`setTimeout(r, 10)` 等）および固定未来日（`"2099-12-31"`）・間接未来相対時刻（`deletedAt + 10000` 等を含む `Date.now() + Δ`）を禁止し、Fake Timers・明示的 Promise ラッチ・過去方向相対タイムライン（`T1 < T2 < now`）へ統一すること。
   - 全 `*Page.test.tsx`・Container UT を含む親コンポーネント単体テストで直下子 `.mockImplementation(() => null)` と `<ServiceProvider>` 初期化 `waitFor` 収束を徹底し、新規・改修の OS ダーク配色 UI には `tags: ["vrt-dark"]` を付与すること。
5. **結合テストの起動時同期収束・仮想時計ベースライン・受入条件実体検証・台帳 SHA 機械検証（`No. 605〜608, 618, 627, 634〜656`: `R1-04, R1-07〜11, R1-19〜27, R1-30, R1-31, R1-34〜36, R1-38` 再発防止）**:
   - `SCN-05` 等の仮想時計 IT では導入直後にベースライン Pull 同期を完了させ（後方時刻ズレ分岐での誤発火防止）、`hidden` 移行や `TR-13` 終了フラッシュ検証では起動時自動 Pull および `flushDebouncedPush()` 完了を `expect.poll` で待機してからモック切替・アサートを行うこと（非発動確認も `authCheckCount === authCheckResolvedCount` 待機後に `pullCount` 不変を検証）。
   - 正本仕様書で E2E 検証対象と宣言した `AC-xx`（`AC-RD-32` の `inert`/`Tab` トラップ、`AC-ST-07`、`AC-NR-05`、`AC-WV-01`/`03` 等）は実体アサーションを漏れなく実装し、`SCN-03` 等の固定カレンダー日付も相対タイムラインへ統一すること。
   - PR 記述・正本更新時は廃止済みメソッド名・旧クールダウン表記（`5分`）・`PR #N` 欠落・`related_specs` 双方向非対称を横断点検し、バグ台帳へ記録する全コミット SHA は Squash マージ確定後の `git merge-base --is-ancestor <SHA> origin/main` 機械検証を通過したもののみ（Step 2 是正 PR 記録は Step 3 補記と明記）とすること。

---

## 4. TDD サイクルとコミット規約

### 4.1 Red → Green → Refactor の手順とコミット証跡

TDD の実践を Git 履歴から客観的に監査できるよう、各ステップで個別にコミットを刻みます。

| ステップ        | コミットメッセージ例                                                | コミット時点の状態と検証内容                                                                                           |
| :-------------- | :------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------- |
| **1. Red**      | `test(parser): カクヨム小説本文のルビ抽出テストを追加（Red）`       | テストコード（およびフィクスチャ/Story）のみ追加。対象 UT を実行し、**未実装により期待通りの理由で失敗する**ことを確認 |
| **2. Green**    | `feat(parser): カクヨム小説本文のルビ・傍点抽出処理を実装（Green）` | テストを通す最小限の実装を追加（YAGNI 原則）。対象 UT を実行し、**全件 PASS する**ことを確認                           |
| **3. Refactor** | `refactor(parser): DOMサニタイズ処理を共通関数へ抽出（Refactor）`   | 振る舞いを変えずに可読性・型安全性を改善。対象 UT が**引き続き PASS する**ことを確認                                   |

### 4.2 テスト名・Storybook の日本語記述規約

- **Vitest テスト名（`it`）**:
  「〜すること」「〜する」等の自然な日本語で記述し、対応する受け入れ条件（`AC-xx`）があれば末尾に付記する（例: `it("ルビタグを保持したまま本文HTMLを抽出する (AC-02)", ...)`）。
- **Storybook ストーリー定義（必須チェックリスト）**:
  - [ ] **英語識別子**: エクスポート識別子は PascalCase の英語名（`export const VerticalDarkTheme: Story = ...`）とする。
  - [ ] **日本語 JSDoc**: 各 Story の直前に日本語の JSDoc コメント（ストーリーの意図・描画状態の説明）を付与する。
  - [ ] **日本語 `name` プロパティ**: `name: "縦書き・ダークテーマ"` のように、Storybook サイドバーに表示される日本語名を必ず明示する（省略時の英語自動変換に依存しない）。
  - [ ] **Portable Stories テスト連携**: 同階層の `.test.tsx` では `@storybook/react` の `composeStories` を用いて全 Story の描画および `play` 関数を実行し、Story だけで届かないエッジケース分岐を Vitest ケースとして補完する。

---

## 5. カバレッジ基準と除外ルール

### 5.1 必須基準

- **C0（Statements / Lines）**: **100%**
- **C1（Branches）**: **100%**
- **Functions**: **100%**

### 5.2 除外が許容されるケース

安易な `/* v8 ignore next */` の使用は禁止します。カバレッジ集計（`vite.config.ts` の `coverage.exclude`）から除外してよいのは以下の5点のみです：

1. 実行可能な JS コードを含まない純粋な型定義ファイル（`types.ts`, `*.d.ts`）
2. Storybook のストーリー定義ファイル自体（`*.stories.tsx`。実行検証は `.test.tsx` 側で行うため）
3. テスト環境セットアップ支援ファイル（`src/test/**`）
4. ブラウザ DOM ルートへの React 初期マウントエントリーポイント（`src/main.tsx`。結合テスト `smoke.spec.ts` で起動検証）
5. TypeScript の網羅性チェック用の到達不能分岐（`default: const _exhaustiveCheck: never = value;` 等、理由コメントを明記した場合のみ）

---

## 6. バグ記録と原因分類 `D`（設計不備）の即時同期ルール

TDD の Green/Refactor 段階、自動テスト、または独立 AI レビュー（`pr-reviewer` / `phase-final-reviewer`）において不備が検出された場合は、[docs/quality/bug-and-handover-log.md](../quality/bug-and-handover-log.md) および PR 本文に記録します（通常の TDD 初回 Red は除外し、既存実装の不備やレビュー指摘等を記録対象とする）。

### 6.1 成果物区分と原因 5 分類

- **成果物区分**:
  - `製品コード`: `src/` 配下の本番アプリケーションコード（製品バグ密度や DRE 計測の集計対象）
  - `支援成果物`: テストコード、Storybook、HTML フィクスチャ、モック、CI/設定ファイル等
- **原因分類コード（5分類）**:
  - **`L` (Logic)**: 条件式・アルゴリズム・セレクタ抽出等のロジック誤り
  - **`S` (State)**: React State・キャッシュ状態・しおり位置等の状態遷移誤り
  - **`D` (Design)**: 仕様・設計書の誤認、インターフェース契約や DB スキーマとの不一致、設計考慮漏れ
  - **`B` (Boundary)**: 空文字、0件、長大テキスト、不正 HTML、特殊文字等の境界値・エッジケース考慮漏れ
  - **`A` (Async)**: 非同期競合（Race Condition）、レートリミット制御、AbortController 未連携、二重実行防止漏れ

### 6.2 【最重要】原因分類 `D` の設計書即時同期義務

不備の原因が **`D`（設計・仕様不備）** に該当する場合、**コードやテストだけを修正して終わらせることは厳格に禁止**します。

1. 必ず対応する `docs/specs/` 配下の設計書（**App 全体正本、および進行中の差分仕様 `docs/specs/changes/issue-XX-*.md` の双方**）も同一 PR 内で修正し、設計と実装の 1 対 1 整合を回復させる。
2. バグ記録の是正内容欄には、**コード修正コミットと設計書修正コミットの双方** を明記する。
