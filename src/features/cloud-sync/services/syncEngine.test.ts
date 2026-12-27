import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { MockCloudSyncBridge } from "../../../bridges/cloud-sync/mockCloudSyncBridge";
import { MockHttpClient } from "../../../bridges/http/mockHttpClient";
import { createDefaultParserRegistry } from "../../../parsers/parserRegistry";
import {
  createInMemoryDb,
  resetTestDb,
} from "../../../storage/adapter/inMemoryDb";
import { SqlNovelRepository } from "../../../storage/repositories/novelRepository";
import { SqlChapterRepository } from "../../../storage/repositories/chapterRepository";
import { SqlAppSettingsRepository } from "../../../storage/repositories/appSettingsRepository";
import workIndexHtml from "../../../parsers/kakuyomu/__fixtures__/work_index.html?raw";
import narouWorkIndexSerializedHtml from "../../../parsers/narou/__fixtures__/work_index_serialized.html?raw";
import narouWorkIndexPage2Html from "../../../parsers/narou/__fixtures__/work_index_page2.html?raw";
import type { SyncNovelData, YommySyncState } from "../types";
import type { CacheScheduler } from "../../cache/types";
import {
  SyncEngine,
  validateSyncState,
  parseNovelUrl,
  isUnauthorizedError,
} from "./syncEngine";

