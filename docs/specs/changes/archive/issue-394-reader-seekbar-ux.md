---
type: spec-delta
title: "リーダーのページシークバー（RTL）の既読領域塗りつぶしと視認性・操作性改善の設計"
description: "Issue #394 に対する差分仕様、ReaderBottomOverlay の RTL 既読領域塗りつぶし・コンパクトトラック/ツマミ装飾・OS ライト/ダーク連動・境界/無効状態定義、テスト計画、Sub-issue 分割計画、および実機検証計画（HO-42）。"
issue: "#394"
status: "Completed (Archived)"
updated: "2026-12-12"
tags:
  - delta
  - reader
  - bottom-overlay
  - seekbar
  - rtl
  - scr-03
  - ho-42
related_specs:
  - docs/specs/requirements.md
  - docs/specs/screen-transitions.md
  - docs/specs/features/reader-view.md
  - docs/quality/bug-and-handover-log.md
related_tests:
  - src/features/reader/components/ReaderBottomOverlay.test.tsx
  - test/it/scenarios/scn01-poc-vertical-reader.spec.ts
---

# 差分仕様書：リーダーのページシークバー（RTL）の既読領域塗りつぶしと視認性・操作性改善（Issue #394）

本ドキュメントは、Issue #394「`リーダーのページシークバー（RTL）の既読領域塗りつぶしと視認性・操作性改善`」に対する差分仕様、影響する App 全体正本の一覧、UT/VRT/IT テスト計画、実装 Sub-issue 分割計画、および申し送り事項（`HO-42`）・Android 実機検証計画を定義する設計書です。

---

## 1. 変更の背景・目的（Why）

- 現行 `ReaderBottomOverlay`（`src/features/reader/components/ReaderBottomOverlay.tsx`）の RTL ページシークバーは `<input type="range" dir="rtl">` に `appearance-none` と単色背景（`bg-zinc-200 dark:bg-zinc-700`）を適用しているため、視覚的には灰色の線と緑の点（ツマミ）のみに見え、1ページ目（右端）から現在ページまでどこまで読み進めたか（既読領域）が直感的に把握しづらい。
- 縦書き右綴じ（RTL）に合わせて右端（1ページ目）から現在ページ（ツマミ中心）までの既読領域をツマミと同じエメラルド系アクセント色で塗りつぶすとともに、ライト／ダークモード双方での視認性と、実機で掴みやすいツマミの装飾・24px タッチ領域による操作性を改善する。
- **リリース種別**: **Track A**（GitHub Milestone `Milestone v1.4 (Reader Seekbar UX & Background Update Check Queue)` / `v1.4.0` 向け。本 Issue では `package.json` の `version` を更新しない）。
- **対象外スコープ（今回やらないこと）**:
  - 進捗パーセンテージ表示や両端ラベル（「最初」「最後」等）などの追加情報要素の新設（シークバーの視認性・操作性改善のみに絞る）。
  - トラック上の目盛りドット追加。
  - 連続スクロールモード時のシークバー表示追加。
  - `ReaderBottomOverlayProps` 契約および親コンポーネント（`ReaderPage`）からの Props 配線の変更。

---

## 2. 仕様・設計の差分（What Changes）

Step 1 の合意事項に基づき、以下の設計差分を定義します（SQLite スキーマおよび 3 層インターフェース契約の変更はありません）。

### 2.1 対象コンポーネント・Props 契約（変更なし）

- 対象コンポーネント: `src/features/reader/components/ReaderBottomOverlay.tsx`（`effectivePagingMode === "paged"` 時のみ表示）および補助スタイル `src/index.css`
- `ReaderBottomOverlayProps`（`isOpen`, `chapterIndex`, `totalChapters`, `isLoading`, `activeTab`, `onPrevChapter`, `onNextChapter`, `onSelectTab`, `effectivePagingMode`, `currentPage`, `totalPages`, `onPageChange`）および親 `ReaderPage.tsx` との配線契約は変更しない。

### 2.2 既読領域進捗率（RTL）の算出ロジックと境界値

`ReaderBottomOverlay.tsx` 内のモジュールプライベート純粋算出（`eslint.config.js` の `react-refresh/only-export-components` 対象外としてコンポーネントファイル内に閉じて保持）により以下を算出します：

```ts
const isSeekbarDisabled = totalPages <= 1 || isLoading;
const seekbarProgressPercent =
  totalPages > 1
    ? Math.min(100, Math.max(0, ((currentPage - 1) / (totalPages - 1)) * 100))
    : 0;
```

