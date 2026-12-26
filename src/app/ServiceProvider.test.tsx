import { render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { composeStories } from "@storybook/react";
import * as stories from "./ServiceProvider.stories";
import {
  ServiceProvider,
  useServices,
  getStoredDatabaseBinary,
  persistDatabaseBinary,
  createDefaultNativeSqliteAdapter,
  type ServiceContextValue,
} from "./ServiceProvider";
import type { DatabaseAdapter } from "../storage/adapter/types";
import type { SQLiteDBConnection } from "@capacitor-community/sqlite";
import { Capacitor } from "@capacitor/core";
import { SQLiteConnection } from "@capacitor-community/sqlite";
import * as inMemoryDbModule from "../storage/adapter/inMemoryDb";
import { resetTestDb } from "../storage/adapter/inMemoryDb";
import initSqlJs from "sql.js/dist/sql-wasm-inline.js";
import * as schemaModule from "../storage/schema";
import { DDL_STATEMENTS } from "../storage/schema";
import { CapacitorAppBridge, MockAppBridge } from "../bridges/app";
import { MockCloudSyncBridge } from "../bridges/cloud-sync/mockCloudSyncBridge";
import { CapacitorCloudSyncBridge } from "../bridges/cloud-sync/capacitorCloudSyncBridge";
import {
  MockVolumeKeyBridge,
  CapacitorVolumeKeyBridge,
} from "../bridges/volume-key";
import {
  MockWebViewDomBridge,
  CapacitorWebViewDomBridge,
} from "../bridges/webview";
import type { QueueRepository } from "../storage/types";
import { SqlQueueRepository } from "../storage/repositories/queueRepository";
import * as cacheSchedulerModule from "../features/cache/services/cacheScheduler";
import type { CacheScheduler } from "../features/cache/types";
import { fetchFullNovelIndex } from "../parsers/fetchFullNovelIndex";

const { Default, CustomMockServices } = composeStories(stories);

describe("ServiceProvider", () => {
  beforeEach(async () => {
    await resetTestDb();
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Storybook Stories 検証 (composeStories)", () => {
    it("Default ストーリーが正常に描画されサービスが初期化されること", async () => {
      render(<Default />);
      await waitFor(() => {
        expect(screen.getByTestId("service-ready")).toHaveTextContent("yes");
      });
      expect(screen.getByTestId("service-http")).toHaveTextContent("present");
      expect(screen.getByTestId("service-parser")).toHaveTextContent("present");
      expect(screen.getByTestId("service-db")).toHaveTextContent("present");
      expect(screen.getByTestId("service-novel-repo")).toHaveTextContent(
        "present",
      );
      expect(screen.getByTestId("service-app-settings-repo")).toHaveTextContent(
        "present",
      );
      expect(screen.getByTestId("service-queue-repo")).toHaveTextContent(
        "present",
      );
    });

    it("CustomMockServices ストーリーでカスタムモックが反映されること", async () => {
      render(<CustomMockServices />);
      await waitFor(() => {
        expect(screen.getByTestId("service-ready")).toHaveTextContent("yes");
      });
      expect(screen.getByTestId("service-http")).toHaveTextContent("present");
    });
  });

  describe("フックと Provider 境界値・例外検証", () => {
    it("ServiceProvider 外で useServices を呼び出した場合にエラーがスローされること", () => {
      const BadConsumer: React.FC = () => {
        useServices();
        return null;
      };

      // コンソールエラーの出力を抑制
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(() => render(<BadConsumer />)).toThrow(
        "useServices must be used within a ServiceProvider",
      );
      spy.mockRestore();
    });

    it("DB 更新時に localStorage へのエクスポート・バックアップが行われること", async () => {
      const TestConsumer: React.FC = () => {
        const services = useServices();
        if (!services.isReady) {
          return <span>準備中...</span>;
        }
        return (
          <button
            onClick={async () => {
              await services.databaseAdapter.execute(
                "CREATE TABLE IF NOT EXISTS test_persist (id INT);",
              );
            }}
          >
            DB更新
          </button>
        );
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText("DB更新")).toBeInTheDocument();
      });

      screen.getByText("DB更新").click();

      await waitFor(() => {
        expect(localStorage.getItem("yommy_sqlite_db_backup")).toBeTruthy();
      });
    });

    it("localStorage に保存されたバックアップから初期化時にリストアされること", async () => {
      // 事前にデータをバックアップ
      const adapter = await resetTestDb();
      await adapter.execute(
        `INSERT INTO novels (id, site_type, remote_work_id, canonical_url, title, created_at, updated_at)
         VALUES ('restored:1', 'kakuyomu', 'r1', 'https://kakuyomu.jp/works/r1', '復元テスト作品', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');`,
      );
      const binary = adapter.exportBinary();
      let binaryStr = "";
      for (let i = 0; i < binary.byteLength; i++) {
        binaryStr += String.fromCharCode(binary[i]);
      }
      localStorage.setItem("yommy_sqlite_db_backup", btoa(binaryStr));

      let restoredTitle = "";
      const TestConsumer: React.FC = () => {
        const services = useServices();
        React.useEffect(() => {
          if (services.isReady) {
            services.novelRepository.listNovels().then((novels) => {
              if (novels.length > 0) {
                restoredTitle = novels[0].title;
              }
            });
          }
        }, [services]);
        return <div>復元テスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(restoredTitle).toBe("復元テスト作品");
      });
    });

    it("localStorage のデータが破損している場合は初期化エラーにならず新規初期化されること", async () => {
      localStorage.setItem("yommy_sqlite_db_backup", "invalid-base64!!!");
      let readyState = false;
      const TestConsumer: React.FC = () => {
        const services = useServices();
        readyState = services.isReady;
        return <div>破損データ復旧テスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );
      expect(screen.getByText("破損データ復旧テスト")).toBeInTheDocument();
      await waitFor(() => {
        expect(readyState).toBe(true);
      });
    });

    it("localStorage 保存時に例外が発生してもクラッシュせず false を返し警告ログを出力すること", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const setItemSpy = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new Error("QuotaExceededError");
        });

      const result = persistDatabaseBinary(new Uint8Array([1, 2, 3]));
      expect(result).toBe(false);
      expect(warnSpy).toHaveBeenCalled();

      const TestConsumer: React.FC = () => {
        const services = useServices();
        return (
          <button
            onClick={async () => {
              await services.databaseAdapter.execute(
                "CREATE TABLE IF NOT EXISTS test_quota (id INT);",
              );
            }}
          >
            更新
          </button>
        );
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText("更新")).toBeInTheDocument();
      });
      screen.getByText("更新").click();

      setItemSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it("createDefaultMockHttpClient の正規表現ルートで各話エピソードが取得できること", async () => {
      let content = "";
      const TestConsumer: React.FC = () => {
        const services = useServices();
        React.useEffect(() => {
          if (services.isReady) {
            services.httpClient
              .getHtml({
                url: "https://kakuyomu.jp/works/1177354054881162325/episodes/999999",
              })
              .then((res) => {
                content = res.html;
              });
          }
        }, [services]);
        return <div>モックHTTPテスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(content).toContain("第1話 見知らぬ空");
      });
    });

    it("createDefaultMockHttpClient が任意のカクヨム作品トップURLおよびエピソードURLにマッチすること", async () => {
      let novelHtml = "";
      let episodeHtml = "";
      const TestConsumer: React.FC = () => {
        const services = useServices();
        React.useEffect(() => {
          if (services.isReady) {
            services.httpClient
              .getHtml({
                url: "https://kakuyomu.jp/works/9999999999999999999",
              })
              .then((res) => {
                novelHtml = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://kakuyomu.jp/works/9999999999999999999/episodes/123456789",
              })
              .then((res) => {
                episodeHtml = res.html;
              });
          }
        }, [services]);
        return <div>任意URLモックテスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(novelHtml).toContain("境界迷宮と異界の魔術師");
        expect(episodeHtml).toContain("第1話 見知らぬ空");
      });
    });

    it("createDefaultMockHttpClient がカクヨム検索URLおよびランキングURLにマッチすること", async () => {
      let searchHtml = "";
      let rankingHtml = "";
      let searchNovelHtml = "";
      let rankingNovelHtml = "";
      let customNovelHtml = "";
      const TestConsumer: React.FC = () => {
        const services = useServices();
        React.useEffect(() => {
          if (services.isReady) {
            services.httpClient
              .getHtml({
                url: "https://kakuyomu.jp/search?q=%E7%95%B0%E4%B8%96%E7%95%8C",
              })
              .then((res) => {
                searchHtml = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://kakuyomu.jp/rankings/all/weekly",
              })
              .then((res) => {
                rankingHtml = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://kakuyomu.jp/works/16817330658027210001",
              })
              .then((res) => {
                searchNovelHtml = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://kakuyomu.jp/works/16817330658027210101",
              })
              .then((res) => {
                rankingNovelHtml = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://kakuyomu.jp/works/16817330658027210002",
              })
              .then((res) => {
                customNovelHtml = res.html;
              });
          }
        }, [services]);
        return <div>検索・ランキングモックテスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(searchHtml).toContain("転生令嬢の異世界冒険譚");
        expect(rankingHtml).toContain("ランキング1位作品：最強の剣士");
        expect(searchNovelHtml).toContain("転生令嬢の異世界冒険譚");
        expect(rankingNovelHtml).toContain("ランキング1位作品：最強の剣士");
        expect(customNovelHtml).toContain("あいうえおの冒険");
      });
    });

    it("createDefaultMockHttpClient が小説家になろう作品トップ・複数ページ目次・各話エピソードにマッチすること (Issue #239)", async () => {
      let novelPage1Html = "";
      let novelPage2Html = "";
      let episodeHtml = "";
      const TestConsumer: React.FC = () => {
        const services = useServices();
        React.useEffect(() => {
          if (services.isReady) {
            services.httpClient
              .getHtml({
                url: "https://ncode.syosetu.com/n9669bk/",
              })
              .then((res) => {
                novelPage1Html = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://ncode.syosetu.com/n9669bk/?p=2",
              })
              .then((res) => {
                novelPage2Html = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://ncode.syosetu.com/n9669bk/1/",
              })
              .then((res) => {
                episodeHtml = res.html;
              });
          }
        }, [services]);
        return <div>なろうモックテスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(novelPage1Html).toContain("無職転生 - 異世界行ったら本気だす");
        expect(novelPage1Html).toContain("第1章 幼年期");
        expect(novelPage2Html).toContain("第3話 家庭教師");
        expect(episodeHtml).toContain("p-novel__text");
      });
    });

    it("createDefaultMockHttpClient が小説家になろうAPI検索URLおよびランキングURLにマッチすること (Issue #240)", async () => {
      let searchJson = "";
      let rankingJson = "";
      let rankingNovelIndexHtml = "";

      const TestConsumer: React.FC = () => {
        const services = useServices();
        React.useEffect(() => {
          if (services.isReady) {
            services.httpClient
              .getHtml({
                url: "https://api.syosetu.com/novelapi/api/?out=json&lim=20&word=%E7%95%B0%E4%B8%96%E7%95%8C",
              })
              .then((res) => {
                searchJson = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://api.syosetu.com/novelapi/api/?out=json&lim=20&order=weeklypoint",
              })
              .then((res) => {
                rankingJson = res.html;
              });
            services.httpClient
              .getHtml({
                url: "https://ncode.syosetu.com/n1001aa/",
              })
              .then((res) => {
                rankingNovelIndexHtml = res.html;
              });
          }
        }, [services]);
        return <div>なろうAPIモックテスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(searchJson).toContain("無職転生 - 異世界行ったら本気だす -");
        expect(rankingJson).toContain("デイリー1位作品");
        expect(rankingNovelIndexHtml).toContain("デイリー1位作品");
        expect(rankingNovelIndexHtml).toContain("ランキング作家A");
      });
    });

    it("createDefaultMockHttpClient がなろうランキングURLで type=re または type=t が付与されていてもランキング結果を返すこと (Issue #265)", async () => {
      window.history.pushState({}, "", "/ranking");
      let rankingLongJson = "";
      let rankingShortJson = "";
      let rankingDailyShortJson = "";

      const TestConsumer: React.FC = () => {
        const services = useServices();
        React.useEffect(() => {
          if (services.isReady) {
            // ランキング: 長編・連載（type=re）
            services.httpClient
              .getHtml({
                url: "https://api.syosetu.com/novelapi/api/?out=json&lim=20&order=weeklypoint&type=re",
              })
              .then((res) => {
                rankingLongJson = res.html;
              });
            // ランキング画面上での短編（type=t）
            services.httpClient
              .getHtml({
                url: "https://api.syosetu.com/novelapi/api/?out=json&lim=20&order=weeklypoint&type=t",
              })
              .then((res) => {
                rankingShortJson = res.html;
              });
            // ランキング専用 order（dailypoint）での短編（type=t）
            window.history.pushState({}, "", "/");
            services.httpClient
              .getHtml({
                url: "https://api.syosetu.com/novelapi/api/?out=json&lim=20&order=dailypoint&type=t",
              })
              .then((res) => {
                rankingDailyShortJson = res.html;
              });
          }
        }, [services]);
        return <div>なろう作品種別モックテスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(rankingLongJson).toContain("デイリー1位作品");
        expect(rankingShortJson).toContain("デイリー1位作品");
        expect(rankingDailyShortJson).toContain("デイリー1位作品");
      });
    });

    it("createDefaultMockHttpClient がなろうで type=t かつ word なしの検索 URL に対して検索用フィクスチャを返すこと (R2-10)", async () => {
      window.history.pushState({}, "", "/");
      let searchShortNoWordJson = "";
      let searchShortWithWordJson = "";

      const TestConsumer: React.FC = () => {
        const services = useServices();
        React.useEffect(() => {
          if (services.isReady) {
            // 検索: 短編（type=t かつ word なし・既定の並び順・単一ジャンル）
            services.httpClient
              .getHtml({
                url: "https://api.syosetu.com/novelapi/api/?out=json&lim=20&order=weeklypoint&type=t&genre=201",
              })
              .then((res) => {
                searchShortNoWordJson = res.html;
              });
            // 検索: 短編（type=t かつ word 指定）
            services.httpClient
              .getHtml({
                url: "https://api.syosetu.com/novelapi/api/?out=json&lim=20&word=%E7%9F%AD%E7%B7%A8&type=t",
              })
              .then((res) => {
                searchShortWithWordJson = res.html;
              });
          }
        }, [services]);
        return <div>なろう短編検索モックテスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(searchShortNoWordJson).toContain(
          "無職転生 - 異世界行ったら本気だす -",
        );
        expect(searchShortWithWordJson).toContain(
          "無職転生 - 異世界行ったら本気だす -",
        );
      });
    });

    it("カスタム databaseAdapter および 各 Repository が渡された場合にそのまま利用されること", async () => {
      const customDb = {
        execute: vi.fn(),
        query: vi.fn().mockResolvedValue([]),
        runTransaction: vi.fn((cb) => cb()),
        close: vi.fn(),
      } as unknown as import("../storage/adapter/types").DatabaseAdapter;
      const customNovelRepo = {
        listNovels: vi.fn().mockResolvedValue([]),
      } as unknown as import("../storage/types").NovelRepository;
      const customChapterRepo = {
        getChapter: vi.fn().mockResolvedValue(null),
      } as unknown as import("../storage/types").ChapterRepository;
      const customSettingsRepo = {
        getReaderSettings: vi.fn().mockResolvedValue({}),
      } as unknown as import("../storage/types").SettingsRepository;
      const customAppSettingsRepo = {
        getSetting: vi.fn().mockResolvedValue(null),
        setSetting: vi.fn().mockResolvedValue(undefined),
      } as unknown as import("../storage/types").AppSettingsRepository;

      render(
        <ServiceProvider
          services={{
            databaseAdapter: customDb,
            novelRepository: customNovelRepo,
            chapterRepository: customChapterRepo,
            settingsRepository: customSettingsRepo,
            appSettingsRepository: customAppSettingsRepo,
          }}
        >
          <div>カスタムサービス注入</div>
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText("カスタムサービス注入")).toBeInTheDocument();
      });
    });

    it("fallback なしで初期化中の場合は未完了時の children がレンダリングされ、完了後に ready: true となること", async () => {
      const TestConsumer: React.FC = () => {
        const services = useServices();
        return (
          <div data-testid="status">
            {services.isReady ? "初期化完了" : "初期化中"}
          </div>
        );
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      // 初回レンダリング時は初期化中
      expect(screen.getByTestId("status")).toHaveTextContent("初期化中");

      // 非同期初期化完了後に ready: true となること
      await waitFor(() => {
        expect(screen.getByTestId("status")).toHaveTextContent("初期化完了");
      });
    });

    it("初期化処理で例外が発生した場合に error がセットされ関数型 fallback が呼び出されること", async () => {
      const failingServices = {
        get databaseAdapter(): DatabaseAdapter {
          throw new Error("DB接続取得エラー");
        },
      };

      let capturedError: Error | null = null;
      render(
        <ServiceProvider
          services={failingServices}
          fallback={(err) => {
            capturedError = err;
            return <div data-testid="error-fallback">{err?.message}</div>;
          }}
        >
          <div>子コンテンツ</div>
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("error-fallback")).toBeInTheDocument();
      });
      expect((capturedError as Error | null)?.message).toBe("DB接続取得エラー");
    });

    it("初期化処理で非Error例外がスローされた場合もErrorインスタンスとして正規化されること", async () => {
      const failingServices = {
        get databaseAdapter(): DatabaseAdapter {
          throw "非Error文字列例外";
        },
      };

      let capturedError: Error | null = null;
      render(
        <ServiceProvider
          services={failingServices}
          fallback={(err) => {
            capturedError = err;
            return <div data-testid="error-fallback-str">{err?.message}</div>;
          }}
        >
          <div>子コンテンツ</div>
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("error-fallback-str")).toBeInTheDocument();
      });
      expect((capturedError as Error | null)?.message).toBe(
        "非Error文字列例外",
      );
    });

    it("fallback が ReactNode の場合に初期化中またはエラー時に表示されること", async () => {
      render(
        <ServiceProvider
          fallback={<div data-testid="static-fallback">読み込み中...</div>}
        >
          <div>子コンテンツ</div>
        </ServiceProvider>,
      );

      // 初期状態
      expect(screen.getByTestId("static-fallback")).toBeInTheDocument();

      // 初期化完了後は子コンテンツが表示される
      await waitFor(() => {
        expect(screen.getByText("子コンテンツ")).toBeInTheDocument();
      });
    });

    it("storage が利用できない環境（null）での getStoredDatabaseBinary と persistDatabaseBinary の安全なフォールバック", () => {
      expect(getStoredDatabaseBinary(null)).toBeUndefined();
      expect(() =>
        persistDatabaseBinary(new Uint8Array([1, 2, 3]), null),
      ).not.toThrow();
    });

    it("createDefaultNativeSqliteAdapter がネイティブ接続を作成しスキーマ初期化を実行すること", async () => {
      const mockConn = {
        open: vi.fn().mockResolvedValue(undefined),
        execute: vi.fn().mockResolvedValue({ changes: {} }),
        run: vi.fn().mockResolvedValue({ changes: {} }),
        query: vi.fn().mockResolvedValue({ values: [] }),
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as SQLiteDBConnection;
      const createConnectionSpy = vi
        .spyOn(SQLiteConnection.prototype, "createConnection")
        .mockResolvedValue(mockConn);

      const adapter = await createDefaultNativeSqliteAdapter();
      expect(createConnectionSpy).toHaveBeenCalledWith(
        "yommy_poc.db",
        false,
        "no-encryption",
        1,
        false,
      );
      expect(mockConn.open).toHaveBeenCalled();
      expect(mockConn.execute).toHaveBeenCalled();
      expect(adapter).toBeDefined();

      createConnectionSpy.mockRestore();
    });

    it("Capacitor.isNativePlatform が true の場合にネイティブサービスが初期化されること", async () => {
      const isNativeSpy = vi
        .spyOn(Capacitor, "isNativePlatform")
        .mockReturnValue(true);

      const mockConn = {
        open: vi.fn().mockResolvedValue(undefined),
        execute: vi.fn().mockResolvedValue({ changes: {} }),
        run: vi.fn().mockResolvedValue({ changes: {} }),
        query: vi.fn().mockResolvedValue({ values: [] }),
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as SQLiteDBConnection;
      const createConnectionSpy = vi
        .spyOn(SQLiteConnection.prototype, "createConnection")
        .mockResolvedValue(mockConn);

      let serviceValue: ServiceContextValue | null = null;
      const TestConsumer: React.FC = () => {
        const services = useServices();
        serviceValue = services;
        return <div>ネイティブ実行テスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      try {
        await waitFor(() => {
          expect((serviceValue as ServiceContextValue | null)?.isReady).toBe(
            true,
          );
        });
        expect(
          (serviceValue as ServiceContextValue | null)?.httpClient,
        ).toBeDefined();
        expect(
          (serviceValue as ServiceContextValue | null)?.databaseAdapter,
        ).toBeDefined();
        expect(
          (serviceValue as ServiceContextValue | null)?.appBridge,
        ).toBeInstanceOf(CapacitorAppBridge);
        expect(
          (serviceValue as ServiceContextValue | null)?.cloudSyncBridge,
        ).toBeInstanceOf(CapacitorCloudSyncBridge);
        expect(
          (serviceValue as ServiceContextValue | null)?.volumeKeyBridge,
        ).toBeInstanceOf(CapacitorVolumeKeyBridge);
        expect(
          (serviceValue as ServiceContextValue | null)?.webViewDomBridge,
        ).toBeInstanceOf(CapacitorWebViewDomBridge);
      } finally {
        createConnectionSpy.mockRestore();
        isNativeSpy.mockRestore();
      }
    });

    it("Web 環境（isNativePlatform === false）でデフォルトの MockAppBridge が初期化されること (AC-AB-01)", async () => {
      let serviceValue: ServiceContextValue | null = null;
      const TestConsumer: React.FC = () => {
        serviceValue = useServices();
        return <div>Web 実行テスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect((serviceValue as ServiceContextValue | null)?.isReady).toBe(
          true,
        );
      });
      expect(
        (serviceValue as ServiceContextValue | null)?.appBridge,
      ).toBeInstanceOf(MockAppBridge);
    });

    it("外部からカスタム appBridge が提供された場合に優先して注入されること", async () => {
      const customAppBridge = new MockAppBridge();
      let serviceValue: ServiceContextValue | null = null;
      const TestConsumer: React.FC = () => {
        serviceValue = useServices();
        return <div>DI 注入テスト</div>;
      };

      render(
        <ServiceProvider services={{ appBridge: customAppBridge }}>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect((serviceValue as ServiceContextValue | null)?.isReady).toBe(
          true,
        );
      });
      expect((serviceValue as ServiceContextValue | null)?.appBridge).toBe(
        customAppBridge,
      );
    });

    it("Web 環境（isNativePlatform === false）でデフォルトの MockVolumeKeyBridge が初期化されること", async () => {
      let serviceValue: ServiceContextValue | null = null;
      const TestConsumer: React.FC = () => {
        serviceValue = useServices();
        return <div>Web 実行テスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect((serviceValue as ServiceContextValue | null)?.isReady).toBe(
          true,
        );
      });
      expect(
        (serviceValue as ServiceContextValue | null)?.volumeKeyBridge,
      ).toBeInstanceOf(MockVolumeKeyBridge);
    });

    it("外部からカスタム volumeKeyBridge が提供された場合に優先して注入されること", async () => {
      const customVolumeKeyBridge = new MockVolumeKeyBridge();
      let serviceValue: ServiceContextValue | null = null;
      const TestConsumer: React.FC = () => {
        serviceValue = useServices();
        return <div>DI 注入テスト</div>;
      };

      render(
        <ServiceProvider services={{ volumeKeyBridge: customVolumeKeyBridge }}>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect((serviceValue as ServiceContextValue | null)?.isReady).toBe(
          true,
        );
      });
      expect(
        (serviceValue as ServiceContextValue | null)?.volumeKeyBridge,
      ).toBe(customVolumeKeyBridge);
    });

    it("Web 環境（isNativePlatform === false）でデフォルトの MockWebViewDomBridge が初期化されること (AC-WV-03)", async () => {
      let serviceValue: ServiceContextValue | null = null;
      const TestConsumer: React.FC = () => {
        serviceValue = useServices();
        return <div>Web 実行テスト</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect((serviceValue as ServiceContextValue | null)?.isReady).toBe(
          true,
        );
      });
      expect(
        (serviceValue as ServiceContextValue | null)?.webViewDomBridge,
      ).toBeInstanceOf(MockWebViewDomBridge);
    });

    it("外部からカスタム webViewDomBridge が提供された場合に優先して注入されること", async () => {
      const customWebViewDomBridge = new MockWebViewDomBridge();
      let serviceValue: ServiceContextValue | null = null;
      const TestConsumer: React.FC = () => {
        serviceValue = useServices();
        return <div>DI 注入テスト</div>;
      };

      render(
        <ServiceProvider
          services={{ webViewDomBridge: customWebViewDomBridge }}
        >
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect((serviceValue as ServiceContextValue | null)?.isReady).toBe(
          true,
        );
      });
      expect(
        (serviceValue as ServiceContextValue | null)?.webViewDomBridge,
      ).toBe(customWebViewDomBridge);
    });

    it("初期化完了時に結合テスト用に window.__yommyServices が公開されること", async () => {
      render(
        <ServiceProvider>
          <div>サービス公開テスト</div>
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(window.__yommyServices?.isReady).toBe(true);
      });
      expect(window.__yommyServices?.httpClient).toBeDefined();
      expect(window.__yommyServices?.parserRegistry).toBeDefined();
      expect(window.__yommyServices?.novelRepository).toBeDefined();
      expect(window.__yommyServices?.chapterRepository).toBeDefined();
      expect(window.__yommyServices?.settingsRepository).toBeDefined();
      expect(window.__yommyServices?.appSettingsRepository).toBeDefined();
    });

    it("デフォルトで SqlAppSettingsRepository が初期化され設定値の保存・取得ができること", async () => {
      let settingValue: string | null = null;
      const TestConsumer: React.FC = () => {
        const services = useServices();
        return (
          <button
            onClick={async () => {
              await services.appSettingsRepository.setSetting(
                "bookshelf_sort_order",
                "title",
              );
              settingValue = await services.appSettingsRepository.getSetting(
                "bookshelf_sort_order",
              );
            }}
          >
            設定更新
          </button>
        );
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText("設定更新")).toBeInTheDocument();
      });

      screen.getByText("設定更新").click();

      await waitFor(() => {
        expect(settingValue).toBe("title");
      });
    });

    it("デフォルトで MockCloudSyncBridge および SyncEngine が初期化されること", async () => {
      let syncBridgeInstance: unknown = null;
      let syncEngineInstance: unknown = null;

      const TestConsumer: React.FC = () => {
        const services = useServices();
        syncBridgeInstance = services.cloudSyncBridge;
        syncEngineInstance = services.syncEngine;
        return <div data-testid="consumer-ready">OK</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("consumer-ready")).toBeInTheDocument();
      });

      expect(syncBridgeInstance).toBeInstanceOf(MockCloudSyncBridge);
      expect(syncEngineInstance).toBeDefined();
    });

    it("カスタムの cloudSyncBridge が services プロパティから正しく注入されること", async () => {
      const customBridge = new MockCloudSyncBridge({
        defaultEmail: "custom-sync@example.com",
      });
      let syncBridgeInstance: unknown = null;

      const TestConsumer: React.FC = () => {
        const services = useServices();
        syncBridgeInstance = services.cloudSyncBridge;
        return <div data-testid="consumer-ready">OK</div>;
      };

      render(
        <ServiceProvider services={{ cloudSyncBridge: customBridge }}>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("consumer-ready")).toBeInTheDocument();
      });

      expect(syncBridgeInstance).toBe(customBridge);
      const auth = await (syncBridgeInstance as MockCloudSyncBridge).signIn();
      expect(auth).toEqual({
        status: "connected",
        email: "custom-sync@example.com",
      });
    });

    it("localStorage の既存 DB バイナリから復元時にもスキーママイグレーションが実行されること (R1-33)", async () => {
      // 1. v0.3 相当の DB（deleted_novels テーブルが存在せず、reader_settings に paging_mode がない状態）を作成
      const SQL = await initSqlJs();
      const legacyDb = new SQL.Database();
      legacyDb.exec(DDL_STATEMENTS);
      legacyDb.exec("DROP TABLE deleted_novels;");
      legacyDb.exec(`
        CREATE TABLE reader_settings_temp AS SELECT id, writing_mode, theme, font_family, font_size_px, line_height, page_margin_px, enable_tap_paging, enable_volume_key_paging, updated_at FROM reader_settings;
        DROP TABLE reader_settings;
        CREATE TABLE reader_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          writing_mode TEXT NOT NULL DEFAULT 'vertical-rl',
          theme TEXT NOT NULL DEFAULT 'light',
          font_family TEXT NOT NULL DEFAULT 'biz-ud-mincho',
          font_size_px INTEGER NOT NULL DEFAULT 18,
          line_height REAL NOT NULL DEFAULT 1.8,
          page_margin_px INTEGER NOT NULL DEFAULT 20,
          enable_tap_paging INTEGER NOT NULL DEFAULT 1,
          enable_volume_key_paging INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        INSERT INTO reader_settings SELECT * FROM reader_settings_temp;
        DROP TABLE reader_settings_temp;
      `);
      const legacyBinary = legacyDb.export();
      legacyDb.close();

      // localStorage に保存
      persistDatabaseBinary(legacyBinary);

      let serviceValue: ServiceContextValue | null = null;
      const TestConsumer: React.FC = () => {
        serviceValue = useServices();
        return <div data-testid="legacy-restored">OK</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        if (serviceValue && (serviceValue as ServiceContextValue).error) {
          throw (serviceValue as ServiceContextValue).error;
        }
        expect(serviceValue?.isReady).toBe(true);
      });

      const db = serviceValue!.databaseAdapter;

      // reader_settings に paging_mode カラムが追加されていること
      const tableInfo = await db.query<{ name: string }>(
        "PRAGMA table_info(reader_settings);",
      );
      const columnNames = tableInfo.map((col) => col.name);
      expect(columnNames).toContain("paging_mode");

      // deleted_novels テーブルが作成されていること
      const deletedNovels = await db.query("SELECT * FROM deleted_novels;");
      expect(deletedNovels).toEqual([]);
    });
  });

  describe("QueueRepository DI 統合 (Issue #268, #293)", () => {
    it("デフォルト初期化時に queueRepository が Context から提供され SqlQueueRepository であること", async () => {
      let queueRepoInstance: QueueRepository | undefined;

      const TestConsumer: React.FC = () => {
        const services = useServices();
        queueRepoInstance = services.queueRepository;
        return <div data-testid="queue-consumer-ready">OK</div>;
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("queue-consumer-ready")).toBeInTheDocument();
      });

      expect(queueRepoInstance).toBeDefined();
      expect(queueRepoInstance).toBeInstanceOf(SqlQueueRepository);
    });

    it("カスタム queueRepository を services 経由で注入できること", async () => {
      const mockQueueRepo: QueueRepository = {
        enqueueChapters: vi.fn(),
        listByNovelId: vi.fn().mockResolvedValue([]),
        updateStatus: vi.fn(),
        resetInterruptedToPending: vi.fn(),
        deleteByNovelAndChapters: vi.fn(),
        clearNovelQueue: vi.fn(),
        clearAllQueue: vi.fn(),
      };

      let queueRepoInstance: QueueRepository | undefined;

      const TestConsumer: React.FC = () => {
        const services = useServices();
        queueRepoInstance = services.queueRepository;
        return <div data-testid="custom-queue-ready">OK</div>;
      };

      render(
        <ServiceProvider services={{ queueRepository: mockQueueRepo }}>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("custom-queue-ready")).toBeInTheDocument();
      });

      expect(queueRepoInstance).toBe(mockQueueRepo);
    });
  });

  describe("非ネイティブデフォルトインスタンスの参照安定性 (R1-24)", () => {
    it("isReady が false から true へ遷移しても非ネイティブのデフォルトサービス参照が維持されること", async () => {
      const snapshots: ServiceContextValue[] = [];

      const TestConsumer: React.FC = () => {
        const services = useServices();
        snapshots.push(services);
        return (
          <div data-testid="ref-stability-status">
            {services.isReady ? "ready" : "pending"}
          </div>
        );
      };

      render(
        <ServiceProvider>
          <TestConsumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("ref-stability-status")).toHaveTextContent(
          "ready",
        );
      });

      const initial = snapshots.find((s) => !s.isReady);
      const ready = snapshots.find((s) => s.isReady);
      expect(initial).toBeDefined();
      expect(ready).toBeDefined();

      expect(ready!.httpClient).toBe(initial!.httpClient);
      expect(ready!.parserRegistry).toBe(initial!.parserRegistry);
      expect(ready!.appBridge).toBe(initial!.appBridge);
      expect(ready!.cloudSyncBridge).toBe(initial!.cloudSyncBridge);
      expect(ready!.volumeKeyBridge).toBe(initial!.volumeKeyBridge);
      expect(ready!.webViewDomBridge).toBe(initial!.webViewDomBridge);
    });

    it("初期化エラー時の errorContext でも非ネイティブのデフォルトサービス参照が維持されること", async () => {
      const createDbSpy = vi
        .spyOn(inMemoryDbModule, "createInMemoryDb")
        .mockRejectedValueOnce(new Error("DB初期化失敗"));

      const snapshots: ServiceContextValue[] = [];
      const TestConsumer: React.FC = () => {
        const services = useServices();
        snapshots.push(services);
        return (
          <div data-testid="ref-error-status">
            {services.error ? "error" : "pending"}
          </div>
        );
      };

      try {
        render(
          <ServiceProvider>
            <TestConsumer />
          </ServiceProvider>,
        );

        await waitFor(() => {
          expect(screen.getByTestId("ref-error-status")).toHaveTextContent(
            "error",
          );
        });

        const initial = snapshots.find((s) => !s.error);
        const errored = snapshots.find((s) => s.error !== null);
        expect(initial).toBeDefined();
        expect(errored).toBeDefined();

        expect(errored!.httpClient).toBe(initial!.httpClient);
        expect(errored!.parserRegistry).toBe(initial!.parserRegistry);
        expect(errored!.appBridge).toBe(initial!.appBridge);
        expect(errored!.cloudSyncBridge).toBe(initial!.cloudSyncBridge);
        expect(errored!.volumeKeyBridge).toBe(initial!.volumeKeyBridge);
        expect(errored!.webViewDomBridge).toBe(initial!.webViewDomBridge);
      } finally {
        createDbSpy.mockRestore();
      }
    });
  });

  describe("CacheScheduler 統合・安定参照・アンマウント破棄", () => {
    it("デフォルトの cacheScheduler が生成・提供され、同一 services 参照での再レンダリングでは再生成・dispose されず、アンマウント時のみ dispose されること", async () => {
      const disposeSpy = vi.fn();
      const fakeScheduler: CacheScheduler = {
        enqueuePrefetch: vi.fn(),
        enqueueBatchCache: vi.fn(),
        enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
        refreshNovelIndex: vi.fn().mockResolvedValue(null),
        getUpdateCheckProgress: vi.fn(() => ({
          isCheckingUpdates: false,
          status: "idle" as const,
          current: 0,
          total: 0,
          pausedReason: "none" as const,
        })),
        subscribeUpdateCheckProgress: vi.fn(() => () => {}),
        subscribeNovelUpdated: vi.fn(() => () => {}),
        pauseNovelTasks: vi.fn(),
        cancelNovelTasks: vi.fn(),
        cancelAllTasks: vi.fn(),
        isNovelBatchCaching: vi.fn(() => false),
        getNovelProgress: vi.fn(() => null),
        subscribeProgress: vi.fn(() => () => {}),
        syncNovelProgress: vi.fn(),
        runRateLimitedTask: vi.fn().mockResolvedValue(null),
        dispose: disposeSpy,
      };
      const createSpy = vi
        .spyOn(cacheSchedulerModule, "createCacheScheduler")
        .mockReturnValue(fakeScheduler);

      let latestContext: ServiceContextValue | null = null;
      const Consumer: React.FC = () => {
        const services = useServices();
        latestContext = services;
        return (
          <div data-testid="scheduler-status">
            {services.isReady ? "ready" : "pending"}
          </div>
        );
      };

      const stableServices = {};
      const { rerender, unmount } = render(
        <ServiceProvider services={stableServices}>
          <Consumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("scheduler-status")).toHaveTextContent(
          "ready",
        );
      });

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          fetchFullNovelIndex,
        }),
      );
      expect(
        (latestContext as ServiceContextValue | null)?.cacheScheduler,
      ).toBe(fakeScheduler);
      expect(disposeSpy).not.toHaveBeenCalled();

      // 同一 services 参照での再レンダリングでは再生成・dispose されないこと
      rerender(
        <ServiceProvider services={stableServices}>
          <Consumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(
          (latestContext as ServiceContextValue | null)?.cacheScheduler,
        ).toBe(fakeScheduler);
      });
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(disposeSpy).not.toHaveBeenCalled();

      // アンマウント時のみ dispose() が呼ばれること
      unmount();
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    });

    it("services 参照更新による再初期化時は旧 cacheScheduler を dispose し、新 Repository 群（同一 DB）に結合した新 cacheScheduler を生成すること (R1-28)", async () => {
      const disposeSpies = [vi.fn(), vi.fn()];
      const makeScheduler = (
        dispose: ReturnType<typeof vi.fn>,
      ): CacheScheduler => ({
        enqueuePrefetch: vi.fn(),
        enqueueBatchCache: vi.fn(),
        enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
        refreshNovelIndex: vi.fn().mockResolvedValue(null),
        getUpdateCheckProgress: vi.fn(() => ({
          isCheckingUpdates: false,
          status: "idle" as const,
          current: 0,
          total: 0,
          pausedReason: "none" as const,
        })),
        subscribeUpdateCheckProgress: vi.fn(() => () => {}),
        subscribeNovelUpdated: vi.fn(() => () => {}),
        pauseNovelTasks: vi.fn(),
        cancelNovelTasks: vi.fn(),
        cancelAllTasks: vi.fn(),
        isNovelBatchCaching: vi.fn(() => false),
        getNovelProgress: vi.fn(() => null),
        subscribeProgress: vi.fn(() => () => {}),
        syncNovelProgress: vi.fn(),
        runRateLimitedTask: vi.fn().mockResolvedValue(null),
        dispose,
      });
      const schedulers = [
        makeScheduler(disposeSpies[0]),
        makeScheduler(disposeSpies[1]),
      ];
      let callCount = 0;
      const createSpy = vi
        .spyOn(cacheSchedulerModule, "createCacheScheduler")
        .mockImplementation(() => schedulers[callCount++]);

      let latestContext: ServiceContextValue | null = null;
      const Consumer: React.FC = () => {
        const services = useServices();
        latestContext = services;
        return (
          <div data-testid="reinit-scheduler-status">
            {services.isReady ? "ready" : "pending"}
          </div>
        );
      };

      const { rerender, unmount } = render(
        <ServiceProvider services={{}}>
          <Consumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("reinit-scheduler-status")).toHaveTextContent(
          "ready",
        );
      });

      const firstContext = latestContext!;
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0]?.[0].novelRepository).toBe(
        firstContext.novelRepository,
      );
      expect(firstContext.cacheScheduler).toBe(schedulers[0]);

      // services の参照が変更された場合、旧 CacheScheduler を dispose し新 DB の Repository に結合した新インスタンスを生成する
      rerender(
        <ServiceProvider services={{}}>
          <Consumer />
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(2);
        expect(latestContext?.cacheScheduler).toBe(schedulers[1]);
      });

      expect(disposeSpies[0]).toHaveBeenCalledTimes(1);
      expect(disposeSpies[1]).not.toHaveBeenCalled();
      expect(latestContext!.novelRepository).not.toBe(
        firstContext.novelRepository,
      );
      expect(createSpy.mock.calls[1]?.[0].novelRepository).toBe(
        latestContext!.novelRepository,
      );
      expect(createSpy.mock.calls[1]?.[0].chapterRepository).toBe(
        latestContext!.chapterRepository,
      );
      expect(createSpy.mock.calls[1]?.[0].queueRepository).toBe(
        latestContext!.queueRepository,
      );

      unmount();
      expect(disposeSpies[0]).toHaveBeenCalledTimes(1);
      expect(disposeSpies[1]).toHaveBeenCalledTimes(1);
    });

    it("React.StrictMode 二重マウントで 1 回目 createInMemoryDb が 2 回目完了後に遅延解決しても、破棄側 DB が close され window.__yommyServices と CacheScheduler が現役 DB に一致すること (R1-28)", async () => {
      const origCreateInMemoryDb = inMemoryDbModule.createInMemoryDb;
      const realDb1 = await origCreateInMemoryDb();
      const realDb2 = await origCreateInMemoryDb();
      const closeSpy1 = vi.spyOn(realDb1, "close");
      const closeSpy2 = vi.spyOn(realDb2, "close");

      let releaseDb1!: () => void;
      const db1Gate = new Promise<void>((resolve) => {
        releaseDb1 = resolve;
      });
      let createCalls = 0;
      vi.spyOn(inMemoryDbModule, "createInMemoryDb").mockImplementation(
        async () => {
          createCalls += 1;
          if (createCalls === 1) {
            await db1Gate;
            return realDb1;
          }
          return realDb2;
        },
      );
      const createSchedulerSpy = vi.spyOn(
        cacheSchedulerModule,
        "createCacheScheduler",
      );

      let latestContext: ServiceContextValue | null = null;
      const Consumer: React.FC = () => {
        const services = useServices();
        latestContext = services;
        return (
          <div data-testid="strictmode-ready">
            {services.isReady ? "ready" : "pending"}
          </div>
        );
      };

      const { unmount } = render(
        <React.StrictMode>
          <ServiceProvider>
            <Consumer />
          </ServiceProvider>
        </React.StrictMode>,
      );

      // 2 回目（現役マウント）の初期化が先に完了する
      await waitFor(() => {
        expect(screen.getByTestId("strictmode-ready")).toHaveTextContent(
          "ready",
        );
      });

      const activeContext = latestContext!;
      expect(activeContext.databaseAdapter).toBe(realDb2);
      expect(window.__yommyServices).toBe(activeContext);
      expect(createSchedulerSpy).toHaveBeenCalledTimes(1);
      expect(createSchedulerSpy.mock.calls[0]?.[0].novelRepository).toBe(
        activeContext.novelRepository,
      );

      // アンマウント済みの 1 回目 createInMemoryDb を遅延解決させる
      releaseDb1();

      await waitFor(() => {
        expect(closeSpy1).toHaveBeenCalledTimes(1);
      });

      // 破棄側 init が ownedCacheSchedulerRef や window.__yommyServices を汚染しないこと
      expect(closeSpy2).not.toHaveBeenCalled();
      expect(createSchedulerSpy).toHaveBeenCalledTimes(1);
      expect(window.__yommyServices).toBe(activeContext);
      expect(window.__yommyServices?.databaseAdapter).toBe(realDb2);

      unmount();
    });

    it("initializeDatabaseSchema 実行中またはネイティブ SQLite 初期化中にアンマウントされた場合、自己生成 DB を安全 close し onUpdate・window.__yommyServices を更新しないこと (R1-28)", async () => {
      delete window.__yommyServices;
      const origCreateInMemoryDb = inMemoryDbModule.createInMemoryDb;
      let capturedOnUpdate: (() => void) | undefined;
      let createdAdapter: inMemoryDbModule.InMemoryDatabaseAdapter | null =
        null;
      let closeSpy: ReturnType<typeof vi.spyOn> | null = null;
      vi.spyOn(inMemoryDbModule, "createInMemoryDb").mockImplementationOnce(
        async (initialData, onUpdate) => {
          capturedOnUpdate = onUpdate;
          createdAdapter = await origCreateInMemoryDb(initialData, onUpdate);
          // close() 失敗時も安全に握りつぶされることを併せて検証
          closeSpy = vi
            .spyOn(createdAdapter, "close")
            .mockRejectedValueOnce(new Error("close failed"));
          return createdAdapter;
        },
      );

      let notifySchemaStarted!: () => void;
      const schemaStarted = new Promise<void>((resolve) => {
        notifySchemaStarted = resolve;
      });
      let releaseSchema!: () => void;
      const schemaGate = new Promise<void>((resolve) => {
        releaseSchema = resolve;
      });
      const origInitSchema = schemaModule.initializeDatabaseSchema;
      vi.spyOn(schemaModule, "initializeDatabaseSchema").mockImplementationOnce(
        async (adapter) => {
          notifySchemaStarted();
          await schemaGate;
          return origInitSchema(adapter);
        },
      );

      const { unmount } = render(
        <ServiceProvider>
          <div>スキーマ初期化中アンマウント</div>
        </ServiceProvider>,
      );

      await schemaStarted;
      unmount();
      // アンマウント後に onUpdate が発火しても localStorage へ書き込まれないこと
      capturedOnUpdate?.();
      expect(localStorage.getItem("yommy_sqlite_db_backup")).toBeNull();

      releaseSchema();
      await waitFor(() => {
        expect(closeSpy).toHaveBeenCalledTimes(1);
      });
      expect(window.__yommyServices).toBeUndefined();

      // ネイティブ SQLite 初期化中にアンマウントされた場合も close され window.__yommyServices を更新しないこと
      const isNativeSpy = vi
        .spyOn(Capacitor, "isNativePlatform")
        .mockReturnValue(true);
      let notifyNativeStarted!: () => void;
      const nativeStarted = new Promise<void>((resolve) => {
        notifyNativeStarted = resolve;
      });
      let releaseNative!: () => void;
      const nativeGate = new Promise<void>((resolve) => {
        releaseNative = resolve;
      });
      const mockConn = {
        open: vi.fn().mockResolvedValue(undefined),
        execute: vi.fn().mockResolvedValue({ changes: {} }),
        run: vi.fn().mockResolvedValue({ changes: {} }),
        query: vi.fn().mockResolvedValue({ values: [] }),
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as SQLiteDBConnection;
      vi.spyOn(
        SQLiteConnection.prototype,
        "createConnection",
      ).mockImplementationOnce(async () => {
        notifyNativeStarted();
        await nativeGate;
        return mockConn;
      });

      const nativeRender = render(
        <ServiceProvider>
          <div>ネイティブ初期化中アンマウント</div>
        </ServiceProvider>,
      );
      await nativeStarted;
      nativeRender.unmount();
      releaseNative();

      await waitFor(() => {
        expect(mockConn.close).toHaveBeenCalledTimes(1);
      });
      expect(window.__yommyServices).toBeUndefined();
      isNativeSpy.mockRestore();
    });

    it("services.cacheScheduler を外部注入した場合はそのインスタンスがそのまま提供され、デフォルト生成やアンマウント時 dispose は行われないこと", async () => {
      const createSpy = vi.spyOn(cacheSchedulerModule, "createCacheScheduler");
      const externalDispose = vi.fn();
      const externalScheduler: CacheScheduler = {
        enqueuePrefetch: vi.fn(),
        enqueueBatchCache: vi.fn(),
        enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
        refreshNovelIndex: vi.fn().mockResolvedValue(null),
        getUpdateCheckProgress: vi.fn(() => ({
          isCheckingUpdates: false,
          status: "idle" as const,
          current: 0,
          total: 0,
          pausedReason: "none" as const,
        })),
        subscribeUpdateCheckProgress: vi.fn(() => () => {}),
        subscribeNovelUpdated: vi.fn(() => () => {}),
        pauseNovelTasks: vi.fn(),
        cancelNovelTasks: vi.fn(),
        cancelAllTasks: vi.fn(),
        isNovelBatchCaching: vi.fn(() => false),
        getNovelProgress: vi.fn(() => null),
        subscribeProgress: vi.fn(() => () => {}),
        syncNovelProgress: vi.fn(),
        runRateLimitedTask: vi.fn().mockResolvedValue(null),
        dispose: externalDispose,
      };

      let capturedScheduler: CacheScheduler | undefined;
      const Consumer: React.FC = () => {
        const services = useServices();
        capturedScheduler = services.cacheScheduler;
        return (
          <div data-testid="custom-scheduler-status">
            {services.isReady ? "ready" : "pending"}
          </div>
        );
      };

      const { unmount } = render(
        <ServiceProvider services={{ cacheScheduler: externalScheduler }}>
          <Consumer />
        </ServiceProvider>,
      );

      expect(capturedScheduler).toBe(externalScheduler);

      await waitFor(() => {
        expect(screen.getByTestId("custom-scheduler-status")).toHaveTextContent(
          "ready",
        );
      });

      expect(capturedScheduler).toBe(externalScheduler);
      expect(createSpy).not.toHaveBeenCalled();

      unmount();
      expect(externalDispose).not.toHaveBeenCalled();
    });

    it("services.fetchFullNovelIndex をカスタム注入した場合、createCacheScheduler へ同一関数が引き渡されること (Issue #395)", async () => {
      const customFetchFullNovelIndex = vi.fn();
      const createSpy = vi.spyOn(cacheSchedulerModule, "createCacheScheduler");

      render(
        <ServiceProvider
          services={{
            fetchFullNovelIndex:
              customFetchFullNovelIndex as unknown as typeof fetchFullNovelIndex,
          }}
        >
          <div>カスタム fetchFullNovelIndex</div>
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          fetchFullNovelIndex: customFetchFullNovelIndex,
        }),
      );
    });

    it("cacheScheduler が先に生成・解決され SyncEngine へ注入されること (Issue #418)", async () => {
      const externalScheduler: CacheScheduler = {
        enqueuePrefetch: vi.fn(),
        enqueueBatchCache: vi.fn(),
        enqueueUpdateCheck: vi.fn().mockResolvedValue(undefined),
        refreshNovelIndex: vi.fn().mockResolvedValue(null),
        getUpdateCheckProgress: vi.fn(() => ({
          isCheckingUpdates: false,
          status: "idle" as const,
          current: 0,
          total: 0,
          pausedReason: "none" as const,
        })),
        subscribeUpdateCheckProgress: vi.fn(() => () => {}),
        subscribeNovelUpdated: vi.fn(() => () => {}),
        pauseNovelTasks: vi.fn(),
        cancelNovelTasks: vi.fn(),
        cancelAllTasks: vi.fn(),
        isNovelBatchCaching: vi.fn(() => false),
        getNovelProgress: vi.fn(() => null),
        subscribeProgress: vi.fn(() => () => {}),
        syncNovelProgress: vi.fn(),
        runRateLimitedTask: vi.fn().mockResolvedValue(null),
        dispose: vi.fn(),
      };

      const syncEngineModule =
        await import("../features/cloud-sync/services/syncEngine");
      const syncEngineCtorSpy = vi.spyOn(syncEngineModule, "SyncEngine");

      render(
        <ServiceProvider services={{ cacheScheduler: externalScheduler }}>
          <div>DI順序テスト</div>
        </ServiceProvider>,
      );

      await waitFor(() => {
        expect(syncEngineCtorSpy).toHaveBeenCalledTimes(1);
      });
      expect(syncEngineCtorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheScheduler: externalScheduler,
        }),
      );
    });
  });
});
