import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi } from "vitest";
import { composeStories } from "@storybook/react";
import * as stories from "./BookmarkConflictDialog.stories";
import { BookmarkConflictDialog } from "./BookmarkConflictDialog";

const {
  Default,
  Resolving,
  SameChapterPaged,
  ScrollOrDifferentChapter,
  Closed,
} = composeStories(stories);

describe("BookmarkConflictDialog", () => {
  describe("Storybook Stories 検証 (composeStories)", () => {
    it("Closed ストーリーでダイアログ要素が一切描画されないこと", () => {
      render(<Closed />);
      expect(
        screen.queryByTestId("bookmark-conflict-dialog"),
      ).not.toBeInTheDocument();
    });

    it("Default ストーリーでタイトル・メッセージ・2択ボタンが表示されること", () => {
      render(<Default />);
      const dialog = screen.getByTestId("bookmark-conflict-dialog");
      expect(dialog).toBeInTheDocument();
      expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
      expect(
        screen.getByText("他の端末で読書位置が更新されました"),
      ).toBeInTheDocument();
      expect(screen.getByTestId("bookmark-conflict-message")).toHaveTextContent(
        "別の端末で第15話まで読み進められています（現在は第10話を表示中）。どちらの話から読みますか？",
      );

      const moveBtn = screen.getByTestId("bookmark-conflict-move-button");
      expect(moveBtn).toHaveTextContent("第15話へ移動する");
      expect(moveBtn).not.toBeDisabled();

      const keepBtn = screen.getByTestId("bookmark-conflict-keep-button");
      expect(keepBtn).toHaveTextContent("第10話のまま読む");
      expect(keepBtn).not.toBeDisabled();
    });

    it("Resolving ストーリーで両ボタンが無効化されること", () => {
      render(<Resolving />);
      expect(
        screen.getByTestId("bookmark-conflict-move-button"),
      ).toBeDisabled();
      expect(
        screen.getByTestId("bookmark-conflict-keep-button"),
      ).toBeDisabled();
    });

    it("SameChapterPaged ストーリーで同一話・ページめくりモードの位置ラベル（ページ番号＋進捗%）が表示されること (AC-RD-39)", () => {
      render(<SameChapterPaged />);
      expect(screen.getByTestId("bookmark-conflict-message")).toHaveTextContent(
        "別の端末で第3話 12ページ目（60%）まで読み進められています（現在は第3話 2ページ目（10%）を表示中）。どちらの位置から読みますか？",
      );
      expect(
        screen.getByTestId("bookmark-conflict-move-button"),
      ).toHaveTextContent("第3話 12ページ目（60%）へ移動する");
      expect(
        screen.getByTestId("bookmark-conflict-keep-button"),
      ).toHaveTextContent("第3話 2ページ目（10%）のまま読む");
    });

    it("ScrollOrDifferentChapter ストーリーで別話／スクロールモードの位置ラベル（進捗%）が表示されること (AC-RD-39)", () => {
      render(<ScrollOrDifferentChapter />);
      expect(screen.getByTestId("bookmark-conflict-message")).toHaveTextContent(
        "別の端末で第15話（40%）まで読み進められています（現在は第10話（0%）を表示中）。どちらの位置から読みますか？",
      );
      expect(
        screen.getByTestId("bookmark-conflict-move-button"),
      ).toHaveTextContent("第15話（40%）へ移動する");
      expect(
        screen.getByTestId("bookmark-conflict-keep-button"),
      ).toHaveTextContent("第10話（0%）のまま読む");
    });
  });

  describe("進捗率・表示モード別フォーマット境界値の検証 (Issue #418)", () => {
    it("同一話でもスクロールモードまたはページ番号省略時はページ番号を含めず進捗%のみ表示すること", () => {
      const { rerender } = render(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={3}
          remoteChapterIndex={3}
          currentScrollProgress={0.12}
          remoteScrollProgress={0.68}
          effectivePagingMode="scroll"
          currentPage={2}
          remotePage={7}
        />,
      );
      expect(screen.getByTestId("bookmark-conflict-message")).toHaveTextContent(
        "別の端末で第3話（68%）まで読み進められています（現在は第3話（12%）を表示中）。どちらの位置から読みますか？",
      );

      rerender(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={3}
          remoteChapterIndex={3}
          currentScrollProgress={0.12}
          remoteScrollProgress={0.68}
          effectivePagingMode="paged"
        />,
      );
      expect(screen.getByTestId("bookmark-conflict-message")).toHaveTextContent(
        "別の端末で第3話（68%）まで読み進められています（現在は第3話（12%）を表示中）。どちらの位置から読みますか？",
      );
    });

    it("進捗率が範囲外や非有限数の場合は 0%〜100% にクランプして表示すること", () => {
      render(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={2}
          remoteChapterIndex={5}
          currentScrollProgress={-0.3}
          remoteScrollProgress={1.4}
        />,
      );
      expect(screen.getByTestId("bookmark-conflict-message")).toHaveTextContent(
        "別の端末で第5話（100%）まで読み進められています（現在は第2話（0%）を表示中）。どちらの位置から読みますか？",
      );

      render(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={2}
          remoteChapterIndex={5}
          currentScrollProgress={Number.NaN}
          remoteScrollProgress={0.5}
        />,
      );
      expect(
        screen.getAllByTestId("bookmark-conflict-message")[1],
      ).toHaveTextContent(
        "別の端末で第5話（50%）まで読み進められています（現在は第2話（0%）を表示中）。どちらの位置から読みますか？",
      );
    });

    it("片方の進捗率のみ指定された場合でも進捗フォーマットで表示し、未指定側を 0% とすること", () => {
      const { rerender } = render(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={1}
          remoteChapterIndex={3}
          remoteScrollProgress={0.45}
        />,
      );
      expect(screen.getByTestId("bookmark-conflict-message")).toHaveTextContent(
        "別の端末で第3話（45%）まで読み進められています（現在は第1話（0%）を表示中）。どちらの位置から読みますか？",
      );

      rerender(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={1}
          remoteChapterIndex={3}
          currentScrollProgress={0.25}
        />,
      );
      expect(screen.getByTestId("bookmark-conflict-message")).toHaveTextContent(
        "別の端末で第3話（0%）まで読み進められています（現在は第1話（25%）を表示中）。どちらの位置から読みますか？",
      );
    });
  });

  describe("ユーザーインタラクションおよび誤操作防止ガードの検証", () => {
    it("「第N話へ移動する」ボタン押下で onMoveToRemote が呼ばれること", async () => {
      const user = userEvent.setup();
      const onMoveToRemote = vi.fn();
      const onKeepCurrent = vi.fn();

      render(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={3}
          remoteChapterIndex={8}
          onMoveToRemote={onMoveToRemote}
          onKeepCurrent={onKeepCurrent}
        />,
      );

      await user.click(screen.getByTestId("bookmark-conflict-move-button"));
      expect(onMoveToRemote).toHaveBeenCalledTimes(1);
      expect(onKeepCurrent).not.toHaveBeenCalled();
    });

    it("「第N話のまま読む」ボタン押下で onKeepCurrent が呼ばれること", async () => {
      const user = userEvent.setup();
      const onMoveToRemote = vi.fn();
      const onKeepCurrent = vi.fn();

      render(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={3}
          remoteChapterIndex={8}
          onMoveToRemote={onMoveToRemote}
          onKeepCurrent={onKeepCurrent}
        />,
      );

      await user.click(screen.getByTestId("bookmark-conflict-keep-button"));
      expect(onKeepCurrent).toHaveBeenCalledTimes(1);
      expect(onMoveToRemote).not.toHaveBeenCalled();
    });

    it("バックドロップをクリックしてもダイアログが閉じずコールバックが呼ばれないこと", async () => {
      const user = userEvent.setup();
      const onMoveToRemote = vi.fn();
      const onKeepCurrent = vi.fn();

      render(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={3}
          remoteChapterIndex={8}
          onMoveToRemote={onMoveToRemote}
          onKeepCurrent={onKeepCurrent}
        />,
      );

      await user.click(screen.getByTestId("bookmark-conflict-backdrop"));
      expect(
        screen.getByTestId("bookmark-conflict-dialog"),
      ).toBeInTheDocument();
      expect(onMoveToRemote).not.toHaveBeenCalled();
      expect(onKeepCurrent).not.toHaveBeenCalled();
    });

    it("Escape キーを押下してもダイアログが閉じずコールバックが呼ばれないこと", () => {
      const onMoveToRemote = vi.fn();
      const onKeepCurrent = vi.fn();

      render(
        <BookmarkConflictDialog
          isOpen={true}
          currentChapterIndex={3}
          remoteChapterIndex={8}
          onMoveToRemote={onMoveToRemote}
          onKeepCurrent={onKeepCurrent}
        />,
      );

      fireEvent.keyDown(window, { key: "Escape" });
      expect(
        screen.getByTestId("bookmark-conflict-dialog"),
      ).toBeInTheDocument();
      expect(onMoveToRemote).not.toHaveBeenCalled();
      expect(onKeepCurrent).not.toHaveBeenCalled();
    });
  });

  describe("アクセシビリティ・フォーカストラップ制御 (R1-21)", () => {
    it("isOpen が true になって開いた際、ダイアログコンテナに tabIndex={-1} が付与され最初の有効ボタンへ初期フォーカスが移動すること (R1-21)", () => {
      const { rerender } = render(
        <>
          <button type="button" data-testid="outside-focus-target">
            背景ボタン
          </button>
          <BookmarkConflictDialog
            isOpen={false}
            currentChapterIndex={3}
            remoteChapterIndex={8}
            onMoveToRemote={vi.fn()}
            onKeepCurrent={vi.fn()}
          />
        </>,
      );

      const outsideBtn = screen.getByTestId("outside-focus-target");
      outsideBtn.focus();
      expect(outsideBtn).toHaveFocus();

      rerender(
        <>
          <button type="button" data-testid="outside-focus-target">
            背景ボタン
          </button>
          <BookmarkConflictDialog
            isOpen={true}
            currentChapterIndex={3}
            remoteChapterIndex={8}
            onMoveToRemote={vi.fn()}
            onKeepCurrent={vi.fn()}
          />
        </>,
      );

      const dialog = screen.getByTestId("bookmark-conflict-dialog");
      expect(dialog).toHaveAttribute("tabindex", "-1");
      expect(screen.getByTestId("bookmark-conflict-keep-button")).toHaveFocus();
    });

    it("isResolving={true} で開いた場合、ダイアログコンテナへ初期フォーカスが移動し Tab / Shift+Tab で外部へフォーカスが逃げないこと (R1-21)", async () => {
      const user = userEvent.setup();
      render(
        <>
          <button type="button" data-testid="outside-focus-target">
            背景ボタン
          </button>
          <BookmarkConflictDialog
            isOpen={true}
            isResolving={true}
            currentChapterIndex={3}
            remoteChapterIndex={8}
            onMoveToRemote={vi.fn()}
            onKeepCurrent={vi.fn()}
          />
        </>,
      );

      const outsideBtn = screen.getByTestId("outside-focus-target");
      const dialog = screen.getByTestId("bookmark-conflict-dialog");
      expect(dialog).toHaveFocus();

      await user.tab();
      expect(dialog).toHaveFocus();
      expect(outsideBtn).not.toHaveFocus();

      await user.tab({ shift: true });
      expect(dialog).toHaveFocus();
      expect(outsideBtn).not.toHaveFocus();
    });

    it("Tab / Shift+Tab でダイアログ内の有効ボタン間を循環フォーカストラップし、外部フォーカスからの復帰も行われること (R1-21)", async () => {
      const user = userEvent.setup();
      render(
        <>
          <button type="button" data-testid="outside-focus-target">
            背景ボタン
          </button>
          <BookmarkConflictDialog
            isOpen={true}
            currentChapterIndex={3}
            remoteChapterIndex={8}
            onMoveToRemote={vi.fn()}
            onKeepCurrent={vi.fn()}
          />
        </>,
      );

      const outsideBtn = screen.getByTestId("outside-focus-target");
      const keepBtn = screen.getByTestId("bookmark-conflict-keep-button");
      const moveBtn = screen.getByTestId("bookmark-conflict-move-button");

      expect(keepBtn).toHaveFocus();

      // Tab で 2つ目のボタンへ移動し、再度の Tab で先頭へ循環
      await user.tab();
      expect(moveBtn).toHaveFocus();

      await user.tab();
      expect(keepBtn).toHaveFocus();

      // Shift+Tab で末尾へ逆循環し、再度の Shift+Tab で先頭へ戻る
      await user.tab({ shift: true });
      expect(moveBtn).toHaveFocus();

      await user.tab({ shift: true });
      expect(keepBtn).toHaveFocus();

      // 万一外部にフォーカスがあっても Tab / Shift+Tab で内側へ引き戻す
      outsideBtn.focus();
      await user.tab();
      expect(keepBtn).toHaveFocus();

      outsideBtn.focus();
      await user.tab({ shift: true });
      expect(moveBtn).toHaveFocus();

      // Tab / Escape 以外のキーはブロックしないこと
      const otherKeyEvent = new KeyboardEvent("keydown", {
        key: "ArrowDown",
        cancelable: true,
        bubbles: true,
      });
      window.dispatchEvent(otherKeyEvent);
      expect(otherKeyEvent.defaultPrevented).toBe(false);
    });
  });
});