| 状態 / 境界ケース  | 条件                                                         | 塗りつぶし幅（右端起点）    | 全体半透明 (`opacity-40`) | 操作可否 (`disabled`) |
| :----------------- | :----------------------------------------------------------- | :-------------------------- | :------------------------ | :-------------------- |
| **1ページ目**      | `totalPages > 1`, `currentPage === 1`, `!isLoading`          | `0%`（右端、既読塗り幅 0%） | なし                      | 有効                  |
| **中間ページ**     | 例: `totalPages === 5`, `currentPage === 2`, `!isLoading`    | `25%`（右端から左へ 25%）   | なし                      | 有効                  |
| **最終ページ**     | `totalPages > 1`, `currentPage === totalPages`, `!isLoading` | `100%`（左端まで全塗り）    | なし                      | 有効                  |
| **単一ページ**     | `totalPages <= 1`（`0` 含む）                                | `0%`                        | あり（`opacity-40`）      | 無効（`disabled`）    |
| **通信中**         | `isLoading === true`, `totalPages > 1`                       | 現在ページの進捗率を保持    | あり（`opacity-40`）      | 無効（`disabled`）    |
| **範囲外入力保護** | `currentPage < 1` / `currentPage > totalPages`               | `0%` / `100%` へクランプ    | 条件に準拠                | 条件に準拠            |

### 2.3 レイヤード DOM 構造・サイズ・レイアウト契約（コンパクト重視）

Tailwind の OS ライト／ダーク連動トークン（`tailwind.config.js` 既定 `darkMode: 'media'`）をそのまま活かし、かつ Vitest UT・Storybook VRT（1280px / 375px）・Playwright IT で決定論的に検証可能とするため、**「装飾トラック＆既読塗り層」の上に「透明なネイティブ `<input type="range" dir="rtl">`」を重ねるレイヤード構造** を採用します。

- **既読塗り幅とツマミ中心の幾何学的整合性**: 幅 $W \ge 16\text{px}$ のスライダーにおいて幅 `16px` のツマミ領域は右端起点で $[p(W-16),\, p(W-16)+16]$ となるため、右端起点 `width: p * 100%`（$pW$）は任意の $p \in [0, 1]$ で常にツマミ幅内に収まり、1ページ目（`0%`）のはみ出しゼロおよび最終ページ（`100%`）の未塗り隙間ゼロを保証します。
- **サイズ（コンパクト重視）**: オーバーレイ縦幅増加を抑え、トラック高さ `6px`（`h-1.5`、Step 1 合意 `6〜8px` 範囲内・丸端）、ツマミ `16px` 円形、縦タッチ領域 `24px`（`h-6`）で中央配置します。
- **DOM 親子階層（必須構造）**: `reader-page-seekbar-track-wrapper` の直下に装飾トラック（`reader-page-seekbar-track`）と透明スライダー（`reader-page-seekbar` `<input>`）を並列配置し、既読塗りつぶしバー（`reader-page-seekbar-fill`）は **`reader-page-seekbar-track` の子要素としてネスト配置** します（`fill` の `top-0 bottom-0` を `6px` トラック内に閉じ込め、`overflow-hidden` による丸端クリップおよび `pointer-events-none` を確実に効かせるため）：

```tsx
<div data-testid="reader-page-seekbar-track-wrapper" className="...">
  <div data-testid="reader-page-seekbar-track" aria-hidden="true" className="...">
    <div
      data-testid="reader-page-seekbar-fill"
      data-progress={String(seekbarProgressPercent)}
      className="..."
      style={{ width: `${seekbarProgressPercent}%` }}
    />
  </div>
  <input data-testid="reader-page-seekbar" type="range" dir="rtl" ... />
</div>
```

