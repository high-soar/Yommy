import { describe, it, expect } from "vitest";
import {
  BOOKMARK_END_PROGRESS_THRESHOLD,
  SCROLL_END_SNAP_TOLERANCE_PX,
  SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD,
  SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON,
  SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF,
  isBookmarkAtEnd,
} from "./bookmark";

describe("shared/constants/bookmark (architecture.md §3.4 / Issue #375, #418)", () => {
  it("しおり末尾判定および連続スクロール端丸めの共通定数が設計値通り定義されていること", () => {
    expect(BOOKMARK_END_PROGRESS_THRESHOLD).toBe(0.99);
    expect(SCROLL_END_SNAP_TOLERANCE_PX).toBe(5);
  });

  it("同一話内しおり競合の閾値・誤差許容値・最小ページ差定数が設計値通り定義されていること (Issue #418)", () => {
    expect(SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD).toBe(0.2);
    expect(SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON).toBe(1e-9);
    expect(SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF).toBe(2);
    // 浮動小数誤差境界の確認
    expect(
      0.2 - 1e-10 + SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON >=
        SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD,
    ).toBe(true);
    expect(
      0.1999 + SAME_CHAPTER_CONFLICT_PROGRESS_EPSILON >=
        SAME_CHAPTER_CONFLICT_PROGRESS_THRESHOLD,
    ).toBe(false);
    expect(1 >= SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF).toBe(false);
    expect(2 >= SAME_CHAPTER_CONFLICT_MIN_PAGE_DIFF).toBe(true);
  });

  it("進捗率が 0.99 未満または非有限数の場合は isBookmarkAtEnd が false を返すこと", () => {
    expect(isBookmarkAtEnd(0)).toBe(false);
    expect(isBookmarkAtEnd(0.5)).toBe(false);
    expect(isBookmarkAtEnd(0.989)).toBe(false);
    expect(isBookmarkAtEnd(-0.5)).toBe(false);
    expect(isBookmarkAtEnd(NaN)).toBe(false);
    expect(isBookmarkAtEnd(Infinity)).toBe(false);
    expect(isBookmarkAtEnd(-Infinity)).toBe(false);
  });

  it("進捗率が 0.99 以上 1.0 以下の有限数の場合は isBookmarkAtEnd が true を返すこと", () => {
    expect(isBookmarkAtEnd(0.99)).toBe(true);
    expect(isBookmarkAtEnd(0.995)).toBe(true);
    expect(isBookmarkAtEnd(1.0)).toBe(true);
  });
});