describe("syncEngine", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("validateSyncState (スキーマ検証)", () => {
    const validState: YommySyncState = {
      version: 1,
      lastSyncedAt: "2026-10-31T12:00:00.000Z",
      novels: {
        "kakuyomu:16817330658027210412": {
          id: "kakuyomu:16817330658027210412",
          siteType: "kakuyomu",
          remoteWorkId: "16817330658027210412",
          canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
          title: "境界迷宮と異界の魔術師",
          author: "小野崎",
          synopsis: "あらすじ本文",
          totalChapters: 10,
          isFavorite: 1,
          hasNewUpdate: 0,
          latestEpisodePublishedAt: "2026-10-30T10:00:00.000Z",
          bookmarkChapterIndex: 2,
          lastReadAt: "2026-10-31T10:00:00.000Z",
          readChapterIds: ["16817330658027210413", "16817330658027210414"],
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-31T10:00:00.000Z",
        },
      },
      deletedNovels: {
        "kakuyomu:9999999999999999999": "2026-10-25T08:00:00.000Z",
      },
    };

    it("正常な YommySyncState JSON 文字列をパース・検証して同等のオブジェクトを返すこと", () => {
      const jsonStr = JSON.stringify(validState);
      const result = validateSyncState(jsonStr);
      expect(result).toEqual(validState);
    });

    it("正常な YommySyncState オブジェクトをそのまま受け入れられること", () => {
      const result = validateSyncState(validState);
      expect(result).toEqual(validState);
    });

    it("不正な JSON 構文の文字列が渡された場合に例外を送出すること", () => {
      expect(() => validateSyncState("{ invalid json ")).toThrow(/JSON/i);
    });

    it("null やプリミティブ値（number, boolean, string）が渡された場合に例外を送出すること", () => {
      expect(() => validateSyncState(null)).toThrow(/object/i);
      expect(() => validateSyncState(123)).toThrow(/object/i);
      expect(() => validateSyncState(true)).toThrow(/object/i);
      expect(() => validateSyncState([])).toThrow(/object/i);
    });

    it("プロトタイプ汚染が検知された場合に例外を送出すること", () => {
      const maliciousJson =
        '{"version":1,"lastSyncedAt":"2026-10-31T12:00:00.000Z","novels":{},"deletedNovels":{},"__proto__":{"polluted":true}}';
      expect(() => validateSyncState(maliciousJson)).toThrow(
        /Prototype pollution/i,
      );

      const maliciousNovelJson =
        '{"version":1,"lastSyncedAt":"2026-10-31T12:00:00.000Z","novels":{"__proto__":{}},"deletedNovels":{}}';
      expect(() => validateSyncState(maliciousNovelJson)).toThrow(
        /Prototype pollution/i,
      );
    });

    it("version が 1 以外の場合に例外を送出すること", () => {
      expect(() =>
        validateSyncState({ ...validState, version: 2 as unknown as 1 }),
      ).toThrow(/version/i);
      expect(() =>
        validateSyncState({
          ...validState,
          version: undefined as unknown as 1,
        }),
      ).toThrow(/version/i);
    });

    it("lastSyncedAt が不正または欠損している場合に例外を送出すること", () => {
      expect(() =>
        validateSyncState({ ...validState, lastSyncedAt: "invalid-date" }),
      ).toThrow(/lastSyncedAt/i);
      expect(() =>
        validateSyncState({
          ...validState,
          lastSyncedAt: 12345 as unknown as string,
        }),
      ).toThrow(/lastSyncedAt/i);
    });

    it("novels がオブジェクトでない場合に例外を送出すること", () => {
      expect(() =>
        validateSyncState({ ...validState, novels: null as unknown as object }),
      ).toThrow(/novels/i);
      expect(() =>
        validateSyncState({ ...validState, novels: [] as unknown as object }),
      ).toThrow(/novels/i);
    });

    it("novels 内の作品データで ID がキーと一致しない場合に例外を送出すること", () => {
      const invalidNovels = {
        ...validState,
        novels: {
          "kakuyomu:123": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            id: "kakuyomu:999",
          },
        },
      };
      expect(() => validateSyncState(invalidNovels)).toThrow(/ID mismatch/i);
    });

    it("novels 内の作品データで ID が `${siteType}:${remoteWorkId}` 形式と一致しない場合に例外を送出すること", () => {
      const invalidNovels = {
        ...validState,
        novels: {
          "kakuyomu:mismatched-id": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            id: "kakuyomu:mismatched-id",
            siteType: "kakuyomu" as const,
            remoteWorkId: "different-id",
          },
        },
      };
      expect(() => validateSyncState(invalidNovels)).toThrow(
        /ID format mismatch/i,
      );
    });

    it("novels 内の作品データで siteType が kakuyomu, narou, generic のいずれも許容されること", () => {
      const narouState = {
        ...validState,
        novels: {
          "narou:n1234a": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            id: "narou:n1234a",
            siteType: "narou" as const,
            remoteWorkId: "n1234a",
          },
        },
      };
      expect(
        validateSyncState(narouState).novels["narou:n1234a"].siteType,
      ).toBe("narou");

      const genericState = {
        ...validState,
        novels: {
          "generic:gen1": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            id: "generic:gen1",
            siteType: "generic" as const,
            remoteWorkId: "gen1",
          },
        },
      };
      expect(
        validateSyncState(genericState).novels["generic:gen1"].siteType,
      ).toBe("generic");
    });

    it("novels 内の作品データで siteType が不正な場合に例外を送出すること", () => {
      const invalidNovels = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            siteType: "unknown" as unknown as "kakuyomu",
          },
        },
      };
      expect(() => validateSyncState(invalidNovels)).toThrow(/siteType/i);
    });

    it("novels 内の作品データで totalChapters が負数または非整数の場合に例外を送出すること", () => {
      const invalidNovels1 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            totalChapters: -1,
          },
        },
      };
      expect(() => validateSyncState(invalidNovels1)).toThrow(/totalChapters/i);

      const invalidNovels2 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            totalChapters: 1.5,
          },
        },
      };
      expect(() => validateSyncState(invalidNovels2)).toThrow(/totalChapters/i);
    });

    it("novels 内の作品データで isFavorite または hasNewUpdate が 0/1 以外の場合に例外を送出すること", () => {
      const invalidNovels1 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            isFavorite: 2 as unknown as 1,
          },
        },
      };
      expect(() => validateSyncState(invalidNovels1)).toThrow(/isFavorite/i);

      const invalidNovels2 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            hasNewUpdate: true as unknown as 1,
          },
        },
      };
      expect(() => validateSyncState(invalidNovels2)).toThrow(/hasNewUpdate/i);
    });

    it("novels 内の作品データで bookmarkChapterIndex が 0 以下の数値の場合に例外を送出すること", () => {
      const invalidNovels = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            bookmarkChapterIndex: 0,
          },
        },
      };
      expect(() => validateSyncState(invalidNovels)).toThrow(
        /bookmarkChapterIndex/i,
      );
    });

    it("novels 内の作品データで bookmarkScrollProgress が省略・有効範囲（0.0〜1.0）なら許容し、不正な値の場合は例外を送出すること (Issue #375)", () => {
      // 省略（後方互換 v1 ペイロード）および 0.0 / 0.5 / 1.0 は許容
      expect(
        validateSyncState(validState).novels["kakuyomu:16817330658027210412"]
          .bookmarkScrollProgress,
      ).toBeUndefined();
      for (const validProgress of [0.0, 0.5, 1.0]) {
        const okState = {
          ...validState,
          novels: {
            "kakuyomu:16817330658027210412": {
              ...validState.novels["kakuyomu:16817330658027210412"],
              bookmarkScrollProgress: validProgress,
            },
          },
        };
        expect(
          validateSyncState(okState).novels["kakuyomu:16817330658027210412"]
            .bookmarkScrollProgress,
        ).toBe(validProgress);
      }

      // 範囲外・非数・型不正・null は例外
      for (const invalidProgress of [
        -0.01,
        1.01,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        "0.5",
        null,
      ]) {
        const badState = {
          ...validState,
          novels: {
            "kakuyomu:16817330658027210412": {
              ...validState.novels["kakuyomu:16817330658027210412"],
              bookmarkScrollProgress: invalidProgress as unknown as number,
            },
          },
        };
        expect(() => validateSyncState(badState)).toThrow(
          /bookmarkScrollProgress/i,
        );
      }
    });

    it("novels 内の作品データで readChapterIds が配列でない、または文字列以外が含まれる場合に例外を送出すること", () => {
      const invalidNovels1 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            readChapterIds: "not-an-array" as unknown as string[],
          },
        },
      };
      expect(() => validateSyncState(invalidNovels1)).toThrow(
        /readChapterIds/i,
      );

      const invalidNovels2 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            readChapterIds: [123] as unknown as string[],
          },
        },
      };
      expect(() => validateSyncState(invalidNovels2)).toThrow(
        /readChapterIds/i,
      );
    });

    it("novels 内の作品データで日時項目が不正な場合に例外を送出すること", () => {
      const invalidNovels1 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            createdAt: "invalid",
          },
        },
      };
      expect(() => validateSyncState(invalidNovels1)).toThrow(/createdAt/i);

      const invalidNovels2 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            updatedAt: "invalid",
          },
        },
      };
      expect(() => validateSyncState(invalidNovels2)).toThrow(/updatedAt/i);

      const invalidNovels3 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            lastReadAt: "invalid",
          },
        },
      };
      expect(() => validateSyncState(invalidNovels3)).toThrow(/lastReadAt/i);

      const invalidNovels4 = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            latestEpisodePublishedAt: "invalid",
          },
        },
      };
      expect(() => validateSyncState(invalidNovels4)).toThrow(
        /latestEpisodePublishedAt/i,
      );
    });

    it("deletedNovels がオブジェクトでない、または値が不正な日時の場合に例外を送出すること", () => {
      expect(() =>
        validateSyncState({
          ...validState,
          deletedNovels: null as unknown as object,
        }),
      ).toThrow(/deletedNovels/i);

      expect(() =>
        validateSyncState({
          ...validState,
          deletedNovels: { "kakuyomu:123": "invalid-date" },
        }),
      ).toThrow(/deletedNovels/i);
    });

    it("deletedNovels のキーが空文字または空白文字の場合に例外を送出すること", () => {
      expect(() =>
        validateSyncState({
          ...validState,
          deletedNovels: { "": "2026-10-31T00:00:00.000Z" },
        }),
      ).toThrow(/key must be non-empty/i);

      expect(() =>
        validateSyncState({
          ...validState,
          deletedNovels: { "   ": "2026-10-31T00:00:00.000Z" },
        }),
      ).toThrow(/key must be non-empty/i);
    });

    it("raw.novels と raw.deletedNovels の双方に同一キーが存在する場合、タイムスタンプ比較（createdAt > deletedAt）により新しい方を採用すること (R1-05)", () => {
      // ケース1: novels の createdAt > deletedNovels の deletedAt -> 再登録優先、deletedNovels から除外
      const stateWithReaddedNovel = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            createdAt: "2026-10-26T00:00:00.000Z", // deletedAt (2026-10-25) より新しい再登録
          },
        },
        deletedNovels: {
          "kakuyomu:16817330658027210412": "2026-10-25T08:00:00.000Z",
          "kakuyomu:other-deleted": "2026-10-20T08:00:00.000Z",
        },
      };
      const result1 = validateSyncState(stateWithReaddedNovel);
      expect(result1.novels["kakuyomu:16817330658027210412"]).toBeDefined();
      expect(
        result1.deletedNovels["kakuyomu:16817330658027210412"],
      ).toBeUndefined();
      expect(result1.deletedNovels["kakuyomu:other-deleted"]).toBe(
        "2026-10-20T08:00:00.000Z",
      );

      // ケース1.5 (R1-05): 単なる updatedAt が deletedAt より新しくても createdAt <= deletedAt の場合は削除優先
      const stateWithOnlyUpdatedNewer = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            createdAt: "2026-10-01T00:00:00.000Z", // 削除より前
            updatedAt: "2026-10-31T00:00:00.000Z", // 削除より新しい
          },
        },
        deletedNovels: {
          "kakuyomu:16817330658027210412": "2026-10-25T08:00:00.000Z",
          "kakuyomu:other-deleted": "2026-10-20T08:00:00.000Z",
        },
      };
      const result1_5 = validateSyncState(stateWithOnlyUpdatedNewer);
      expect(result1_5.novels["kakuyomu:16817330658027210412"]).toBeUndefined();
      expect(result1_5.deletedNovels["kakuyomu:16817330658027210412"]).toBe(
        "2026-10-25T08:00:00.000Z",
      );

      // ケース2: deletedNovels の deletedAt >= novels の createdAt -> 削除優先、novels から除去
      const stateWithDeletedPriority = {
        ...validState,
        deletedNovels: {
          "kakuyomu:16817330658027210412": "2026-11-05T08:00:00.000Z", // createdAt (2026-10-01) より新しい
          "kakuyomu:other-deleted": "2026-10-20T08:00:00.000Z",
        },
      };
      const result2 = validateSyncState(stateWithDeletedPriority);
      expect(result2.novels["kakuyomu:16817330658027210412"]).toBeUndefined();
      expect(result2.deletedNovels["kakuyomu:16817330658027210412"]).toBe(
        "2026-11-05T08:00:00.000Z",
      );
      expect(result2.deletedNovels["kakuyomu:other-deleted"]).toBe(
        "2026-10-20T08:00:00.000Z",
      );
    });

    it("オブジェクト直接入力で constructor プロパティ等の汚染が検知された場合に例外を送出すること", () => {
      const maliciousObj = {
        ...validState,
        constructor: "polluted",
      };
      expect(() => validateSyncState(maliciousObj)).toThrow(
        /Prototype pollution/i,
      );

      const maliciousNestedArray = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            readChapterIds: [
              { constructor: "polluted" },
            ] as unknown as string[],
          },
        },
      };
      expect(() => validateSyncState(maliciousNestedArray)).toThrow(
        /Prototype pollution/i,
      );
    });

    it("novels 内の各作品データで配列が渡された場合や空文字の場合に例外を送出すること", () => {
      const arrayNovel = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412":
            [] as unknown as (typeof validState.novels)[string],
        },
      };
      expect(() => validateSyncState(arrayNovel)).toThrow(
        /Invalid novel entry/i,
      );

      const emptyWorkId = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            remoteWorkId: "",
          },
        },
      };
      expect(() => validateSyncState(emptyWorkId)).toThrow(/remoteWorkId/i);

      const emptyCanonicalUrl = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            canonicalUrl: "",
          },
        },
      };
      expect(() => validateSyncState(emptyCanonicalUrl)).toThrow(
        /canonicalUrl/i,
      );

      const invalidSynopsis = {
        ...validState,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...validState.novels["kakuyomu:16817330658027210412"],
            synopsis: 123 as unknown as string,
          },
        },
      };
      expect(() => validateSyncState(invalidSynopsis)).toThrow(/synopsis/i);
    });
  });

  describe("parseNovelUrl (SSRF ガードとホワイトリスト検証)", () => {
    it("カクヨム作品トップの正常 URL を正しく解析すること", () => {
      const result = parseNovelUrl(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      expect(result).toEqual({
        siteType: "kakuyomu",
        workId: "16817330658027210412",
        canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
      });
    });

    it("末尾スラッシュ付き URL も許容して正規化 URL を返すこと", () => {
      const result = parseNovelUrl(
        "https://kakuyomu.jp/works/16817330658027210412/",
      );
      expect(result).toEqual({
        siteType: "kakuyomu",
        workId: "16817330658027210412",
        canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
      });
    });

    it("非 HTTPS スキーム（http://, file://, javascript:）を拒絶して null を返すこと", () => {
      expect(
        parseNovelUrl("http://kakuyomu.jp/works/16817330658027210412"),
      ).toBeNull();
      expect(parseNovelUrl("file:///etc/passwd")).toBeNull();
      expect(parseNovelUrl("javascript:alert(1)")).toBeNull();
    });

    it("未知のドメインを拒絶して null を返すこと (SSRF 防止)", () => {
      expect(
        parseNovelUrl("https://evil-site.com/works/16817330658027210412"),
      ).toBeNull();
      expect(
        parseNovelUrl(
          "https://kakuyomu.jp.evil.com/works/16817330658027210412",
        ),
      ).toBeNull();
    });

    it("ローカルホストやプライベート IP を拒絶して null を返すこと (SSRF 防止)", () => {
      expect(parseNovelUrl("http://127.0.0.1/works/12345")).toBeNull();
      expect(parseNovelUrl("http://169.254.169.254/works/12345")).toBeNull();
      expect(parseNovelUrl("http://localhost/works/12345")).toBeNull();
    });

    it("作品 ID が数字でない不正なパスを拒絶して null を返すこと", () => {
      expect(parseNovelUrl("https://kakuyomu.jp/works/abc")).toBeNull();
      expect(parseNovelUrl("https://kakuyomu.jp/search")).toBeNull();
    });

    it("不正な URL 文字列で例外を投げずに null を返すこと", () => {
      expect(parseNovelUrl("not-a-valid-url")).toBeNull();
    });

    it("小説家になろう作品トップの正常 URL を正しく解析すること (Issue #239)", () => {
      const result = parseNovelUrl("https://ncode.syosetu.com/n9669bk/");
      expect(result).toEqual({
        siteType: "narou",
        workId: "n9669bk",
        canonicalUrl: "https://ncode.syosetu.com/n9669bk/",
      });
    });

    it("小説家になろうの末尾スラッシュなし・大文字 ncode も小文字正規化 URL を返すこと (Issue #239)", () => {
      const res1 = parseNovelUrl("https://ncode.syosetu.com/n9669bk");
      expect(res1).toEqual({
        siteType: "narou",
        workId: "n9669bk",
        canonicalUrl: "https://ncode.syosetu.com/n9669bk/",
      });

      const res2 = parseNovelUrl("https://ncode.syosetu.com/N9669BK/");
      expect(res2).toEqual({
        siteType: "narou",
        workId: "n9669bk",
        canonicalUrl: "https://ncode.syosetu.com/n9669bk/",
      });
    });

    it("小説家になろうの非 HTTPS・18禁サイト・非作品パス・偽ドメインを拒絶して null を返すこと (Issue #239)", () => {
      expect(parseNovelUrl("http://ncode.syosetu.com/n9669bk/")).toBeNull();
      expect(parseNovelUrl("https://novel18.syosetu.com/n9669bk/")).toBeNull();
      expect(
        parseNovelUrl(
          "https://ncode.syosetu.com/novelview/infotop/ncode/n9669bk/",
        ),
      ).toBeNull();
      expect(
        parseNovelUrl("https://ncode.syosetu.com.evil.com/n9669bk/"),
      ).toBeNull();
      expect(parseNovelUrl("https://ncode.syosetu.com/")).toBeNull();
      expect(parseNovelUrl("https://ncode.syosetu.com/abc/")).toBeNull();
    });
  });

  describe("SyncEngine (マージ・競合解決・自動同期)", () => {
    let db: Awaited<ReturnType<typeof createInMemoryDb>>;
    let bridge: MockCloudSyncBridge;
    let httpClient: MockHttpClient;
    let novelRepo: SqlNovelRepository;
    let chapterRepo: SqlChapterRepository;
    let appSettingsRepo: SqlAppSettingsRepository;
    let parserRegistry: ReturnType<typeof createDefaultParserRegistry>;
    let engine: SyncEngine;

    beforeEach(async () => {
      await resetTestDb();
      db = await createInMemoryDb();
      novelRepo = new SqlNovelRepository(db);
      chapterRepo = new SqlChapterRepository(db);
      appSettingsRepo = new SqlAppSettingsRepository(db);
      parserRegistry = createDefaultParserRegistry();
      bridge = new MockCloudSyncBridge({
        initialAuthState: { status: "connected", email: "user@example.com" },
      });

      httpClient = new MockHttpClient();
      httpClient.setResponse(
        /^https:\/\/kakuyomu\.jp\/works\/\d+$/,
        (options) => ({
          status: 200,
          url: options.url,
          headers: {},
          html: workIndexHtml,
        }),
      );
      httpClient.setResponse("https://ncode.syosetu.com/n9669bk/", () => ({
        status: 200,
        url: "https://ncode.syosetu.com/n9669bk/",
        headers: {},
        html: narouWorkIndexSerializedHtml,
      }));
      httpClient.setResponse("https://ncode.syosetu.com/n9669bk/?p=2", () => ({
        status: 200,
        url: "https://ncode.syosetu.com/n9669bk/?p=2",
        headers: {},
        html: narouWorkIndexPage2Html,
      }));

      engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });
    });

    afterEach(() => {
      engine.cancelDebouncedPush();
      vi.clearAllTimers();
    });

    it("pullAndMerge: リモートファイルが存在しない（null）場合、何もマージせず完了すること", async () => {
      const result = await engine.pullAndMerge();
      expect(result).toEqual({ pulled: false, mergedNovels: 0 });
      expect(await novelRepo.listNovels()).toHaveLength(0);
    });

    it("pullAndMerge: リモートにのみ存在する新規作品を自動目次取得しローカル DB へ保存し、しおり・既読を反映すること", async () => {
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2026-10-30T10:00:00.000Z",
            bookmarkChapterIndex: 2,
            lastReadAt: "2026-10-31T10:00:00.000Z",
            readChapterIds: ["1177354054881162326"],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-31T10:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const result = await engine.pullAndMerge();
      expect(result.pulled).toBe(true);
      expect(result.mergedNovels).toBe(1);

      const localNovel = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(localNovel).not.toBeNull();
      expect(localNovel?.title).toBe("境界迷宮と異界の魔術師");
      expect(localNovel?.bookmarkChapterIndex).toBe(2);
      expect(localNovel?.bookmarkScrollProgress).toBe(0.0);
      expect(localNovel?.isFavorite).toBe(true);
      // R1-19, R2-02: 新規作品取込時にリモートの createdAt および updatedAt がローカルに復元されること
      expect(localNovel?.createdAt).toBe("2026-10-01T00:00:00.000Z");
      expect(localNovel?.updatedAt).toBe("2026-10-31T10:00:00.000Z");

      const chapters = await chapterRepo.listChaptersByNovelId(
        "kakuyomu:16817330658027210412",
      );
      expect(chapters.length).toBeGreaterThan(0);
      const readChapter = chapters.find(
        (c) => c.remoteChapterId === "1177354054881162326",
      );
      expect(readChapter?.isRead).toBe(true);

      const lastSynced = await appSettingsRepo.getCloudSyncLastSyncedAt();
      expect(lastSynced).toBeGreaterThan(0);
    });

    it("pullAndMerge: リモートにのみ存在するなろう複数ページ作品を fetchFullNovelIndex で全話取得・結合しローカル DB へ保存すること (Issue #239)", async () => {
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "narou:n9669bk": {
            id: "narou:n9669bk",
            siteType: "narou",
            remoteWorkId: "n9669bk",
            canonicalUrl: "https://ncode.syosetu.com/n9669bk/",
            title: "無職転生 - 異世界行ったら本気だす",
            author: "理不尽な孫の手",
            synopsis: "あらすじ本文",
            totalChapters: 5,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2012/11/26 20:00",
            bookmarkChapterIndex: 4,
            lastReadAt: "2026-10-31T10:00:00.000Z",
            readChapterIds: ["4"],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-31T10:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const result = await engine.pullAndMerge();
      expect(result.pulled).toBe(true);
      expect(result.mergedNovels).toBe(1);

      const localNovel = await novelRepo.getNovelById("narou:n9669bk");
      expect(localNovel).not.toBeNull();
      expect(localNovel?.title).toBe("無職転生 - 異世界行ったら本気だす");
      expect(localNovel?.totalChapters).toBe(5);

      const chapters = await chapterRepo.listChaptersByNovelId("narou:n9669bk");
      expect(chapters).toHaveLength(5);
      expect(chapters.map((c) => c.chapterIndex)).toEqual([1, 2, 3, 4, 5]);
      expect(chapters[3].partTitle).toBe("第2章 少年期"); // 2ページ目先頭への引き継ぎ確認
      expect(chapters[3].isRead).toBe(true);
    });

    it("pullAndMerge: リモート作品の canonicalUrl がホワイトリストに違反する場合、目次取得をスキップすること (SSRF 防止)", async () => {
      const maliciousRemoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:malicious": {
            id: "kakuyomu:malicious",
            siteType: "kakuyomu",
            remoteWorkId: "malicious",
            canonicalUrl: "http://169.254.169.254/latest/meta-data/",
            title: "不正URL作品",
            author: "攻撃者",
            synopsis: "SSRF攻撃",
            totalChapters: 1,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(maliciousRemoteState));

      const result = await engine.pullAndMerge();
      expect(result.pulled).toBe(true);
      expect(await novelRepo.listNovels()).toHaveLength(0);
    });

    it("pullAndMerge: リモート作品の canonicalUrl の workId または siteType が remoteNovel と不整合な場合、目次取得をスキップすること", async () => {
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");
      const mismatchedRemoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/9999999999999999999", // workId 不整合
            title: "不整合作品",
            author: "攻撃者",
            synopsis: "ID偽装",
            totalChapters: 1,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(mismatchedRemoteState));

      const result = await engine.pullAndMerge();
      expect(result.pulled).toBe(true);
      expect(getHtmlSpy).not.toHaveBeenCalled();
      expect(await novelRepo.listNovels()).toHaveLength(0);
    });

    it("pullAndMerge: canonicalUrl に末尾スラッシュがある場合でも正規化された canonicalUrl で通信及びパースが行われること", async () => {
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412/", // 末尾スラッシュ付き
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const result = await engine.pullAndMerge();
      expect(result.pulled).toBe(true);
      expect(getHtmlSpy).toHaveBeenCalledWith({
        url: "https://kakuyomu.jp/works/16817330658027210412",
      });
      expect(await novelRepo.listNovels()).toHaveLength(1);
    });

    it("pullAndMerge: リモートの deletedNovels に含まれる作品の削除日時がローカル作品より新しい場合、ローカル DB からカスケード削除されること (Tombstone 伝播)", async () => {
      const baseNow = Date.now();
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(
        index,
        new Date(baseNow - 10 * 86400000).toISOString(),
      );

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date(baseNow - 1 * 86400000).toISOString(),
        novels: {},
        deletedNovels: {
          "kakuyomu:16817330658027210412": new Date(
            baseNow - 5 * 86400000,
          ).toISOString(),
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      expect(
        await novelRepo.getNovelById("kakuyomu:16817330658027210412"),
      ).toBeNull();
    });

    it("pullAndMerge: リモートの deletedNovels の削除日時がローカル作品の登録/更新日時より古い場合、ローカル作品を削除しないこと", async () => {
      const baseNow = Date.now();
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(
        index,
        new Date(baseNow - 2 * 86400000).toISOString(),
      );

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date(baseNow - 1 * 86400000).toISOString(),
        novels: {},
        deletedNovels: {
          "kakuyomu:16817330658027210412": new Date(
            baseNow - 5 * 86400000,
          ).toISOString(),
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      expect(
        await novelRepo.getNovelById("kakuyomu:16817330658027210412"),
      ).not.toBeNull();
    });

    it("pullAndMerge: リモートの deletedNovels に含まれる作品でも remoteState.novels に存在し createdAt > deletedAt である場合はリモート再登録作品と判定してローカル削除伝播をスキップすること", async () => {
      const now = Date.now();
      const localCreatedAt = new Date(now - 3 * 3600_000).toISOString();
      const deletedAt = new Date(now - 2 * 3600_000).toISOString();
      const createdAt = new Date(now - 3600_000).toISOString();
      const updatedAt = new Date(now - 1800_000).toISOString();
      const lastSyncedAt = new Date(now - 900_000).toISOString();

      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, localCreatedAt);

      // リモート側で過去に削除されたが、その後再登録（createdAt > deletedAt）されたケース
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt,
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: createdAt,
            bookmarkChapterIndex: 1,
            lastReadAt: updatedAt,
            readChapterIds: [],
            createdAt,
            updatedAt, // createdAt > deletedAt
          },
        },
        deletedNovels: {
          "kakuyomu:16817330658027210412": deletedAt,
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      expect(
        await novelRepo.getNovelById("kakuyomu:16817330658027210412"),
      ).not.toBeNull();
    });

    it("pullAndMerge: 完了時にローカル現存作品 ID に対して purgeDeletedNovels が呼び出されること", async () => {
      const purgeSpy = vi.spyOn(novelRepo, "purgeDeletedNovels");
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {},
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      expect(purgeSpy).toHaveBeenCalledWith(["kakuyomu:16817330658027210412"]);
    });

    it("propagateTombstones: remoteNovels に該当作品が存在する場合、createdAt と deletedAt の新旧比較に従って削除制御を行うこと (R1-05)", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");

      const engineWithPrivates = engine as unknown as {
        propagateTombstones: (
          deletedNovels: Record<string, string>,
          remoteNovels?: Record<
            string,
            { createdAt: string; updatedAt: string }
          >,
        ) => Promise<void>;
      };

      // 1. remoteNovel.createdAt > deletedAt の場合 -> リモート再登録作品と判定してローカル削除スキップ
      await engineWithPrivates.propagateTombstones(
        { "kakuyomu:16817330658027210412": "2026-10-15T00:00:00.000Z" },
        {
          "kakuyomu:16817330658027210412": {
            createdAt: "2026-10-16T00:00:00.000Z",
            updatedAt: "2026-10-16T12:00:00.000Z",
          },
        },
      );
      expect(
        await novelRepo.getNovelById("kakuyomu:16817330658027210412"),
      ).not.toBeNull();

      // 2. remoteNovel.createdAt <= deletedAt かつ 単なる updatedAt だけが新しい場合 -> 削除スキップされずローカル削除伝播が実行される (R1-05)
      await engineWithPrivates.propagateTombstones(
        { "kakuyomu:16817330658027210412": "2026-10-15T00:00:00.000Z" },
        {
          "kakuyomu:16817330658027210412": {
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-10-20T00:00:00.000Z",
          },
        },
      );
      expect(
        await novelRepo.getNovelById("kakuyomu:16817330658027210412"),
      ).toBeNull();
    });

    it("propagateTombstones: リモートの Tombstone 伝播によるローカル削除時、リモートの deletedAt がローカル DB に保持されること (R1-06)", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");

      const remoteDeletedAtMs = Date.parse("2026-10-20T15:30:00.000Z");
      const engineWithPrivates = engine as unknown as {
        propagateTombstones: (
          deletedNovels: Record<string, string>,
        ) => Promise<void>;
      };

      await engineWithPrivates.propagateTombstones({
        "kakuyomu:16817330658027210412": new Date(
          remoteDeletedAtMs,
        ).toISOString(),
      });

      const deletedNovels = (await novelRepo.getDeletedNovels?.()) ?? [];
      const record = deletedNovels.find(
        (t) => t.id === "kakuyomu:16817330658027210412",
      );
      expect(record).toBeDefined();
      expect(record?.deletedAt).toBe(remoteDeletedAtMs);
    });

    it("pullAndMerge: ローカルに Tombstone が存在し削除日時がリモート更新日時より新しい場合、リモート作品を復元せずスキップすること", async () => {
      const baseNow = Date.now();
      const createdAtIso = new Date(baseNow - 180_000).toISOString();
      const readAtIso = new Date(baseNow - 120_000).toISOString();
      const deletedAtMs = baseNow - 60_000;
      const lastSyncedAtIso = new Date(baseNow - 30_000).toISOString();

      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, createdAtIso);
      // ローカルで削除（createdAt / updatedAt より新しい過去時刻の Tombstone）
      await novelRepo.deleteNovel("kakuyomu:16817330658027210412", deletedAtMs);

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: lastSyncedAtIso,
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: readAtIso,
            bookmarkChapterIndex: 1,
            lastReadAt: readAtIso,
            readChapterIds: [],
            createdAt: createdAtIso,
            updatedAt: createdAtIso, // ローカル削除より古い
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      expect(
        await novelRepo.getNovelById("kakuyomu:16817330658027210412"),
      ).toBeNull();
    });

    it("pullAndMerge: 未 Push の Tombstone（削除日時 t1）を持つ端末 A が、その作品を Pull 取込して Push した他端末 B のペイロード（元の createdAt < t1 が保持されている）を Pull しても、削除後の再登録と誤判定されず復活しないこと (R2-02)", async () => {
      const baseNow = Date.now();
      const t0 = new Date(baseNow - 10 * 86_400_000).toISOString(); // 初回登録日時
      const t1Ms = baseNow - 5 * 86_400_000; // 端末 A でのオフライン削除日時 (t1 > t0)
      const t2Ms = baseNow - 1 * 86_400_000; // 端末 B での Pull & Push 日時 (t2 > t1)

      const novelId = "kakuyomu:16817330658027210412";
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );

      // 1. クラウド上に初期状態（createdAt = t0）が存在する
      const initialRemoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: t0,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: t0,
            bookmarkChapterIndex: 1,
            lastReadAt: t0,
            readChapterIds: [],
            createdAt: t0,
            updatedAt: t0,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(initialRemoteState));

      // 2. 端末 A（novelRepo / engine）は t0 で登録済みの作品を t1 でローカル削除（未 Push の Tombstone 保持）
      await novelRepo.upsertNovelWithToc(index, t0);
      const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(t1Ms);
      await novelRepo.deleteNovel(novelId);
      dateNowSpy.mockRestore();

      expect(await novelRepo.getNovelById(novelId)).toBeNull();
      expect(await novelRepo.getDeletedNovels()).toEqual([
        { id: novelId, deletedAt: t1Ms },
      ]);

      // 3. 他端末 B が t2（> t1）時点でクラウドから新規 Pull 取込（mergeNewNovel）し、続けて Push する
      const dbB = await createInMemoryDb();
      const novelRepoB = new SqlNovelRepository(dbB);
      const chapterRepoB = new SqlChapterRepository(dbB);
      const appSettingsRepoB = new SqlAppSettingsRepository(dbB);
      const engineB = new SyncEngine({
        bridge,
        novelRepository: novelRepoB,
        chapterRepository: chapterRepoB,
        appSettingsRepository: appSettingsRepoB,
        parserRegistry,
        httpClient,
      });

      const dateNowSpyB = vi.spyOn(Date, "now").mockReturnValue(t2Ms);
      await engineB.pullAndMerge();
      await engineB.pushCurrentState();
      dateNowSpyB.mockRestore();

      // 端末 B 上で元の createdAt (t0) が保持されていること
      const novelOnB = await novelRepoB.getNovelById(novelId);
      expect(novelOnB?.createdAt).toBe(t0);

      // 4. 端末 A が端末 B の Push 後ペイロードを Pull しても、createdAt (t0) < deletedAt (t1) のため復活しないこと
      await engine.pullAndMerge();
      expect(await novelRepo.getNovelById(novelId)).toBeNull();
      expect(await novelRepo.getDeletedNovels()).toEqual([
        { id: novelId, deletedAt: t1Ms },
      ]);
    });

    it("pullAndMerge: 同一作品が存在する場合、リモートの lastReadAt が新しければリモートの bookmarkChapterIndex を採用しスクロール進捗率をリセットすること", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const baseNow = Date.now();
      const tCreated = new Date(baseNow - 300_000).toISOString();
      const tLocalOlder = new Date(baseNow - 120_000).toISOString();
      const tRemoteNewer = new Date(baseNow - 60_000).toISOString();

      await novelRepo.upsertNovelWithToc(index, tCreated);
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 1, 0.5);
      await novelRepo.updateSyncMetadata?.("kakuyomu:16817330658027210412", {
        lastReadAt: tLocalOlder,
        createdAt: tCreated,
        updatedAt: tLocalOlder,
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tRemoteNewer,
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: tCreated,
            bookmarkChapterIndex: 2,
            lastReadAt: tRemoteNewer,
            readChapterIds: [],
            createdAt: tCreated,
            updatedAt: tRemoteNewer,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      const local = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(local?.bookmarkChapterIndex).toBe(2);
      expect(local?.bookmarkScrollProgress).toBe(0.0);
      // R1-07: updateBookmark による現在時刻上書きを防ぎ、リモートの lastReadAt が復元されていること
      expect(local?.lastReadAt).toBe(tRemoteNewer);
    });

    it("pullAndMerge: 同一作品でリモートとしおり話数が同じ場合、ローカルのスクロール進捗率をそのまま維持すること", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const baseNow = Date.now();
      const tCreated = new Date(baseNow - 300_000).toISOString();
      const tLocalOlder = new Date(baseNow - 120_000).toISOString();
      const tRemoteNewer = new Date(baseNow - 60_000).toISOString();

      await novelRepo.upsertNovelWithToc(index, tCreated);
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 2, 0.75);
      await novelRepo.updateSyncMetadata?.("kakuyomu:16817330658027210412", {
        lastReadAt: tLocalOlder,
        createdAt: tCreated,
        updatedAt: tLocalOlder,
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tRemoteNewer,
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: tCreated,
            bookmarkChapterIndex: 2,
            lastReadAt: tRemoteNewer,
            readChapterIds: [],
            createdAt: tCreated,
            updatedAt: tRemoteNewer,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      const local = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(local?.bookmarkChapterIndex).toBe(2);
      expect(local?.bookmarkScrollProgress).toBe(0.75);
      expect(local?.lastReadAt).toBe(tRemoteNewer);
    });

    it("pullAndMerge: ローカルの lastReadAt が新しい場合、ローカルの bookmarkChapterIndex を維持すること", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 3, 0.4);

      // DB の last_read_at を新しく設定
      await db.execute("UPDATE novels SET last_read_at = ? WHERE id = ?;", [
        "2026-10-31T15:00:00.000Z",
        "kakuyomu:16817330658027210412",
      ]);

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
            bookmarkChapterIndex: 1,
            lastReadAt: "2026-10-30T10:00:00.000Z",
            readChapterIds: [],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-10-30T10:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      const local = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(local?.bookmarkChapterIndex).toBe(3);
      expect(local?.bookmarkScrollProgress).toBe(0.4);
    });

    it("pullAndMerge: 既読エピソード ID を両端末の和集合（Union）としてマージすること", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");

      // ローカルで第1話を既読化
      await chapterRepo.markChapterRead(
        "kakuyomu:16817330658027210412",
        1,
        true,
      );

      // リモートでは第1話（既にローカルで既読）と第2話（エピソードID）が既読
      const chapters = await chapterRepo.listChaptersByNovelId(
        "kakuyomu:16817330658027210412",
      );
      const firstEpId = chapters.find(
        (c) => c.chapterIndex === 1,
      )?.remoteChapterId;
      const secondEpId = chapters.find(
        (c) => c.chapterIndex === 2,
      )?.remoteChapterId;

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
            bookmarkChapterIndex: 1,
            lastReadAt: "2026-10-10T10:00:00.000Z",
            readChapterIds: [firstEpId!, secondEpId!],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-10-10T00:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();

      const mergedChapters = await chapterRepo.listChaptersByNovelId(
        "kakuyomu:16817330658027210412",
      );
      expect(mergedChapters.find((c) => c.chapterIndex === 1)?.isRead).toBe(
        true,
      );
      expect(mergedChapters.find((c) => c.chapterIndex === 2)?.isRead).toBe(
        true,
      );
      expect(mergedChapters.find((c) => c.chapterIndex === 3)?.isRead).toBe(
        false,
      );
    });

    it("pullAndMerge: 同一作品が存在する場合、リモートの updatedAt が新しければリモートの isFavorite (1 -> 0 / 0 -> 1) および updatedAt をローカル DB へ反映すること (Issue #266 / LWW)", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");

      // 1. ローカル isFavorite = false, リモート isFavorite = 1, remoteUpdatedAt > localUpdatedAt -> isFavorite: true に更新
      const remoteStateFav: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
            bookmarkChapterIndex: 1,
            lastReadAt: "2026-10-10T10:00:00.000Z",
            readChapterIds: [],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-10-20T10:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteStateFav));

      await engine.pullAndMerge();
      let local = await novelRepo.getNovelById("kakuyomu:16817330658027210412");
      expect(local?.isFavorite).toBe(true);
      expect(local?.updatedAt).toBe("2026-10-20T10:00:00.000Z");

      // 2. リモート側でさらにお気に入り解除 (isFavorite = 0) され、updatedAt が進んだ場合 -> isFavorite: false に更新
      const remoteStateUnfav: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
            bookmarkChapterIndex: 1,
            lastReadAt: "2026-10-10T10:00:00.000Z",
            readChapterIds: [],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-10-25T10:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteStateUnfav));

      await engine.pullAndMerge();
      local = await novelRepo.getNovelById("kakuyomu:16817330658027210412");
      expect(local?.isFavorite).toBe(false);
      expect(local?.updatedAt).toBe("2026-10-25T10:00:00.000Z");
    });

    it("pullAndMerge: 同一作品でローカルの updatedAt が新しいか同値の場合、ローカルの isFavorite および updatedAt が維持されること (Issue #266 / LWW)", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-20T00:00:00.000Z");
      await novelRepo.updateSyncMetadata?.("kakuyomu:16817330658027210412", {
        isFavorite: true,
        updatedAt: "2026-10-25T00:00:00.000Z",
        lastReadAt: "2026-10-25T00:00:00.000Z",
      });

      // 1. リモートの updatedAt が古い場合
      const remoteStateOld: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 0, // リモートは未登録だが古い
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
            bookmarkChapterIndex: 1,
            lastReadAt: "2026-10-10T10:00:00.000Z",
            readChapterIds: [],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-10-24T00:00:00.000Z", // ローカル(10-25)より古い
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteStateOld));

      await engine.pullAndMerge();
      let local = await novelRepo.getNovelById("kakuyomu:16817330658027210412");
      expect(local?.isFavorite).toBe(true);
      expect(local?.updatedAt).toBe("2026-10-25T00:00:00.000Z");

      // 2. リモートの updatedAt が同値の場合
      const remoteStateSame: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            ...remoteStateOld.novels["kakuyomu:16817330658027210412"],
            updatedAt: "2026-10-25T00:00:00.000Z", // 同値
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteStateSame));

      await engine.pullAndMerge();
      local = await novelRepo.getNovelById("kakuyomu:16817330658027210412");
      expect(local?.isFavorite).toBe(true);
      expect(local?.updatedAt).toBe("2026-10-25T00:00:00.000Z");
    });

    it("pullAndMerge: リモートのしおり更新（lastReadAt）とお気に入り更新（updatedAt）が同時に発生した場合、両方が反映され最終的にリモートの updatedAt が保持されること (Issue #266)", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");
      await db.execute(
        "UPDATE novels SET bookmark_chapter_index = 1, bookmark_scroll_progress = 0.2, last_read_at = '2026-10-20T00:00:00.000Z', updated_at = '2026-10-20T00:00:00.000Z' WHERE id = ?;",
        ["kakuyomu:16817330658027210412"],
      );

      const targetRemoteUpdatedAt = "2026-10-28T15:00:00.000Z";
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
            bookmarkChapterIndex: 2,
            lastReadAt: "2026-10-28T12:00:00.000Z", // 新しい読了
            readChapterIds: [],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: targetRemoteUpdatedAt, // 新しい更新日時
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      const local = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(local?.bookmarkChapterIndex).toBe(2);
      expect(local?.isFavorite).toBe(true);
      expect(local?.updatedAt).toBe(targetRemoteUpdatedAt);
    });

    it("pullAndMerge: 既存作品でリモート・ローカル共に lastReadAt が null の場合、しおり更新を行わないこと", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");
      await db.execute(
        "UPDATE novels SET bookmark_chapter_index = 1, bookmark_scroll_progress = 0.3, last_read_at = NULL WHERE id = ?;",
        ["kakuyomu:16817330658027210412"],
      );

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-10-10T00:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      const local = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(local?.bookmarkChapterIndex).toBe(1);
    });

    it("pullAndMerge: 401 Unauthorized エラー発生時に連携解除（signOut および setCloudSyncAccountEmail(null)）へ自動フォールバックすること", async () => {
      bridge.setSimulate401(true);
      bridge.setAuthState({ status: "connected", email: "user@example.com" });
      await appSettingsRepo.setCloudSyncAccountEmail("user@example.com");

      await expect(engine.pullAndMerge()).rejects.toThrow("401");
      expect(await bridge.getAuthState()).toEqual({ status: "unlinked" });
      expect(await appSettingsRepo.getCloudSyncAccountEmail()).toBeNull();
    });

    it("pushCurrentState: ローカル DB の作品一覧および Tombstone 一覧から正しい YommySyncState を生成し bridge.pushFile を呼び出すこと", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 2, 0.3);
      await chapterRepo.markChapterRead(
        "kakuyomu:16817330658027210412",
        1,
        true,
      );

      // 他の作品を削除して Tombstone を作成
      const index2 = {
        ...index,
        remoteWorkId: "9999999",
        canonicalUrl: "https://kakuyomu.jp/works/9999999",
        title: "削除予定作品",
      };
      await novelRepo.upsertNovelWithToc(index2, "2026-10-10T00:00:00.000Z");
      await novelRepo.deleteNovel("kakuyomu:9999999");

      await engine.pushCurrentState();

      const pushedContent = bridge.getFileContent();
      expect(pushedContent).not.toBeNull();
      const pushedState = JSON.parse(pushedContent!) as YommySyncState;

      expect(pushedState.version).toBe(1);
      expect(pushedState.novels["kakuyomu:16817330658027210412"]).toBeDefined();
      expect(
        pushedState.novels["kakuyomu:16817330658027210412"]
          .bookmarkChapterIndex,
      ).toBe(2);
      expect(
        pushedState.novels["kakuyomu:16817330658027210412"].readChapterIds,
      ).toHaveLength(1);
      expect(pushedState.deletedNovels["kakuyomu:9999999"]).toBeDefined();

      const lastSynced = await appSettingsRepo.getCloudSyncLastSyncedAt();
      expect(lastSynced).toBeGreaterThan(0);
    });

    it("pushCurrentState: 既存のリモート Tombstone とローカル Tombstone がマージ（和集合）されて Push されること", async () => {
      const baseNow = Date.now();
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date(baseNow - 1 * 86400000).toISOString(),
        novels: {},
        deletedNovels: {
          "kakuyomu:remote-deleted-1": new Date(
            baseNow - 5 * 86400000,
          ).toISOString(),
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      // ローカルで別作品を削除
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(
        index,
        new Date(baseNow - 10 * 86400000).toISOString(),
      );
      await novelRepo.deleteNovel("kakuyomu:16817330658027210412");

      await engine.pushCurrentState();

      const pushedContent = bridge.getFileContent();
      const pushedState = JSON.parse(pushedContent!) as YommySyncState;

      expect(
        pushedState.deletedNovels["kakuyomu:remote-deleted-1"],
      ).toBeDefined();
      expect(
        pushedState.deletedNovels["kakuyomu:16817330658027210412"],
      ).toBeDefined();
    });

    it("pushCurrentState: 再登録作品（createdAt > deletedAt）の作品 ID が Tombstone に含まれていても除外され、purgeDeletedNovels が実行されること", async () => {
      const baseNow = Date.now();
      const purgeSpy = vi.spyOn(novelRepo, "purgeDeletedNovels");
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      // 再登録日時（2日前）がリモートの古い Tombstone（5日前）より新しい状態
      await novelRepo.upsertNovelWithToc(
        index,
        new Date(baseNow - 2 * 86400000).toISOString(),
      );

      // リモート側に該当作品の古い Tombstone（30日保持期間内）が残存している状態をシミュレート
      const recentTombstoneIso = new Date(baseNow - 5 * 86400000).toISOString();
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date(baseNow - 3 * 86400000).toISOString(),
        novels: {},
        deletedNovels: {
          "kakuyomu:16817330658027210412": recentTombstoneIso,
          "kakuyomu:deleted-other": recentTombstoneIso,
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pushCurrentState();

      expect(purgeSpy).toHaveBeenCalledWith(["kakuyomu:16817330658027210412"]);
      const pushedContent = bridge.getFileContent();
      const state = JSON.parse(pushedContent!) as YommySyncState;
      expect(
        state.deletedNovels["kakuyomu:16817330658027210412"],
      ).toBeUndefined();
      expect(state.deletedNovels["kakuyomu:deleted-other"]).toBeDefined();
    });

    it("pushCurrentState: リモートの deletedNovels に存在する削除作品（deletedAt >= createdAt）がローカルに残存している場合、ローカル DB から削除され Push ペイロードから除外されること (R1-43)", async () => {
      const baseNow = Date.now();
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      // 端末 A で 10日前に作品を登録
      await novelRepo.upsertNovelWithToc(
        index,
        new Date(baseNow - 10 * 86400000).toISOString(),
      );

      // リモート側で 5日前に作品が削除され Tombstone が記録されている
      const remoteDeletedAt = new Date(baseNow - 5 * 86400000).toISOString();
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date(baseNow - 4 * 86400000).toISOString(),
        novels: {},
        deletedNovels: {
          "kakuyomu:16817330658027210412": remoteDeletedAt,
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      // 未 Pull のまま pushCurrentState を実行
      await engine.pushCurrentState();

      // 1. ローカル DB から作品が削除されていること
      expect(
        await novelRepo.getNovelById("kakuyomu:16817330658027210412"),
      ).toBeNull();

      // 2. Push された state において、novels に作品が含まれず、deletedNovels に維持されていること (ゾンビ復活防止)
      const pushedContent = bridge.getFileContent();
      const state = JSON.parse(pushedContent!) as YommySyncState;
      expect(state.novels["kakuyomu:16817330658027210412"]).toBeUndefined();
      expect(state.deletedNovels["kakuyomu:16817330658027210412"]).toBe(
        remoteDeletedAt,
      );
    });

    it("buildMergedSyncNovels: remoteState.deletedNovels に含まれる作品が localNovels に存在し削除優先条件を満たす場合、除外されること (R1-43)", () => {
      const engineWithPrivates = engine as unknown as {
        buildMergedSyncNovels: (
          localNovels: Record<string, SyncNovelData>,
          localTombstoneMap: Map<string, number>,
          remoteState: YommySyncState | null,
        ) => Record<string, SyncNovelData>;
      };

      const localNovels: Record<string, SyncNovelData> = {
        "kakuyomu:1": {
          id: "kakuyomu:1",
          siteType: "kakuyomu",
          remoteWorkId: "1",
          canonicalUrl: "https://kakuyomu.jp/works/1",
          title: "テスト小説",
          author: "テスト作者",
          synopsis: "あらすじ",
          totalChapters: 3,
          isFavorite: 0,
          hasNewUpdate: 0,
          latestEpisodePublishedAt: "2026-10-01T00:00:00.000Z",
          bookmarkChapterIndex: 1,
          lastReadAt: null,
          readChapterIds: [],
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
      };

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-15T00:00:00.000Z",
        novels: {},
        deletedNovels: {
          "kakuyomu:1": "2026-10-10T00:00:00.000Z",
        },
      };

      const result = engineWithPrivates.buildMergedSyncNovels(
        localNovels,
        new Map(),
        remoteState,
      );

      expect(result["kakuyomu:1"]).toBeUndefined();
    });

    it("pushCurrentState: 401 エラー発生時に連携解除へ自動フォールバックすること", async () => {
      bridge.setSimulate401(true);
      bridge.setAuthState({ status: "connected", email: "user@example.com" });
      await appSettingsRepo.setCloudSyncAccountEmail("user@example.com");

      await expect(engine.pushCurrentState()).rejects.toThrow("401");
      expect(await bridge.getAuthState()).toEqual({ status: "unlinked" });
      expect(await appSettingsRepo.getCloudSyncAccountEmail()).toBeNull();
    });

    it("デバウンス制御: scheduleDebouncedPush が指定時間デバウンスされ、連続呼び出し時にタイマーがリセットされること", async () => {
      vi.useFakeTimers();
      const pushSpy = vi.spyOn(engine, "pushCurrentState").mockResolvedValue();

      engine.scheduleDebouncedPush(2500);
      vi.advanceTimersByTime(1000);
      expect(pushSpy).not.toHaveBeenCalled();

      // 再度スケジュール（リセット）
      engine.scheduleDebouncedPush(2500);
      vi.advanceTimersByTime(2000);
      expect(pushSpy).not.toHaveBeenCalled();

      // 2500ms 経過で実行
      vi.advanceTimersByTime(500);
      expect(pushSpy).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
    });

    it("cancelDebouncedPush で保留中の Push がキャンセルされること", async () => {
      vi.useFakeTimers();
      const pushSpy = vi.spyOn(engine, "pushCurrentState").mockResolvedValue();

      engine.scheduleDebouncedPush(2500);
      vi.advanceTimersByTime(1000);
      engine.cancelDebouncedPush();

      vi.advanceTimersByTime(3000);
      expect(pushSpy).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("flushDebouncedPush で保留中の Push が即時実行されること", async () => {
      vi.useFakeTimers();
      const pushSpy = vi.spyOn(engine, "pushCurrentState").mockResolvedValue();

      engine.scheduleDebouncedPush(2500);
      expect(pushSpy).not.toHaveBeenCalled();

      await engine.flushDebouncedPush();
      expect(pushSpy).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
    });

    it("notifyChanged が scheduleDebouncedPush をトリガーすること", () => {
      const scheduleSpy = vi
        .spyOn(engine, "scheduleDebouncedPush")
        .mockReturnValue(Promise.resolve());

      engine.notifyChanged(2000);
      expect(scheduleSpy).toHaveBeenCalledWith(2000);
    });

    it("sync: pullAndMerge の後に pushCurrentState を順次実行すること", async () => {
      const pullSpy = vi
        .spyOn(engine, "pullAndMerge")
        .mockResolvedValue({ pulled: true, mergedNovels: 1 });
      const pushSpy = vi.spyOn(engine, "pushCurrentState").mockResolvedValue();

      const result = await engine.sync();
      expect(pullSpy).toHaveBeenCalledTimes(1);
      expect(pushSpy).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ pulled: true, mergedNovels: 1 });
    });

    it("pullAndMerge: パーサーが見つからないリモート作品は安全にスキップされること", async () => {
      vi.spyOn(parserRegistry, "getParser").mockReturnValue(undefined);

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "未対応パーサー作品",
            author: "作者",
            synopsis: "あらすじ",
            totalChapters: 1,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const result = await engine.pullAndMerge();
      expect(result.pulled).toBe(true);
      expect(await novelRepo.listNovels()).toHaveLength(0);
    });

    it("pullAndMerge: 既存作品でリモートの bookmarkChapterIndex が null の場合、しおり更新を行わないこと", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 2, 0.5);

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
            bookmarkChapterIndex: null,
            lastReadAt: "2026-11-01T10:00:00.000Z",
            readChapterIds: [],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-11-01T10:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      const local = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(local?.bookmarkChapterIndex).toBe(2);
      expect(local?.bookmarkScrollProgress).toBe(0.5);
    });

    it("pushCurrentState: お気に入り・新着・最新話公開日時を含む作品が正しくマッピングされること", async () => {
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");

      // is_favorite = 1, has_new_update = 1, latest_episode_published_at を設定
      await db.execute(
        `UPDATE novels
         SET is_favorite = 1, has_new_update = 1, latest_episode_published_at = '2026-10-31T00:00:00.000Z'
         WHERE id = ?;`,
        ["kakuyomu:16817330658027210412"],
      );

      await engine.pushCurrentState();
      const pushedContent = bridge.getFileContent();
      const state = JSON.parse(pushedContent!) as YommySyncState;
      const pushed = state.novels["kakuyomu:16817330658027210412"];
      expect(pushed.isFavorite).toBe(1);
      expect(pushed.hasNewUpdate).toBe(1);
      expect(pushed.latestEpisodePublishedAt).toBe("2026-10-31T00:00:00.000Z");

      // latest_episode_published_at が null のケースも検証（前回 Push 分のマージ影響を避けるためリモートをリセット）
      bridge.setFileContent(null);
      await db.execute(
        "UPDATE novels SET latest_episode_published_at = NULL WHERE id = ?;",
        ["kakuyomu:16817330658027210412"],
      );
      await engine.pushCurrentState();
      const pushedState2 = JSON.parse(
        bridge.getFileContent()!,
      ) as YommySyncState;
      expect(
        pushedState2.novels["kakuyomu:16817330658027210412"]
          .latestEpisodePublishedAt,
      ).toBeNull();
    });

    it("novelRepository.getDeletedNovels が未定義の場合でも pullAndMerge および pushCurrentState が正常に動作すること", async () => {
      const customNovelRepo = Object.create(novelRepo);
      customNovelRepo.getDeletedNovels = undefined;

      const customEngine = new SyncEngine({
        bridge,
        novelRepository: customNovelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-31T12:00:00.000Z",
        novels: {},
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const pullRes = await customEngine.pullAndMerge();
      expect(pullRes.pulled).toBe(true);

      await customEngine.pushCurrentState();
      const pushedContent = bridge.getFileContent();
      const state = JSON.parse(pushedContent!) as YommySyncState;
      expect(state.deletedNovels).toEqual({});
    });

    it("pushCurrentState: getNovelById が null を返した場合はその作品をスキップすること", async () => {
      vi.spyOn(novelRepo, "listNovels").mockResolvedValue([
        {
          id: "kakuyomu:deleted_midway",
          siteType: "kakuyomu",
          remoteWorkId: "deleted_midway",
          canonicalUrl: "https://kakuyomu.jp/works/deleted_midway",
          title: "削除途中",
          author: "作者",
          totalChapters: 1,
          cachedChapters: 0,
          totalByteSize: 0,
          bookmarkChapterIndex: null,
          bookmarkScrollProgress: 0,
          isFavorite: false,
          lastCheckedAt: null,
          lastReadAt: null,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
      ]);
      vi.spyOn(novelRepo, "getNovelById").mockResolvedValue(null);

      await engine.pushCurrentState();
      const pushedContent = bridge.getFileContent();
      const state = JSON.parse(pushedContent!) as YommySyncState;
      expect(Object.keys(state.novels)).toHaveLength(0);
    });

    it("pushCurrentState: リモートの Tombstone がローカルの Tombstone より古い場合はローカルの日時を維持すること", async () => {
      const now = Date.now();
      const remoteDeletedAt = new Date(now - 10 * 86400000).toISOString();
      const localDeletedAt = now - 5 * 86400000;

      // リモートの古い Tombstone をセット
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date(now - 2000).toISOString(),
        novels: {},
        deletedNovels: {
          "kakuyomu:tombstone-test": remoteDeletedAt,
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      // ローカルの新しい Tombstone
      vi.spyOn(novelRepo, "getDeletedNovels").mockResolvedValue([
        {
          id: "kakuyomu:tombstone-test",
          deletedAt: localDeletedAt,
        },
      ]);

      await engine.pushCurrentState();
      const pushedContent = bridge.getFileContent();
      const state = JSON.parse(pushedContent!) as YommySyncState;
      expect(state.deletedNovels["kakuyomu:tombstone-test"]).toBe(
        new Date(localDeletedAt).toISOString(),
      );
    });

    it("scheduleDebouncedPush: タイマー実行時に pushCurrentState が失敗した場合は Promise が reject されること", async () => {
      vi.useFakeTimers();
      const error = new Error("Push network error");
      vi.spyOn(engine, "pushCurrentState").mockRejectedValue(error);

      const promise = engine.scheduleDebouncedPush(2500);
      vi.advanceTimersByTime(2500);

      await expect(promise).rejects.toThrow("Push network error");
      vi.useRealTimers();
    });

    it("flushDebouncedPush: pushCurrentState が失敗した場合は例外が再スローされること", async () => {
      vi.useFakeTimers();
      const error = new Error("Flush error");
      vi.spyOn(engine, "pushCurrentState").mockRejectedValue(error);

      const promise = engine.scheduleDebouncedPush(2500);
      promise.catch(() => {});
      await expect(engine.flushDebouncedPush()).rejects.toThrow("Flush error");
      vi.useRealTimers();
    });

    it("scheduleDebouncedPush: 呼び出し元が未監視の場合でも push 失敗時の未処理例外が漏洩しないこと", async () => {
      vi.useFakeTimers();
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      try {
        vi.spyOn(engine, "pushCurrentState").mockRejectedValue(
          new Error("Background push failed"),
        );

        // await / catch しない未監視呼び出し
        engine.scheduleDebouncedPush(2500);

        vi.advanceTimersByTime(2500);
        await Promise.resolve(); // マイクロタスク進行

        expect(unhandledRejections).toHaveLength(0);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        vi.useRealTimers();
      }
    });

    it("SyncEngine: isSyncing が同期実行中に true となり、完了後に false に戻ること", async () => {
      expect(engine.isSyncing).toBe(false);

      let wasSyncingDuringPull = false;
      vi.spyOn(bridge, "pullFile").mockImplementation(async () => {
        wasSyncingDuringPull = engine.isSyncing;
        return null;
      });

      await engine.pullAndMerge();
      expect(wasSyncingDuringPull).toBe(true);
      expect(engine.isSyncing).toBe(false);
    });

    it("SyncEngine: sync の多重並行呼び出し時に Single-flight 制御により同一 Promise を共有し重複実行されないこと", async () => {
      const pullSpy = vi.spyOn(engine, "pullAndMerge");
      const pushSpy = vi.spyOn(engine, "pushCurrentState");

      let pullFileCallCount = 0;
      let pushFileCallCount = 0;
      let notifyPull1Started!: () => void;
      const onPull1Started = new Promise<void>((r) => {
        notifyPull1Started = r;
      });
      let releasePull1!: () => void;
      const pull1Gate = new Promise<void>((r) => {
        releasePull1 = r;
      });
      let notifyPushStarted!: () => void;
      const onPushStarted = new Promise<void>((r) => {
        notifyPushStarted = r;
      });
      let releasePush!: () => void;
      const pushGate = new Promise<void>((r) => {
        releasePush = r;
      });

      vi.spyOn(bridge, "pullFile").mockImplementation(async () => {
        pullFileCallCount++;
        if (pullFileCallCount === 1) {
          notifyPull1Started();
          await pull1Gate;
        }
        return null;
      });
      vi.spyOn(bridge, "pushFile").mockImplementation(async () => {
        pushFileCallCount++;
        notifyPushStarted();
        await pushGate;
      });

      const p1 = engine.sync();
      const p2 = engine.sync();
      const p3 = engine.sync();

      await onPull1Started;
      expect(engine.isSyncing).toBe(true);
      expect(pullFileCallCount).toBe(1);

      releasePull1();
      await onPushStarted;
      expect(pushFileCallCount).toBe(1);

      releasePush();
      const [res1, res2, res3] = await Promise.all([p1, p2, p3]);

      expect(pullSpy).toHaveBeenCalledTimes(1);
      expect(pushSpy).toHaveBeenCalledTimes(1);
      // pullAndMerge で 1 回、pushCurrentState の Tombstone マージで 1 回の計 2 回
      expect(pullFileCallCount).toBe(2);
      expect(pushFileCallCount).toBe(1);
      expect(res1).toEqual(res2);
      expect(res2).toEqual(res3);
      expect(engine.isSyncing).toBe(false);
    });

    it("SyncEngine: pullAndMerge と pushCurrentState が並行実行された場合に排他ロックにより直列化されること", async () => {
      const executionOrder: string[] = [];
      let pullCalls = 0;
      let notifyPull1Started!: () => void;
      const onPull1Started = new Promise<void>((r) => {
        notifyPull1Started = r;
      });
      let releasePull1!: () => void;
      const pull1Gate = new Promise<void>((r) => {
        releasePull1 = r;
      });
      let notifyPull2Started!: () => void;
      const onPull2Started = new Promise<void>((r) => {
        notifyPull2Started = r;
      });
      let releasePull2!: () => void;
      const pull2Gate = new Promise<void>((r) => {
        releasePull2 = r;
      });
      let notifyPushStarted!: () => void;
      const onPushStarted = new Promise<void>((r) => {
        notifyPushStarted = r;
      });
      let releasePush!: () => void;
      const pushGate = new Promise<void>((r) => {
        releasePush = r;
      });

      vi.spyOn(bridge, "pullFile").mockImplementation(async () => {
        pullCalls += 1;
        executionOrder.push("pullFile:start");
        if (pullCalls === 1) {
          notifyPull1Started();
          await pull1Gate;
        } else {
          notifyPull2Started();
          await pull2Gate;
        }
        executionOrder.push("pullFile:end");
        return null;
      });

      vi.spyOn(bridge, "pushFile").mockImplementation(async () => {
        executionOrder.push("pushFile:start");
        notifyPushStarted();
        await pushGate;
        executionOrder.push("pushFile:end");
      });

      const pPull = engine.pullAndMerge();
      const pPush = engine.pushCurrentState();

      await onPull1Started;
      await Promise.resolve();
      expect(executionOrder).toEqual(["pullFile:start"]);

      releasePull1();
      await onPull2Started;
      await Promise.resolve();
      expect(executionOrder).toEqual([
        "pullFile:start",
        "pullFile:end",
        "pullFile:start",
      ]);

      releasePull2();
      await onPushStarted;
      releasePush();
      await Promise.all([pPull, pPush]);

      expect(executionOrder).toEqual([
        "pullFile:start",
        "pullFile:end",
        "pullFile:start",
        "pullFile:end",
        "pushFile:start",
        "pushFile:end",
      ]);
      expect(engine.isSyncing).toBe(false);
    });
  });

  describe("isUnauthorizedError (401 判定)", () => {
    it("falsy な値では false を返すこと", () => {
      expect(isUnauthorizedError(null)).toBe(false);
      expect(isUnauthorizedError(undefined)).toBe(false);
      expect(isUnauthorizedError("")).toBe(false);
    });

    it("オブジェクトの status が 401 の場合に true、それ以外で false を返すこと", () => {
      expect(isUnauthorizedError({ status: 401 })).toBe(true);
      expect(isUnauthorizedError({ status: 500 })).toBe(false);
    });

    it("Error インスタンスの message に 401 または Unauthorized が含まれる場合に true を返すこと", () => {
      expect(
        isUnauthorizedError(new Error("Request failed with status code 401")),
      ).toBe(true);
      expect(isUnauthorizedError(new Error("Unauthorized access"))).toBe(true);
      expect(isUnauthorizedError(new Error("Network timeout"))).toBe(false);
    });

    it("文字列に 401 または Unauthorized が含まれる場合に true を返すこと", () => {
      expect(isUnauthorizedError("HTTP 401 error")).toBe(true);
      expect(isUnauthorizedError("Unauthorized response")).toBe(true);
      expect(isUnauthorizedError("Internal Server Error 500")).toBe(false);
    });

    it("作品URLや作品IDにたまたま '401' が含まれていても誤判定して true を返さないこと (R1-13)", () => {
      expect(
        isUnauthorizedError(
          new Error(
            "Failed to fetch https://kakuyomu.jp/works/16817330658027210401",
          ),
        ),
      ).toBe(false);
      expect(isUnauthorizedError("Downloaded 4010 bytes for episode 401")).toBe(
        false,
      );
      expect(
        isUnauthorizedError(new Error("Novel kakuyomu:40123 not found")),
      ).toBe(false);
    });
  });

  describe("横断レビュー指摘事項の是正検証 (R1-05, R1-10, R1-11, R1-12, R1-14, R1-28)", () => {
    it("リモート作品取得失敗時に作品単位で try/catch され、他作品の同期が継続すること (R1-05)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const errorUrl = "https://kakuyomu.jp/works/99999999999999999999";

      httpClient.setResponse(validUrl, (options) => ({
        status: 200,
        url: options.url,
        headers: {},
        html: workIndexHtml,
      }));
      httpClient.setResponse(errorUrl, () => {
        throw new Error("HTTP 500: Internal Server Error");
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date().toISOString(),
        novels: {
          "kakuyomu:99999999999999999999": {
            id: "kakuyomu:99999999999999999999",
            siteType: "kakuyomu",
            remoteWorkId: "99999999999999999999",
            canonicalUrl: errorUrl,
            title: "エラー作品",
            author: "不詳",
            synopsis: "あらすじ",
            totalChapters: 1,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: validUrl,
            title: "正常作品",
            author: "小野崎",
            synopsis: "あらすじ",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
        deletedNovels: {},
      };

      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      // エラー作品があっても全体例外で死なず、正常作品がマージされること
      const result = await engine.pullAndMerge();
      expect(result.pulled).toBe(true);

      const savedValid = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(savedValid).not.toBeNull();
      expect(savedValid?.title).toBe("境界迷宮と異界の魔術師");

      const savedError = await novelRepo.getNovelById(
        "kakuyomu:99999999999999999999",
      );
      expect(savedError).toBeNull();
    });

    it("Push 前にリモート novels と和集合マージし、他端末で追加された作品が消失しないこと (R1-10)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      // リモートに既に作品 A が存在
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date().toISOString(),
        novels: {
          "kakuyomu:11111111111111111111": {
            id: "kakuyomu:11111111111111111111",
            siteType: "kakuyomu",
            remoteWorkId: "11111111111111111111",
            canonicalUrl: "https://kakuyomu.jp/works/11111111111111111111",
            title: "端末Bの作品",
            author: "著者B",
            synopsis: "あらすじB",
            totalChapters: 5,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      // ローカルには作品 B のみを追加
      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      httpClient.setResponse(validUrl, (options) => ({
        status: 200,
        url: options.url,
        headers: {},
        html: workIndexHtml,
      }));
      const parser = parserRegistry.getParser(validUrl)!;
      const index = parser.parseNovelIndex(workIndexHtml, validUrl);
      await novelRepo.upsertNovelWithToc(index, new Date().toISOString());

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      // ローカル側から Push を実行
      await engine.pushCurrentState();

      // リモートの最新状態を確認: 作品 A と作品 B の両方が保持されていること
      const latestRaw = await bridge.pullFile();
      expect(latestRaw).not.toBeNull();
      const parsed = validateSyncState(latestRaw!);
      expect(parsed.novels["kakuyomu:11111111111111111111"]).toBeDefined();
      expect(parsed.novels["kakuyomu:16817330658027210412"]).toBeDefined();
    });

    it("Push 前のリモート novels 和集合マージ時、ローカルで削除済みの作品は createdAt と deletedAt の比較により除外または復活すること", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      // ローカルの Tombstone（30日保持期間内）:
      const baseNow = Date.now();
      const deletedAtMs = baseNow - 5 * 86400000;
      await db.execute(
        "INSERT INTO deleted_novels (id, deleted_at) VALUES (?, ?), (?, ?);",
        ["kakuyomu:del1", deletedAtMs, "kakuyomu:del3", deletedAtMs],
      );

      // リモートの状態:
      // del1: createdAt が deletedAt より古い -> 除外されるべき
      // del3: createdAt が deletedAt より新しい (再作成) -> マージされるべき
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date(baseNow).toISOString(),
        novels: {
          "kakuyomu:del1": {
            id: "kakuyomu:del1",
            siteType: "kakuyomu",
            remoteWorkId: "del1",
            canonicalUrl: "https://kakuyomu.jp/works/del1",
            title: "古い削除作品",
            author: "著者",
            synopsis: "あらすじ",
            totalChapters: 1,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: new Date(baseNow - 6 * 86400000).toISOString(),
            updatedAt: new Date(baseNow - 4 * 86400000).toISOString(),
          },
          "kakuyomu:del3": {
            id: "kakuyomu:del3",
            siteType: "kakuyomu",
            remoteWorkId: "del3",
            canonicalUrl: "https://kakuyomu.jp/works/del3",
            title: "再作成作品",
            author: "著者",
            synopsis: "あらすじ",
            totalChapters: 1,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: new Date(baseNow - 3 * 86400000).toISOString(),
            updatedAt: new Date(baseNow - 3 * 86400000).toISOString(),
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      await engine.pushCurrentState();

      const latestRaw = await bridge.pullFile();
      const parsed = validateSyncState(latestRaw!);
      expect(parsed.novels["kakuyomu:del1"]).toBeUndefined();
      expect(parsed.novels["kakuyomu:del3"]).toBeDefined();
    });

    it("ローカルで削除された作品について、リモートの updatedAt ではなく createdAt が deletedAt より後でない限り復活しないこと (R1-11)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const novelId = "kakuyomu:16817330658027210412";
      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      httpClient.setResponse(validUrl, (options) => ({
        status: 200,
        url: options.url,
        headers: {},
        html: workIndexHtml,
      }));

      // 作品を一度追加して削除（deleted_novels に過去時刻で記録: T_created < T_deleted < T_updated < now）
      const baseNow = Date.now();
      const createdAtIso = new Date(baseNow - 180_000).toISOString();
      const deletedAtMs = baseNow - 120_000;
      const remoteUpdatedAtIso = new Date(baseNow - 60_000).toISOString();
      const lastSyncedAtIso = new Date(baseNow - 30_000).toISOString();

      const parser = parserRegistry.getParser(validUrl)!;
      const index = parser.parseNovelIndex(workIndexHtml, validUrl);
      await novelRepo.upsertNovelWithToc(index, createdAtIso);
      await novelRepo.deleteNovel(novelId, deletedAtMs);

      // ローカル削除日時
      const tombstones = (await novelRepo.getDeletedNovels?.()) ?? [];
      expect(tombstones.length).toBe(1);
      expect(tombstones[0].deletedAt).toBe(deletedAtMs);

      // リモート側のデータ: 作成日は削除前だが、サイト更新により updatedAt が削除時刻より新しい（かつ now 未満の過去時刻）
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: lastSyncedAtIso,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: validUrl,
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ",
            totalChapters: 3,
            isFavorite: 0,
            hasNewUpdate: 1,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: null,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: createdAtIso, // 削除より前
            updatedAt: remoteUpdatedAtIso, // 削除より後・かつ now 未満
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      await engine.pullAndMerge();

      // updatedAt が新しくても createdAt が削除前なので復元されないこと
      const novel = await novelRepo.getNovelById(novelId);
      expect(novel).toBeNull();
    });

    it("新規作品取込時にリモートの lastReadAt および isFavorite が保持されること (R1-12)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const novelId = "kakuyomu:16817330658027210412";
      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      httpClient.setResponse(validUrl, (options) => ({
        status: 200,
        url: options.url,
        headers: {},
        html: workIndexHtml,
      }));

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date().toISOString(),
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: validUrl,
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ",
            totalChapters: 3,
            isFavorite: 1, // お気に入り
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            lastReadAt: "2026-10-30T10:00:00.000Z", // 最終閲覧日時
            readChapterIds: ["1"],
            createdAt: "2026-10-20T00:00:00.000Z",
            updatedAt: "2026-10-30T10:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      await engine.pullAndMerge();

      const novel = await novelRepo.getNovelById(novelId);
      expect(novel).not.toBeNull();
      expect(novel?.isFavorite).toBe(true);
      expect(novel?.lastReadAt).toBe("2026-10-30T10:00:00.000Z");
    });

    it("新規作品取込時に bookmarkChapterIndex があっても、リモートの lastReadAt が null の場合は null が保持されること (R1-12)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const novelId = "kakuyomu:16817330658027210412";
      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      httpClient.setResponse(validUrl, (options) => ({
        status: 200,
        url: options.url,
        headers: {},
        html: workIndexHtml,
      }));

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date().toISOString(),
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: validUrl,
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ",
            totalChapters: 3,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            lastReadAt: null,
            readChapterIds: [],
            createdAt: "2026-10-20T00:00:00.000Z",
            updatedAt: "2026-10-30T10:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      await engine.pullAndMerge();

      const novel = await novelRepo.getNovelById(novelId);
      expect(novel).not.toBeNull();
      expect(novel?.isFavorite).toBe(false);
      expect(novel?.lastReadAt).toBeNull();
    });

    it("未連携（unlinked）時に pullAndMerge / pushCurrentState がスキップされること (R1-14)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge(); // デフォルト未連携 (unlinked)

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const pullSpy = vi.spyOn(bridge, "pullFile");
      const pushSpy = vi.spyOn(bridge, "pushFile");

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const pullResult = await engine.pullAndMerge();
      expect(pullResult).toEqual({ pulled: false, mergedNovels: 0 });
      expect(pullSpy).not.toHaveBeenCalled();

      await engine.pushCurrentState();
      expect(pushSpy).not.toHaveBeenCalled();
    });

    it("30日以上経過した古い Tombstone（deletedNovels）が自動的にパージされること (R1-28)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const now = Date.now();
      const thirtyOneDaysAgoMs = now - 31 * 24 * 60 * 60 * 1000;
      const fiveDaysAgoMs = now - 5 * 24 * 60 * 60 * 1000;

      // リモートに 31日前の Tombstone と 5日前の Tombstone がある
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: new Date().toISOString(),
        novels: {},
        deletedNovels: {
          "kakuyomu:old-tombstone": new Date(thirtyOneDaysAgoMs).toISOString(),
          "kakuyomu:recent-tombstone": new Date(fiveDaysAgoMs).toISOString(),
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      await engine.pushCurrentState();

      const latestRaw = await bridge.pullFile();
      expect(latestRaw).not.toBeNull();
      const parsed = validateSyncState(latestRaw!);

      // 31日前の Tombstone はパージされ、5日前のものは保持されること
      expect(parsed.deletedNovels["kakuyomu:old-tombstone"]).toBeUndefined();
      expect(parsed.deletedNovels["kakuyomu:recent-tombstone"]).toBeDefined();
    });

    it("pushCurrentState 単体実行時にローカルとリモートの双方に同一作品が存在する場合、readChapterIds の和集合・lastReadAt/bookmarkChapterIndex の LWW・updatedAt/isFavorite の LWW でフィールドマージされること (R2-01)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const parser = parserRegistry.getParser(validUrl)!;
      const index = parser.parseNovelIndex(workIndexHtml, validUrl);

      // ローカルに作品を登録（第1話既読、しおり第1話、isFavorite=0）
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");
      await chapterRepo.markChapterRead(
        "kakuyomu:16817330658027210412",
        1,
        true,
      );
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 1, 0.2);
      await db.execute(
        "UPDATE novels SET last_read_at = '2026-10-20T00:00:00.000Z', updated_at = '2026-10-20T00:00:00.000Z', is_favorite = 0 WHERE id = ?;",
        ["kakuyomu:16817330658027210412"],
      );

      const chapters = await chapterRepo.listChaptersByNovelId(
        "kakuyomu:16817330658027210412",
      );
      const ep1Id = chapters.find((c) => c.chapterIndex === 1)!.remoteChapterId;
      const ep2Id = chapters.find((c) => c.chapterIndex === 2)!.remoteChapterId;

      // ケース1: リモートの方が lastReadAt / updatedAt ともに新しい場合
      const remoteStateNewer: YommySyncState = {
        version: 1,
        lastSyncedAt: "2026-10-25T00:00:00.000Z",
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: validUrl,
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 3,
            lastReadAt: "2026-10-25T12:00:00.000Z",
            readChapterIds: [ep2Id],
            createdAt: "2026-10-10T00:00:00.000Z",
            updatedAt: "2026-10-25T12:00:00.000Z",
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteStateNewer));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      await engine.pushCurrentState();
      const pushed1 = validateSyncState((await bridge.pullFile())!);
      const merged1 = pushed1.novels["kakuyomu:16817330658027210412"];
      expect(merged1.readChapterIds).toEqual(
        expect.arrayContaining([ep1Id, ep2Id]),
      );
      expect(merged1.readChapterIds).toHaveLength(2);
      expect(merged1.bookmarkChapterIndex).toBe(3);
      expect(merged1.lastReadAt).toBe("2026-10-25T12:00:00.000Z");
      expect(merged1.isFavorite).toBe(1);
      expect(merged1.updatedAt).toBe("2026-10-25T12:00:00.000Z");

      // ケース2: リモートの lastReadAt は新しいが bookmarkChapterIndex が null の場合、ローカルの bookmarkChapterIndex を維持すること
      const remoteStateNullBookmark: YommySyncState = {
        ...remoteStateNewer,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...remoteStateNewer.novels["kakuyomu:16817330658027210412"],
            bookmarkChapterIndex: null,
            lastReadAt: "2026-10-26T00:00:00.000Z",
          },
        },
      };
      await bridge.pushFile(JSON.stringify(remoteStateNullBookmark));
      await engine.pushCurrentState();
      const pushed2 = validateSyncState((await bridge.pullFile())!);
      const merged2 = pushed2.novels["kakuyomu:16817330658027210412"];
      // 双方向 Push (Issue #418): ケース1のリモート第3話がローカル DB に反映済みのため、null しおり受信時は第3話が維持される
      expect(merged2.bookmarkChapterIndex).toBe(3);
      expect(merged2.lastReadAt).toBe("2026-10-26T00:00:00.000Z");

      // ケース3: ローカルの方が lastReadAt / updatedAt ともに新しい（またはリモート lastReadAt が null）場合、ローカルの値を維持すること
      await db.execute(
        "UPDATE novels SET bookmark_chapter_index = 1, last_read_at = NULL, updated_at = '2026-10-30T00:00:00.000Z', is_favorite = 0 WHERE id = ?;",
        ["kakuyomu:16817330658027210412"],
      );
      const remoteStateOlder: YommySyncState = {
        ...remoteStateNewer,
        novels: {
          "kakuyomu:16817330658027210412": {
            ...remoteStateNewer.novels["kakuyomu:16817330658027210412"],
            isFavorite: 1,
            bookmarkChapterIndex: 3,
            lastReadAt: null,
            updatedAt: "2026-10-15T00:00:00.000Z",
          },
        },
      };
      await bridge.pushFile(JSON.stringify(remoteStateOlder));
      await engine.pushCurrentState();
      const pushed3 = validateSyncState((await bridge.pullFile())!);
      const merged3 = pushed3.novels["kakuyomu:16817330658027210412"];
      expect(merged3.bookmarkChapterIndex).toBe(1);
      expect(merged3.lastReadAt).toBeNull();
      expect(merged3.isFavorite).toBe(0);
      expect(merged3.updatedAt).toBe("2026-10-30T00:00:00.000Z");
    });

    it("cancelDebouncedPush 呼び出し時に scheduleDebouncedPush の保留 Promise が resolve されハングしないこと (R2-09)", async () => {
      vi.useFakeTimers();
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      // 保留なし時の cancelDebouncedPush も安全に完了すること
      engine.cancelDebouncedPush();

      let resolved = false;
      const pending = engine.scheduleDebouncedPush(2500).then(() => {
        resolved = true;
      });

      engine.cancelDebouncedPush();
      await pending;
      expect(resolved).toBe(true);
      vi.useRealTimers();
    });

    it("pushCurrentState 実行中の pullFile で 401 Unauthorized エラーが発生した際、bridge.signOut が重複せず 1 回のみ呼ばれること (R2-09)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const signOutSpy = vi.spyOn(bridge, "signOut");
      vi.spyOn(bridge, "pullFile").mockRejectedValueOnce(
        new Error("401 Unauthorized"),
      );

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry: createDefaultParserRegistry(),
        httpClient: new MockHttpClient(),
      });

      await expect(engine.pushCurrentState()).rejects.toThrow(
        "401 Unauthorized",
      );
      expect(signOutSpy).toHaveBeenCalledTimes(1);
    });

    it("ローカル作品で更新チェック（upsertNovelWithToc）やしおり更新が実行されても novels.updated_at が進まず、リモートのお気に入り更新が LWW で反映されること (R1-01, R1-19)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const initialTime = "2026-10-10T00:00:00.000Z";
      const parser = parserRegistry.getParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      )!;
      const index = await parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      await novelRepo.upsertNovelWithToc(index, initialTime);
      const seeded = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(seeded?.updatedAt).toBe(initialTime);

      // リモート端末 A で時刻 T2 にお気に入り ON
      const remoteFavoriteTime = "2026-10-20T10:00:00.000Z";
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: remoteFavoriteTime,
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "境界迷宮と異界の魔術師",
            author: "小野崎",
            synopsis: "あらすじ本文",
            totalChapters: 3,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            lastReadAt: "2026-10-15T00:00:00.000Z",
            readChapterIds: [],
            createdAt: initialTime,
            updatedAt: remoteFavoriteTime,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      // ローカル端末 B で時刻 T3 に更新チェックおよびしおり更新を実行
      const checkTime = "2026-10-25T00:00:00.000Z";
      await novelRepo.upsertNovelWithToc(index, checkTime);
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 2, 0.5);

      // ローカルの updatedAt は T1 のまま維持されていること
      const localBeforePull = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(localBeforePull?.updatedAt).toBe(initialTime);
      expect(localBeforePull?.isFavorite).toBe(false);

      // Pull 実行 -> remoteFavoriteTime (T2) > localUpdatedAt (T1) によりお気に入りが反映される
      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const pullResult = await engine.pullAndMerge();
      expect(pullResult.pulled).toBe(true);

      const localAfterPull = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(localAfterPull?.isFavorite).toBe(true);
      expect(localAfterPull?.updatedAt).toBe(remoteFavoriteTime);
    });
  });

  describe("Pull 完了イベント購読 (subscribePullCompleted)", () => {
    it("pullAndMerge 完了時に購読リスナーへ結果が通知され、unsubscribe 後は通知されないこと", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const listener = vi.fn();
      const unsubscribe = engine.subscribePullCompleted(listener);

      // 未連携状態でも完了結果 { pulled: false, mergedNovels: 0 } が通知されること
      await engine.pullAndMerge();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenLastCalledWith({
        pulled: false,
        mergedNovels: 0,
      });

      // 連携済み・リモートデータありの場合 { pulled: true, mergedNovels: N } が通知されること
      await bridge.signIn();
      const nowIso = new Date().toISOString();
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: nowIso,
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
            title: "同期作品",
            author: "著者",
            synopsis: "あらすじ",
            totalChapters: 3,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            lastReadAt: nowIso,
            readChapterIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      await engine.pullAndMerge();
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenLastCalledWith({
        pulled: true,
        mergedNovels: 1,
      });

      // unsubscribe 後は通知されない
      unsubscribe();
      await engine.pullAndMerge();
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it("購読リスナー内で例外がスローされても後続リスナーおよび pullAndMerge 本体が正常完了すること", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const throwingListener = vi.fn(() => {
        throw new Error("Listener failure");
      });
      const healthyListener = vi.fn();

      engine.subscribePullCompleted(throwingListener);
      engine.subscribePullCompleted(healthyListener);

      const result = await engine.pullAndMerge();
      expect(result).toEqual({ pulled: false, mergedNovels: 0 });
      expect(throwingListener).toHaveBeenCalledTimes(1);
      expect(healthyListener).toHaveBeenCalledTimes(1);
    });
  });

  describe("未同期ローカル変更の保持と pullAndMerge 後の自動 Push (R1-23)", () => {
    it("scheduleDebouncedPush 保留中に pullAndMerge を実行するとタイマーを解除して即時に pushCurrentState を実行し、保留 Promise を解決すること", async () => {
      vi.useFakeTimers();
      try {
        await resetTestDb();
        const db = await createInMemoryDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const appSettingsRepo = new SqlAppSettingsRepository(db);
        const bridge = new MockCloudSyncBridge();
        await bridge.signIn();

        const parserRegistry = createDefaultParserRegistry();
        const httpClient = new MockHttpClient();
        const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
        const parser = parserRegistry.getParser(validUrl)!;
        const index = parser.parseNovelIndex(workIndexHtml, validUrl);
        await novelRepo.upsertNovelWithToc(index, new Date().toISOString());
        await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 2, 0);

        const engine = new SyncEngine({
          bridge,
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          appSettingsRepository: appSettingsRepo,
          parserRegistry,
          httpClient,
        });

        const pushFileSpy = vi.spyOn(bridge, "pushFile");
        const pendingPromise = engine.scheduleDebouncedPush(2500);

        const pullResult = await engine.pullAndMerge();
        expect(pullResult).toEqual({ pulled: false, mergedNovels: 0 });
        expect(pushFileSpy).toHaveBeenCalledTimes(1);
        await expect(pendingPromise).resolves.toBeUndefined();

        // タイマーが既に解除されており重複 Push が起きないこと
        await vi.advanceTimersByTimeAsync(5000);
        expect(pushFileSpy).toHaveBeenCalledTimes(1);

        // Push 成功後は未同期フラグがクリアされ、次回 pullAndMerge で再 Push されないこと
        await engine.pullAndMerge();
        expect(pushFileSpy).toHaveBeenCalledTimes(1);
        pushFileSpy.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it("cancelDebouncedPush および未連携状態への遷移で未同期フラグがクリアされること", async () => {
      vi.useFakeTimers();
      try {
        await resetTestDb();
        const db = await createInMemoryDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const appSettingsRepo = new SqlAppSettingsRepository(db);
        const bridge = new MockCloudSyncBridge();
        await bridge.signIn();
        const parserRegistry = createDefaultParserRegistry();
        const httpClient = new MockHttpClient();

        const engine = new SyncEngine({
          bridge,
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          appSettingsRepository: appSettingsRepo,
          parserRegistry,
          httpClient,
        });

        const pushFileSpy = vi.spyOn(bridge, "pushFile");

        // 1. cancelDebouncedPush 後は pullAndMerge で Push しない
        const p1 = engine.scheduleDebouncedPush(2500);
        engine.cancelDebouncedPush();
        await expect(p1).resolves.toBeUndefined();
        await engine.pullAndMerge();
        expect(pushFileSpy).not.toHaveBeenCalled();

        // 2. 未連携状態で pullAndMerge すると未同期フラグがクリアされ、再連携後の pullAndMerge で不要な Push が走らないこと
        engine.scheduleDebouncedPush(2500);
        await bridge.signOut();
        await engine.pullAndMerge();
        await bridge.signIn();
        await engine.pullAndMerge();
        expect(pushFileSpy).not.toHaveBeenCalled();

        engine.cancelDebouncedPush();
        pushFileSpy.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it("pullAndMerge 後の即時 Push がオフライン等で失敗しても pullAndMerge は例外を投げず、hasUnsyncedChanges を保持して次回オンライン時にリトライすること", async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await resetTestDb();
        const db = await createInMemoryDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const appSettingsRepo = new SqlAppSettingsRepository(db);
        const bridge = new MockCloudSyncBridge();
        await bridge.signIn();

        const parserRegistry = createDefaultParserRegistry();
        const httpClient = new MockHttpClient();
        const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
        const parser = parserRegistry.getParser(validUrl)!;
        const index = parser.parseNovelIndex(workIndexHtml, validUrl);
        await novelRepo.upsertNovelWithToc(index, new Date().toISOString());

        const engine = new SyncEngine({
          bridge,
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          appSettingsRepository: appSettingsRepo,
          parserRegistry,
          httpClient,
        });

        // 初回リモートデータを設定
        await engine.pushCurrentState();

        const pushFileSpy = vi.spyOn(bridge, "pushFile");
        pushFileSpy.mockRejectedValueOnce(new Error("Offline push error"));

        // ケース1: タイマー保留中に pullAndMerge の追撃 Push が失敗しても例外をスローせず保留 Promise を解決し、次回 pullAndMerge で再Push されること
        const pendingPromise = engine.scheduleDebouncedPush(2500);
        const result1 = await engine.pullAndMerge();
        expect(result1.pulled).toBe(true);
        await expect(pendingPromise).resolves.toBeUndefined();
        expect(pushFileSpy).toHaveBeenCalledTimes(1);

        // 次回オンライン時（保留タイマーなしでも hasUnsyncedChanges が保持されているため自動リトライ）
        const result2 = await engine.pullAndMerge();
        expect(result2.pulled).toBe(true);
        expect(pushFileSpy).toHaveBeenCalledTimes(2);

        // ケース2: デバウンスタイマー自体の発火時 Push がオフラインで失敗したあと、次回 pullAndMerge で追撃 Push されること
        pushFileSpy.mockRejectedValueOnce(new Error("Debounced offline error"));
        const failedDebouncePromise = engine
          .scheduleDebouncedPush(100)
          .catch((err) => err);
        await vi.advanceTimersByTimeAsync(150);
        const caughtErr = await failedDebouncePromise;
        expect(caughtErr).toBeInstanceOf(Error);
        expect(pushFileSpy).toHaveBeenCalledTimes(3);

        await engine.pullAndMerge();
        expect(pushFileSpy).toHaveBeenCalledTimes(4);

        pushFileSpy.mockRestore();
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe("既存作品の自動目次補完・範囲外しおり保護・メタデータ集約 (R1-19)", () => {
    it("mergeExistingNovel: リモートの話数・しおり・未知既読話が存在する場合、目次を再取得して updateOnly で補完し、最新話のしおりと既読を反映すること", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const parser = parserRegistry.getParser(validUrl)!;
      const fullIndex = parser.parseNovelIndex(workIndexHtml, validUrl);
      const ch1 = fullIndex.chapters[0];
      const ch2 = fullIndex.chapters[1];
      const fullCount = fullIndex.chapters.length;
      const lastCh = fullIndex.chapters[fullCount - 1];

      const tOlder = new Date(Date.now() - 120_000).toISOString();
      const tNewer = new Date(Date.now() - 30_000).toISOString();

      // ケースA: ローカルは2話まで（bookmark: 1）、リモートが totalChapters: fullCount, bookmark: fullCount, lastCh 既読
      await novelRepo.upsertNovelWithToc(
        {
          ...fullIndex,
          chapters: [ch1, ch2],
        },
        tOlder,
      );
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 1, 0);
      await novelRepo.updateSyncMetadata("kakuyomu:16817330658027210412", {
        isFavorite: false,
        lastReadAt: tOlder,
        updatedAt: tOlder,
      });

      httpClient.setResponse(validUrl, () => ({
        status: 200,
        url: validUrl,
        headers: {},
        html: workIndexHtml,
      }));

      const upsertSpy = vi.spyOn(novelRepo, "upsertNovelWithToc");
      const remoteStateA: YommySyncState = {
        version: 1,
        lastSyncedAt: tNewer,
        novels: {
          "kakuyomu:16817330658027210412": {
            id: "kakuyomu:16817330658027210412",
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: validUrl,
            title: fullIndex.title,
            author: fullIndex.author,
            synopsis: fullIndex.synopsis,
            totalChapters: fullCount,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: lastCh.publishedAt,
            bookmarkChapterIndex: fullCount,
            lastReadAt: tNewer,
            readChapterIds: [lastCh.remoteChapterId],
            createdAt: tOlder,
            updatedAt: tNewer,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteStateA));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      await engine.pullAndMerge();

      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({ chapters: expect.any(Array) }),
        expect.any(String),
        { updateOnly: true },
      );
      expect(upsertSpy.mock.calls[0]?.[0].chapters).toHaveLength(fullCount);

      const localAfterA = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(localAfterA?.totalChapters).toBe(fullCount);
      expect(localAfterA?.bookmarkChapterIndex).toBe(fullCount);
      expect(localAfterA?.lastReadAt).toBe(tNewer);
      expect(localAfterA?.isFavorite).toBe(true);
      expect(localAfterA?.updatedAt).toBe(tNewer);
      const chaptersAfterA = await chapterRepo.listChaptersByNovelId(
        "kakuyomu:16817330658027210412",
      );
      expect(chaptersAfterA).toHaveLength(fullCount);
      expect(chaptersAfterA[fullCount - 1].isRead).toBe(true);

      // ケースB: totalChapters は同じ 2 だが bookmarkChapterIndex (fullCount) > local.totalChapters の場合に目次補完されること
      await resetTestDb();
      const dbB = await createInMemoryDb();
      const novelRepoB = new SqlNovelRepository(dbB);
      const chapterRepoB = new SqlChapterRepository(dbB);
      const appSettingsRepoB = new SqlAppSettingsRepository(dbB);
      await novelRepoB.upsertNovelWithToc(
        { ...fullIndex, chapters: [ch1, ch2] },
        tOlder,
      );
      await novelRepoB.updateSyncMetadata("kakuyomu:16817330658027210412", {
        lastReadAt: tOlder,
        updatedAt: tOlder,
      });
      await bridge.pushFile(
        JSON.stringify({
          ...remoteStateA,
          novels: {
            "kakuyomu:16817330658027210412": {
              ...remoteStateA.novels["kakuyomu:16817330658027210412"],
              totalChapters: 2,
              bookmarkChapterIndex: fullCount,
              readChapterIds: [],
            },
          },
        }),
      );
      const engineB = new SyncEngine({
        bridge,
        novelRepository: novelRepoB,
        chapterRepository: chapterRepoB,
        appSettingsRepository: appSettingsRepoB,
        parserRegistry,
        httpClient,
      });
      await engineB.pullAndMerge();
      const localAfterB = await novelRepoB.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(localAfterB?.totalChapters).toBe(fullCount);
      expect(localAfterB?.bookmarkChapterIndex).toBe(fullCount);

      // ケースC: totalChapters・bookmarkChapterIndex はローカル範囲内だが readChapterIds にローカル未登録話が含まれる場合に目次補完されること
      await resetTestDb();
      const dbC = await createInMemoryDb();
      const novelRepoC = new SqlNovelRepository(dbC);
      const chapterRepoC = new SqlChapterRepository(dbC);
      const appSettingsRepoC = new SqlAppSettingsRepository(dbC);
      await novelRepoC.upsertNovelWithToc(
        { ...fullIndex, chapters: [ch1, ch2] },
        tOlder,
      );
      await novelRepoC.updateSyncMetadata("kakuyomu:16817330658027210412", {
        lastReadAt: tOlder,
        updatedAt: tOlder,
      });
      await bridge.pushFile(
        JSON.stringify({
          ...remoteStateA,
          novels: {
            "kakuyomu:16817330658027210412": {
              ...remoteStateA.novels["kakuyomu:16817330658027210412"],
              totalChapters: 2,
              bookmarkChapterIndex: 2,
              readChapterIds: [lastCh.remoteChapterId],
            },
          },
        }),
      );
      const engineC = new SyncEngine({
        bridge,
        novelRepository: novelRepoC,
        chapterRepository: chapterRepoC,
        appSettingsRepository: appSettingsRepoC,
        parserRegistry,
        httpClient,
      });
      await engineC.pullAndMerge();
      const chaptersAfterC = await chapterRepoC.listChaptersByNovelId(
        "kakuyomu:16817330658027210412",
      );
      expect(chaptersAfterC).toHaveLength(fullCount);
      expect(chaptersAfterC[fullCount - 1].isRead).toBe(true);

      upsertSpy.mockRestore();
    });

    it("mergeExistingNovel: オフライン等で目次取得に失敗し範囲外しおりが残る場合、しおりと lastReadAt の更新をスキップし、次回オンライン復帰時の同期で追いつけること", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await resetTestDb();
        const db = await createInMemoryDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const appSettingsRepo = new SqlAppSettingsRepository(db);
        const bridge = new MockCloudSyncBridge();
        await bridge.signIn();

        const parserRegistry = createDefaultParserRegistry();
        const httpClient = new MockHttpClient();
        const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
        const parser = parserRegistry.getParser(validUrl)!;
        const fullIndex = parser.parseNovelIndex(workIndexHtml, validUrl);
        const ch1 = fullIndex.chapters[0];
        const ch2 = fullIndex.chapters[1];
        const fullCount = fullIndex.chapters.length;
        const lastCh = fullIndex.chapters[fullCount - 1];

        const tOlder = new Date(Date.now() - 120_000).toISOString();
        const tNewer = new Date(Date.now() - 30_000).toISOString();

        await novelRepo.upsertNovelWithToc(
          { ...fullIndex, chapters: [ch1, ch2] },
          tOlder,
        );
        await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 1, 0);
        await novelRepo.updateSyncMetadata("kakuyomu:16817330658027210412", {
          isFavorite: false,
          lastReadAt: tOlder,
          updatedAt: tOlder,
        });

        // オフライン状態（目次取得が失敗する）
        httpClient.setResponse(validUrl, () => {
          throw new Error("Network offline");
        });

        const remoteState: YommySyncState = {
          version: 1,
          lastSyncedAt: tNewer,
          novels: {
            "kakuyomu:16817330658027210412": {
              id: "kakuyomu:16817330658027210412",
              siteType: "kakuyomu",
              remoteWorkId: "16817330658027210412",
              canonicalUrl: validUrl,
              title: fullIndex.title,
              author: fullIndex.author,
              synopsis: fullIndex.synopsis,
              totalChapters: fullCount,
              isFavorite: 1,
              hasNewUpdate: 0,
              latestEpisodePublishedAt: lastCh.publishedAt,
              bookmarkChapterIndex: fullCount,
              lastReadAt: tNewer,
              readChapterIds: [ch2.remoteChapterId, lastCh.remoteChapterId],
              createdAt: tOlder,
              updatedAt: tNewer,
            },
          },
          deletedNovels: {},
        };
        await bridge.pushFile(JSON.stringify(remoteState));

        const engine = new SyncEngine({
          bridge,
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          appSettingsRepository: appSettingsRepo,
          parserRegistry,
          httpClient,
        });

        // 1回目（オフライン）: 範囲外しおり (> 2) と lastReadAt はスキップされ、isFavorite と既知の ch2 既読はマージされること
        const res1 = await engine.pullAndMerge();
        expect(res1.pulled).toBe(true);
        expect(warnSpy).toHaveBeenCalled();

        const localOffline = await novelRepo.getNovelById(
          "kakuyomu:16817330658027210412",
        );
        expect(localOffline?.totalChapters).toBe(2);
        expect(localOffline?.bookmarkChapterIndex).toBe(1);
        expect(localOffline?.lastReadAt).toBe(tOlder);
        expect(localOffline?.isFavorite).toBe(true);
        const offlineChapters = await chapterRepo.listChaptersByNovelId(
          "kakuyomu:16817330658027210412",
        );
        expect(offlineChapters[1].isRead).toBe(true);

        // 2回目（オンライン復帰）: 目次再取得に成功し、保留されていた最新話しおりと lastReadAt・lastCh 既読が追いつくこと
        httpClient.setResponse(validUrl, () => ({
          status: 200,
          url: validUrl,
          headers: {},
          html: workIndexHtml,
        }));

        const res2 = await engine.pullAndMerge();
        expect(res2.pulled).toBe(true);

        const localOnline = await novelRepo.getNovelById(
          "kakuyomu:16817330658027210412",
        );
        expect(localOnline?.totalChapters).toBe(fullCount);
        expect(localOnline?.bookmarkChapterIndex).toBe(fullCount);
        expect(localOnline?.lastReadAt).toBe(tNewer);
        const onlineChapters = await chapterRepo.listChaptersByNovelId(
          "kakuyomu:16817330658027210412",
        );
        expect(onlineChapters[fullCount - 1].isRead).toBe(true);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("mergeExistingNovel: SSRF/不整合URL・未対応パーサー・リロード欠損時は安全に保護され範囲外しおりを適用しないこと", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const parser = parserRegistry.getParser(validUrl)!;
      const fullIndex = parser.parseNovelIndex(workIndexHtml, validUrl);
      const ch1 = fullIndex.chapters[0];
      const ch2 = fullIndex.chapters[1];
      const fullCount = fullIndex.chapters.length;
      const tOlder = new Date(Date.now() - 120_000).toISOString();
      const tNewer = new Date(Date.now() - 30_000).toISOString();

      await novelRepo.upsertNovelWithToc(
        { ...fullIndex, chapters: [ch1, ch2] },
        tOlder,
      );
      await novelRepo.updateBookmark("kakuyomu:16817330658027210412", 1, 0);
      await novelRepo.updateSyncMetadata("kakuyomu:16817330658027210412", {
        lastReadAt: tOlder,
        updatedAt: tOlder,
      });

      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");
      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      // 不正 canonicalUrl (SSRF/workId不整合) の場合は fetch せず範囲外しおりを拒否
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tNewer,
          novels: {
            "kakuyomu:16817330658027210412": {
              id: "kakuyomu:16817330658027210412",
              siteType: "kakuyomu",
              remoteWorkId: "16817330658027210412",
              canonicalUrl: "https://kakuyomu.jp/works/9999999999999999999",
              title: fullIndex.title,
              author: fullIndex.author,
              synopsis: fullIndex.synopsis,
              totalChapters: fullCount,
              isFavorite: 0,
              hasNewUpdate: 0,
              latestEpisodePublishedAt: null,
              bookmarkChapterIndex: fullCount,
              lastReadAt: tNewer,
              readChapterIds: [],
              createdAt: tOlder,
              updatedAt: tOlder,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pullAndMerge();
      expect(getHtmlSpy).not.toHaveBeenCalled();
      const localAfterMismatch = await novelRepo.getNovelById(
        "kakuyomu:16817330658027210412",
      );
      expect(localAfterMismatch?.bookmarkChapterIndex).toBe(1);
      expect(localAfterMismatch?.lastReadAt).toBe(tOlder);

      // 目次取得成功後に getNovelById の再読込が null を返した場合でもクラッシュせず安全継続すること
      httpClient.setResponse(validUrl, () => ({
        status: 200,
        url: validUrl,
        headers: {},
        html: workIndexHtml,
      }));
      const originalGetById = novelRepo.getNovelById.bind(novelRepo);
      let getCall = 0;
      const getByIdSpy = vi
        .spyOn(novelRepo, "getNovelById")
        .mockImplementation(async (id) => {
          getCall += 1;
          if (getCall === 2) {
            return null;
          }
          return originalGetById(id);
        });
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tNewer,
          novels: {
            "kakuyomu:16817330658027210412": {
              id: "kakuyomu:16817330658027210412",
              siteType: "kakuyomu",
              remoteWorkId: "16817330658027210412",
              canonicalUrl: validUrl,
              title: fullIndex.title,
              author: fullIndex.author,
              synopsis: fullIndex.synopsis,
              totalChapters: fullCount,
              isFavorite: 0,
              hasNewUpdate: 0,
              latestEpisodePublishedAt: null,
              bookmarkChapterIndex: fullCount,
              lastReadAt: tNewer,
              readChapterIds: [],
              createdAt: tOlder,
              updatedAt: tOlder,
            },
          },
          deletedNovels: {},
        }),
      );
      await expect(engine.pullAndMerge()).resolves.toEqual({
        pulled: true,
        mergedNovels: 1,
      });

      getByIdSpy.mockRestore();
      getHtmlSpy.mockRestore();
    });

    it("buildMergedSyncNovels: pushCurrentState 時に totalChapters の最大値と新しい方の latestEpisodePublishedAt が保持されること", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();

      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const validUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const parser = parserRegistry.getParser(validUrl)!;
      const fullIndex = parser.parseNovelIndex(workIndexHtml, validUrl);
      const fullCount = fullIndex.chapters.length;

      const tOlder = new Date(Date.now() - 180_000).toISOString();
      const tMid = new Date(Date.now() - 90_000).toISOString();
      const tNewer = new Date(Date.now() - 30_000).toISOString();

      await novelRepo.upsertNovelWithToc(fullIndex, tOlder);

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const baseRemote: SyncNovelData = {
        id: "kakuyomu:16817330658027210412",
        siteType: "kakuyomu",
        remoteWorkId: "16817330658027210412",
        canonicalUrl: validUrl,
        title: fullIndex.title,
        author: fullIndex.author,
        synopsis: fullIndex.synopsis,
        totalChapters: 10,
        isFavorite: 0,
        hasNewUpdate: 0,
        latestEpisodePublishedAt: tMid,
        bookmarkChapterIndex: 2,
        lastReadAt: tOlder,
        readChapterIds: [],
        createdAt: tOlder,
        updatedAt: tOlder,
      };

      // ケース1: local.totalChapters=fullCount, latestEpisodePublishedAt=null / remote.totalChapters=10, latestEpisodePublishedAt=tMid
      await db.execute(
        "UPDATE novels SET latest_episode_published_at = NULL WHERE id = ?;",
        ["kakuyomu:16817330658027210412"],
      );
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tMid,
          novels: { "kakuyomu:16817330658027210412": baseRemote },
          deletedNovels: {},
        }),
      );
      await engine.pushCurrentState();
      const pushed1 = validateSyncState((await bridge.pullFile())!);
      expect(
        pushed1.novels["kakuyomu:16817330658027210412"].totalChapters,
      ).toBe(10);
      expect(
        pushed1.novels["kakuyomu:16817330658027210412"]
          .latestEpisodePublishedAt,
      ).toBe(tMid);

      // ケース2: local.totalChapters=fullCount, latestEpisodePublishedAt=tNewer / remote.totalChapters=2, latestEpisodePublishedAt=tOlder
      await db.execute(
        "UPDATE novels SET latest_episode_published_at = ? WHERE id = ?;",
        [tNewer, "kakuyomu:16817330658027210412"],
      );
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tMid,
          novels: {
            "kakuyomu:16817330658027210412": {
              ...baseRemote,
              totalChapters: 2,
              latestEpisodePublishedAt: tOlder,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pushCurrentState();
      const pushed2 = validateSyncState((await bridge.pullFile())!);
      expect(
        pushed2.novels["kakuyomu:16817330658027210412"].totalChapters,
      ).toBe(fullCount);
      expect(
        pushed2.novels["kakuyomu:16817330658027210412"]
          .latestEpisodePublishedAt,
      ).toBe(tNewer);

      // ケース3: local.latestEpisodePublishedAt=tOlder / remote.latestEpisodePublishedAt=tNewer
      await db.execute(
        "UPDATE novels SET latest_episode_published_at = ? WHERE id = ?;",
        [tOlder, "kakuyomu:16817330658027210412"],
      );
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tNewer,
          novels: {
            "kakuyomu:16817330658027210412": {
              ...baseRemote,
              latestEpisodePublishedAt: tNewer,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pushCurrentState();
      const pushed3 = validateSyncState((await bridge.pullFile())!);
      expect(
        pushed3.novels["kakuyomu:16817330658027210412"]
          .latestEpisodePublishedAt,
      ).toBe(tNewer);

      // ケース4: local.latestEpisodePublishedAt=tNewer / remote.latestEpisodePublishedAt=null
      await db.execute(
        "UPDATE novels SET latest_episode_published_at = ? WHERE id = ?;",
        [tNewer, "kakuyomu:16817330658027210412"],
      );
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tNewer,
          novels: {
            "kakuyomu:16817330658027210412": {
              ...baseRemote,
              latestEpisodePublishedAt: null,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pushCurrentState();
      const pushed4 = validateSyncState((await bridge.pullFile())!);
      expect(
        pushed4.novels["kakuyomu:16817330658027210412"]
          .latestEpisodePublishedAt,
      ).toBe(tNewer);
    });
  });

  describe("しおり進捗率（bookmarkScrollProgress）連携と Pull 時話末繰り上げ (Issue #375)", () => {
    it("pushCurrentState でローカルの bookmarkScrollProgress が同期 JSON に含められ、LWW マージでも lastReadAt に基づき反映されること（後方互換 undefined も安全に処理）", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const novelId = "kakuyomu:16817330658027210412";
      await novelRepo.upsertNovelWithToc(index, "2026-10-10T00:00:00.000Z");
      await novelRepo.updateBookmark(novelId, 2, 0.65);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: "2026-10-20T10:00:00.000Z",
        updatedAt: "2026-10-20T10:00:00.000Z",
      });

      // 1. リモートなしでの Push
      await engine.pushCurrentState();
      const pushed1 = validateSyncState((await bridge.pullFile())!);
      expect(pushed1.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(pushed1.novels[novelId].bookmarkScrollProgress).toBe(0.65);

      // 2. リモートの lastReadAt がより新しい（かつ同一話数で進捗率が異なる）場合、リモートの bookmarkScrollProgress が採用されること
      await bridge.pushFile(
        JSON.stringify({
          ...pushed1,
          novels: {
            [novelId]: {
              ...pushed1.novels[novelId],
              bookmarkChapterIndex: 2,
              bookmarkScrollProgress: 0.9,
              lastReadAt: "2026-10-25T10:00:00.000Z",
            },
          },
        }),
      );
      await engine.pushCurrentState();
      const pushed2 = validateSyncState((await bridge.pullFile())!);
      expect(pushed2.novels[novelId].bookmarkScrollProgress).toBe(0.9);

      // 3. リモートの方が新しいが旧形式 (bookmarkScrollProgress === undefined) かつ話数が異なる場合は 0.0、同じ場合はローカル維持となること
      await bridge.pushFile(
        JSON.stringify({
          ...pushed1,
          novels: {
            [novelId]: {
              ...pushed1.novels[novelId],
              bookmarkChapterIndex: 3,
              bookmarkScrollProgress: undefined,
              lastReadAt: "2026-10-26T10:00:00.000Z",
            },
          },
        }),
      );
      await engine.pushCurrentState();
      const pushed3 = validateSyncState((await bridge.pullFile())!);
      expect(pushed3.novels[novelId].bookmarkChapterIndex).toBe(3);
      expect(pushed3.novels[novelId].bookmarkScrollProgress).toBe(0.0);

      // ケース3で双方向 Push によりローカルが第3話へ更新されているため、同一話数フォールバック検証前にローカルを第2話(0.65)へ戻す
      await novelRepo.updateBookmark(novelId, 2, 0.65);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: "2026-10-25T10:00:00.000Z",
      });
      await bridge.pushFile(
        JSON.stringify({
          ...pushed1,
          novels: {
            [novelId]: {
              ...pushed1.novels[novelId],
              bookmarkChapterIndex: 2,
              bookmarkScrollProgress: undefined,
              lastReadAt: "2026-10-27T10:00:00.000Z",
            },
          },
        }),
      );
      await engine.pushCurrentState();
      const pushed4 = validateSyncState((await bridge.pullFile())!);
      expect(pushed4.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(pushed4.novels[novelId].bookmarkScrollProgress).toBe(0.65);

      // 4. ローカルの lastReadAt がより新しい（または同値）の場合はローカルの bookmarkScrollProgress が維持されること
      await bridge.pushFile(
        JSON.stringify({
          ...pushed1,
          novels: {
            [novelId]: {
              ...pushed1.novels[novelId],
              bookmarkChapterIndex: 1,
              bookmarkScrollProgress: 0.1,
              lastReadAt: "2026-10-15T10:00:00.000Z",
            },
          },
        }),
      );
      await engine.pushCurrentState();
      const pushed5 = validateSyncState((await bridge.pullFile())!);
      expect(pushed5.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(pushed5.novels[novelId].bookmarkScrollProgress).toBe(0.65);
    });

    it("pullAndMerge: 新規取り込み時および既存作品の同一話数更新時にリモートの bookmarkScrollProgress が復元されること", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      vi.spyOn(httpClient, "getHtml").mockResolvedValue({
        url: "https://kakuyomu.jp/works/16817330658027210412",
        status: 200,
        headers: {},
        html: workIndexHtml,
      });

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const novelId = "kakuyomu:16817330658027210412";
      const remoteNovelBase: SyncNovelData = {
        id: novelId,
        siteType: "kakuyomu",
        remoteWorkId: "16817330658027210412",
        canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
        title: "境界迷宮と異界の魔術師",
        author: "小野崎",
        synopsis: "あらすじ本文",
        totalChapters: 3,
        isFavorite: 0,
        hasNewUpdate: 0,
        latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
        bookmarkChapterIndex: 2,
        bookmarkScrollProgress: 0.42,
        lastReadAt: "2026-10-20T10:00:00.000Z",
        readChapterIds: [],
        createdAt: "2026-10-10T00:00:00.000Z",
        updatedAt: "2026-10-20T10:00:00.000Z",
      };

      // 1. 新規取り込みで bookmarkScrollProgress: 0.42 が復元されること
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: "2026-10-20T10:00:00.000Z",
          novels: { [novelId]: remoteNovelBase },
          deletedNovels: {},
        }),
      );
      await engine.pullAndMerge();
      const imported = await novelRepo.getNovelById(novelId);
      expect(imported?.bookmarkChapterIndex).toBe(2);
      expect(imported?.bookmarkScrollProgress).toBe(0.42);

      // 2. 既存作品で同じ第2話のままリモート進捗が 0.88 かつ lastReadAt が新しい場合に反映されること
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: "2026-10-25T10:00:00.000Z",
          novels: {
            [novelId]: {
              ...remoteNovelBase,
              bookmarkChapterIndex: 2,
              bookmarkScrollProgress: 0.88,
              lastReadAt: "2026-10-25T10:00:00.000Z",
              updatedAt: "2026-10-25T10:00:00.000Z",
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pullAndMerge();
      const updated = await novelRepo.getNovelById(novelId);
      expect(updated?.bookmarkChapterIndex).toBe(2);
      expect(updated?.bookmarkScrollProgress).toBe(0.88);
      expect(updated?.lastReadAt).toBe("2026-10-25T10:00:00.000Z");
    });

    it("pullAndMerge: リモート端末が当時の最終話（bookmarkChapterIndex === remote.totalChapters）の末尾（>= 0.99）で停止しており、新規話が追加されている場合は新話先頭へ繰り上げられ lastReadAt は維持されること", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      vi.spyOn(httpClient, "getHtml").mockResolvedValue({
        url: "https://kakuyomu.jp/works/16817330658027210412",
        status: 200,
        headers: {},
        html: workIndexHtml,
      });

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const novelId = "kakuyomu:16817330658027210412";
      const parser = parserRegistry.requireParser(
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const index = parser.parseNovelIndex(
        workIndexHtml,
        "https://kakuyomu.jp/works/16817330658027210412",
      );
      const totalInFixture = index.chapters.length;
      const oldTotal = totalInFixture - 1;
      const remoteReadTs = "2026-10-28T10:00:00.000Z";

      // ケースA: 新規取り込み時（remote は oldTotal 話の末尾 1.0、TOC取得後は totalInFixture 話）
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: remoteReadTs,
          novels: {
            [novelId]: {
              id: novelId,
              siteType: "kakuyomu",
              remoteWorkId: "16817330658027210412",
              canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
              title: index.title,
              author: index.author,
              synopsis: index.synopsis,
              totalChapters: oldTotal,
              isFavorite: 0,
              hasNewUpdate: 0,
              latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
              bookmarkChapterIndex: oldTotal,
              bookmarkScrollProgress: 1.0,
              lastReadAt: remoteReadTs,
              readChapterIds: [],
              createdAt: "2026-10-10T00:00:00.000Z",
              updatedAt: remoteReadTs,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pullAndMerge();
      const imported = await novelRepo.getNovelById(novelId);
      expect(imported?.bookmarkChapterIndex).toBe(oldTotal + 1);
      expect(imported?.bookmarkScrollProgress).toBe(0.0);
      expect(imported?.lastReadAt).toBe(remoteReadTs);

      // ケースB: 既存作品でローカルが既に totalInFixture 話へ更新済み・しおり第1話の状態で、
      // 他端末 (lastReadAt がより新しい) が oldTotal 話目の 0.99 読了を送ってきた場合も oldTotal + 1 へ繰り上げること
      await novelRepo.updateBookmark(novelId, 1, 0.2);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: "2026-10-15T00:00:00.000Z",
      });
      const newerRemoteReadTs = "2026-11-02T10:00:00.000Z";
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: newerRemoteReadTs,
          novels: {
            [novelId]: {
              id: novelId,
              siteType: "kakuyomu",
              remoteWorkId: "16817330658027210412",
              canonicalUrl: "https://kakuyomu.jp/works/16817330658027210412",
              title: index.title,
              author: index.author,
              synopsis: index.synopsis,
              totalChapters: oldTotal,
              isFavorite: 0,
              hasNewUpdate: 0,
              latestEpisodePublishedAt: "2026-10-10T10:00:00.000Z",
              bookmarkChapterIndex: oldTotal,
              bookmarkScrollProgress: 0.99,
              lastReadAt: newerRemoteReadTs,
              readChapterIds: [],
              createdAt: "2026-10-10T00:00:00.000Z",
              updatedAt: newerRemoteReadTs,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pullAndMerge();
      const existingUpdated = await novelRepo.getNovelById(novelId);
      expect(existingUpdated?.bookmarkChapterIndex).toBe(oldTotal + 1);
      expect(existingUpdated?.bookmarkScrollProgress).toBe(0.0);
      expect(existingUpdated?.lastReadAt).toBe(newerRemoteReadTs);
    });

    it("pushCurrentState: ローカルが旧総話数末尾読了（!isRemoteReadNewer）かつリモートに新着話がある場合、しおりが新話先頭へ自動進行し lastReadAt はローカル値が維持されること (R1-18)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const novelUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const novelId = "kakuyomu:16817330658027210412";
      const parser = parserRegistry.requireParser(novelUrl);
      const index = parser.parseNovelIndex(workIndexHtml, novelUrl);
      const totalInFixture = index.chapters.length;
      expect(totalInFixture).toBeGreaterThanOrEqual(2);
      const oldTotal = totalInFixture - 1;

      const baseNow = Date.now();
      const tCreated = new Date(baseNow - 300_000).toISOString();
      const tRemoteOld = new Date(baseNow - 120_000).toISOString();
      const tLocalNew = new Date(baseNow - 60_000).toISOString();

      // ローカルは旧目次（oldTotal話）のまま最終話末尾（1.0）まで読了（!isRemoteReadNewer）
      await novelRepo.upsertNovelWithToc(
        { ...index, chapters: index.chapters.slice(0, oldTotal) },
        tCreated,
      );
      await novelRepo.updateBookmark(novelId, oldTotal, 1.0);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tLocalNew,
        createdAt: tCreated,
        updatedAt: tLocalNew,
      });

      // リモートは既に新着話反映済み（totalInFixture話）、しおり第1話・古い lastReadAt
      const remoteNovel: SyncNovelData = {
        id: novelId,
        siteType: "kakuyomu",
        remoteWorkId: "16817330658027210412",
        canonicalUrl: novelUrl,
        title: index.title,
        author: index.author,
        synopsis: index.synopsis,
        totalChapters: totalInFixture,
        isFavorite: 0,
        hasNewUpdate: 1,
        latestEpisodePublishedAt: tRemoteOld,
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.2,
        lastReadAt: tRemoteOld,
        readChapterIds: [],
        createdAt: tCreated,
        updatedAt: tRemoteOld,
      };
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tRemoteOld,
          novels: { [novelId]: remoteNovel },
          deletedNovels: {},
        }),
      );

      await engine.pushCurrentState();
      const pushed = validateSyncState((await bridge.pullFile())!);
      const merged = pushed.novels[novelId];
      expect(merged.totalChapters).toBe(totalInFixture);
      expect(merged.bookmarkChapterIndex).toBe(oldTotal + 1);
      expect(merged.bookmarkScrollProgress).toBe(0.0);
      expect(merged.lastReadAt).toBe(tLocalNew);
    });

    it("pushCurrentState: リモートが旧総話数末尾読了（isRemoteReadNewer）かつローカルに新着話がある場合、しおりが新話先頭へ自動進行し lastReadAt はリモート値が維持されること (R1-18)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const novelUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const novelId = "kakuyomu:16817330658027210412";
      const parser = parserRegistry.requireParser(novelUrl);
      const index = parser.parseNovelIndex(workIndexHtml, novelUrl);
      const totalInFixture = index.chapters.length;
      expect(totalInFixture).toBeGreaterThanOrEqual(2);
      const oldTotal = totalInFixture - 1;

      const baseNow = Date.now();
      const tCreated = new Date(baseNow - 300_000).toISOString();
      const tLocalOld = new Date(baseNow - 120_000).toISOString();
      const tRemoteNew = new Date(baseNow - 60_000).toISOString();

      // ローカルは新着話反映済み（totalInFixture話）、しおり第1話・古い lastReadAt
      await novelRepo.upsertNovelWithToc(index, tCreated);
      await novelRepo.updateBookmark(novelId, 1, 0.25);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tLocalOld,
        createdAt: tCreated,
        updatedAt: tRemoteNew,
      });

      // リモートは旧目次（oldTotal話）の最終話末尾（0.99）で停止・新しい lastReadAt
      const remoteNovel: SyncNovelData = {
        id: novelId,
        siteType: "kakuyomu",
        remoteWorkId: "16817330658027210412",
        canonicalUrl: novelUrl,
        title: index.title,
        author: index.author,
        synopsis: index.synopsis,
        totalChapters: oldTotal,
        isFavorite: 0,
        hasNewUpdate: 0,
        latestEpisodePublishedAt: tLocalOld,
        bookmarkChapterIndex: oldTotal,
        bookmarkScrollProgress: 0.99,
        lastReadAt: tRemoteNew,
        readChapterIds: [],
        createdAt: tCreated,
        updatedAt: tLocalOld,
      };
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tRemoteNew,
          novels: { [novelId]: remoteNovel },
          deletedNovels: {},
        }),
      );

      await engine.pushCurrentState();
      const pushed = validateSyncState((await bridge.pullFile())!);
      const merged = pushed.novels[novelId];
      expect(merged.totalChapters).toBe(totalInFixture);
      expect(merged.bookmarkChapterIndex).toBe(oldTotal + 1);
      expect(merged.bookmarkScrollProgress).toBe(0.0);
      expect(merged.lastReadAt).toBe(tRemoteNew);
    });

    it("pushCurrentState: 話数0・進捗閾値未満・旧形式undefined・総話数非増加の各境界では自動進行しないこと (R1-18)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const novelUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const novelId = "kakuyomu:16817330658027210412";
      const parser = parserRegistry.requireParser(novelUrl);
      const index = parser.parseNovelIndex(workIndexHtml, novelUrl);
      const totalInFixture = index.chapters.length;
      const oldTotal = totalInFixture - 1;

      const baseNow = Date.now();
      const tCreated = new Date(baseNow - 300_000).toISOString();
      const tOld = new Date(baseNow - 120_000).toISOString();
      const tNew = new Date(baseNow - 60_000).toISOString();

      await novelRepo.upsertNovelWithToc(index, tCreated);
      await novelRepo.updateBookmark(novelId, 1, 0.3);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tOld,
        createdAt: tCreated,
        updatedAt: tOld,
      });

      const baseRemote: SyncNovelData = {
        id: novelId,
        siteType: "kakuyomu",
        remoteWorkId: "16817330658027210412",
        canonicalUrl: novelUrl,
        title: index.title,
        author: index.author,
        synopsis: index.synopsis,
        totalChapters: oldTotal,
        isFavorite: 0,
        hasNewUpdate: 0,
        latestEpisodePublishedAt: tOld,
        bookmarkChapterIndex: oldTotal,
        bookmarkScrollProgress: 0.98,
        lastReadAt: tNew,
        readChapterIds: [],
        createdAt: tCreated,
        updatedAt: tOld,
      };

      // 1. 進捗率が閾値未満 (0.98 < 0.99): 自動進行しない
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tNew,
          novels: { [novelId]: baseRemote },
          deletedNovels: {},
        }),
      );
      await engine.pushCurrentState();
      let pushed = validateSyncState((await bridge.pullFile())!);
      expect(pushed.novels[novelId].bookmarkChapterIndex).toBe(oldTotal);
      expect(pushed.novels[novelId].bookmarkScrollProgress).toBe(0.98);

      // 2. 旧形式 (bookmarkScrollProgress === undefined) かつ最終話: 自動進行せず 0.0 フォールバック
      // 双方向 Push (Issue #418) でケース1の (oldTotal, 0.98) がローカル DB へ反映済みのため、別話未読状態へリセットしてから検証する
      await novelRepo.updateBookmark(novelId, 1, 0.0);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tOld,
      });
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tNew,
          novels: {
            [novelId]: {
              ...baseRemote,
              bookmarkScrollProgress: undefined,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pushCurrentState();
      pushed = validateSyncState((await bridge.pullFile())!);
      expect(pushed.novels[novelId].bookmarkChapterIndex).toBe(oldTotal);
      expect(pushed.novels[novelId].bookmarkScrollProgress).toBe(0.0);

      // 3. 勝者の totalChapters === 0: 自動進行しない
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tOld,
      });
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tNew,
          novels: {
            [novelId]: {
              ...baseRemote,
              totalChapters: 0,
              bookmarkChapterIndex: 1,
              bookmarkScrollProgress: 1.0,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pushCurrentState();
      pushed = validateSyncState((await bridge.pullFile())!);
      expect(pushed.novels[novelId].bookmarkChapterIndex).toBe(1);
      expect(pushed.novels[novelId].bookmarkScrollProgress).toBe(1.0);

      // 4. 双方とも同じ totalChapters (totalInFixture) で末尾到達: 自動進行しない
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tOld,
      });
      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tNew,
          novels: {
            [novelId]: {
              ...baseRemote,
              totalChapters: totalInFixture,
              bookmarkChapterIndex: totalInFixture,
              bookmarkScrollProgress: 1.0,
            },
          },
          deletedNovels: {},
        }),
      );
      await engine.pushCurrentState();
      pushed = validateSyncState((await bridge.pullFile())!);
      expect(pushed.novels[novelId].bookmarkChapterIndex).toBe(totalInFixture);
      expect(pushed.novels[novelId].bookmarkScrollProgress).toBe(1.0);
    });
  });

  describe("2段階Pull・ActiveReaderConflictHandler・双方向Push・flushDebouncedPush拡張 (Issue #418)", () => {
    const createMockCacheScheduler = (
      runImpl?: CacheScheduler["runRateLimitedTask"],
    ) => {
      const calls: Array<{ novelId?: string }> = [];
      const scheduler = {
        runRateLimitedTask: vi.fn(async (fn, options) => {
          calls.push({ novelId: options?.novelId });
          if (runImpl) {
            return runImpl(fn, options);
          }
          const controller = new AbortController();
          return fn(controller.signal);
        }),
      } as unknown as CacheScheduler;
      return { scheduler, calls };
    };

    it("Stage 1 で外部 HTTP 0 回のまま既存作品反映・通知を完了し、新規作品は Stage 2 で runRateLimitedTask 経由取得・再通知すること", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const existingUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const newUrl = "https://kakuyomu.jp/works/16817330658027210999";
      const existingId = "kakuyomu:16817330658027210412";
      const newId = "kakuyomu:16817330658027210999";

      const parser = parserRegistry.getParser(existingUrl)!;
      const existingIndex = parser.parseNovelIndex(workIndexHtml, existingUrl);
      const tOld = new Date(Date.now() - 120_000).toISOString();
      const tNew = new Date(Date.now() - 60_000).toISOString();
      await novelRepo.upsertNovelWithToc(existingIndex, tOld);
      await novelRepo.updateSyncMetadata?.(existingId, {
        lastReadAt: tOld,
        createdAt: tOld,
        updatedAt: tOld,
      });

      const events: string[] = [];
      let releaseStage2!: () => void;
      const stage2Gate = new Promise<void>((r) => {
        releaseStage2 = r;
      });
      const { scheduler, calls } = createMockCacheScheduler(async (fn) => {
        events.push("stage2:start");
        await stage2Gate;
        const res = await fn(new AbortController().signal);
        events.push("stage2:end");
        return res;
      });

      httpClient.setResponse(newUrl, (opts) => ({
        status: 200,
        url: opts.url,
        headers: {},
        html: workIndexHtml
          .replaceAll("16817330658027210412", "16817330658027210999")
          .replaceAll("境界迷宮と異界の魔術師", "Stage2新規作品"),
      }));
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tNew,
        novels: {
          [existingId]: {
            id: existingId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: existingUrl,
            title: existingIndex.title,
            author: existingIndex.author,
            synopsis: existingIndex.synopsis,
            totalChapters: existingIndex.chapters.length,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            bookmarkScrollProgress: 0.4,
            lastReadAt: tNew,
            readChapterIds: [],
            createdAt: tOld,
            updatedAt: tNew,
          },
          [newId]: {
            id: newId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210999",
            canonicalUrl: newUrl,
            title: "Stage2新規作品",
            author: "著者",
            synopsis: "あらすじ",
            totalChapters: existingIndex.chapters.length,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            bookmarkScrollProgress: 0.25,
            lastReadAt: tNew,
            readChapterIds: [],
            createdAt: tNew,
            updatedAt: tNew,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
        cacheScheduler: scheduler,
      });

      const notifications: Array<{ pulled: boolean; mergedNovels: number }> =
        [];
      engine.subscribePullCompleted((res) => {
        notifications.push(res);
        events.push(`notify:${res.mergedNovels}`);
      });

      const pullPromise = engine.pullAndMerge();

      await vi.waitFor(() => {
        expect(events).toContain("notify:2");
      });
      // Stage 1 完了時点で HTTP は 0 回・既存作品は即時反映・lastPullCompletedAt 更新済み
      expect(getHtmlSpy).toHaveBeenCalledTimes(0);
      expect(engine.getLastPullCompletedAt()).not.toBeNull();
      const afterStage1 = await novelRepo.getNovelById(existingId);
      expect(afterStage1?.bookmarkChapterIndex).toBe(2);
      expect(afterStage1?.bookmarkScrollProgress).toBe(0.4);
      expect(afterStage1?.isFavorite).toBe(true);

      releaseStage2();
      await pullPromise;

      expect(calls).toEqual([{ novelId: newId }]);
      expect(notifications).toEqual([
        { pulled: true, mergedNovels: 2 },
        { pulled: true, mergedNovels: 1 },
      ]);
      const imported = await novelRepo.getNovelById(newId);
      expect(imported?.title).toBe("Stage2新規作品");
      expect(imported?.bookmarkScrollProgress).toBe(0.25);
    });

    it("ActiveReaderConflictHandler が 'conflict' を返したとき DB しおりを上書きせず、解除後も pendingConflictBookmarks で Push 上書きを防ぐこと", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const url = "https://kakuyomu.jp/works/16817330658027210412";
      const novelId = "kakuyomu:16817330658027210412";

      const parser = parserRegistry.getParser(url)!;
      const index = parser.parseNovelIndex(workIndexHtml, url);
      const tLocal = new Date(Date.now() - 120_000).toISOString();
      const tRemote = new Date(Date.now() - 60_000).toISOString();
      await novelRepo.upsertNovelWithToc(index, tLocal);
      await novelRepo.updateBookmark(novelId, 1, 0.1);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tLocal,
        createdAt: tLocal,
        updatedAt: tLocal,
      });

      await bridge.pushFile(
        JSON.stringify({
          version: 1,
          lastSyncedAt: tRemote,
          novels: {
            [novelId]: {
              id: novelId,
              siteType: "kakuyomu",
              remoteWorkId: "16817330658027210412",
              canonicalUrl: url,
              title: index.title,
              author: index.author,
              synopsis: index.synopsis,
              totalChapters: index.chapters.length,
              isFavorite: 1,
              hasNewUpdate: 0,
              latestEpisodePublishedAt: null,
              bookmarkChapterIndex: 3,
              bookmarkScrollProgress: 0.55,
              lastReadAt: tRemote,
              readChapterIds: [],
              createdAt: tLocal,
              updatedAt: tRemote,
            },
          },
          deletedNovels: {},
        } satisfies YommySyncState),
      );

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const evaluated: unknown[] = [];
      const unregister = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: (candidate) => {
          evaluated.push(candidate);
          return "conflict";
        },
      });

      await engine.pullAndMerge();

      expect(evaluated).toHaveLength(1);
      // DB しおりは上書きされないが、isFavorite/updatedAt の非破壊項目は反映される
      const localAfter = await novelRepo.getNovelById(novelId);
      expect(localAfter?.bookmarkChapterIndex).toBe(1);
      expect(localAfter?.bookmarkScrollProgress).toBe(0.1);
      expect(localAfter?.isFavorite).toBe(true);

      // ハンドラ解除後も pendingConflictBookmarks は保持され、ローカル更新後の Push でもリモートしおりが保護される
      unregister();
      await novelRepo.updateBookmark(novelId, 1, 0.2);
      await engine.pushCurrentState();
      const pushed = validateSyncState((await bridge.pullFile())!);
      expect(pushed.novels[novelId].bookmarkChapterIndex).toBe(3);
      expect(pushed.novels[novelId].bookmarkScrollProgress).toBe(0.55);
      expect(pushed.novels[novelId].lastReadAt).toBe(tRemote);

      // 明示解決クリア後はローカルしおりが Push されること
      engine.clearPendingConflictBookmark(novelId);
      await novelRepo.updateBookmark(novelId, 2, 0.3);
      await engine.pushCurrentState();
      const pushedAfterClear = validateSyncState((await bridge.pullFile())!);
      expect(pushedAfterClear.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(pushedAfterClear.novels[novelId].bookmarkScrollProgress).toBe(0.3);
    });

    it("doPushCurrentState が双方向ローカル反映・通知（変更あり時のみ）・Stage 2 fire-and-forget を行うこと", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const url = "https://kakuyomu.jp/works/16817330658027210412";
      const novelId = "kakuyomu:16817330658027210412";
      const parser = parserRegistry.getParser(url)!;
      const index = parser.parseNovelIndex(workIndexHtml, url);
      const tOld = new Date(Date.now() - 120_000).toISOString();
      const tNew = new Date(Date.now() - 60_000).toISOString();
      await novelRepo.upsertNovelWithToc(index, tOld);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tOld,
        createdAt: tOld,
        updatedAt: tOld,
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tNew,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: url,
            title: index.title,
            author: index.author,
            synopsis: index.synopsis,
            totalChapters: index.chapters.length,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            bookmarkScrollProgress: 0.7,
            lastReadAt: tNew,
            readChapterIds: [],
            createdAt: tOld,
            updatedAt: tNew,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const notifications: Array<{ pulled: boolean; mergedNovels: number }> =
        [];
      engine.subscribePullCompleted((res) => notifications.push(res));

      await engine.pushCurrentState();
      expect(engine.getLastPullCompletedAt()).not.toBeNull();
      expect(notifications).toHaveLength(1);
      const localAfter = await novelRepo.getNovelById(novelId);
      expect(localAfter?.bookmarkChapterIndex).toBe(2);
      expect(localAfter?.bookmarkScrollProgress).toBe(0.7);
      expect(localAfter?.isFavorite).toBe(true);

      // 変更なしの再 Push では二重通知しないこと
      await engine.pushCurrentState();
      expect(notifications).toHaveLength(1);
    });

    it("flushDebouncedPush はタイマーなしでも hasUnsyncedChanges === true なら送信し、どちらも偽なら no-op であること", async () => {
      vi.useFakeTimers();
      try {
        await resetTestDb();
        const db = await createInMemoryDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const appSettingsRepo = new SqlAppSettingsRepository(db);
        const bridge = new MockCloudSyncBridge();
        await bridge.signIn();
        const parserRegistry = createDefaultParserRegistry();
        const httpClient = new MockHttpClient();

        const engine = new SyncEngine({
          bridge,
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          appSettingsRepository: appSettingsRepo,
          parserRegistry,
          httpClient,
        });

        const pushSpy = vi.spyOn(bridge, "pushFile");

        // どちらも偽 → no-op
        await engine.flushDebouncedPush();
        expect(pushSpy).not.toHaveBeenCalled();

        // タイマー発火後に失敗 → debounceTimer === null && hasUnsyncedChanges === true
        pushSpy.mockRejectedValueOnce(new Error("offline"));
        const p = engine.scheduleDebouncedPush(100).catch((e) => e);
        await vi.advanceTimersByTimeAsync(120);
        expect(await p).toBeInstanceOf(Error);
        expect(pushSpy).toHaveBeenCalledTimes(1);

        // タイマーなしでも hasUnsyncedChanges === true なら即時フラッシュ再送する
        await engine.flushDebouncedPush();
        expect(pushSpy).toHaveBeenCalledTimes(2);

        // フラッシュ成功後は再度 no-op
        await engine.flushDebouncedPush();
        expect(pushSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("Stage 1/2 の境界分岐（重複排除・Tombstone 競合・例外継続・pending 同一衝突・out-of-range 保護・buildMergedSyncNovels フォールバック）を網羅すること", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const url = "https://kakuyomu.jp/works/16817330658027210412";
      const novelId = "kakuyomu:16817330658027210412";
      const parser = parserRegistry.getParser(url)!;
      const index = parser.parseNovelIndex(workIndexHtml, url);
      const tOld = new Date(Date.now() - 120_000).toISOString();
      const tNew = new Date(Date.now() - 60_000).toISOString();
      await novelRepo.upsertNovelWithToc(index, tOld);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tOld,
        createdAt: tOld,
        updatedAt: tOld,
      });

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      // 1) parseTimestamp 不正日付文字列 & isSamePendingBookmark 同一衝突で二重通知しない
      const makeRemote = (
        overrides?: Partial<SyncNovelData>,
      ): YommySyncState => ({
        version: 1,
        lastSyncedAt: tNew,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210412",
            canonicalUrl: url,
            title: index.title,
            author: index.author,
            synopsis: index.synopsis,
            totalChapters: index.chapters.length,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            bookmarkScrollProgress: 0.4,
            lastReadAt: tNew,
            readChapterIds: [],
            createdAt: tOld,
            updatedAt: tOld,
            ...overrides,
          },
        },
        deletedNovels: {},
      });

      const unreg = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: () => "conflict",
      });
      await bridge.pushFile(
        JSON.stringify(makeRemote({ bookmarkScrollProgress: undefined })),
      );
      const notifs: Array<{ pulled: boolean; mergedNovels: number }> = [];
      engine.subscribePullCompleted((r) => notifs.push(r));
      await engine.pushCurrentState();
      expect(notifs).toHaveLength(1);
      // 同一衝突で再 Push → 二重通知されない (isSamePendingBookmark === true)
      await engine.pushCurrentState();
      expect(notifs).toHaveLength(1);
      unreg();

      // parseTimestamp 不正 ISO 値
      expect(
        (
          engine as unknown as { parseTimestamp: (s: string | null) => number }
        ).parseTimestamp("not-a-date"),
      ).toBe(0);

      // 2) Stage 1 例外継続
      const origGetNovel = novelRepo.getNovelById.bind(novelRepo);
      const getNovelSpy = vi
        .spyOn(novelRepo, "getNovelById")
        .mockRejectedValueOnce(new Error("stage1 db error"));
      await bridge.pushFile(JSON.stringify(makeRemote()));
      await engine.pullAndMerge();
      expect(warnSpy).toHaveBeenCalled();
      getNovelSpy.mockRestore();

      // 3) Stage 2 範囲外しおり + inFlightStage2NovelIds 重複排除（明示的 Promise ラッチ）
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((r) => {
        notifyFetchStarted = r;
      });
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((r) => {
        releaseFetch = r;
      });
      httpClient.setResponse(url, async () => {
        notifyFetchStarted();
        await fetchGate;
        return { status: 200, url, headers: {}, html: workIndexHtml };
      });
      await bridge.pushFile(
        JSON.stringify(
          makeRemote({
            bookmarkChapterIndex: index.chapters.length + 1,
            bookmarkScrollProgress: 0.3,
            totalChapters: index.chapters.length + 1,
          }),
        ),
      );
      const concurrentPull1 = engine.pullAndMerge();
      const concurrentPull2 = engine.pullAndMerge();
      await fetchStarted;
      releaseFetch();
      await Promise.all([concurrentPull1, concurrentPull2]);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      engine.clearPendingConflictBookmark(novelId);
      getHtmlSpy.mockClear();

      // 4) Stage 2 pre-fetch Tombstone 検出（getDeletedNovels あり → HTTP 通信・upsert ともに 0 回）
      const tDeleted = Date.now() - 10_000;
      const origGetDeleted = novelRepo.getDeletedNovels!.bind(novelRepo);
      const origUpsert = novelRepo.upsertNovelWithToc.bind(novelRepo);
      const upsertSpyCheck = vi.spyOn(novelRepo, "upsertNovelWithToc");
      const getDeletedPreSpy = vi
        .spyOn(novelRepo, "getDeletedNovels")
        .mockResolvedValueOnce([]) // Stage 1 は通過
        .mockResolvedValueOnce([{ id: novelId, deletedAt: tDeleted }]); // Stage 2 fetch 前で Tombstone 検出
      httpClient.setResponse(url, {
        status: 200,
        url,
        headers: {},
        html: workIndexHtml,
      });
      await bridge.pushFile(
        JSON.stringify(
          makeRemote({ totalChapters: index.chapters.length + 2 }),
        ),
      );
      await engine.pullAndMerge();
      expect(getHtmlSpy).toHaveBeenCalledTimes(0);
      expect(upsertSpyCheck).not.toHaveBeenCalled();
      getDeletedPreSpy.mockRestore();

      // 5) Stage 2 post-fetch Tombstone 検出（fetch 完了後 → HTTP 1 回・upsert 0 回）
      const getDeletedPostSpy = vi
        .spyOn(novelRepo, "getDeletedNovels")
        .mockResolvedValueOnce([]) // Stage 1
        .mockResolvedValueOnce([]) // Stage 2 pre-fetch
        .mockResolvedValueOnce([{ id: novelId, deletedAt: tDeleted }]); // Stage 2 post-fetch
      await bridge.pushFile(
        JSON.stringify(
          makeRemote({ totalChapters: index.chapters.length + 2 }),
        ),
      );
      await engine.pullAndMerge();
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      expect(upsertSpyCheck).not.toHaveBeenCalled();
      getDeletedPostSpy.mockRestore();
      getHtmlSpy.mockClear();

      // 6) Stage 2 post-fetch で既存作品が削除済み (!currentLocal) → upsert 0 回（回数依存ではなく HTTP 開始ゲート経由で切替）
      let simulateDeletedAfterFetch = false;
      httpClient.setResponse(url, async () => {
        simulateDeletedAfterFetch = true;
        return { status: 200, url, headers: {}, html: workIndexHtml };
      });
      const getNovelDeletedSpy = vi
        .spyOn(novelRepo, "getNovelById")
        .mockImplementation(async (id) => {
          if (simulateDeletedAfterFetch) return null;
          return origGetNovel(id);
        });
      await bridge.pushFile(
        JSON.stringify(
          makeRemote({ totalChapters: index.chapters.length + 2 }),
        ),
      );
      await engine.pullAndMerge();
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      expect(upsertSpyCheck).not.toHaveBeenCalled();
      getNovelDeletedSpy.mockRestore();
      getHtmlSpy.mockClear();

      // 6b) upsertNovelWithToc が null かつ再読込も null → notifyPullCompleted が Stage 2 で発火しない
      let simulateReloadNullAfterUpsert = false;
      const upsertNullSpy = vi
        .spyOn(novelRepo, "upsertNovelWithToc")
        .mockImplementationOnce(async () => {
          simulateReloadNullAfterUpsert = true;
          return null as unknown as Awaited<ReturnType<typeof origUpsert>>;
        });
      const getNovelReloadNullSpy = vi
        .spyOn(novelRepo, "getNovelById")
        .mockImplementation(async (id) => {
          if (simulateReloadNullAfterUpsert) return null;
          return origGetNovel(id);
        });
      httpClient.setResponse(url, {
        status: 200,
        url,
        headers: {},
        html: workIndexHtml,
      });
      const reloadNullNotifs: Array<{ pulled: boolean; mergedNovels: number }> =
        [];
      const unsubReloadNull = engine.subscribePullCompleted((r) =>
        reloadNullNotifs.push(r),
      );
      await bridge.pushFile(
        JSON.stringify(
          makeRemote({ totalChapters: index.chapters.length + 2 }),
        ),
      );
      await engine.pullAndMerge();
      unsubReloadNull();
      expect(upsertNullSpy).toHaveBeenCalledTimes(1);
      // Stage 1 通知 1 回のみ（Stage 2 は reload null でスキップ）
      expect(reloadNullNotifs).toHaveLength(1);
      upsertNullSpy.mockRestore();
      getNovelReloadNullSpy.mockRestore();
      upsertSpyCheck.mockRestore();

      // 7) Stage 2 で getDeletedNovels が undefined のリポジトリでも正常完了し目次更新される
      const minimalRepo = {
        listNovels: novelRepo.listNovels.bind(novelRepo),
        getNovelById: origGetNovel,
        upsertNovelWithToc: origUpsert,
        updateBookmark: novelRepo.updateBookmark.bind(novelRepo),
        setFavorite: novelRepo.setFavorite.bind(novelRepo),
        deleteNovel: novelRepo.deleteNovel.bind(novelRepo),
        clearNewUpdate: novelRepo.clearNewUpdate.bind(novelRepo),
        updateLastCheckedAt: novelRepo.updateLastCheckedAt.bind(novelRepo),
      };
      const minimalUpsertSpy = vi.spyOn(minimalRepo, "upsertNovelWithToc");
      const engineMinimal = new SyncEngine({
        bridge,
        novelRepository: minimalRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });
      await bridge.pushFile(
        JSON.stringify(
          makeRemote({ totalChapters: index.chapters.length + 2 }),
        ),
      );
      await engineMinimal.pullAndMerge();
      expect(minimalUpsertSpy).toHaveBeenCalledTimes(1);
      expect(origGetDeleted).toBeDefined();
      minimalUpsertSpy.mockRestore();
      getHtmlSpy.mockRestore();

      // 8) buildMergedSyncNovels で remote 新しい (bookmarkScrollProgress defined / undefined 同一話 / undefined 別話 / isRemoteUpdateNewer)
      const localNovelData: SyncNovelData = {
        ...makeRemote().novels[novelId],
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0.4,
        lastReadAt: tOld,
        updatedAt: tOld,
        isFavorite: 0,
      };
      const bm = (
        engine as unknown as {
          buildMergedSyncNovels: (
            l: Record<string, SyncNovelData>,
            t: Map<string, number>,
            r: YommySyncState | null,
          ) => Record<string, SyncNovelData>;
        }
      ).buildMergedSyncNovels.bind(engine);

      const mDefined = bm(
        { [novelId]: localNovelData },
        new Map(),
        makeRemote({
          bookmarkChapterIndex: 2,
          bookmarkScrollProgress: 0.8,
          lastReadAt: tNew,
          updatedAt: tNew,
          isFavorite: 1,
        }),
      );
      expect(mDefined[novelId].bookmarkScrollProgress).toBe(0.8);
      expect(mDefined[novelId].isFavorite).toBe(1);

      const mSameUndefined = bm(
        { [novelId]: localNovelData },
        new Map(),
        makeRemote({
          bookmarkChapterIndex: 1,
          bookmarkScrollProgress: undefined,
          lastReadAt: tNew,
        }),
      );
      expect(mSameUndefined[novelId].bookmarkScrollProgress).toBe(0.4);

      const mDiffUndefined = bm(
        { [novelId]: localNovelData },
        new Map(),
        makeRemote({
          bookmarkChapterIndex: 2,
          bookmarkScrollProgress: undefined,
          lastReadAt: tNew,
        }),
      );
      expect(mDiffUndefined[novelId].bookmarkScrollProgress).toBe(0.0);

      warnSpy.mockRestore();
    });

    it("pendingConflictBookmarks は push 時は保護を維持し、非アクティブかつ範囲内の後続 pull 精算後に解除される（Round 1 No.595）", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const url = "https://kakuyomu.jp/works/16817330658027210595";
      const novelId = "kakuyomu:16817330658027210595";
      const parser = parserRegistry.getParser(url)!;
      const index = parser.parseNovelIndex(workIndexHtml, url);
      const nowMs = Date.now();
      const tOld = new Date(nowMs - 120_000).toISOString();
      const tRemote = new Date(nowMs - 60_000).toISOString();
      const tLocalNewer = new Date(nowMs - 10_000).toISOString();

      await novelRepo.upsertNovelWithToc(index, tOld);
      await novelRepo.updateBookmark(novelId, 1, 0.1);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tOld,
        createdAt: tOld,
        updatedAt: tOld,
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tRemote,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210595",
            canonicalUrl: url,
            title: index.title,
            author: index.author,
            synopsis: index.synopsis,
            totalChapters: index.chapters.length,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            bookmarkScrollProgress: 0.7,
            lastReadAt: tRemote,
            readChapterIds: [],
            createdAt: tOld,
            updatedAt: tOld,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      // 1) リーダー閲覧中に競合を検出 → pendingConflictBookmarks に登録
      const unreg = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: () => "conflict",
      });
      await engine.pullAndMerge();
      // リーダー離脱後もローカルが新しいしおりへ更新される状況を作る
      unreg();
      await novelRepo.updateBookmark(novelId, 1, 0.25);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tLocalNewer,
      });

      // 2) source === "push"（アンマウント直後の Push 等）では保護を維持しリモートしおり 2/0.7 を残す
      await engine.pushCurrentState();
      const afterPush = JSON.parse(
        (await bridge.pullFile())!,
      ) as YommySyncState;
      expect(afterPush.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(afterPush.novels[novelId].bookmarkScrollProgress).toBe(0.7);
      expect(afterPush.novels[novelId].lastReadAt).toBe(tRemote);

      // 3) source === "pull" かつ非アクティブ・範囲内・!isRemoteReadNewer → ローカル最新を正として保護解除
      await engine.pullAndMerge();
      const localAfterPull = await novelRepo.getNovelById(novelId);
      expect(localAfterPull?.bookmarkChapterIndex).toBe(1);
      expect(localAfterPull?.bookmarkScrollProgress).toBe(0.25);

      // 4) 後続 Push ではローカル最新 1/0.25 が反映され、旧リモート 2/0.7 へ巻き戻らない
      await engine.pushCurrentState();
      const afterSecondPush = JSON.parse(
        (await bridge.pullFile())!,
      ) as YommySyncState;
      expect(afterSecondPush.novels[novelId].bookmarkChapterIndex).toBe(1);
      expect(afterSecondPush.novels[novelId].bookmarkScrollProgress).toBe(0.25);
      expect(afterSecondPush.novels[novelId].lastReadAt).toBe(tLocalNewer);
    });

    it("flushDebouncedPush が 401 失効で失敗したときは例外を再スローしつつ hasUnsyncedChanges を復活させない（Round 1 No.596）", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry: createDefaultParserRegistry(),
        httpClient: new MockHttpClient(),
      });

      const pushFileSpy = vi
        .spyOn(bridge, "pushFile")
        .mockRejectedValueOnce(
          Object.assign(new Error("HTTP 401 Unauthorized"), { status: 401 }),
        );
      void engine.notifyChanged(10_000).catch(() => {});

      await expect(engine.flushDebouncedPush()).rejects.toThrow(
        "HTTP 401 Unauthorized",
      );
      expect(pushFileSpy).toHaveBeenCalledTimes(1);

      // 401 後は hasUnsyncedChanges === false のため、後続 flush / pullAndMerge で再 Push しない
      pushFileSpy.mockClear();
      await engine.flushDebouncedPush();
      await engine.pullAndMerge();
      expect(pushFileSpy).not.toHaveBeenCalled();
    });

    it("Stage 2 反映直前に DB の lastReadAt がリモートより新しくなった場合はアクティブ中でも evaluateRemoteBookmark を呼ばない（Round 1 No.597）", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();
      const url = "https://kakuyomu.jp/works/16817330658027210597";
      const novelId = "kakuyomu:16817330658027210597";
      const parser = parserRegistry.getParser(url)!;
      const index = parser.parseNovelIndex(workIndexHtml, url);
      const nowMs = Date.now();
      const tOld = new Date(nowMs - 120_000).toISOString();
      const tRemote = new Date(nowMs - 60_000).toISOString();
      const tLocalAdvanced = new Date(nowMs - 10_000).toISOString();

      await novelRepo.upsertNovelWithToc(index, tOld);
      await novelRepo.updateBookmark(novelId, 1, 0.2);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tOld,
        createdAt: tOld,
        updatedAt: tOld,
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tRemote,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210597",
            canonicalUrl: url,
            title: index.title,
            author: index.author,
            synopsis: index.synopsis,
            totalChapters: index.chapters.length + 1,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 2,
            bookmarkScrollProgress: 0.5,
            lastReadAt: tRemote,
            readChapterIds: [],
            createdAt: tOld,
            updatedAt: tOld,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((r) => {
        notifyFetchStarted = r;
      });
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((r) => {
        releaseFetch = r;
      });
      httpClient.setResponse(url, async () => {
        notifyFetchStarted();
        await fetchGate;
        return { status: 200, url, headers: {}, html: workIndexHtml };
      });

      const evaluateSpy = vi.fn(() => "conflict" as const);
      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });
      const unreg = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: evaluateSpy,
      });

      const pullPromise = engine.pullAndMerge();
      await fetchStarted;
      // Stage 1 で 1 回呼ばれるのをクリアし、Stage 2 HTTP 待機中にローカルの読書時刻がリモートより進む
      evaluateSpy.mockClear();
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: tLocalAdvanced,
      });
      releaseFetch();
      await pullPromise;
      unreg();

      // Stage 2 再検証で isOlderThanLocal === true となり古いリモートしおりで再競合しない
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it("doPushCurrentState の Stage 1 が例外失敗したときは lastPullCompletedAt を更新しない（Round 1 No.598）", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const url = "https://kakuyomu.jp/works/16817330658027210598";
      const novelId = "kakuyomu:16817330658027210598";
      const tRemote = new Date(Date.now() - 60_000).toISOString();
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tRemote,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: "16817330658027210598",
            canonicalUrl: url,
            title: "テスト作品",
            author: "作者",
            synopsis: "",
            totalChapters: 1,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            bookmarkScrollProgress: 0.0,
            lastReadAt: tRemote,
            readChapterIds: [],
            createdAt: tRemote,
            updatedAt: tRemote,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry: createDefaultParserRegistry(),
        httpClient: new MockHttpClient(),
      });
      expect(engine.getLastPullCompletedAt()).toBeNull();

      vi.spyOn(novelRepo, "getDeletedNovels").mockRejectedValueOnce(
        new Error("stage1 deletedNovels db error"),
      );

      await expect(engine.pushCurrentState()).rejects.toThrow(
        "stage1 deletedNovels db error",
      );
      expect(engine.getLastPullCompletedAt()).toBeNull();
    });

    it("doPushCurrentState の pushFile が reject しても、Stage 1 で反映済みのローカル変更通知と Stage 2 補完が失われず pushCurrentState 自体は reject すること (R1-01)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const existingWorkId = "16817330658027210412";
      const existingUrl = `https://kakuyomu.jp/works/${existingWorkId}`;
      const existingId = `kakuyomu:${existingWorkId}`;
      const newWorkId = "16817330658027210901";
      const newUrl = `https://kakuyomu.jp/works/${newWorkId}`;
      const newId = `kakuyomu:${newWorkId}`;

      const parser = parserRegistry.getParser(existingUrl)!;
      const existingIndex = parser.parseNovelIndex(workIndexHtml, existingUrl);
      const nowMs = Date.now();
      const tOld = new Date(nowMs - 120_000).toISOString();
      const tNew = new Date(nowMs - 30_000).toISOString();

      await novelRepo.upsertNovelWithToc(existingIndex, tOld);
      await novelRepo.updateSyncMetadata?.(existingId, {
        isFavorite: false,
        lastReadAt: tOld,
        createdAt: tOld,
        updatedAt: tOld,
      });

      httpClient.setResponse(newUrl, (opts) => ({
        status: 200,
        url: opts.url,
        headers: {},
        html: workIndexHtml
          .replaceAll(existingWorkId, newWorkId)
          .replaceAll("境界迷宮と異界の魔術師", "R1-01 Stage2新規作品"),
      }));

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tNew,
        novels: {
          [existingId]: {
            id: existingId,
            siteType: "kakuyomu",
            remoteWorkId: existingWorkId,
            canonicalUrl: existingUrl,
            title: existingIndex.title,
            author: existingIndex.author,
            synopsis: existingIndex.synopsis,
            totalChapters: existingIndex.chapters.length,
            isFavorite: 1,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            bookmarkScrollProgress: 0.0,
            lastReadAt: tOld,
            readChapterIds: [],
            createdAt: tOld,
            updatedAt: tNew,
          },
          [newId]: {
            id: newId,
            siteType: "kakuyomu",
            remoteWorkId: newWorkId,
            canonicalUrl: newUrl,
            title: "R1-01 Stage2新規作品",
            author: "著者",
            synopsis: "あらすじ",
            totalChapters: existingIndex.chapters.length,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            bookmarkScrollProgress: 0.2,
            lastReadAt: tNew,
            readChapterIds: [],
            createdAt: tNew,
            updatedAt: tNew,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const notifications: Array<{ pulled: boolean; mergedNovels: number }> =
        [];
      engine.subscribePullCompleted((res) => notifications.push(res));

      vi.spyOn(bridge, "pushFile").mockRejectedValueOnce(
        new Error("Drive push failed"),
      );

      await expect(engine.pushCurrentState()).rejects.toThrow(
        "Drive push failed",
      );

      // Stage 1 のローカル反映と通知が失われないこと
      const localExisting = await novelRepo.getNovelById(existingId);
      expect(localExisting?.isFavorite).toBe(true);
      expect(notifications[0]).toEqual({ pulled: true, mergedNovels: 1 });

      // Stage 2 も fire-and-forget で実行され新規作品がローカルへ取り込まれること
      await vi.waitFor(async () => {
        const imported = await novelRepo.getNovelById(newId);
        expect(imported?.title).toBe("R1-01 Stage2新規作品");
        expect(notifications).toHaveLength(2);
      });
      expect(notifications[1]).toEqual({ pulled: true, mergedNovels: 1 });
    });

    it("範囲外リモートしおり暫定保護: Stage 2 目次取得待機中にローカル読書が T3 > T2 へ進んだ場合、Stage 2 で暫定保護が解除され後続 Trailing Push で T3 が巻き戻されないこと (R1-02)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const workId = "16817330658027210412";
      const url = `https://kakuyomu.jp/works/${workId}`;
      const novelId = `kakuyomu:${workId}`;
      const parser = parserRegistry.getParser(url)!;
      const fullIndex = parser.parseNovelIndex(workIndexHtml, url);
      const fullCount = fullIndex.chapters.length;
      const nowMs = Date.now();
      const t1 = new Date(nowMs - 180_000).toISOString();
      const t2 = new Date(nowMs - 90_000).toISOString();
      const t3 = new Date(nowMs - 10_000).toISOString();

      // ローカルは 2 話のみ（bookmark ch1, T1）
      await novelRepo.upsertNovelWithToc(
        { ...fullIndex, chapters: fullIndex.chapters.slice(0, 2) },
        t1,
      );
      await novelRepo.updateBookmark(novelId, 1, 0.1);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: t1,
        createdAt: t1,
        updatedAt: t1,
      });

      // リモートは範囲外 fullCount 話（T2 > T1）
      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: t2,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: workId,
            canonicalUrl: url,
            title: fullIndex.title,
            author: fullIndex.author,
            synopsis: fullIndex.synopsis,
            totalChapters: fullCount,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: fullCount,
            bookmarkScrollProgress: 0.5,
            lastReadAt: t2,
            readChapterIds: [],
            createdAt: t1,
            updatedAt: t1,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((r) => {
        notifyFetchStarted = r;
      });
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((r) => {
        releaseFetch = r;
      });
      httpClient.setResponse(url, async () => {
        notifyFetchStarted();
        await fetchGate;
        return { status: 200, url, headers: {}, html: workIndexHtml };
      });

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const pullPromise = engine.pullAndMerge();
      await fetchStarted;

      // Stage 2 HTTP 待機中にローカルで読み進めて T3 > T2 となり、未同期変更フラグを立てる
      await novelRepo.updateBookmark(novelId, 2, 0.8);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t3 });
      void engine.scheduleDebouncedPush(10_000);

      releaseFetch();
      await pullPromise;

      // ローカルも Trailing Push 後の Drive も T3（ch2 / 0.8）を維持し、古い T2 へ巻き戻らないこと
      const localAfter = await novelRepo.getNovelById(novelId);
      expect(localAfter?.bookmarkChapterIndex).toBe(2);
      expect(localAfter?.bookmarkScrollProgress).toBe(0.8);
      expect(localAfter?.lastReadAt).toBe(t3);

      const pushed = validateSyncState((await bridge.pullFile())!);
      expect(pushed.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(pushed.novels[novelId].bookmarkScrollProgress).toBe(0.8);
      expect(pushed.novels[novelId].lastReadAt).toBe(t3);
    });

    it("範囲外リモートしおり暫定保護: Stage 2 失敗後もローカル未更新なら保護を維持し、ローカルが T3 > T2 へ進行後は Push/Pull で暫定保護が解除され T3 が同期されること（reader_conflict は格下げされないこと）(R1-02)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const workId = "16817330658027210412";
      const url = `https://kakuyomu.jp/works/${workId}`;
      const novelId = `kakuyomu:${workId}`;
      const parser = parserRegistry.getParser(url)!;
      const fullIndex = parser.parseNovelIndex(workIndexHtml, url);
      const fullCount = fullIndex.chapters.length;
      const nowMs = Date.now();
      const t1 = new Date(nowMs - 240_000).toISOString();
      const t2 = new Date(nowMs - 180_000).toISOString();
      const t3 = new Date(nowMs - 120_000).toISOString();
      const t4 = new Date(nowMs - 60_000).toISOString();
      const t5 = new Date(nowMs - 10_000).toISOString();

      await novelRepo.upsertNovelWithToc(
        { ...fullIndex, chapters: fullIndex.chapters.slice(0, 2) },
        t1,
      );
      await novelRepo.updateBookmark(novelId, 1, 0.1);
      await novelRepo.updateSyncMetadata?.(novelId, {
        isFavorite: false,
        lastReadAt: t1,
        createdAt: t1,
        updatedAt: t1,
      });

      const makeRemoteState = (lastReadAt: string): YommySyncState => ({
        version: 1,
        lastSyncedAt: lastReadAt,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: workId,
            canonicalUrl: url,
            title: fullIndex.title,
            author: fullIndex.author,
            synopsis: fullIndex.synopsis,
            totalChapters: fullCount,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: fullCount,
            bookmarkScrollProgress: 0.5,
            lastReadAt,
            readChapterIds: [],
            createdAt: t1,
            updatedAt: t1,
          },
        },
        deletedNovels: {},
      });

      // Stage 2 目次取得が失敗するオフライン状態
      httpClient.setResponse(url, () => {
        throw new Error("Offline TOC fetch failed");
      });

      let cancelStage2 = false;
      const { scheduler } = createMockCacheScheduler(async (fn) => {
        if (cancelStage2) {
          return null;
        }
        return fn(new AbortController().signal);
      });

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
        cacheScheduler: scheduler,
      });

      // 1) Stage 2 失敗後、ローカル未更新（T1 < T2）ならお気に入り変更の Push でも範囲外リモートしおり保護を維持すること
      await bridge.pushFile(JSON.stringify(makeRemoteState(t2)));
      await engine.pullAndMerge();
      expect(warnSpy).toHaveBeenCalled();

      await novelRepo.setFavorite(novelId, true);
      await engine.pushCurrentState();
      const pushedWhileLocalOlder = validateSyncState(
        (await bridge.pullFile())!,
      );
      expect(pushedWhileLocalOlder.novels[novelId].isFavorite).toBe(1);
      expect(pushedWhileLocalOlder.novels[novelId].bookmarkChapterIndex).toBe(
        fullCount,
      );
      expect(pushedWhileLocalOlder.novels[novelId].lastReadAt).toBe(t2);

      // 2) Stage 2 失敗後にローカルで読み進めて T3 > T2 となった際の Push では暫定保護が解除され T3 が Push されること
      await novelRepo.updateBookmark(novelId, 2, 0.6);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t3 });
      await engine.pushCurrentState();
      const pushedAfterLocalAdvance = validateSyncState(
        (await bridge.pullFile())!,
      );
      expect(pushedAfterLocalAdvance.novels[novelId].bookmarkChapterIndex).toBe(
        2,
      );
      expect(
        pushedAfterLocalAdvance.novels[novelId].bookmarkScrollProgress,
      ).toBe(0.6);
      expect(pushedAfterLocalAdvance.novels[novelId].lastReadAt).toBe(t3);

      // 3) Stage 2 がキャンセル（null）された後、ローカルが T4 > T3 へ進行し remoteRaw === null の Push でも buildMergedSyncNovels で暫定保護が解除されること
      cancelStage2 = true;
      await novelRepo.updateBookmark(novelId, 1, 0.2);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t2 });
      await bridge.pushFile(JSON.stringify(makeRemoteState(t3)));
      await engine.pullAndMerge();

      await novelRepo.updateBookmark(novelId, 2, 0.9);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t4 });
      vi.spyOn(bridge, "pullFile").mockResolvedValueOnce(null);
      await engine.pushCurrentState();
      const pushedWithNullRemote = validateSyncState(
        (await bridge.pullFile())!,
      );
      expect(pushedWithNullRemote.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(pushedWithNullRemote.novels[novelId].bookmarkScrollProgress).toBe(
        0.9,
      );
      expect(pushedWithNullRemote.novels[novelId].lastReadAt).toBe(t4);

      // 4) Stage 2 キャンセル後、ローカルが T5 > T4 へ進行した状態で依然範囲外の Pull を実行すると暫定保護が解除されること
      await novelRepo.updateBookmark(novelId, 1, 0.2);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t2 });
      await bridge.pushFile(JSON.stringify(makeRemoteState(t4)));
      await engine.pullAndMerge();

      await novelRepo.updateBookmark(novelId, 2, 0.95);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t5 });
      await engine.pullAndMerge();
      vi.spyOn(bridge, "pullFile").mockResolvedValueOnce(null);
      await engine.pushCurrentState();
      const pushedAfterPullClear = validateSyncState(
        (await bridge.pullFile())!,
      );
      expect(pushedAfterPullClear.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(pushedAfterPullClear.novels[novelId].lastReadAt).toBe(t5);

      // 5) 既に reader_conflict が登録されている作品に範囲外リモートしおりが再到達しても out_of_range_provisional へ格下げされないこと
      await novelRepo.updateBookmark(novelId, 1, 0.1);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t2 });
      await bridge.pushFile(JSON.stringify(makeRemoteState(t3)));
      const unreg = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: () => "conflict",
      });
      await engine.pullAndMerge();
      unreg();

      // 非アクティブ中に範囲外リモート（T3 > T2）を再度受けても reader_conflict 種別を維持
      await engine.pushCurrentState();
      // ローカルが T5 > T3 へ更新されても未解決 reader_conflict は Push で保護され続けること
      await novelRepo.updateBookmark(novelId, 2, 0.75);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t5 });
      await engine.pushCurrentState();
      const pushedKeepingReaderConflict = validateSyncState(
        (await bridge.pullFile())!,
      );
      expect(
        pushedKeepingReaderConflict.novels[novelId].bookmarkChapterIndex,
      ).toBe(fullCount);
      expect(pushedKeepingReaderConflict.novels[novelId].lastReadAt).toBe(t3);

      warnSpy.mockRestore();
    });

    it("doPushCurrentState でリモート作品変更 0 件・Tombstone 削除伝播 1 件のみ発生した際に subscribePullCompleted が 1 回発火すること (R1-14)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const workId = "16817330658027210412";
      const url = `https://kakuyomu.jp/works/${workId}`;
      const novelId = `kakuyomu:${workId}`;
      const parser = parserRegistry.getParser(url)!;
      const index = parser.parseNovelIndex(workIndexHtml, url);
      const nowMs = Date.now();
      const tCreated = new Date(nowMs - 120_000).toISOString();
      const tDeleted = new Date(nowMs - 30_000).toISOString();

      await novelRepo.upsertNovelWithToc(index, tCreated);
      await novelRepo.updateSyncMetadata?.(novelId, {
        createdAt: tCreated,
        updatedAt: tCreated,
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tDeleted,
        novels: {},
        deletedNovels: {
          [novelId]: tDeleted,
        },
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const notifications: Array<{ pulled: boolean; mergedNovels: number }> =
        [];
      engine.subscribePullCompleted((res) => notifications.push(res));

      await engine.pushCurrentState();

      expect(await novelRepo.getNovelById(novelId)).toBeNull();
      expect(notifications).toEqual([{ pulled: true, mergedNovels: 1 }]);
    });

    it("pushCurrentState の非待機 Stage 2 実行中に pullAndMerge / sync を呼ぶと Stage 2 完了まで待機し、後続 pushCurrentState の重複起動はスキップされること (R1-29)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const nowMs = Date.now();
      const tNew = new Date(nowMs - 30_000).toISOString();

      const makeNewWorkState = (
        workId: string,
        title: string,
      ): YommySyncState => ({
        version: 1,
        lastSyncedAt: tNew,
        novels: {
          [`kakuyomu:${workId}`]: {
            id: `kakuyomu:${workId}`,
            siteType: "kakuyomu",
            remoteWorkId: workId,
            canonicalUrl: `https://kakuyomu.jp/works/${workId}`,
            title,
            author: "著者",
            synopsis: "あらすじ",
            totalChapters: 3,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            bookmarkScrollProgress: 0.2,
            lastReadAt: tNew,
            readChapterIds: [],
            createdAt: tNew,
            updatedAt: tNew,
          },
        },
        deletedNovels: {},
      });

      // ケース A: pushCurrentState の Stage 2 実行中に pullAndMerge() が呼ばれると完了まで待機し、2 回目の pushCurrentState はスキップされる
      const workIdA = "16817330658027210929";
      const urlA = `https://kakuyomu.jp/works/${workIdA}`;
      const novelIdA = `kakuyomu:${workIdA}`;
      let notifyFetchAStarted!: () => void;
      const fetchAStarted = new Promise<void>((r) => {
        notifyFetchAStarted = r;
      });
      let releaseFetchA!: () => void;
      const fetchAGate = new Promise<void>((r) => {
        releaseFetchA = r;
      });
      httpClient.setResponse(urlA, async () => {
        notifyFetchAStarted();
        await fetchAGate;
        return {
          status: 200,
          url: urlA,
          headers: {},
          html: workIndexHtml
            .replaceAll("16817330658027210412", workIdA)
            .replaceAll("境界迷宮と異界の魔術師", "R1-29 Pull待機作品"),
        };
      });
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      await bridge.pushFile(
        JSON.stringify(makeNewWorkState(workIdA, "R1-29 Pull待機作品")),
      );

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      await engine.pushCurrentState();
      await fetchAStarted;

      // 2 回目の pushCurrentState() は実行中 Stage 2 を重複起動しない（source === "push"）
      await engine.pushCurrentState();
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      let notifyPullStage1Done!: () => void;
      const pullStage1Done = new Promise<void>((r) => {
        notifyPullStage1Done = r;
      });
      const unsubPullStage1 = engine.subscribePullCompleted(() => {
        notifyPullStage1Done();
      });
      let pullResolved = false;
      const pullPromise = engine.pullAndMerge().then((res) => {
        pullResolved = true;
        return res;
      });

      // Stage 1 完了後も、Stage 2 ラッチ解放前は解決しないこと
      await pullStage1Done;
      unsubPullStage1();
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
      expect(pullResolved).toBe(false);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);

      releaseFetchA();
      await pullPromise;
      expect(pullResolved).toBe(true);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      expect((await novelRepo.getNovelById(novelIdA))?.title).toBe(
        "R1-29 Pull待機作品",
      );

      // ケース B: pushCurrentState の Stage 2 実行中に sync() が呼ばれても完了まで待機する
      getHtmlSpy.mockClear();
      const workIdB = "16817330658027210930";
      const urlB = `https://kakuyomu.jp/works/${workIdB}`;
      const novelIdB = `kakuyomu:${workIdB}`;
      let notifyFetchBStarted!: () => void;
      const fetchBStarted = new Promise<void>((r) => {
        notifyFetchBStarted = r;
      });
      let releaseFetchB!: () => void;
      const fetchBGate = new Promise<void>((r) => {
        releaseFetchB = r;
      });
      httpClient.setResponse(urlB, async () => {
        notifyFetchBStarted();
        await fetchBGate;
        return {
          status: 200,
          url: urlB,
          headers: {},
          html: workIndexHtml
            .replaceAll("16817330658027210412", workIdB)
            .replaceAll("境界迷宮と異界の魔術師", "R1-29 Sync待機作品"),
        };
      });
      await bridge.pushFile(
        JSON.stringify(makeNewWorkState(workIdB, "R1-29 Sync待機作品")),
      );

      await engine.pushCurrentState();
      await fetchBStarted;

      let notifySyncStage1Done!: () => void;
      const syncStage1Done = new Promise<void>((r) => {
        notifySyncStage1Done = r;
      });
      const unsubSyncStage1 = engine.subscribePullCompleted(() => {
        notifySyncStage1Done();
      });
      let syncResolved = false;
      const syncPromise = engine.sync().then((res) => {
        syncResolved = true;
        return res;
      });
      await syncStage1Done;
      unsubSyncStage1();
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
      expect(syncResolved).toBe(false);

      releaseFetchB();
      await syncPromise;
      expect(syncResolved).toBe(true);
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      expect((await novelRepo.getNovelById(novelIdB))?.title).toBe(
        "R1-29 Sync待機作品",
      );

      // ケース C: 先行 Stage 2 が失敗（false 解決）した場合も pullAndMerge は合流待機後に例外なく完了する
      const workIdC = "16817330658027210931";
      const urlC = `https://kakuyomu.jp/works/${workIdC}`;
      let notifyFetchCStarted!: () => void;
      const fetchCStarted = new Promise<void>((r) => {
        notifyFetchCStarted = r;
      });
      let releaseFetchC!: () => void;
      const fetchCGate = new Promise<void>((r) => {
        releaseFetchC = r;
      });
      httpClient.setResponse(urlC, async () => {
        notifyFetchCStarted();
        await fetchCGate;
        throw new Error("Stage 2 fetch failed");
      });
      await bridge.pushFile(
        JSON.stringify(makeNewWorkState(workIdC, "R1-29 失敗合流作品")),
      );

      await engine.pushCurrentState();
      await fetchCStarted;
      const pullJoinFailPromise = engine.pullAndMerge();
      releaseFetchC();
      await expect(pullJoinFailPromise).resolves.toEqual({
        pulled: true,
        mergedNovels: 3,
      });
      expect(await novelRepo.getNovelById(`kakuyomu:${workIdC}`)).toBeNull();

      warnSpy.mockRestore();
    });

    it("Stage 2 executeFetch が syncLock 取得待機中に AbortSignal で中断された場合、ロック解放を待たずに 0ms で null を返し fetchFullNovelIndex を呼ばないこと (R1-05)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const workId = "16817330658027210905";
      const url = `https://kakuyomu.jp/works/${workId}`;
      const novelId = `kakuyomu:${workId}`;
      const tNew = new Date(Date.now() - 30_000).toISOString();

      httpClient.setResponse(url, {
        status: 200,
        url,
        headers: {},
        html: workIndexHtml
          .replaceAll("16817330658027210412", workId)
          .replaceAll("境界迷宮と異界の魔術師", "R1-05 中断テスト作品"),
      });
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: tNew,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: workId,
            canonicalUrl: url,
            title: "R1-05 中断テスト作品",
            author: "著者",
            synopsis: "あらすじ",
            totalChapters: 3,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            bookmarkScrollProgress: 0.0,
            lastReadAt: tNew,
            readChapterIds: [],
            createdAt: tNew,
            updatedAt: tNew,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      let capturedExecuteFetch!: (signal: AbortSignal) => Promise<unknown>;
      let notifyStage2Queued!: () => void;
      const stage2Queued = new Promise<void>((r) => {
        notifyStage2Queued = r;
      });
      let releaseStage2Task!: () => void;
      const stage2DoneGate = new Promise<void>((r) => {
        releaseStage2Task = r;
      });

      const { scheduler } = createMockCacheScheduler(async (fn) => {
        capturedExecuteFetch = fn;
        notifyStage2Queued();
        await stage2DoneGate;
        return null;
      });

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
        cacheScheduler: scheduler,
      });

      // Pull 1 で Stage 1 完了後に Stage 2 へ進み、executeFetch 関数を捕捉する
      const pull1Promise = engine.pullAndMerge();
      await stage2Queued;

      // ケース 1: 既に aborted の signal では syncLock にも入らず即座に null を返す
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(capturedExecuteFetch(preAborted.signal)).resolves.toBeNull();
      expect(getHtmlSpy).not.toHaveBeenCalled();

      // ケース 2: 別の同期処理（pullFile ラッチ中）が syncLock を保持している状態で executeFetch を呼び出し、
      // ロック解放前に abort() すると即座に null で解決し fetchFullNovelIndex が呼ばれないこと
      const origPullFile = bridge.pullFile.bind(bridge);
      let notifyLockHeld!: () => void;
      const lockHeld = new Promise<void>((r) => {
        notifyLockHeld = r;
      });
      let releaseLock!: () => void;
      const lockGate = new Promise<void>((r) => {
        releaseLock = r;
      });
      const pullFileSpy = vi
        .spyOn(bridge, "pullFile")
        .mockImplementationOnce(async () => {
          notifyLockHeld();
          await lockGate;
          return null;
        });

      const lockHolderPull = engine.pullAndMerge();
      await lockHeld;

      try {
        const controller = new AbortController();
        let fetchResolved = false;
        const executeFetchPromise = capturedExecuteFetch(
          controller.signal,
        ).then((res) => {
          fetchResolved = true;
          return res;
        });

        // ロック保持中はまだ解決していない
        await Promise.resolve();
        expect(fetchResolved).toBe(false);

        // ロック解放前に abort → 0ms で null 解決すること（lockGate 未解放のまま解決！）
        controller.abort();
        for (let i = 0; i < 5; i++) {
          await Promise.resolve();
        }
        expect(fetchResolved).toBe(true);
        const abortedResult = await executeFetchPromise;
        expect(abortedResult).toBeNull();
        expect(getHtmlSpy).not.toHaveBeenCalled();

        // ロック解放後、先行ロック保持者および後続の runExclusive 呼び出しがデッドロックせず正常完了すること
        releaseLock();
        await lockHolderPull;
        pullFileSpy.mockImplementation(origPullFile);

        // ケース 3: ロック取得後の DB 検証中に abort された場合も null を返し fetchFullNovelIndex を呼ばないこと
        const midController = new AbortController();
        const origGetDeleted = novelRepo.getDeletedNovels!.bind(novelRepo);
        vi.spyOn(novelRepo, "getDeletedNovels").mockImplementationOnce(
          async () => {
            midController.abort();
            return origGetDeleted();
          },
        );
        await expect(
          capturedExecuteFetch(midController.signal),
        ).resolves.toBeNull();
        expect(getHtmlSpy).not.toHaveBeenCalled();
      } finally {
        releaseLock();
        releaseStage2Task();
      }
      await pull1Promise;
    });

    it("先行 pushCurrentState の Stage 2 実行中に Drive が T3 > T2 へ更新された状態で pullAndMerge が合流した場合、追加 HTTP なしで T3 のしおり・既読・お気に入りが反映されること (PR #434 Round 1: 5063379085)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const nowMs = Date.now();
      const t1 = new Date(nowMs - 240_000).toISOString();
      const t2 = new Date(nowMs - 120_000).toISOString();
      const t3 = new Date(nowMs - 30_000).toISOString();

      // ケース 1 (kind: "existing"): 既存作品で先行 push Stage 2 (T2) 実行中に Drive が T3 > T2（進捗・新規既読・お気に入り）へ更新された状態で pullAndMerge が合流
      const existingWorkId = "16817330658027210412";
      const existingUrl = `https://kakuyomu.jp/works/${existingWorkId}`;
      const existingId = `kakuyomu:${existingWorkId}`;
      const parser = parserRegistry.getParser(existingUrl)!;
      const fullIndex = parser.parseNovelIndex(workIndexHtml, existingUrl);
      const fullCount = fullIndex.chapters.length;
      const ch3RemoteId = fullIndex.chapters[2].remoteChapterId;
      const chLastRemoteId = fullIndex.chapters[fullCount - 1].remoteChapterId;

      await novelRepo.upsertNovelWithToc(
        { ...fullIndex, chapters: fullIndex.chapters.slice(0, 2) },
        t1,
      );
      await novelRepo.updateBookmark(existingId, 1, 0.1);
      await novelRepo.updateSyncMetadata?.(existingId, {
        isFavorite: false,
        lastReadAt: t1,
        createdAt: t1,
        updatedAt: t1,
      });

      const makeExistingState = (
        overrides: Partial<SyncNovelData>,
      ): YommySyncState => ({
        version: 1,
        lastSyncedAt: overrides.lastReadAt ?? t2,
        novels: {
          [existingId]: {
            id: existingId,
            siteType: "kakuyomu",
            remoteWorkId: existingWorkId,
            canonicalUrl: existingUrl,
            title: fullIndex.title,
            author: fullIndex.author,
            synopsis: fullIndex.synopsis,
            totalChapters: fullCount,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 3,
            bookmarkScrollProgress: 0.4,
            lastReadAt: t2,
            readChapterIds: [ch3RemoteId],
            createdAt: t1,
            updatedAt: t1,
            ...overrides,
          },
        },
        deletedNovels: {},
      });

      let notifyFetch1Started!: () => void;
      const fetch1Started = new Promise<void>((r) => {
        notifyFetch1Started = r;
      });
      let releaseFetch1!: () => void;
      const fetch1Gate = new Promise<void>((r) => {
        releaseFetch1 = r;
      });
      httpClient.setResponse(existingUrl, async () => {
        notifyFetch1Started();
        await fetch1Gate;
        return {
          status: 200,
          url: existingUrl,
          headers: {},
          html: workIndexHtml,
        };
      });
      const getHtmlSpy = vi.spyOn(httpClient, "getHtml");

      await bridge.pushFile(JSON.stringify(makeExistingState({})));

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      // 先行 pushCurrentState が T2 で Stage 2 を開始（HTTP ラッチ中）
      await engine.pushCurrentState();
      await fetch1Started;

      // Stage 2 HTTP 待機中に Drive が T3 > T2（最新話・追加既読・お気に入り ON）へ更新される
      await bridge.pushFile(
        JSON.stringify(
          makeExistingState({
            bookmarkChapterIndex: fullCount,
            bookmarkScrollProgress: 0.85,
            lastReadAt: t3,
            readChapterIds: [ch3RemoteId, chLastRemoteId],
            isFavorite: 1,
            updatedAt: t3,
          }),
        ),
      );

      const notifications: Array<{ pulled: boolean; mergedNovels: number }> =
        [];
      const unsubNotif = engine.subscribePullCompleted((r) =>
        notifications.push(r),
      );
      const pullPromise1 = engine.pullAndMerge();

      // Stage 1 通知を待ってから Stage 2 HTTP ラッチを解放
      await vi.waitFor(() => {
        expect(notifications.length).toBeGreaterThanOrEqual(1);
      });
      releaseFetch1();
      await pullPromise1;
      unsubNotif();

      // 追加 HTTP なしで T3 のしおり・追加既読・お気に入りがローカル DB へ反映されること
      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      const localAfter1 = await novelRepo.getNovelById(existingId);
      expect(localAfter1?.bookmarkChapterIndex).toBe(fullCount);
      expect(localAfter1?.bookmarkScrollProgress).toBe(0.85);
      expect(localAfter1?.lastReadAt).toBe(t3);
      expect(localAfter1?.isFavorite).toBe(true);
      const chaptersAfter1 =
        await chapterRepo.listChaptersByNovelId(existingId);
      expect(chaptersAfter1[fullCount - 1].isRead).toBe(true);

      // ケース 2 (kind: "new"): 新規作品で先行 push Stage 2 (T2) 保存待機中に Drive が T3 > T2 へ更新された状態で pullAndMerge が合流
      getHtmlSpy.mockClear();
      const newWorkId = "16817330658027210985";
      const newUrl = `https://kakuyomu.jp/works/${newWorkId}`;
      const newId = `kakuyomu:${newWorkId}`;
      const newHtml = workIndexHtml
        .replaceAll(existingWorkId, newWorkId)
        .replaceAll("境界迷宮と異界の魔術師", "合流新規T3作品");
      const newParsed = parser.parseNovelIndex(newHtml, newUrl);
      const newLastRemoteId =
        newParsed.chapters[newParsed.chapters.length - 1].remoteChapterId;

      let notifyFetch2Started!: () => void;
      const fetch2Started = new Promise<void>((r) => {
        notifyFetch2Started = r;
      });
      let releaseFetch2!: () => void;
      const fetch2Gate = new Promise<void>((r) => {
        releaseFetch2 = r;
      });
      httpClient.setResponse(newUrl, async () => {
        notifyFetch2Started();
        await fetch2Gate;
        return { status: 200, url: newUrl, headers: {}, html: newHtml };
      });

      const makeNewState = (
        overrides: Partial<SyncNovelData>,
      ): YommySyncState => ({
        version: 1,
        lastSyncedAt: overrides.lastReadAt ?? t2,
        novels: {
          [newId]: {
            id: newId,
            siteType: "kakuyomu",
            remoteWorkId: newWorkId,
            canonicalUrl: newUrl,
            title: "合流新規T3作品",
            author: "著者",
            synopsis: "あらすじ",
            totalChapters: newParsed.chapters.length,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: 1,
            bookmarkScrollProgress: 0.2,
            lastReadAt: t2,
            readChapterIds: [],
            createdAt: t1,
            updatedAt: t2,
            ...overrides,
          },
        },
        deletedNovels: {},
      });

      await bridge.pushFile(JSON.stringify(makeNewState({})));
      await engine.pushCurrentState();
      await fetch2Started;

      await bridge.pushFile(
        JSON.stringify(
          makeNewState({
            bookmarkChapterIndex: newParsed.chapters.length,
            bookmarkScrollProgress: 0.9,
            lastReadAt: t3,
            readChapterIds: [newLastRemoteId],
            isFavorite: 1,
            updatedAt: t3,
          }),
        ),
      );

      let notifyPull2Stage1!: () => void;
      const pull2Stage1 = new Promise<void>((r) => {
        notifyPull2Stage1 = r;
      });
      const unsubPull2 = engine.subscribePullCompleted(() =>
        notifyPull2Stage1(),
      );
      const pullPromise2 = engine.pullAndMerge();
      await pull2Stage1;
      unsubPull2();

      releaseFetch2();
      await pullPromise2;

      expect(getHtmlSpy).toHaveBeenCalledTimes(1);
      const localNewAfter = await novelRepo.getNovelById(newId);
      expect(localNewAfter?.bookmarkChapterIndex).toBe(
        newParsed.chapters.length,
      );
      expect(localNewAfter?.bookmarkScrollProgress).toBe(0.9);
      expect(localNewAfter?.lastReadAt).toBe(t3);
      expect(localNewAfter?.isFavorite).toBe(true);
      const newChaptersAfter = await chapterRepo.listChaptersByNovelId(newId);
      expect(newChaptersAfter[newChaptersAfter.length - 1].isRead).toBe(true);
    });

    it("先行 push Stage 2 への pull 合流時に非アクティブ reader_conflict が精算解除され、Tombstone/削除済み/DB例外の合流境界も安全に処理されること (PR #434 Round 1: 5063379085)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const workId = "16817330658027210412";
      const url = `https://kakuyomu.jp/works/${workId}`;
      const novelId = `kakuyomu:${workId}`;
      const parser = parserRegistry.getParser(url)!;
      const fullIndex = parser.parseNovelIndex(workIndexHtml, url);
      const fullCount = fullIndex.chapters.length;
      const nowMs = Date.now();
      const t1 = new Date(nowMs - 240_000).toISOString();
      const t2 = new Date(nowMs - 120_000).toISOString();
      const t3 = new Date(nowMs - 30_000).toISOString();

      await novelRepo.upsertNovelWithToc(
        { ...fullIndex, chapters: fullIndex.chapters.slice(0, 2) },
        t1,
      );
      await novelRepo.updateBookmark(novelId, 1, 0.1);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: t1,
        createdAt: t1,
        updatedAt: t1,
      });

      const remoteState: YommySyncState = {
        version: 1,
        lastSyncedAt: t2,
        novels: {
          [novelId]: {
            id: novelId,
            siteType: "kakuyomu",
            remoteWorkId: workId,
            canonicalUrl: url,
            title: fullIndex.title,
            author: fullIndex.author,
            synopsis: fullIndex.synopsis,
            totalChapters: fullCount,
            isFavorite: 0,
            hasNewUpdate: 0,
            latestEpisodePublishedAt: null,
            bookmarkChapterIndex: fullCount,
            bookmarkScrollProgress: 0.5,
            lastReadAt: t2,
            readChapterIds: [],
            createdAt: t1,
            updatedAt: t1,
          },
        },
        deletedNovels: {},
      };
      await bridge.pushFile(JSON.stringify(remoteState));

      // まず未解決 reader_conflict を登録した上でアンマウントし、ローカルを T3 > T2 へ進める
      let cancelFirstStage2 = true;
      const { scheduler } = createMockCacheScheduler(async (fn) => {
        if (cancelFirstStage2) return null;
        return fn(new AbortController().signal);
      });
      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
        cacheScheduler: scheduler,
      });

      const unreg = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: () => "conflict",
      });
      await engine.pullAndMerge();
      unreg();
      await novelRepo.updateBookmark(novelId, 2, 0.7);
      await novelRepo.updateSyncMetadata?.(novelId, { lastReadAt: t3 });

      // 先行 pushCurrentState で Stage 2（source: "push"）を起動し HTTP ラッチ中に pullAndMerge（source: "pull"）が合流
      cancelFirstStage2 = false;
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((r) => {
        notifyFetchStarted = r;
      });
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((r) => {
        releaseFetch = r;
      });
      httpClient.setResponse(url, async () => {
        notifyFetchStarted();
        await fetchGate;
        return { status: 200, url, headers: {}, html: workIndexHtml };
      });

      await engine.pushCurrentState();
      await fetchStarted;

      let notifyStage1!: () => void;
      const stage1Done = new Promise<void>((r) => {
        notifyStage1 = r;
      });
      const unsub = engine.subscribePullCompleted(() => notifyStage1());
      const pullPromise = engine.pullAndMerge();
      await stage1Done;
      unsub();

      releaseFetch();
      await pullPromise;

      // pull 合流で目次が範囲内化＋非アクティブ reader_conflict が精算解除されたため、後続 Push でローカル T3 (ch2/0.7) が送信されること
      await engine.pushCurrentState();
      const pushed = validateSyncState((await bridge.pullFile())!);
      expect(pushed.novels[novelId].bookmarkChapterIndex).toBe(2);
      expect(pushed.novels[novelId].bookmarkScrollProgress).toBe(0.7);
      expect(pushed.novels[novelId].lastReadAt).toBe(t3);

      // 境界ケース: reconcileJoinedStage2Target における Tombstone 検出・作品消失・DB 例外
      const reconcile = (
        engine as unknown as {
          reconcileJoinedStage2Target: (
            t: {
              novelId: string;
              remoteNovel: SyncNovelData;
              kind: "existing";
            },
            s: "pull" | "push",
          ) => Promise<boolean>;
        }
      ).reconcileJoinedStage2Target.bind(engine);
      const target = {
        novelId,
        remoteNovel: remoteState.novels[novelId],
        kind: "existing" as const,
      };

      // (a) Tombstone 検出時は false を返す
      const getDelSpy = vi
        .spyOn(novelRepo, "getDeletedNovels")
        .mockResolvedValueOnce([{ id: novelId, deletedAt: nowMs - 5_000 }]);
      await expect(reconcile(target, "pull")).resolves.toBe(false);
      getDelSpy.mockRestore();

      // (b) currentLocal === null（作品消失）時は false を返す
      const getByIdNullSpy = vi
        .spyOn(novelRepo, "getNovelById")
        .mockResolvedValueOnce(null);
      await expect(reconcile(target, "pull")).resolves.toBe(false);
      getByIdNullSpy.mockRestore();

      // (c) DB 例外時は警告ログを出して false を返す
      const getByIdErrSpy = vi
        .spyOn(novelRepo, "getNovelById")
        .mockRejectedValueOnce(new Error("joined reconcile db error"));
      await expect(reconcile(target, "pull")).resolves.toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      getByIdErrSpy.mockRestore();

      warnSpy.mockRestore();
    });

    it("flushDebouncedPush は activeReaderHandler.flushPendingBookmark を pushCurrentState より先に待機完了して最新 SQLite 値で 1 回のみ Push し、並行呼び出し合流および例外保護を行うこと (R1-15)", async () => {
      await resetTestDb();
      const db = await createInMemoryDb();
      const novelRepo = new SqlNovelRepository(db);
      const chapterRepo = new SqlChapterRepository(db);
      const appSettingsRepo = new SqlAppSettingsRepository(db);
      const bridge = new MockCloudSyncBridge();
      await bridge.signIn();
      const parserRegistry = createDefaultParserRegistry();
      const httpClient = new MockHttpClient();

      const workId = "16817330658027210412";
      const url = `https://kakuyomu.jp/works/${workId}`;
      const novelId = `kakuyomu:${workId}`;
      const parser = parserRegistry.getParser(url)!;
      const fullIndex = parser.parseNovelIndex(workIndexHtml, url);
      const nowMs = Date.now();
      const t1 = new Date(nowMs - 120_000).toISOString();

      await novelRepo.upsertNovelWithToc(fullIndex, t1);
      await novelRepo.updateBookmark(novelId, 1, 0.2);
      await novelRepo.updateSyncMetadata?.(novelId, {
        lastReadAt: t1,
        createdAt: t1,
        updatedAt: t1,
      });

      const engine = new SyncEngine({
        bridge,
        novelRepository: novelRepo,
        chapterRepository: chapterRepo,
        appSettingsRepository: appSettingsRepo,
        parserRegistry,
        httpClient,
      });

      const callOrder: string[] = [];
      let notifyFlushStarted!: () => void;
      const flushStarted = new Promise<void>((r) => {
        notifyFlushStarted = r;
      });
      let releaseFlush!: () => void;
      const flushGate = new Promise<void>((r) => {
        releaseFlush = r;
      });

      const origPushFile = bridge.pushFile.bind(bridge);
      const pushFileSpy = vi
        .spyOn(bridge, "pushFile")
        .mockImplementation(async (content: string) => {
          callOrder.push("pushFile");
          return origPushFile(content);
        });

      // 1) 保留 Push がある状態で flushPendingBookmark が遅延保存＋notifyChanged しても 1 回だけ最新値で Push され、並行 flushDebouncedPush も合流すること
      const flushPendingMock = vi.fn(async () => {
        callOrder.push("flushPendingBookmark:start");
        notifyFlushStarted();
        await flushGate;
        await novelRepo.updateBookmark(novelId, 1, 0.85);
        void engine.notifyChanged();
        callOrder.push("flushPendingBookmark:end");
      });

      const unregister = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: () => "apply",
        flushPendingBookmark: flushPendingMock,
      });

      // 事前の保留 Push を作成（古い進捗 0.2 時点）
      void engine.notifyChanged(10_000);

      const flushP1 = engine.flushDebouncedPush();
      await Promise.race([flushStarted, flushP1]);
      expect(flushPendingMock).toHaveBeenCalledTimes(1);
      // 並行 2 回目呼び出しも同一フライトに合流し二重 Push にならないこと
      const flushP2 = engine.flushDebouncedPush();

      expect(pushFileSpy).not.toHaveBeenCalled();
      releaseFlush();
      await Promise.all([flushP1, flushP2]);

      expect(flushPendingMock).toHaveBeenCalledTimes(1);
      expect(pushFileSpy).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual([
        "flushPendingBookmark:start",
        "flushPendingBookmark:end",
        "pushFile",
      ]);

      const pushedState = validateSyncState((await bridge.pullFile())!);
      expect(pushedState.novels[novelId].bookmarkScrollProgress).toBe(0.85);
      unregister();

      // 2) hasUnsyncedChanges === false の初期状態でも flushPendingBookmark が notifyChanged() すれば 1 回 Push されること
      pushFileSpy.mockClear();
      const unreg2 = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: () => "apply",
        flushPendingBookmark: async () => {
          await novelRepo.updateBookmark(novelId, 1, 0.92);
          void engine.notifyChanged();
        },
      });

      await engine.flushDebouncedPush();
      expect(pushFileSpy).toHaveBeenCalledTimes(1);
      const pushedState2 = validateSyncState((await bridge.pullFile())!);
      expect(pushedState2.novels[novelId].bookmarkScrollProgress).toBe(0.92);
      unreg2();

      // 3) flushPendingBookmark が例外を投げても console.error で保護され、既存保留 Push を継続完遂すること
      pushFileSpy.mockClear();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const unreg3 = engine.registerActiveReaderHandler({
        getActiveNovelId: () => novelId,
        evaluateRemoteBookmark: () => "apply",
        flushPendingBookmark: async () => {
          throw new Error("flush bookmark failed");
        },
      });

      void engine.notifyChanged(10_000);
      await engine.flushDebouncedPush();
      expect(errorSpy).toHaveBeenCalledWith(
        "[SyncEngine] Active reader flushPendingBookmark failed:",
        expect.any(Error),
      );
      expect(pushFileSpy).toHaveBeenCalledTimes(1);
      unreg3();
      errorSpy.mockRestore();
    });

    it("flushDebouncedPush は flushPendingBookmark 待機前に既存 debounceTimer を停止し、待機中にデバウンス時間が経過しても最新 SQLite 値で 1 回のみ Push すること (PR #435 R1: 5063728051)", async () => {
      vi.useFakeTimers();
      try {
        await resetTestDb();
        const db = await createInMemoryDb();
        const novelRepo = new SqlNovelRepository(db);
        const chapterRepo = new SqlChapterRepository(db);
        const appSettingsRepo = new SqlAppSettingsRepository(db);
        const bridge = new MockCloudSyncBridge();
        await bridge.signIn();
        const parserRegistry = createDefaultParserRegistry();
        const httpClient = new MockHttpClient();

        const workId = "16817330658027210412";
        const url = `https://kakuyomu.jp/works/${workId}`;
        const novelId = `kakuyomu:${workId}`;
        const parser = parserRegistry.getParser(url)!;
        const fullIndex = parser.parseNovelIndex(workIndexHtml, url);
        const t1 = new Date(Date.now() - 120_000).toISOString();

        await novelRepo.upsertNovelWithToc(fullIndex, t1);
        await novelRepo.updateBookmark(novelId, 1, 0.2);
        await novelRepo.updateSyncMetadata?.(novelId, {
          lastReadAt: t1,
          createdAt: t1,
          updatedAt: t1,
        });

        const engine = new SyncEngine({
          bridge,
          novelRepository: novelRepo,
          chapterRepository: chapterRepo,
          appSettingsRepository: appSettingsRepo,
          parserRegistry,
          httpClient,
        });

        const origPushFile = bridge.pushFile.bind(bridge);
        const pushFileSpy = vi
          .spyOn(bridge, "pushFile")
          .mockImplementation(async (content: string) => {
            return origPushFile(content);
          });

        let notifyFlushStarted!: () => void;
        const flushStarted = new Promise<void>((r) => {
          notifyFlushStarted = r;
        });
        let releaseFlush!: () => void;
        const flushGate = new Promise<void>((r) => {
          releaseFlush = r;
        });

        const unregister = engine.registerActiveReaderHandler({
          getActiveNovelId: () => novelId,
          evaluateRemoteBookmark: () => "apply",
          flushPendingBookmark: async () => {
            notifyFlushStarted();
            await flushGate;
            await novelRepo.updateBookmark(novelId, 1, 0.95);
            void engine.notifyChanged(100);
          },
        });

        // 既存 100ms デバウンス Push を予約（古い SQLite 0.2 時点）
        const scheduledPushPromise = engine.notifyChanged(100);

        const flushPromise = engine.flushDebouncedPush();
        await flushStarted;

        // flushPendingBookmark 待機中に既存 100ms デバウンス時間を超過しても先行 Push が発火しないこと
        await vi.advanceTimersByTimeAsync(500);
        expect(pushFileSpy).not.toHaveBeenCalled();

        releaseFlush();
        await Promise.all([flushPromise, scheduledPushPromise]);

        // 後続の余分なタイマー発火も起きず、最新値 0.95 で 1 回のみ Push されること
        await vi.advanceTimersByTimeAsync(500);
        expect(pushFileSpy).toHaveBeenCalledTimes(1);
        const pushedState = validateSyncState((await bridge.pullFile())!);
        expect(pushedState.novels[novelId].bookmarkScrollProgress).toBe(0.95);
        unregister();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