| 要素 / `data-testid`                | 区分           | タグ・属性・Tailwind クラス契約                                                                                                                                                                                                                                                                                                                                                                                                                               |
| :---------------------------------- | :------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reader-page-seekbar-section`       | 既存維持       | `<div data-testid="reader-page-seekbar-section" className="px-3 pt-2.5 pb-0 max-w-4xl mx-auto w-full flex flex-col gap-1">`                                                                                                                                                                                                                                                                                                                                   |
| `reader-page-seekbar-label`         | 既存維持       | `<span data-testid="reader-page-seekbar-label">`（`{currentPage} / {totalPages} ページ`）                                                                                                                                                                                                                                                                                                                                                                     |
| `reader-page-seekbar-track-wrapper` | 新設           | `<div data-testid="reader-page-seekbar-track-wrapper">` に `relative flex items-center h-6 w-full` を適用し、`isSeekbarDisabled` 時のみ `opacity-40` を一括付与する（`<input>` 側の重複 `disabled:opacity-40` は除去して二重半透明を防止。フォーカス/ドラッグ時のハローがクリップされないよう `overflow-hidden` は付与しない）。                                                                                                                              |
| `reader-page-seekbar-track`         | 新設           | `<div data-testid="reader-page-seekbar-track" aria-hidden="true">` に `pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-700 overflow-hidden` を適用（未読レール）。                                                                                                                                                                                                                                |
| `reader-page-seekbar-fill`          | 新設           | `<div data-testid="reader-page-seekbar-fill" data-progress={String(seekbarProgressPercent)}>` に `absolute right-0 top-0 bottom-0 rounded-full bg-emerald-600 dark:bg-emerald-500` および `style={{ width: `${seekbarProgressPercent}%` }}` を適用（右端起点の既読塗りつぶしバー）。                                                                                                                                                                          |
| `reader-page-seekbar`               | 既存維持＋改修 | `<input type="range" data-testid="reader-page-seekbar" dir="rtl" min={1} max={totalPages} value={currentPage} disabled={isSeekbarDisabled} onChange={(e) => onPageChange?.(Number(e.target.value))} aria-label="ページ位置シークバー" aria-valuetext={`${currentPage} / ${totalPages} ページ`} className="reader-seekbar-input relative z-10 w-full h-6 m-0 bg-transparent appearance-none cursor-pointer disabled:cursor-not-allowed focus:outline-none" />` |

### 2.4 ツマミ装飾・フィードバック・OS ライト／ダーク連動 CSS 仕様（`src/index.css`）

`src/index.css` の `@layer components` に `.reader-seekbar-input` を定義し、Chromium/WebView/Blink（`::-webkit-slider-runnable-track` / `::-webkit-slider-thumb`）および Firefox/Gecko（`::-moz-range-track` / `::-moz-range-thumb`）の双方へ一貫適用します。

- **OS ライト／ダーク連動（`@media (prefers-color-scheme: dark)`）配色トークン**:
  - **ライトモード**: ツマミ背景 `#059669`（`emerald-600`）、枠線 `2px solid #ffffff`（白）、軽い影 `0 1px 3px 0 rgb(0 0 0 / 0.25), 0 1px 2px -1px rgb(0 0 0 / 0.2)`、強調ハロー `rgb(5 150 105 / 0.28)`
  - **ダークモード**: ツマミ背景 `#10b981`（`emerald-500`）、枠線 `2px solid #18181b`（`zinc-900`）、影同上、強調ハロー `rgb(16 185 129 / 0.35)`
- **寸法・垂直中央配置**:
  - ツマミは `width: 16px; height: 16px; box-sizing: border-box; border-radius: 9999px;` とする。
  - `::-webkit-slider-runnable-track` を `height: 6px; background: transparent; border: none;` とし、`::-webkit-slider-thumb` には `-webkit-appearance: none; appearance: none; margin-top: -5px;`（`(6 - 16) / 2 = -5px`）を指定してトラック垂直中央へ厳密配置する。
  - `::-moz-range-track` は `height: 6px; background: transparent; border: none;` とし、`::-moz-range-thumb` は同一サイズ・枠線・影を適用（Gecko がトラック中央へ自動配置）。
- **ドラッグ・フォーカス時のみ控えめに強調（`:not(:disabled)` 限定、`:hover` 過剰装飾なし、目盛りドットなし）**:
  - `.reader-seekbar-input:not(:disabled):active::-webkit-slider-thumb` / `::-moz-range-thumb`: `transform: scale(1.15);` および 4px 控えめハロー `box-shadow` を適用する。
  - `.reader-seekbar-input:not(:disabled):focus-visible::-webkit-slider-thumb` / `::-moz-range-thumb`: `<input>` 本体の `focus:outline-none` 下でもキーボードフォーカスが明確に視認できるよう 3px フォーカスリング `box-shadow` を適用する。
  - トランジションは `transition: transform 120ms ease-out, box-shadow 120ms ease-out;` とし、VRT 時は `animations: "disabled"` により決定論的に描画される。

### 2.5 影響を受ける正本仕様書一覧と新規受入条件

