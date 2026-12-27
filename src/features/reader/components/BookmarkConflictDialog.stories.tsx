import type { Meta, StoryObj } from "@storybook/react";
import { fn } from "@storybook/test";
import { BookmarkConflictDialog } from "./BookmarkConflictDialog";

const meta: Meta<typeof BookmarkConflictDialog> = {
  title: "Reader/BookmarkConflictDialog",
  component: BookmarkConflictDialog,
  decorators: [
    (Story) => (
      <div className="min-h-screen relative bg-slate-100 dark:bg-slate-900">
        <Story />
      </div>
    ),
  ],
  args: {
    isOpen: true,
    currentChapterIndex: 10,
    remoteChapterIndex: 15,
    isResolving: false,
    onMoveToRemote: fn(),
    onKeepCurrent: fn(),
  },
};

export default meta;
type Story = StoryObj<typeof BookmarkConflictDialog>;

/**
 * デフォルト表示（しおり競合確認モーダル）
 */
export const Default: Story = {
  name: "デフォルト（しおり競合確認モーダル）",
  tags: ["vrt-dark"],
};

/**
 * 選択解決処理中（両ボタン非活性）
 */
export const Resolving: Story = {
  name: "解決処理中（ボタン非活性）",
  tags: ["vrt-dark"],
  args: {
    isResolving: true,
  },
};

/**
 * 同一話・ページめくりモード時の進捗競合確認モーダル
 */
export const SameChapterPaged: Story = {
  name: "同一話・ページめくりモード（ページ番号・進捗率併記）",
  tags: ["vrt-dark"],
  args: {
    currentChapterIndex: 3,
    remoteChapterIndex: 3,
    currentScrollProgress: 0.1,
    remoteScrollProgress: 0.6,
    effectivePagingMode: "paged",
    currentPage: 2,
    remotePage: 12,
  },
};

/**
 * 異なる話数またはスクロールモード時の進捗競合確認モーダル
 */
export const ScrollOrDifferentChapter: Story = {
  name: "別話／スクロールモード（進捗率表示）",
  tags: ["vrt-dark"],
  args: {
    currentChapterIndex: 10,
    remoteChapterIndex: 15,
    currentScrollProgress: 0,
    remoteScrollProgress: 0.4,
    effectivePagingMode: "scroll",
  },
};

/**
 * ダイアログ非表示状態（非描画）
 */
export const Closed: Story = {
  name: "非表示（null）",
  tags: ["skip-vrt"],
  args: {
    isOpen: false,
  },
};