| 正本仕様書                                                                       | 区分         | 変更概要                                                                                                                                                                                                                                                                                                              |
| :------------------------------------------------------------------------------- | :----------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/specs/features/reader-view.md](../../features/reader-view.md)              | App 全体正本 | ・§1・§2 に Issue #394 改修内容を反映<br>・§3.4 `ReaderBottomOverlay` 最上段シークバー仕様をレイヤード DOM 構造・RTL 進捗率式・サイズ（6px/16px/24px）・OS ライト/ダーク配色・ツマミ装飾・無効/境界状態へ拡張<br>・§6 新規受入条件 `AC-RD-37` を追加<br>・§7.1 `SCN-01` 検証ステップ 7 に既読塗りつぶし連動検証を追記 |
| [docs/specs/requirements.md](../../requirements.md)                              | App 全体正本 | ・§3.2 `SYS-REQ-11` の要件概要・受入条件 ID（`AC-RD-37`）・優先度に `v1.4` Issue #394 を反映<br>・§4 ロードマップ Mermaid 図および表に `Milestone v1.4` を追加                                                                                                                                                        |
| [docs/specs/screen-transitions.md](../../screen-transitions.md)                  | App 全体正本 | ・§1 `SCR-03` 導入時期・役割概要に `v1.4` Issue #394 シークバー UX 改善を追記<br>・§4 `SCN-01` マッピングに既読塗りつぶし検証・`AC-RD-37` を追加                                                                                                                                                                      |
| [docs/quality/bug-and-handover-log.md](../../../quality/bug-and-handover-log.md) | 品質記録正本 | ・§3 に申し送り事項 `HO-42`（完了ゲート: `Milestone v1.4 完了前`）を登録                                                                                                                                                                                                                                              |
| [docs/index.md](../../../index.md)                                               | OKF 全体索引 | ・§1 `docs/specs/changes/` ツリーに本差分仕様を登録                                                                                                                                                                                                                                                                   |

#### 新規受入条件（`AC-RD-37`）

| AC ID          | 対象機能                                                                        | 検証条件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 関連要件 / 遷移         |
| :------------- | :------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------- |
| **`AC-RD-37`** | RTL ページシークバーの既読領域塗りつぶしと視認性・操作性改善（v1.4 Issue #394） | `ReaderBottomOverlay` の縦書きページめくり時シークバー（`effectivePagingMode === "paged"`）において、① 右端（1ページ目）から現在ページまでの既読領域（`reader-page-seekbar-fill`）が進捗率 `totalPages > 1 ? clamp(((currentPage - 1) / (totalPages - 1)) * 100, 0, 100) : 0` に従って右端起点でエメラルド色（`emerald-600` / `dark:emerald-500`）塗りつぶしされること（1ページ目 `0%`、中間ページ比例幅、最終ページ `100%`）、② トラック高 `6px`（丸端・`zinc-200` / `dark:zinc-700`）・ツマミ `16px` 円形（ライト白枠 / ダーク `zinc-900` 枠＋軽い影）・縦タッチ領域 `24px`（`h-6`）のコンパクト構成でドラッグ/フォーカス時のみ控えめに強調され目盛りドットや追加ラベルを含まないこと、③ 単一ページ（`totalPages <= 1`）時は塗り `0%` ＋全体半透明（`opacity-40`）、通信中（`isLoading === true` かつ `totalPages > 1`）時は現在ページの塗り位置を保持したまま全体半透明（`opacity-40`）となること、④ `<input type="range" dir="rtl">` のセマンティクス・`aria-label`・`aria-valuetext`・`disabled`・オーバーレイ展開維持（`AC-RD-25`）を損なわないこと。 | `SYS-REQ-11` / `SCN-01` |

---

## 3. テスト計画（UT / VRT / IT の検証観点）

### 3.1 単体テスト（`src/features/reader/components/ReaderBottomOverlay.test.tsx`）

- **Portable Stories（`composeStories`）全 14 ストーリー検証**:
  - 既存 12 ストーリーに加え、新規追加する `PagedFirstPage`（`1 / 5` → `0%`）・`PagedLastPage`（`5 / 5` → `100%`）をすべて描画検証する。
- **既読領域塗りつぶし率と境界値・無効状態**:
  - `1 / 5` → `data-progress="0"`, `style.width === "0%"`
  - `2 / 5` → `data-progress="25"`, `style.width === "25%"`
  - `5 / 5` → `data-progress="100"`, `style.width === "100%"`
  - `totalPages <= 1`（`1` および `0`）→ `data-progress="0"`, `style.width === "0%"`, `reader-page-seekbar` が `disabled`, `reader-page-seekbar-track-wrapper` に `opacity-40`
  - `isLoading === true` かつ `2 / 5` → `data-progress="25"`, `style.width === "25%"` 保持, `reader-page-seekbar` が `disabled`, `reader-page-seekbar-track-wrapper` に `opacity-40`
  - 範囲外入力保護（`currentPage = 0` → `0%`, `currentPage = 10` / `totalPages = 5` → `100%`）
  - 通常有効時（`2 / 5`, `isLoading = false`）→ `reader-page-seekbar-track-wrapper` に `opacity-40` が付かず、`<input>` に重複 `disabled:opacity-40` クラスが存在しないこと
- **レイアウト・スタイル・アクセシビリティ・操作維持**:
  - `reader-page-seekbar-track-wrapper` が `h-6` を持つこと
  - `reader-page-seekbar-track` が `aria-hidden="true"`, `pointer-events-none`, `h-1.5`, `rounded-full`, `bg-zinc-200`, `dark:bg-zinc-700` を持つこと
  - `reader-page-seekbar-fill` が `right-0`, `rounded-full`, `bg-emerald-600`, `dark:bg-emerald-500` を持つこと
  - `reader-page-seekbar` が `reader-seekbar-input`, `dir="rtl"`, `aria-label="ページ位置シークバー"`, `aria-valuetext` を維持し、`change` イベントで `onPageChange` が発火すること
  - C0 / C1 / Functions 100% カバレッジを維持すること。

### 3.2 Storybook ＆ VRT（1280px / 375px）

- `src/features/reader/components/ReaderBottomOverlay.stories.tsx` へ英語 PascalCase 識別子＋日本語 JSDoc＋日本語 `name` で以下 2 ストーリーを追加する：
  - `PagedFirstPage`: `name: "ページめくり（1ページ目・0%・右端）"`（`effectivePagingMode: "paged"`, `currentPage: 1`, `totalPages: 5`）
  - `PagedLastPage`: `name: "ページめくり（最終ページ・100%・左端）"`（`effectivePagingMode: "paged"`, `currentPage: 5`, `totalPages: 5`）
- 既存 `PagedWithSeekbar`（25%）・`PagedSinglePage`（0%＋半透明）・`PagedLoading`（25%保持＋半透明）・`ScrollMode`（非表示）および `ReaderPage.stories.tsx`（`OverlayOpen`, `OverlayOpenLongTitle`, `OverlayOpenPaged` 等）を含め、`npm run test:vrt:update` で全件スナップショットを更新し、`npm run test:vrt`（1280px / 375px・孤児 0 件・`maxDiffPixelRatio: 0.001`）で視覚的整合性を検証する。

### 3.3 Playwright システム結合テスト（`SCN-01`: `test/it/scenarios/scn01-poc-vertical-reader.spec.ts`）

- 既存の `AC-RD-25` シークバー検証箇所を拡張し、以下を検証する（`AC-RD-25`, `AC-RD-37`）：
  - 1ページ目表示時に `reader-page-seekbar-track` が表示され（`toBeVisible()`）、`reader-page-seekbar-fill` が DOM に存在すること（`width: 0%` は Playwright 上で `isVisible() === false` となるため `toBeAttached()` で存在確認し、`data-progress="0"` / `width: 0%` を検証する）。
  - シークバーで 2ページ目へ移動すると `data-progress` が `"0"` より大きい進捗率（`Number(progress) > 0`）および対応する `width` へ更新され、オーバーレイが開いたまま維持されること。
  - 最終ページ（`totalPages`）へ移動すると `data-progress="100"` / `width: 100%` となり、1ページ目へ戻すと再び `data-progress="0"` へ戻ること。
  - 連続スクロールモード時はシークバー領域（`reader-page-seekbar-section`）が非表示であること。

---

## 4. 実装 Sub-issue 分割計画

設計 PR マージ後、Milestone 15（`Milestone v1.4 (Reader Seekbar UX & Background Update Check Queue)`）を継承して以下の **2 本の Sub-issue** を起票し、順次実行します。

| Sub-issue | 種別 | タイトル（案）                                                                                                               | 主な作業内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 推定規模 |
| :-------- | :--: | :--------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------: |
| **① MK**  |  MK  | `[v1.4][#394-MK] ReaderBottomOverlay の RTL ページシークバー既読領域塗りつぶし・視認性/操作性改善と UT/Storybook/VRT (#394)` | ・`src/index.css` へ `.reader-seekbar-input`（16px 円形ツマミ、白/zinc-900 枠、軽い影、active/focus-visible 強調、OS ライト/ダーク連動）を追加<br>・`src/features/reader/components/ReaderBottomOverlay.tsx` の RTL 進捗算出およびレイヤードトラック／既読バー実装（TDD Red→Green→Refactor）<br>・`ReaderBottomOverlay.stories.tsx` へ `PagedFirstPage` / `PagedLastPage` 追加<br>・`ReaderBottomOverlay.test.tsx` 拡充（C0/C1/Functions 100%）<br>・VRT 全件スナップショット更新・PASS 確認（Gate 1〜6 完了後 AI 自律マージ）                                                                                                                                                                                                                                                                                                                             | ~250 行  |
| **② IT**  |  IT  | `[v1.4][#394-IT] Playwright SCN-01 シークバー既読塗りつぶし検証の拡充・全体回帰確認および差分仕様アーカイブ (#394)`          | ・`test/it/scenarios/scn01-poc-vertical-reader.spec.ts` へ既読塗りつぶし `data-progress` / `width` 連動検証（1ページ目・2ページ目・最終ページ・1ページ目戻し）を追加<br>・Playwright IT 全シナリオ（`SCN-01`〜`SCN-07`）100% PASS 確認<br>・本差分仕様書の `status: "Completed (Archived)"` 更新と `docs/specs/changes/archive/issue-394-reader-seekbar-ux.md` への `git mv` 移動、本ファイル内相対リンクの `archive/` 階層補正（`../` → `../../`、`../../` → `../../../`）、`docs/index.md`・影響正本 3 冊（`reader-view.md`, `requirements.md`, `screen-transitions.md`）・`docs/quality/bug-and-handover-log.md` の `related_specs` を `docs/specs/changes/archive/issue-394-reader-seekbar-ux.md` へ更新、および影響正本 3 冊の `status: "Approved"` 復帰（`npm run lint:okf` PASS 確認）<br>・`Closes #394` により人間承認・マージで親 Issue クローズ |  ~80 行  |

---

## 5. 申し送り事項（Handover Items: `HO-42`）・Android 実機検証計画

[docs/guidelines/workflow.md §2.2](../../../guidelines/workflow.md#22-android-実機検証の実施判断基準と試験項目表フォーマット) の判断基準に基づき、本要望の実機検証タイミングを以下の通り決定します。

- **実施区分**: **B. Milestone 最終レビュー後に一括で実機検証を実施**（完了ゲート: **`Milestone v1.4 完了前`**）
- **判断理由**:
  - Android ネイティブ層（Java / Capacitor Plugin / WebView ブリッジ / 権限・インテント）の新設・変更を含まない。
  - 新規ハードウェアキーやカスタムジェスチャー判定（スワイプ追従計算等）の追加を伴わず、既存 `<input type="range" dir="rtl">` と標準 CSS スタイリングの視覚・操作改善に留まる。
  - RTL 塗り進捗・境界値・半透明・1280px/375px VRT・シークバー操作連動は Vitest UT・Storybook VRT・Playwright IT で決定論的に担保でき、実機確認は OS ライト／ダーク双方での視認性と 24px タッチ領域での親指ドラッグ操作感のスモーク確認（1〜2 項目）に留まるため、同一 Milestone 内の `#395` と一括で実機検証する。
- **登録する申し送り事項（[docs/quality/bug-and-handover-log.md](../../../quality/bug-and-handover-log.md) へ登録）**:

|     ID      | 申し送り事項の内容                                                                                                                                                                                                                                                 | 解決先                                           | 完了ゲート              |  状態  |
| :---------: | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------- | :---------------------- | :----: |
| **`HO-42`** | Android 実機（OS ライト／ダーク双方）でのリーダー下部オーバーレイ RTL ページシークバー既読領域塗りつぶし視認性（1ページ目・中間・最終ページ・単一ページ無効半透明）、ツマミ白枠/ダーク枠のコントラスト、および 24px タッチ領域での親指ドラッグ操作感のスモーク確認 | Milestone `v1.4` 実機一括検証（#395 と一括実施） | Milestone `v1.4` 完了前 | `Open` |
