import { test, expect, type Page } from "@playwright/test";

async function waitForServicesReady(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      typeof window.__yommyServices !== "undefined" &&
      window.__yommyServices.isReady === true,
  );
}

interface MockHttpClientHandle {
  setResponse: (
    urlPattern: string | RegExp,
    response:
      | {
          status?: number;
          url?: string;
          html?: string;
          headers?: Record<string, string>;
        }
      | ((options: {
          url: string;
          timeoutMs?: number;
          signal?: AbortSignal;
        }) =>
          | {
              status?: number;
              url?: string;
              html?: string;
              headers?: Record<string, string>;
            }
          | Promise<{
              status?: number;
              url?: string;
              html?: string;
              headers?: Record<string, string>;
            }>),
  ) => void;
}

test.describe("SCN-05: Google Drive appDataFolder によるクラウド同期・端末間引き継ぎ・Tombstone伝播・401失効検知シナリオ", () => {
  test.setTimeout(60000);

  test.beforeEach(async ({ page }) => {
    // ローカルストレージをクリアして初期状態から開始
    await page.goto("/");
    await waitForServicesReady(page);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await waitForServicesReady(page);
  });

  test("設定画面でのGoogle連携・端末Aでの作品閲覧とお気に入り変更自動Push・端末Bでの自動Pull復元とお気に入りLWWマージ・削除Tombstone伝播・401失効検知安全フォールバックが一連として正常に機能する", async ({
    page,
  }) => {
    // =========================================================================
    // ステップ1: 設定画面での Google アカウント連携（SCR-05）
    // =========================================================================
    // 1. 本棚から設定タブ（tab-settings）へ遷移
    const tabSettings = page.getByTestId("tab-settings");
    await expect(tabSettings).toBeVisible();
    await tabSettings.click();
    await expect(page).toHaveURL("/settings");

    // 2. クラウド同期セクション（cloud-sync-section）が表示され、未連携状態であることを確認
    const cloudSyncSection = page.getByTestId("cloud-sync-section");
    await expect(cloudSyncSection).toBeVisible();

    const syncStatus = page.getByTestId("cloud-sync-status");
    await expect(syncStatus).toContainText("未連携");

    const authButton = page.getByTestId("cloud-sync-auth-button");
    await expect(authButton).toBeVisible();
    await expect(authButton).toHaveText("Google アカウントと連携");

    // 3. 「Google アカウントと連携」ボタンをクリック
    await authButton.click();

    // 4. 連携中表示に切り替わり、アカウントメールアドレス（test-user@example.com）および
    //    「今すぐ同期」ボタン、連携解除ボタンが表示されることを確認
    await expect(syncStatus).toContainText("test-user@example.com");
    const syncNowButton = page.getByTestId("cloud-sync-now-button");
    const disconnectButton = page.getByTestId("cloud-sync-disconnect-button");
    await expect(syncNowButton).toBeVisible();
    await expect(disconnectButton).toBeVisible();

    // =========================================================================
    // ステップ2: 端末 A での作品登録・リーダー閲覧（第2話しおり進行）と自動 Push
    // =========================================================================
    // 1. 本棚タブへ戻る
    const tabBookshelf = page.getByTestId("tab-bookshelf");
    await tabBookshelf.click();
    await expect(page).toHaveURL("/");

    // 2. 共通サービス（window.__yommyServices）を用いてサンプル作品をシード登録
    await page.waitForFunction(
      () =>
        typeof window.__yommyServices !== "undefined" &&
        window.__yommyServices.isReady,
    );
    const initialKakuyomuUpdatedAt = await page.evaluate(async () => {
      const services = window.__yommyServices!;
      // カクヨム作品のシード登録
      const sampleUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const response = await services.httpClient.getHtml({ url: sampleUrl });
      const parser = services.parserRegistry.requireParser(sampleUrl);
      const parsedIndex = parser.parseNovelIndex(response.html, sampleUrl);
      await services.novelRepository.upsertNovelWithToc(
        parsedIndex,
        new Date().toISOString(),
      );
      // R2-11: お気に入りトグルによる updatedAt 増加を決定論的に検証できるよう初期 updated_at を1分前に設定
      const oneMinAgo = new Date(Date.now() - 60_000).toISOString();
      await services.databaseAdapter.execute(
        "UPDATE novels SET updated_at = ? WHERE id = ?",
        [oneMinAgo, "kakuyomu:16817330658027210412"],
      );

      // 小説家になろう作品のシード登録（複数ページ目次取得・クラウド同期検証, Issue #239, R1-06）
      const narouUrl = "https://ncode.syosetu.com/n9669bk/";
      const narouParser = services.parserRegistry.requireParser(narouUrl);
      const parsedIndexNarou = await services.fetchFullNovelIndex!(
        services.httpClient,
        narouParser,
        narouUrl,
      );
      await services.novelRepository.upsertNovelWithToc(
        parsedIndexNarou,
        new Date().toISOString(),
      );
      // なろう作品の第4話しおり・既読設定
      await services.novelRepository.updateBookmark("narou:n9669bk", 4, 0.0);
      await services.chapterRepository.markChapterRead(
        "narou:n9669bk",
        4,
        true,
      );
      return oneMinAgo;
    });
    await page.reload();
    await waitForServicesReady(page);

    // 3. 本棚にカクヨムおよびなろうの2作品カードが表示されていることを確認
    const novelCards = page.getByTestId("novel-card");
    await expect(novelCards).toHaveCount(2);
    await expect(page.getByText("境界迷宮と異界の魔術師")).toBeVisible();
    await expect(
      page.getByText("無職転生 - 異世界行ったら本気だす"),
    ).toBeVisible();

    // 4. カクヨム作品カード上でお気に入り（★）を登録（AC-BS-14）
    const kakuyomuCard = page.locator('[data-testid="novel-card"]', {
      hasText: "境界迷宮と異界の魔術師",
    });
    const kakuyomuFavBtn = kakuyomuCard.getByTestId(
      "novel-card-favorite-button",
    );
    await expect(kakuyomuFavBtn).toBeVisible();
    await expect(kakuyomuFavBtn).toHaveAttribute("aria-pressed", "false");
    await kakuyomuFavBtn.click();
    await expect(kakuyomuFavBtn).toHaveAttribute("aria-pressed", "true");

    // 5. カクヨム作品カードをクリックして作品詳細（SCR-02）へ遷移
    const kakuyomuCardSelect = kakuyomuCard.getByTestId("novel-card-select");
    await kakuyomuCardSelect.click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );

    // 作品詳細ヘッダーでお気に入り状態が「★」に反映されていることを確認 (AC-ND-23, AC-ND-27, R2-19)
    const detailFavBtn = page.getByTestId("detail-favorite-toggle-button");
    await expect(detailFavBtn).toBeVisible();
    await expect(detailFavBtn).toHaveAttribute("aria-label", "お気に入り");
    await expect(detailFavBtn).toHaveAttribute("aria-pressed", "true");
    await expect(detailFavBtn).toHaveText("★");

    // 6. 目次一覧から第2話エピソード行を選択して第2話へ進む（SCR-03）
    const episodeItems = page.getByTestId("episode-item");
    await expect(episodeItems).toHaveCount(4);
    await episodeItems.nth(1).click();

    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/2/,
    );
    const readerView = page.getByTestId("reader-view");
    await expect(readerView).toBeVisible();

    const ch2Title = page.getByTestId("reader-chapter-title");
    await expect(ch2Title).toBeVisible();
    await expect(ch2Title).toHaveText("第1話 見知らぬ空");

    // 7. 実効 paged モードで左端20%タップによるページ送り（1→2）を行い、第2話のしおり進捗を保存
    await expect(readerView).toHaveAttribute(
      "data-effective-paging-mode",
      "paged",
    );
    await expect(readerView).toHaveAttribute("data-current-page", "1");
    await expect
      .poll(async () =>
        Number(await readerView.getAttribute("data-total-pages")),
      )
      .toBeGreaterThanOrEqual(2);

    const totalPages = Number(
      await readerView.getAttribute("data-total-pages"),
    );
    const expectedProgress = 1 / (totalPages - 1);

    const readerBox = await readerView.boundingBox();
    expect(readerBox).not.toBeNull();
    if (readerBox) {
      await page.mouse.click(
        readerBox.x + readerBox.width * 0.1,
        readerBox.y + readerBox.height * 0.4,
      );
    }
    await expect(readerView).toHaveAttribute("data-current-page", "2");

    // 8. ブラウザ戻る操作で作品詳細へ戻る
    await page.goBack();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    const resumeButton = page.getByTestId("detail-resume-button");
    await expect(resumeButton).toBeVisible();
    await expect(resumeButton).toContainText("続きから読む（第2話）");

    // 9. 2.5秒のデバウンス auto-push が発火し、モック Drive のリモートデータにカクヨム（isFavorite: 1, 更新された updatedAt, 第2話・実進捗しおり）およびなろう作品（isFavorite: 0, 第4話しおり）が記録されるのを待機 (AC-BS-13, AC-BS-14, R2-11)
    await page.waitForFunction(
      ({ prevUpdatedAt, expected }) => {
        const raw = localStorage.getItem("yommy_mock_gdrive_file");
        if (!raw) return false;
        try {
          const parsed = JSON.parse(raw);
          const kakuyomuNovel =
            parsed?.novels?.["kakuyomu:16817330658027210412"];
          const narouNovel = parsed?.novels?.["narou:n9669bk"];
          return (
            Boolean(kakuyomuNovel) &&
            kakuyomuNovel.bookmarkChapterIndex === 2 &&
            typeof kakuyomuNovel.bookmarkScrollProgress === "number" &&
            kakuyomuNovel.bookmarkScrollProgress > 0 &&
            Math.abs(kakuyomuNovel.bookmarkScrollProgress - expected) < 1e-9 &&
            kakuyomuNovel.isFavorite === 1 &&
            typeof kakuyomuNovel.updatedAt === "string" &&
            Date.parse(kakuyomuNovel.updatedAt) > Date.parse(prevUpdatedAt) &&
            kakuyomuNovel.title === "境界迷宮と異界の魔術師" &&
            Boolean(narouNovel) &&
            narouNovel.bookmarkChapterIndex === 4 &&
            narouNovel.isFavorite === 0 &&
            typeof narouNovel.updatedAt === "string" &&
            narouNovel.title === "無職転生 - 異世界行ったら本気だす"
          );
        } catch {
          return false;
        }
      },
      { prevUpdatedAt: initialKakuyomuUpdatedAt, expected: expectedProgress },
      { timeout: 10000 },
    );

    // =========================================================================
    // ステップ3: 端末 B（DB リセット状態）での起動時自動 Pull、複数ページ目次を含むなろう作品およびカクヨム作品の自動取得、しおり復帰・既読同期確認
    // =========================================================================
    // 1. 後続の LWW 比較（T1 < T2 < now）と整合するよう、端末 A バックアップ上のなろう作品 updated_at を過去時刻（T0 = now - 120s）に設定し、
    //    DB 永続化（onUpdate -> backup）の完了を確実に待機してからバックアップを退避（R1-19, R2-05, R2-08 偽陽性防止）
    await page.evaluate(async () => {
      const t0 = new Date(Date.now() - 120_000).toISOString();
      await window.__yommyServices!.databaseAdapter.execute(
        "UPDATE novels SET updated_at = ? WHERE id = 'narou:n9669bk'",
        [t0],
      );
    });
    await expect
      .poll(() =>
        page.evaluate(() => localStorage.getItem("yommy_sqlite_db_backup")),
      )
      .not.toBeNull();
    const terminalABackup = await page.evaluate(() =>
      localStorage.getItem("yommy_sqlite_db_backup"),
    );
    expect(terminalABackup).not.toBeNull();

    // 2. 端末 B をシミュレート: 端末ローカル SQLite DB バックアップのみ削除して空にし、
    //    モック Google 連携状態およびクラウドファイル（yommy_mock_gdrive_*）は維持
    await page.evaluate(() => {
      localStorage.removeItem("yommy_sqlite_db_backup");
    });

    // 3. 本棚（/）を開く（アプリルート共通フック useBackgroundAutoPull による起動時自動 Pull が実行される）
    await page.goto("/");
    await waitForServicesReady(page);

    // 偽陽性防止（R1-19）: 端末 B が最初は空本棚から開始することを確認
    await expect(page.getByTestId("bookshelf-page")).toBeVisible();

    // 4. SyncEngine がリモートの作品を検知し、HttpClient 経由で目次（なろうは2ページ分全5話）を取得してローカル DB に登録し、
    //    本棚画面に2作品カードが表示されることを確認
    const novelCardsB = page.getByTestId("novel-card");
    await expect(novelCardsB).toHaveCount(2, { timeout: 15000 });

    const kakuyomuCardB = page.locator('[data-testid="novel-card"]', {
      hasText: "境界迷宮と異界の魔術師",
    });
    const narouCardB = page.locator('[data-testid="novel-card"]', {
      hasText: "無職転生 - 異世界行ったら本気だす",
    });
    await expect(kakuyomuCardB).toBeVisible();
    await expect(narouCardB).toBeVisible();

    // 厳密なしおり表記完全一致アサーション（R1-25(9)）
    await expect(kakuyomuCardB.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第2話",
    );
    await expect(narouCardB.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第4話",
    );

    // リモートからの初回 Pull でのお気に入り状態反映を検証 (AC-BS-13, AC-BS-14)
    await expect(
      kakuyomuCardB.getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      narouCardB.getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "false");

    // 5. なろう作品カードをクリックして作品詳細へ遷移（複数ページ目次の全話復元および既読同期を検証）
    await narouCardB.getByTestId("novel-card-select").click();
    await expect(page).toHaveURL(/\/novels\/narou(%3A|:)n9669bk$/);

    // 複数ページ目次連続取得により全5話が登録されていることを確認
    const epItemsNarou = page.getByTestId("episode-item");
    await expect(epItemsNarou).toHaveCount(5);

    // 端末 A で同期された第4話（0-indexed で 3番目）に既読バッジが表示されていることを確認
    await expect(
      epItemsNarou.nth(3).getByTestId("episode-read-badge"),
    ).toBeVisible();

    // 「続きから読む（第4話）」ボタンが表示され、第4話から再開できることを確認
    const resumeButtonNarou = page.getByTestId("detail-resume-button");
    await expect(resumeButtonNarou).toBeVisible();
    await expect(resumeButtonNarou).toContainText("続きから読む（第4話）");
    await resumeButtonNarou.click();

    await expect(page).toHaveURL(/\/novels\/narou(%3A|:)n9669bk\/chapters\/4/);
    await expect(page.getByTestId("reader-chapter-title")).toHaveText(
      "第3話 家庭教師",
    );

    // なろう作品の縦書き組版・前書き・後書き・ルビ・傍点の描画確認 (R1-02, AC-NR-06, AC-NR-07)
    await expect(
      page.locator('[data-writing-mode="vertical-rl"]'),
    ).toBeVisible();
    const readerContentNarou = page.getByTestId("reader-content");
    await expect(readerContentNarou).toBeVisible();
    await expect(readerContentNarou).toContainText("これは前書きです。");
    await expect(readerContentNarou).toContainText("────────────");
    await expect(readerContentNarou).toContainText(
      "読んでいただきありがとうございました。",
    );
    await expect(page.locator("ruby rt", { hasText: "まほう" })).toBeVisible();
    await expect(page.locator("em.bouten")).toHaveCount(3);

    // リーダーから作品詳細へ戻り、さらに本棚へ戻る
    await page.goBack();
    await expect(page).toHaveURL(/\/novels\/narou(%3A|:)n9669bk$/);
    await page.goBack();
    await expect(page).toHaveURL("/");

    // 6. カクヨム作品カードをクリックして作品詳細へ遷移（カクヨム側の検証）
    const kakuyomuCardSelectB = page
      .locator('[data-testid="novel-card"]', {
        hasText: "境界迷宮と異界の魔術師",
      })
      .getByTestId("novel-card-select");
    await kakuyomuCardSelectB.click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );

    // 既読バッジ同期復元の検証（R1-31, AC-RD-07）: 端末 A で閲覧した第2話に既読バッジが表示されていることを確認
    const epItemsKakuyomu = page.getByTestId("episode-item");
    await expect(epItemsKakuyomu).toHaveCount(4);
    await expect(
      epItemsKakuyomu.nth(1).getByTestId("episode-read-badge"),
    ).toBeVisible();

    // 「続きから読む（第2話）」ボタンが表示され、第2話から再開できることを確認
    const resumeButtonKakuyomu = page.getByTestId("detail-resume-button");
    await expect(resumeButtonKakuyomu).toBeVisible();
    await expect(resumeButtonKakuyomu).toContainText("続きから読む（第2話）");
    await resumeButtonKakuyomu.click();

    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/2/,
    );
    await expect(page.getByTestId("reader-chapter-title")).toHaveText(
      "第1話 見知らぬ空",
    );
    await expect(page.getByTestId("reader-view")).toHaveAttribute(
      "data-current-page",
      "2",
    );

    // =========================================================================
    // ステップ3.5: 既存作品に対するリモート側のお気に入り変更（新しい updatedAt）のローカルへの Pull（LWW）反映検証 (AC-BS-13, AC-ND-23)
    // =========================================================================
    // 1. リーダーから目次を経て本棚へ復帰
    await page.goBack();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    await page.goBack();
    await expect(page).toHaveURL("/");
    await expect(page.getByTestId("bookshelf-page")).toBeVisible();

    // 2. R2-05 (R1-01 / No.236 回帰保証):
    //    定常処理（しおり更新・目次更新）で novels.updated_at が現在時刻に汚染されていたら失敗する決定論的タイムラインを構築
    //    - ローカル作品の updated_at を T1（現在時刻 - 60秒）に設定
    //    - リモートの updatedAt を T2（現在時刻 - 30秒、すなわち T1 < T2 < 現在時刻 now）に設定
    //    - 現在時刻 now にてローカルで定常処理（updateBookmark および upsertNovelWithToc）を実行し、updated_at が T1 のまま保護されていることを検証
    //    - 同期実行で T2 > T1 によりリモートのお気に入り変更が勝利し、かつ更新したしおり（第3話）は保持されることを検証
    const { t1Iso, t2Iso } = await page.evaluate(async () => {
      const services = window.__yommyServices!;
      const t1 = new Date(Date.now() - 60_000).toISOString();
      const t2 = new Date(Date.now() - 30_000).toISOString();

      // (1) ローカル対象作品の updated_at を T1 に設定（kakuyomu: isFavorite=true, narou: isFavorite=false）
      await services.databaseAdapter.execute(
        "UPDATE novels SET updated_at = ? WHERE id IN ('kakuyomu:16817330658027210412', 'narou:n9669bk')",
        [t1],
      );

      // (2) モック Drive 上のリモートデータの updatedAt を T2（T1 < T2 < now）に設定
      const raw = localStorage.getItem("yommy_mock_gdrive_file");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.novels?.["narou:n9669bk"]) {
          parsed.novels["narou:n9669bk"].isFavorite = 1;
          parsed.novels["narou:n9669bk"].updatedAt = t2;
        }
        if (parsed.novels?.["kakuyomu:16817330658027210412"]) {
          parsed.novels["kakuyomu:16817330658027210412"].isFavorite = 0;
          parsed.novels["kakuyomu:16817330658027210412"].updatedAt = t2;
        }
        localStorage.setItem("yommy_mock_gdrive_file", JSON.stringify(parsed));
      }

      // (3) 現在時刻 now にてローカルで定常処理（しおり更新 updateBookmark および目次更新 upsertNovelWithToc）を実行
      await services.novelRepository.updateBookmark(
        "kakuyomu:16817330658027210412",
        3,
        0.5,
      );
      const sampleUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const response = await services.httpClient.getHtml({ url: sampleUrl });
      const parser = services.parserRegistry.requireParser(sampleUrl);
      const parsedIndex = parser.parseNovelIndex(response.html, sampleUrl);
      await services.novelRepository.upsertNovelWithToc(
        parsedIndex,
        new Date().toISOString(),
      );

      return { t1Iso: t1, t2Iso: t2 };
    });

    // 定常処理（updateBookmark / upsertNovelWithToc）実行後もローカル DB の updated_at が now に汚染されず T1 のまま保護されていることを検証 (R2-05)
    const localKakuyomuBeforeSync = await page.evaluate(async () => {
      const services = window.__yommyServices!;
      return await services.novelRepository.getNovelById(
        "kakuyomu:16817330658027210412",
      );
    });
    expect(localKakuyomuBeforeSync?.updatedAt).toBe(t1Iso);
    expect(localKakuyomuBeforeSync?.isFavorite).toBe(true);
    expect(localKakuyomuBeforeSync?.bookmarkChapterIndex).toBe(3);

    // 3. 設定画面へ遷移し、「今すぐ同期」を実行して Pull（LWW マージ）をトリガー
    await page.getByTestId("tab-settings").click();
    await expect(page).toHaveURL("/settings");
    const syncNowBtnStep3 = page.getByTestId("cloud-sync-now-button");
    await expect(syncNowBtnStep3).toBeVisible();
    await expect(syncNowBtnStep3).toBeEnabled();
    await syncNowBtnStep3.click();

    // 設定画面にいる段階で、手動同期によって T2 > T1 によりリモートのお気に入り値（kakuyomu: false, narou: true）が勝利し、
    // かつローカルで更新したしおり（第3話）は保持されていることをポーリング検証 (R1-14, R2-05, R2-06)
    await expect
      .poll(
        async () => {
          return await page.evaluate(async () => {
            const services = window.__yommyServices!;
            const narou =
              await services.novelRepository.getNovelById("narou:n9669bk");
            const kakuyomu = await services.novelRepository.getNovelById(
              "kakuyomu:16817330658027210412",
            );
            return {
              narouFav: narou?.isFavorite,
              kakuyomuFav: kakuyomu?.isFavorite,
              kakuyomuUpdatedAt: kakuyomu?.updatedAt,
              kakuyomuBookmark: kakuyomu?.bookmarkChapterIndex,
            };
          });
        },
        { timeout: 15000 },
      )
      .toEqual({
        narouFav: true,
        kakuyomuFav: false,
        kakuyomuUpdatedAt: t2Iso,
        kakuyomuBookmark: 3,
      });

    // 同期完了待機: DB マージおよび Push 完了後に「今すぐ同期」が再活性化されることを確認 (TR-17, R1-14, R2-06)
    await expect(syncNowBtnStep3).toBeEnabled({ timeout: 15000 });
    await expect(syncNowBtnStep3).toHaveText("今すぐ同期");

    // 4. 本棚へ戻り、既存作品に対するリモートのお気に入り変更がローカルに反映されたことを確認
    await page.getByTestId("tab-bookshelf").click();
    await expect(page).toHaveURL("/");
    const cardKakuyomuLww = page.locator('[data-testid="novel-card"]', {
      hasText: "境界迷宮と異界の魔術師",
    });
    const cardNarouLww = page.locator('[data-testid="novel-card"]', {
      hasText: "無職転生 - 異世界行ったら本気だす",
    });

    // なろう作品が ★（aria-pressed="true"）に更新されていること
    await expect(
      cardNarouLww.getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "true");
    // カクヨム作品が ☆（aria-pressed="false"）に更新され、しおりは第3話が維持されていること
    await expect(
      cardKakuyomuLww.getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "false");
    await expect(cardKakuyomuLww.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第3話",
    );

    // 5. なろう作品の詳細画面でもヘッダーのお気に入り状態が ★ に更新されていることを確認 (AC-ND-27, R2-19)
    await cardNarouLww.getByTestId("novel-card-select").click();
    await expect(page).toHaveURL(/\/novels\/narou(%3A|:)n9669bk$/);
    const detailFavBtnNarou = page.getByTestId("detail-favorite-toggle-button");
    await expect(detailFavBtnNarou).toHaveAttribute("aria-label", "お気に入り");
    await expect(detailFavBtnNarou).toHaveAttribute("aria-pressed", "true");
    await expect(detailFavBtnNarou).toHaveText("★");

    // 本棚へ戻る
    await page.goBack();
    await expect(page).toHaveURL("/");

    // =========================================================================
    // ステップ4: 端末 B でのカクヨム作品削除と端末 A への Tombstone 削除伝播確認（なろう作品は維持）
    // =========================================================================
    // 1. カクヨム作品詳細画面へ遷移
    const kakuyomuCardToDelete = page.locator('[data-testid="novel-card"]', {
      hasText: "境界迷宮と異界の魔術師",
    });
    await kakuyomuCardToDelete.getByTestId("novel-card-select").click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );

    // 2. 端末 B でカクヨム作品を削除（3点メニュー内の「作品を削除」ダイアログ経由）
    await page.getByTestId("novel-detail-menu-button").click();
    const deleteButton = page.getByTestId("open-delete-dialog-button");
    await expect(deleteButton).toBeVisible();
    await deleteButton.click();

    const deleteDialog = page.getByTestId("delete-confirm-dialog");
    await expect(deleteDialog).toBeVisible();

    const confirmDeleteBtn = page.getByTestId("confirm-delete-button");
    await confirmDeleteBtn.click();

    // 3. 削除完了後、本棚画面（/）へ戻り、カクヨム作品のみ削除され、なろう作品カードが残っていることを確認
    await expect(page).toHaveURL("/");
    const remainingCardsB = page.getByTestId("novel-card");
    await expect(remainingCardsB).toHaveCount(1);
    await expect(
      page.getByText("無職転生 - 異世界行ったら本気だす"),
    ).toBeVisible();
    await expect(page.getByText("境界迷宮と異界の魔術師")).not.toBeVisible();

    // 4. 自動 Push によりリモートデータの deletedNovels にカクヨム作品 ID が記録され、
    //    novels になろう作品が残存しているのを待機
    await page.waitForFunction(
      () => {
        const raw = localStorage.getItem("yommy_mock_gdrive_file");
        if (!raw) return false;
        try {
          const parsed = JSON.parse(raw);
          return (
            Boolean(parsed?.deletedNovels?.["kakuyomu:16817330658027210412"]) &&
            !parsed?.novels?.["kakuyomu:16817330658027210412"] &&
            Boolean(parsed?.novels?.["narou:n9669bk"])
          );
        } catch {
          return false;
        }
      },
      { timeout: 10000 },
    );

    // 5. 端末 A（端末 A の DB 状態に戻す）をシミュレート（R1-19 偽陽性防止）
    await page.evaluate((backup) => {
      localStorage.setItem("yommy_sqlite_db_backup", backup!);
    }, terminalABackup);

    // 6. ページをリロードして本棚を表示。初期化待機を確実に挟む
    await page.reload();
    await waitForServicesReady(page);

    // 起動時自動 Pull によりリモートの Tombstone を検知し、
    // 端末 A のローカル DB からもカクヨム作品が削除され、なろう作品のみが残存することを確認
    const remainingCardsA = page.getByTestId("novel-card");
    await expect(remainingCardsA).toHaveCount(1, { timeout: 15000 });
    await expect(
      page.getByText("無職転生 - 異世界行ったら本気だす"),
    ).toBeVisible();
    await expect(page.getByText("境界迷宮と異界の魔術師")).not.toBeVisible();
    // 端末 A でもなろう作品のお気に入り状態（★）がリモートから LWW 反映されていること
    await expect(
      remainingCardsA.nth(0).getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "true");

    // =========================================================================
    // ステップ5: 401 遠隔認可解除検知時の安全な未連携復帰確認
    // =========================================================================
    // 1. 設定タブへ遷移
    await page.getByTestId("tab-settings").click();
    await expect(page).toHaveURL("/settings");

    // 2. モック Drive で 401 エラーをシミュレート
    await page.evaluate(() => {
      localStorage.setItem("yommy_mock_gdrive_401", "true");
    });

    // 3. 「今すぐ同期」ボタンをクリック
    const syncNowBtn = page.getByTestId("cloud-sync-now-button");
    await expect(syncNowBtn).toBeVisible();
    await syncNowBtn.click();

    // 4. 401 Unauthorized を検知し、エラー通知が表示され、未連携状態へフォールバックすることを確認
    const errorAlert = page.getByTestId("cloud-sync-error-alert");
    await expect(errorAlert).toBeVisible();
    await expect(errorAlert).toContainText("連携が解除されています");

    const reauthButton = page.getByTestId("cloud-sync-auth-button");
    await expect(reauthButton).toBeVisible();
    await expect(reauthButton).toHaveText("Google アカウントと連携");
    await expect(page.getByTestId("cloud-sync-status")).toContainText("未連携");

    // =========================================================================
    // ステップ6: 手動連携解除とローカルデータ保持確認（AC-ST-10, R1-31）
    // =========================================================================
    // 1. 401 シミュレートを解除し、再度 Google アカウントと正常連携
    await page.evaluate(() => {
      localStorage.removeItem("yommy_mock_gdrive_401");
    });
    await reauthButton.click();
    await expect(page.getByTestId("cloud-sync-status")).toContainText("連携中");

    // 2. 作品データを本棚に登録（手動連携解除後もローカル作品が保持されることを検証するため）
    await page.evaluate(async () => {
      const services = window.__yommyServices!;
      const sampleUrl = "https://kakuyomu.jp/works/16817330658027210412";
      const response = await services.httpClient.getHtml({ url: sampleUrl });
      const parser = services.parserRegistry.requireParser(sampleUrl);
      const parsedIndex = parser.parseNovelIndex(response.html, sampleUrl);
      await services.novelRepository.upsertNovelWithToc(
        parsedIndex,
        new Date().toISOString(),
      );
    });

    // 3. 設定画面で「Google アカウント連携を解除」ボタンをクリック（AC-ST-10）
    const disconnectBtn = page.getByTestId("cloud-sync-disconnect-button");
    await expect(disconnectBtn).toBeVisible();
    await disconnectBtn.click();

    // 4. 確認ダイアログが表示されることを確認
    const disconnectDialog = page.getByTestId("cloud-sync-disconnect-dialog");
    await expect(disconnectDialog).toBeVisible();

    // 5. 「連携を解除する」ボタンをクリック
    const confirmDisconnectBtn = page.getByTestId(
      "cloud-sync-disconnect-confirm-button",
    );
    await expect(confirmDisconnectBtn).toBeVisible();
    await confirmDisconnectBtn.click();

    // 6. 設定画面で未連携状態（「Google アカウントと連携」ボタン表示）へ遷移することを確認
    await expect(reauthButton).toBeVisible();
    await expect(page.getByTestId("cloud-sync-status")).toContainText("未連携");

    // 7. 本棚タブへ戻り、ローカルの作品データが削除されず保持されていることを確認（AC-ST-10）
    await page.getByTestId("tab-bookshelf").click();
    await expect(page).toHaveURL("/");
    const retainedNovelCards = page.getByTestId("novel-card");
    await expect(retainedNovelCards).toHaveCount(2);
    await expect(page.getByText("境界迷宮と異界の魔術師")).toBeVisible();
    await expect(
      page.getByText("無職転生 - 異世界行ったら本気だす"),
    ).toBeVisible();
  });

  test("なろう短編作品（1話完結・.p-eplistなし）のリモート同期Pull復元により擬似1話目次登録とリーダー本文・ルビ描画が機能する（AC-NR-05）", async ({
    page,
  }) => {
    const shortNcode = "n9999sh";
    const shortNovelId = `narou:${shortNcode}`;
    const shortWorkUrl = `https://ncode.syosetu.com/${shortNcode}/`;
    const shortStoryHtml = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="UTF-8" />
    <title>星降る夜の短編</title>
    <meta
      name="description"
      content="これは短編小説のあらすじです。 // 無料オンライン小説です"
    />
  </head>
  <body>
    <div class="p-novel">
      <h1 class="p-novel__title">星降る夜の短編</h1>
      <div class="p-novel__author">作者: 短編作家</div>
      <div class="p-novel__info">
        <span class="p-novel__date-published">掲載日：2026/11/06</span>
      </div>
      <div class="p-novel__body">
        <div class="p-novel__text">
          <p>短編の本文です。1話で完結します。</p>
          <p>
            夜空に<ruby>星屑<rp>(</rp><rt>ほしくず</rt><rp>)</rp></ruby>が舞い、
            <ruby>奇跡<rp>(</rp><rt>・・</rt><rp>)</rp></ruby>が起きた。
          </p>
        </div>
      </div>
    </div>
  </body>
</html>`;

    // 1. Google 連携有効化＋短編 URL 向けモック HTML 登録＋リモート同期 JSON 準備
    await page.evaluate(
      async ({ novelId, ncode, workUrl, html }) => {
        const services = window.__yommyServices!;
        await services.cloudSyncBridge.signIn();

        const client = services.httpClient as unknown as MockHttpClientHandle;
        client.setResponse(workUrl, {
          status: 200,
          url: workUrl,
          headers: {},
          html,
        });

        const pastIso = new Date(Date.now() - 120_000).toISOString();
        const remoteState = {
          version: 1,
          lastSyncedAt: pastIso,
          novels: {
            [novelId]: {
              id: novelId,
              siteType: "narou",
              remoteWorkId: ncode,
              canonicalUrl: workUrl,
              title: "星降る夜の短編",
              author: "短編作家",
              synopsis: "これは短編小説のあらすじです。",
              totalChapters: 1,
              isFavorite: 1,
              hasNewUpdate: 0,
              latestEpisodePublishedAt: null,
              bookmarkChapterIndex: 1,
              bookmarkScrollProgress: 0,
              lastReadAt: pastIso,
              readChapterIds: [],
              createdAt: pastIso,
              updatedAt: pastIso,
            },
          },
          deletedNovels: {},
        };
        localStorage.setItem(
          "yommy_mock_gdrive_file",
          JSON.stringify(remoteState),
        );
      },
      {
        novelId: shortNovelId,
        ncode: shortNcode,
        workUrl: shortWorkUrl,
        html: shortStoryHtml,
      },
    );

    // 2. pullAndMerge() を実行し、.p-eplist を持たない短編作品が擬似 1 話目次としてローカル SQLite へ復元されること
    const pullResult = await page.evaluate(async () => {
      return await window.__yommyServices!.syncEngine!.pullAndMerge();
    });
    expect(pullResult.pulled).toBe(true);

    const dbState = await page.evaluate(async (novelId) => {
      const services = window.__yommyServices!;
      const novel = await services.novelRepository.getNovelById(novelId);
      const chapters =
        await services.chapterRepository.listChaptersByNovelId(novelId);
      return {
        novel: novel
          ? {
              id: novel.id,
              title: novel.title,
              author: novel.author,
              synopsis: novel.synopsis,
              totalChapters: novel.totalChapters,
              bookmarkChapterIndex: novel.bookmarkChapterIndex,
              isFavorite: novel.isFavorite,
            }
          : null,
        chapters: chapters.map((ch) => ({
          chapterIndex: ch.chapterIndex,
          remoteChapterId: ch.remoteChapterId,
          partTitle: ch.partTitle,
          title: ch.title,
          url: ch.url,
          publishedAt: ch.publishedAt,
        })),
      };
    }, shortNovelId);

    expect(dbState.novel).toEqual({
      id: shortNovelId,
      title: "星降る夜の短編",
      author: "短編作家",
      synopsis: "これは短編小説のあらすじです。",
      totalChapters: 1,
      bookmarkChapterIndex: 1,
      isFavorite: true,
    });
    expect(dbState.chapters).toEqual([
      {
        chapterIndex: 1,
        remoteChapterId: "1",
        partTitle: null,
        title: "星降る夜の短編",
        url: shortWorkUrl,
        publishedAt: "2026/11/06",
      },
    ]);

    // 3. 本棚（SCR-01）→ 作品詳細（SCR-02）で擬似 1 話目次が表示され、リーダー画面（SCR-03）へ遷移できること
    const novelCards = page.getByTestId("novel-card");
    await expect(novelCards).toHaveCount(1, { timeout: 10000 });
    await expect(page.getByText("星降る夜の短編")).toBeVisible();
    await expect(
      novelCards.first().getByTestId("novel-card-bookmark"),
    ).toHaveText("しおり: 第1話");

    await novelCards.first().getByTestId("novel-card-select").click();
    await expect(page).toHaveURL(/\/novels\/narou(%3A|:)n9999sh$/);

    const episodeItems = page.getByTestId("episode-item");
    await expect(episodeItems).toHaveCount(1);
    await expect(episodeItems.first()).toContainText("星降る夜の短編");
    await episodeItems.first().click();

    // 4. リーダー画面（SCR-03）で短編トップ URL から抽出した本文・ルビ・傍点および全 1 話構成が正常描画されること
    await expect(page).toHaveURL(/\/novels\/narou(%3A|:)n9999sh\/chapters\/1$/);
    await expect(page.getByTestId("reader-view")).toBeVisible();
    await expect(page.getByTestId("reader-chapter-title")).toHaveText(
      "星降る夜の短編",
    );
    const readerContent = page.getByTestId("reader-content");
    await expect(readerContent).toBeVisible();
    await expect(readerContent).toContainText(
      "短編の本文です。1話で完結します。",
    );
    await expect(readerContent).toContainText("夜空に");
    await expect(
      page.locator("ruby rt", { hasText: "ほしくず" }),
    ).toBeVisible();
    const boutenEl = page.locator("em.bouten");
    await expect(boutenEl).toHaveCount(1);
    await expect(boutenEl.first()).toHaveText("奇跡");

    await page.getByTestId("reader-bottom-touch-zone").click();
    await expect(page.getByTestId("reader-chapter-indicator")).toHaveText(
      "第 1 話 / 全 1 話",
    );
    await expect(page.getByTestId("reader-prev-chapter")).toBeDisabled();
    await expect(page.getByTestId("reader-next-chapter")).toBeDisabled();
  });
});

const SAMPLE_NOVEL_ID = "kakuyomu:16817330658027210412";
const SAMPLE_NOVEL_URL = "https://kakuyomu.jp/works/16817330658027210412";
const INITIAL_VIRTUAL_CLOCK_OFFSET_MS = -20 * 60_000;

interface MockTimeWindow extends Window {
  __yommyTimeOffsetMs?: number;
  __yommyVisibilityState?: DocumentVisibilityState;
  __yommyObservedBookshelfLoading?: boolean;
  __yommyAppBridge?: { triggerBackButton: () => Promise<void> };
}

interface SyncBridgeSpy {
  pullCount: number;
  pushCount: number;
  authCheckCount: number;
  authCheckResolvedCount: number;
  pullLatched: boolean;
  hangNextPush: boolean;
  pushHungStarted: boolean;
  releasePull: (() => void) | null;
  releaseHungPush: (() => void) | null;
  resetCounts: () => void;
}

interface SpyWindow extends MockTimeWindow {
  __yommySyncSpy?: SyncBridgeSpy;
}

async function installSyncBridgeSpyInitScript(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as SpyWindow & {
      __yommyServices?: Window["__yommyServices"];
    };
    const spy: SyncBridgeSpy = {
      pullCount: 0,
      pushCount: 0,
      authCheckCount: 0,
      authCheckResolvedCount: 0,
      pullLatched: false,
      hangNextPush: false,
      pushHungStarted: false,
      releasePull: null,
      releaseHungPush: null,
      resetCounts() {
        spy.pullCount = 0;
        spy.pushCount = 0;
        spy.authCheckCount = 0;
        spy.authCheckResolvedCount = 0;
        spy.pushHungStarted = false;
      },
    };
    win.__yommySyncSpy = spy;

    const wrapServices = (
      services: Window["__yommyServices"],
    ): Window["__yommyServices"] => {
      const bridge = services?.cloudSyncBridge;
      if (
        bridge &&
        !(bridge as unknown as { __yommyWrapped?: boolean }).__yommyWrapped
      ) {
        (bridge as unknown as { __yommyWrapped?: boolean }).__yommyWrapped =
          true;
        const origGetAuthState = bridge.getAuthState.bind(bridge);
        const origPull = bridge.pullFile.bind(bridge);
        const origPush = bridge.pushFile.bind(bridge);

        bridge.getAuthState = async () => {
          spy.authCheckCount += 1;
          try {
            return await origGetAuthState();
          } finally {
            spy.authCheckResolvedCount += 1;
          }
        };

        bridge.pullFile = async () => {
          spy.pullCount += 1;
          if (sessionStorage.getItem("__yommy_latch_next_pull") === "1") {
            sessionStorage.removeItem("__yommy_latch_next_pull");
            spy.pullLatched = true;
            await new Promise<void>((resolve) => {
              spy.releasePull = () => {
                spy.pullLatched = false;
                spy.releasePull = null;
                resolve();
              };
            });
          }
          return origPull();
        };

        bridge.pushFile = async (content: string) => {
          spy.pushCount += 1;
          if (spy.hangNextPush) {
            spy.hangNextPush = false;
            spy.pushHungStarted = true;
            await new Promise<void>((resolve) => {
              spy.releaseHungPush = () => {
                spy.releaseHungPush = null;
                resolve();
              };
            });
            return;
          }
          return origPush(content);
        };
      }
      return services;
    };

    let currentServices: Window["__yommyServices"] = win.__yommyServices;
    Object.defineProperty(win, "__yommyServices", {
      configurable: true,
      get: () => currentServices,
      set: (next: Window["__yommyServices"]) => {
        currentServices = wrapServices(next);
      },
    });
  });
}

async function waitForStartupAutoPullSettled(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const services = window.__yommyServices;
        if (!services?.syncEngine || !services.cloudSyncBridge) {
          return true;
        }
        const auth = await services.cloudSyncBridge.getAuthState();
        if (auth.status !== "connected") {
          return true;
        }
        return (
          services.syncEngine.getLastPullCompletedAt() !== null &&
          !services.syncEngine.isSyncing
        );
      }),
    )
    .toBe(true);
  await page.evaluate(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitForSyncAuthChecksSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await window.__yommyServices!.cloudSyncBridge!.getAuthState();
    await Promise.resolve();
    await Promise.resolve();
  });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const spy = (window as SpyWindow).__yommySyncSpy!;
        return (
          spy.authCheckCount > 0 &&
          spy.authCheckCount === spy.authCheckResolvedCount
        );
      }),
    )
    .toBe(true);
}

async function seedCloudConnectedSampleNovel(
  page: Page,
  extraChaptersCount = 0,
): Promise<void> {
  await page.evaluate(
    async ({ workUrl, extraCount }) => {
      const services = window.__yommyServices!;
      await services.cloudSyncBridge?.signIn();
      const response = await services.httpClient.getHtml({ url: workUrl });
      const parser = services.parserRegistry.requireParser(workUrl);
      const parsedIndex = parser.parseNovelIndex(response.html, workUrl);
      const baseChapters = parsedIndex.chapters;
      const extraChapters = Array.from({ length: extraCount }, (_, i) => {
        const chapterIndex = baseChapters.length + i + 1;
        return {
          chapterIndex,
          remoteChapterId: `mock-ep-${chapterIndex}`,
          partTitle: null,
          title: `第${chapterIndex}話 追加エピソード`,
          url: `${workUrl}/episodes/mock-ep-${chapterIndex}`,
          publishedAt: null,
        };
      });
      await services.novelRepository.upsertNovelWithToc(
        {
          ...parsedIndex,
          chapters: [...baseChapters, ...extraChapters],
        },
        new Date().toISOString(),
      );
      await services.novelRepository.updateBookmark(
        "kakuyomu:16817330658027210412",
        1,
        0,
      );
      const thirtyMinAgo = new Date(Date.now() - 30 * 60_000).toISOString();
      await services.databaseAdapter.execute(
        "UPDATE novels SET last_read_at = ?, updated_at = ? WHERE id = ?",
        [thirtyMinAgo, thirtyMinAgo, "kakuyomu:16817330658027210412"],
      );
      await services.syncEngine?.sync();
    },
    { workUrl: SAMPLE_NOVEL_URL, extraCount: extraChaptersCount },
  );
}

async function setMockRemoteState(
  page: Page,
  params: {
    bookmarkChapterIndex: number;
    bookmarkScrollProgress?: number;
    totalChapters?: number;
    lastReadAtIso: string;
    readChapterIndexes?: number[];
  },
): Promise<void> {
  await page.evaluate(
    async ({
      novelId,
      bookmarkChapterIndex,
      bookmarkScrollProgress,
      totalChapters,
      lastReadAtIso,
      readChapterIndexes,
    }) => {
      const raw = localStorage.getItem("yommy_mock_gdrive_file");
      if (!raw) throw new Error("yommy_mock_gdrive_file is missing");
      const parsed = JSON.parse(raw) as {
        novels: Record<
          string,
          {
            totalChapters: number;
            bookmarkChapterIndex: number | null;
            bookmarkScrollProgress?: number;
            lastReadAt: string | null;
            updatedAt: string;
            readChapterIds: string[];
          }
        >;
      };
      const target = parsed.novels[novelId];
      if (!target) throw new Error(`Novel ${novelId} missing in remote sync`);
      target.bookmarkChapterIndex = bookmarkChapterIndex;
      if (bookmarkScrollProgress !== undefined) {
        target.bookmarkScrollProgress = bookmarkScrollProgress;
      }
      if (totalChapters !== undefined) {
        target.totalChapters = totalChapters;
      }
      target.lastReadAt = lastReadAtIso;
      target.updatedAt = lastReadAtIso;
      if (readChapterIndexes && readChapterIndexes.length > 0) {
        const chapters =
          await window.__yommyServices!.chapterRepository.listChaptersByNovelId(
            novelId,
          );
        const addedIds = chapters
          .filter((ch) => readChapterIndexes.includes(ch.chapterIndex))
          .map((ch) => ch.remoteChapterId);
        target.readChapterIds = Array.from(
          new Set([...(target.readChapterIds ?? []), ...addedIds]),
        );
      }
      localStorage.setItem("yommy_mock_gdrive_file", JSON.stringify(parsed));
    },
    { novelId: SAMPLE_NOVEL_ID, ...params },
  );
}

async function installMockVisibilityClock(
  page: Page,
  options: { syncBaselinePull?: boolean } = {},
): Promise<void> {
  const { syncBaselinePull = true } = options;
  if (syncBaselinePull) {
    // 仮想時計導入前に起動時自動 Pull（real Date.now()）の完了を確実に待機する（R1-20）
    await waitForStartupAutoPullSettled(page);
  }
  await page.evaluate((initialOffsetMs) => {
    const win = window as MockTimeWindow;
    if (win.__yommyTimeOffsetMs === undefined) {
      win.__yommyTimeOffsetMs = initialOffsetMs;
      const RealDate = Date;
      const MockDate: DateConstructor = new Proxy(RealDate, {
        construct(
          target: DateConstructor,
          argArray: unknown[],
          newTarget,
        ): Date {
          const nextArgs =
            argArray.length === 0
              ? [RealDate.now() + (win.__yommyTimeOffsetMs ?? 0)]
              : argArray;
          return Reflect.construct(
            target,
            nextArgs,
            newTarget === MockDate ? target : newTarget,
          ) as Date;
        },
        apply(target, _thisArg, argArray) {
          if (argArray.length === 0) {
            return new RealDate(
              RealDate.now() + (win.__yommyTimeOffsetMs ?? 0),
            ).toString();
          }
          return Reflect.apply(target, undefined, argArray) as string;
        },
        get(target, prop, receiver) {
          if (prop === "now") {
            return () => RealDate.now() + (win.__yommyTimeOffsetMs ?? 0);
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      window.Date = MockDate;
    }
    win.__yommyVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => win.__yommyVisibilityState ?? "visible",
    });
  }, INITIAL_VIRTUAL_CLOCK_OFFSET_MS);
  if (syncBaselinePull) {
    // 仮想時計タイムラインへ lastPullCompletedAt を揃え、now >= lastPullAt で純粋に 60 秒クールダウンを判定させる（R1-20）
    await page.evaluate(async () => {
      const services = window.__yommyServices;
      if (services?.syncEngine && services.cloudSyncBridge) {
        const auth = await services.cloudSyncBridge.getAuthState();
        if (auth.status === "connected") {
          await services.syncEngine.pullAndMerge();
        }
      }
    });
  }
}

async function advanceMockClock(page: Page, advanceMs: number): Promise<void> {
  await page.evaluate((ms) => {
    const win = window as MockTimeWindow;
    win.__yommyTimeOffsetMs = (win.__yommyTimeOffsetMs ?? 0) + ms;
  }, advanceMs);
}

async function triggerVisibilityChange(
  page: Page,
  state: DocumentVisibilityState,
  advanceMs = 0,
): Promise<void> {
  await page.evaluate(
    ({ nextState, ms }) => {
      const win = window as MockTimeWindow;
      if (ms > 0) {
        win.__yommyTimeOffsetMs = (win.__yommyTimeOffsetMs ?? 0) + ms;
      }
      win.__yommyVisibilityState = nextState;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    { nextState: state, ms: advanceMs },
  );
}

async function triggerAppBackButton(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const win = window as MockTimeWindow;
    if (!win.__yommyAppBridge) {
      return false;
    }
    await win.__yommyAppBridge.triggerBackButton();
    return true;
  });
}

async function readLocalAndRemoteLastReadAt(page: Page): Promise<{
  localLastReadAt: string | null;
  remoteLastReadAt: string | null;
}> {
  return page.evaluate(async (novelId) => {
    const novel =
      await window.__yommyServices!.novelRepository.getNovelById(novelId);
    const raw = localStorage.getItem("yommy_mock_gdrive_file");
    const parsed = raw
      ? (JSON.parse(raw) as {
          novels?: Record<string, { lastReadAt: string | null }>;
        })
      : null;
    return {
      localLastReadAt: novel?.lastReadAt ?? null,
      remoteLastReadAt: parsed?.novels?.[novelId]?.lastReadAt ?? null,
    };
  }, SAMPLE_NOVEL_ID);
}

test.describe("SCN-05 (Issue #342): 画面ロック・復帰時のクラウド同期しおり保護と競合ダイアログ", () => {
  test.setTimeout(60000);

  test.beforeEach(async ({ page }) => {
    await installSyncBridgeSpyInitScript(page);
    await page.goto("/");
    await waitForServicesReady(page);
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.reload();
    await waitForServicesReady(page);
    await seedCloudConnectedSampleNovel(page);
  });

  test("リーダー表示のまま60秒クールダウン経過後に画面ロックから復帰すると自動Pullで競合ダイアログが開き、背面inert・フォーカストラップ等の誤操作ガードと「移動する」遷移が機能する（AC-RD-32）", async ({
    page,
  }) => {
    // 1. 本棚から作品詳細 → 第1話リーダー画面（SCR-03）へ遷移
    await page.reload();
    await waitForServicesReady(page);
    await page.getByTestId("novel-card-select").first().click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    await page.getByTestId("episode-item").first().click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );
    const ch1Title = await page
      .getByTestId("reader-chapter-title")
      .textContent();

    await installMockVisibilityClock(page);

    // 2. 別端末が第3話（より新しい lastReadAt）まで進めた状態をリモートへ設定（過去タイムライン内 T1 < T2 < T3 <= realNow）
    const newerIso = await page.evaluate(() =>
      new Date(Date.now() - 60_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 3,
      lastReadAtIso: newerIso,
      readChapterIndexes: [1, 2, 3],
    });

    // 3. 60秒未満（30秒）ロック復帰では自動 Pull / ダイアログ表示が起きないこと（R1-08: authCheck 解決＋未完了呼出ゼロ待機後に厳密検証）
    const pullCountBefore30s = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pullCount ?? 0,
    );
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 30_000);
    await waitForSyncAuthChecksSettled(page);
    const pullCountAfter30s = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pullCount ?? 0,
    );
    expect(pullCountAfter30s).toBe(pullCountBefore30s);
    await expect(
      page.getByTestId("bookmark-conflict-dialog"),
    ).not.toBeVisible();

    // 競合ダイアログ表示前は背面要素に inert が付いていないことを確認（AC-RD-32 対照）
    const readerMain = page.locator('[data-testid="reader-page"] > main');
    const topOverlayWrapper = page.getByTestId("reader-top-overlay-wrapper");
    const bottomTouchZone = page.getByTestId("reader-bottom-touch-zone");
    const bottomOverlayWrapper = page.getByTestId(
      "reader-bottom-overlay-wrapper",
    );
    await expect(readerMain).not.toHaveAttribute("inert", "");
    await expect(topOverlayWrapper).not.toHaveAttribute("inert", "");
    await expect(bottomTouchZone).not.toHaveAttribute("inert", "");
    await expect(bottomTouchZone).toHaveAttribute("tabindex", "0");
    await expect(bottomOverlayWrapper).not.toHaveAttribute("inert", "");

    // 4. 60秒クールダウン経過後（さらに 65 秒経過）のロック復帰で自動 Pull が走り競合ダイアログが表示されること
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    const dialog = page.getByTestId("bookmark-conflict-dialog");
    await expect(dialog).toBeVisible({ timeout: 10000 });
    const pullCountAfter65s = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pullCount ?? 0,
    );
    expect(pullCountAfter65s).toBe(pullCountBefore30s + 1);
    await expect(page.getByTestId("bookmark-conflict-message")).toContainText(
      "第3話",
    );
    await expect(page.getByTestId("bookmark-conflict-message")).toContainText(
      "第1話",
    );

    // 5. 誤操作ガード（AC-RD-32, R1-30）:
    //    5-a. 背面要素（main・上下オーバーレイラッパー・下部タッチゾーン）へ inert 属性が付与されること
    await expect(readerMain).toHaveAttribute("inert", "");
    await expect(topOverlayWrapper).toHaveAttribute("inert", "");
    await expect(bottomTouchZone).toHaveAttribute("inert", "");
    await expect(bottomTouchZone).toHaveAttribute("tabindex", "-1");
    await expect(bottomOverlayWrapper).toHaveAttribute("inert", "");
    const inertStatesDuringModal = await page.evaluate(() => {
      const main = document.querySelector<HTMLElement>(
        '[data-testid="reader-page"] > main',
      );
      const top = document.querySelector<HTMLElement>(
        '[data-testid="reader-top-overlay-wrapper"]',
      );
      const touchZone = document.querySelector<HTMLElement>(
        '[data-testid="reader-bottom-touch-zone"]',
      );
      const bottom = document.querySelector<HTMLElement>(
        '[data-testid="reader-bottom-overlay-wrapper"]',
      );
      return {
        mainInert: main?.inert ?? false,
        topInert: top?.inert ?? false,
        touchZoneInert: touchZone?.inert ?? false,
        bottomInert: bottom?.inert ?? false,
      };
    });
    expect(inertStatesDuringModal).toEqual({
      mainInert: true,
      topInert: true,
      touchZoneInert: true,
      bottomInert: true,
    });

    //    5-b. 初期フォーカス移動および Tab / Shift+Tab 複数回押下で [role="dialog"] 内の 2 ボタン間を循環し背面へ漏洩しないこと
    const keepButton = page.getByTestId("bookmark-conflict-keep-button");
    const moveButton = page.getByTestId("bookmark-conflict-move-button");
    await expect(keepButton).toBeFocused();

    const expectedTabOrder = [
      "bookmark-conflict-move-button",
      "bookmark-conflict-keep-button",
      "bookmark-conflict-move-button",
      "bookmark-conflict-keep-button",
    ];
    for (const expectedTestId of expectedTabOrder) {
      await page.keyboard.press("Tab");
      const activeInfo = await page.evaluate(() => {
        const dialogEl = document.querySelector('[role="dialog"]');
        const active = document.activeElement as HTMLElement | null;
        return {
          inDialog: Boolean(dialogEl && active && dialogEl.contains(active)),
          testId: active?.getAttribute("data-testid") ?? null,
        };
      });
      expect(activeInfo).toEqual({
        inDialog: true,
        testId: expectedTestId,
      });
    }

    const expectedShiftTabOrder = [
      "bookmark-conflict-move-button",
      "bookmark-conflict-keep-button",
      "bookmark-conflict-move-button",
      "bookmark-conflict-keep-button",
    ];
    for (const expectedTestId of expectedShiftTabOrder) {
      await page.keyboard.press("Shift+Tab");
      const activeInfo = await page.evaluate(() => {
        const dialogEl = document.querySelector('[role="dialog"]');
        const active = document.activeElement as HTMLElement | null;
        return {
          inDialog: Boolean(dialogEl && active && dialogEl.contains(active)),
          testId: active?.getAttribute("data-testid") ?? null,
        };
      });
      expect(activeInfo).toEqual({
        inDialog: true,
        testId: expectedTestId,
      });
    }

    //    5-c. 背景クリック・Escape キー・ブラウザ戻る（popstate）・Android OS バックキーで閉じず遷移もしないこと
    await page
      .getByTestId("bookmark-conflict-backdrop")
      .click({ position: { x: 8, y: 8 }, force: true });
    await expect(dialog).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );
    await expect(dialog).toBeVisible();

    const triggeredBack = await triggerAppBackButton(page);
    expect(triggeredBack).toBe(true);
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );
    await expect(dialog).toBeVisible();

    // 6. 「第3話（0%）へ移動する」押下で第3話へ遷移し、背面要素の inert が解除されること
    await expect(moveButton).toHaveText("第3話（0%）へ移動する");
    await moveButton.click();

    await expect(dialog).not.toBeVisible();
    await expect(readerMain).not.toHaveAttribute("inert", "");
    await expect(topOverlayWrapper).not.toHaveAttribute("inert", "");
    await expect(bottomTouchZone).not.toHaveAttribute("inert", "");
    await expect(bottomTouchZone).toHaveAttribute("tabindex", "0");
    await expect(bottomOverlayWrapper).not.toHaveAttribute("inert", "");
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/3$/,
    );
    await expect(page.getByTestId("reader-chapter-title")).not.toHaveText(
      ch1Title ?? "",
    );
  });

  test("画面ロック時の保留進捗即時保存、競合「そのまま読む」同期、および未操作離脱時のしおり保護が機能する", async ({
    page,
  }) => {
    await page.goto(
      `/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}/chapters/1`,
    );
    await waitForServicesReady(page);
    await expect(page.getByTestId("reader-view")).toBeVisible();
    await installMockVisibilityClock(page);

    // 1. ページ送り直後（300ms デバウンス待機中）に hidden 移行すると即時 DB 保存および Push フラッシュされること
    const readerView = page.getByTestId("reader-view");
    await expect(readerView).toHaveAttribute("data-current-page", "1");
    const readerBox = await readerView.boundingBox();
    expect(readerBox).not.toBeNull();
    if (readerBox) {
      await page.mouse.click(
        readerBox.x + readerBox.width * 0.1,
        readerBox.y + readerBox.height * 0.4,
      );
    }
    await expect(readerView).toHaveAttribute("data-current-page", "2");
    await triggerVisibilityChange(page, "hidden");
    await expect
      .poll(async () =>
        page.evaluate(async (novelId) => {
          const novel =
            await window.__yommyServices!.novelRepository.getNovelById(novelId);
          return novel?.bookmarkScrollProgress ?? 0;
        }, SAMPLE_NOVEL_ID),
      )
      .toBeGreaterThan(0);

    // R1-19: hidden 発火に伴う flushDebouncedPush() がモック Drive (yommy_mock_gdrive_file) へ
    //        最新 bookmarkScrollProgress を書き込み終えるまで待機してからモックリモート書き換えへ進む
    await expect
      .poll(async () =>
        page.evaluate((novelId) => {
          const raw = localStorage.getItem("yommy_mock_gdrive_file");
          if (!raw) return 0;
          const parsed = JSON.parse(raw) as {
            novels?: Record<string, { bookmarkScrollProgress?: number }>;
          };
          return parsed.novels?.[novelId]?.bookmarkScrollProgress ?? 0;
        }, SAMPLE_NOVEL_ID),
      )
      .toBeGreaterThan(0);

    // 2. 他端末の第3話と競合させて「第1話（100%）のまま読む」選択時は第1話のまま新しい lastReadAt でリモート同期されること
    await advanceMockClock(page, 10_000);
    const remoteConflictIso = await page.evaluate(() =>
      new Date(Date.now() - 1_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 3,
      lastReadAtIso: remoteConflictIso,
    });
    await triggerVisibilityChange(page, "visible", 65_000);

    const dialog = page.getByTestId("bookmark-conflict-dialog");
    await expect(dialog).toBeVisible({ timeout: 10000 });
    const keepButton = page.getByTestId("bookmark-conflict-keep-button");
    await expect(keepButton).toHaveText("第1話（100%）のまま読む");
    await keepButton.click();

    await expect(dialog).not.toBeVisible();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );
    await expect
      .poll(
        async () =>
          page.evaluate(
            ({ novelId, prevRemoteIso }) => {
              const raw = localStorage.getItem("yommy_mock_gdrive_file");
              if (!raw) return null;
              const parsed = JSON.parse(raw) as {
                novels?: Record<
                  string,
                  {
                    bookmarkChapterIndex: number | null;
                    lastReadAt: string | null;
                  }
                >;
              };
              const pushedNovel = parsed.novels?.[novelId];
              if (!pushedNovel || !pushedNovel.lastReadAt) return null;
              return {
                bookmarkChapterIndex: pushedNovel.bookmarkChapterIndex,
                isNewerThanRemote:
                  Date.parse(pushedNovel.lastReadAt) >
                  Date.parse(prevRemoteIso),
              };
            },
            { novelId: SAMPLE_NOVEL_ID, prevRemoteIso: remoteConflictIso },
          ),
        { timeout: 10000 },
      )
      .toEqual({ bookmarkChapterIndex: 1, isNewerThanRemote: true });

    // 3. 未操作のまま60秒クールダウン経過後（65秒後）に復帰（同一話・より新しい lastReadAt）し、「← 目次」・下部タブ・OS バックキーで離脱しても
    //    ローカル DB およびリモート双方の lastReadAt がローカル時刻で上書きされないこと（AC-RD-34）
    await triggerVisibilityChange(page, "hidden", 10_000);
    const remoteProtectedIso = await page.evaluate(() =>
      new Date(Date.now() - 1_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 1,
      lastReadAtIso: remoteProtectedIso,
    });
    await triggerVisibilityChange(page, "visible", 65_000);

    await expect
      .poll(async () => readLocalAndRemoteLastReadAt(page))
      .toEqual({
        localLastReadAt: remoteProtectedIso,
        remoteLastReadAt: remoteProtectedIso,
      });

    // 経路A: 下部タッチゾーンから上部オーバーレイを開いて「← 目次」で未操作離脱（TR-06）
    await page.getByTestId("reader-bottom-touch-zone").click();
    await expect(page.getByTestId("reader-top-back-to-toc")).toBeVisible();
    await page.getByTestId("reader-top-back-to-toc").click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    expect(await readLocalAndRemoteLastReadAt(page)).toEqual({
      localLastReadAt: remoteProtectedIso,
      remoteLastReadAt: remoteProtectedIso,
    });

    // 経路B: 「続きから読む」で第1話へ再入室後、未操作で下部オーバーレイ「本棚」タブへ離脱（TR-01b）
    await page.getByTestId("detail-resume-button").click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );
    await expect(readerView).toBeVisible();
    await page.getByTestId("reader-bottom-touch-zone").click();
    await expect(page.getByTestId("reader-bottom-tab-bookshelf")).toBeVisible();
    await page.getByTestId("reader-bottom-tab-bookshelf").click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByTestId("bookshelf-page")).toBeVisible();
    expect(await readLocalAndRemoteLastReadAt(page)).toEqual({
      localLastReadAt: remoteProtectedIso,
      remoteLastReadAt: remoteProtectedIso,
    });

    // 経路C: 本棚 → 作品詳細 → 第1話へ再入室後、未操作で Android OS バックキー離脱（TR-06）
    await page.getByTestId("novel-card-select").first().click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    await page.getByTestId("detail-resume-button").click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );
    await expect(readerView).toBeVisible();
    expect(await triggerAppBackButton(page)).toBe(true);
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    expect(await readLocalAndRemoteLastReadAt(page)).toEqual({
      localLastReadAt: remoteProtectedIso,
      remoteLastReadAt: remoteProtectedIso,
    });
  });

  test("作品詳細画面（SCR-02）表示のまま60秒クールダウン経過後に画面ロックから復帰するとスクロール位置を維持したまましおり・既読表示が自動更新される", async ({
    page,
  }) => {
    // 1. 目次リストが確実にスクロール可能となるよう 20 話分の追加目次を投入して同期
    await seedCloudConnectedSampleNovel(page, 20);
    await page.goto(`/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}`);
    await waitForServicesReady(page);
    const resumeButton = page.getByTestId("detail-resume-button");
    await expect(resumeButton).toContainText("続きから読む（第1話）");
    await expect(page.getByTestId("episode-item")).toHaveCount(24);

    // 2. 目次リストをスクロール状態にする（AC-ND-28）
    const episodeListContainer = page.getByTestId("episode-list-container");
    const scrolledTop = await episodeListContainer.evaluate((el) => {
      el.scrollTop = 180;
      return el.scrollTop;
    });
    expect(scrolledTop).toBeGreaterThan(0);

    await installMockVisibilityClock(page);

    // 3. 他端末で第3話まで読み進めた状態をリモートへ設定（過去タイムライン内 T1 < T2 < T3 <= realNow）
    const newerIso = await page.evaluate(() =>
      new Date(Date.now() - 60_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 3,
      lastReadAtIso: newerIso,
      readChapterIndexes: [1, 2, 3],
    });

    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    // 4. ページリロードおよびスクロールリセットなしで SCR-02 上のしおり・既読表示が自動更新されること
    await expect(resumeButton).toContainText("続きから読む（第3話）", {
      timeout: 10000,
    });
    const thirdEpisode = page.getByTestId("episode-item").nth(2);
    await expect(
      thirdEpisode.getByTestId("episode-bookmark-badge"),
    ).toBeVisible();
    await expect(thirdEpisode.getByTestId("episode-read-badge")).toBeVisible();
    const preservedScrollTop = await episodeListContainer.evaluate(
      (el) => el.scrollTop,
    );
    expect(preservedScrollTop).toBe(scrolledTop);
  });

  test("本棚画面（SCR-01）表示のまま60秒クールダウン経過後に画面ロックから復帰するとローディング表示なしで読書進捗がサイレント自動更新される（AC-BS-13）", async ({
    page,
  }) => {
    await page.goto("/");
    await waitForServicesReady(page);
    const cardBookmark = page.getByTestId("novel-card-bookmark").first();
    const cardResume = page.getByTestId("novel-card-resume").first();
    await expect(cardBookmark).toContainText("しおり: 第1話");
    await expect(cardResume).toContainText("第1話から読む");
    await expect(page.getByTestId("bookshelf-loading")).not.toBeVisible();

    await installMockVisibilityClock(page);

    // サイレント更新（reloadNovels({ silent: true })）中にスピナーが一瞬でも描画されないことを監視
    await page.evaluate(() => {
      const win = window as MockTimeWindow;
      win.__yommyObservedBookshelfLoading = false;
      const observer = new MutationObserver(() => {
        if (document.querySelector('[data-testid="bookshelf-loading"]')) {
          win.__yommyObservedBookshelfLoading = true;
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });

    // 他端末で第3話まで読み進めた状態をリモートへ設定
    const newerIso = await page.evaluate(() =>
      new Date(Date.now() - 60_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 3,
      lastReadAtIso: newerIso,
      readChapterIndexes: [1, 2, 3],
    });

    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    await expect(cardBookmark).toContainText("しおり: 第3話", {
      timeout: 10000,
    });
    await expect(cardResume).toContainText("第3話から読む");

    const observedLoading = await page.evaluate(
      () => (window as MockTimeWindow).__yommyObservedBookshelfLoading ?? false,
    );
    expect(observedLoading).toBe(false);
  });
});

test.describe("SCN-05 (Issue #375): クラウド同期進捗率復元・Pull時話末繰り上げ・非競合更新", () => {
  test.setTimeout(60000);

  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await waitForServicesReady(page);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await waitForServicesReady(page);
  });

  test("他端末の途中進捗率（bookmarkScrollProgress）の Pull 復元およびリーダーページ再現", async ({
    page,
  }) => {
    // 1. クラウド連携済み作品（4話・初期しおり 第1話 progress=0）をシードして詳細画面（SCR-02）を開く
    await seedCloudConnectedSampleNovel(page);
    await page.goto(`/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}`);
    await waitForServicesReady(page);

    const resumeButton = page.getByTestId("detail-resume-button");
    await expect(resumeButton).toHaveText("続きから読む（第1話）");

    await installMockVisibilityClock(page);

    // 2. 他端末で第2話・進捗率 0.75 まで読み進めた状態をリモートに設定し、60秒クールダウン経過後（65秒後）の復帰 Pull を発火
    const remoteIso = await page.evaluate(() =>
      new Date(Date.now() - 60_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAtIso: remoteIso,
      readChapterIndexes: [1, 2],
    });

    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    await expect
      .poll(
        async () =>
          page.evaluate(async (novelId) => {
            const novel =
              await window.__yommyServices!.novelRepository.getNovelById(
                novelId,
              );
            return {
              bookmarkChapterIndex: novel?.bookmarkChapterIndex ?? null,
              bookmarkScrollProgress: novel?.bookmarkScrollProgress ?? -1,
              lastReadAt: novel?.lastReadAt ?? null,
            };
          }, SAMPLE_NOVEL_ID),
        { timeout: 10000 },
      )
      .toEqual({
        bookmarkChapterIndex: 2,
        bookmarkScrollProgress: 0.75,
        lastReadAt: remoteIso,
      });

    // 3. SCR-02 で「続きから読む（第2話）」へ自動更新された後、リーダーを開いて該当ページ位置が復元されること
    await expect(resumeButton).toHaveText("続きから読む（第2話）", {
      timeout: 10000,
    });
    await resumeButton.click();

    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/2$/,
    );
    const readerView = page.getByTestId("reader-view");
    await expect(readerView).toBeVisible();
    await expect(page.getByTestId("reader-chapter-title")).toHaveText(
      "第1話 見知らぬ空",
    );

    await expect
      .poll(
        async () =>
          readerView.evaluate((el) => {
            const total = Number(el.getAttribute("data-total-pages"));
            const current = Number(el.getAttribute("data-current-page"));
            const expected = Math.round(0.75 * (total - 1)) + 1;
            return {
              total,
              current,
              expected,
              ok:
                Number.isFinite(total) &&
                total > 1 &&
                current > 1 &&
                current === expected,
            };
          }),
        { timeout: 10000 },
      )
      .toMatchObject({ ok: true });

    const pageAttrs = await readerView.evaluate((el) => ({
      current: el.getAttribute("data-current-page"),
      total: el.getAttribute("data-total-pages"),
    }));
    await expect(page.getByTestId("reader-page-indicator")).toHaveText(
      `${pageAttrs.current} / ${pageAttrs.total}`,
    );

    // 4. 復元ページから右端20%タップで1ページ戻り（current - 1）、作品詳細へ戻って自動 Push 後のリモート進捗率一致を検証
    const currentPageNum = Number(pageAttrs.current);
    const totalPagesNum = Number(pageAttrs.total);
    expect(currentPageNum).toBeGreaterThan(1);
    const prevPageNum = currentPageNum - 1;
    const expectedUpdatedProgress = (prevPageNum - 1) / (totalPagesNum - 1);

    const readerBox = await readerView.boundingBox();
    expect(readerBox).not.toBeNull();
    if (readerBox) {
      await page.mouse.click(
        readerBox.x + readerBox.width * 0.85,
        readerBox.y + readerBox.height * 0.4,
      );
    }
    await expect(readerView).toHaveAttribute(
      "data-current-page",
      String(prevPageNum),
    );
    await expect(page.getByTestId("reader-page-indicator")).toHaveText(
      `${prevPageNum} / ${totalPagesNum}`,
    );

    await page.goBack();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );

    await expect
      .poll(
        async () =>
          page.evaluate(
            ({ novelId, expected }) => {
              const raw = localStorage.getItem("yommy_mock_gdrive_file");
              if (!raw) return null;
              const parsed = JSON.parse(raw) as {
                novels?: Record<
                  string,
                  {
                    bookmarkChapterIndex?: number | null;
                    bookmarkScrollProgress?: number;
                  }
                >;
              };
              const target = parsed?.novels?.[novelId];
              if (
                !target ||
                typeof target.bookmarkScrollProgress !== "number"
              ) {
                return null;
              }
              return {
                bookmarkChapterIndex: target.bookmarkChapterIndex ?? null,
                matchesExpectedProgress:
                  Math.abs(target.bookmarkScrollProgress - expected) < 1e-9,
              };
            },
            { novelId: SAMPLE_NOVEL_ID, expected: expectedUpdatedProgress },
          ),
        { timeout: 10000 },
      )
      .toEqual({
        bookmarkChapterIndex: 2,
        matchesExpectedProgress: true,
      });
  });

  test("他端末で旧最新話末尾（totalChapters=2, bookmark=2, progress=1.0）読了済み＋新着話あり時の Pull 自動進行＆lastReadAt 保持", async ({
    page,
  }) => {
    // 1. ローカルは既に4話目次を取得済み（しおり 第1話 progress=0, lastReadAt=30m前）の状態で SCR-02 を開く
    await seedCloudConnectedSampleNovel(page);
    await page.goto(`/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}`);
    await waitForServicesReady(page);

    const resumeButton = page.getByTestId("detail-resume-button");
    await expect(resumeButton).toHaveText("続きから読む（第1話）");
    const episodeItems = page.getByTestId("episode-item");
    await expect(episodeItems).toHaveCount(4);

    await installMockVisibilityClock(page);

    // 2. リモートは旧目次2話の最終話末尾（totalChapters=2, bookmark=2, progress=1.0, lastReadAt=新しい時刻）を保持
    const remoteIso = await page.evaluate(() =>
      new Date(Date.now() - 60_000).toISOString(),
    );
    await setMockRemoteState(page, {
      totalChapters: 2,
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 1.0,
      lastReadAtIso: remoteIso,
      readChapterIndexes: [1, 2],
    });

    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    // 3. mergeExistingNovel により第3話先頭へ自動進行し、SCR-02 のボタン・バッジ・DB の lastReadAt が整合すること
    await expect(resumeButton).toHaveText("続きから読む（第3話）", {
      timeout: 10000,
    });
    await expect(
      episodeItems.nth(1).getByTestId("episode-read-badge"),
    ).toBeVisible();
    await expect(
      episodeItems.nth(1).getByTestId("episode-bookmark-badge"),
    ).toHaveCount(0);
    await expect(
      episodeItems.nth(2).getByTestId("episode-bookmark-badge"),
    ).toBeVisible();
    await expect(
      episodeItems.nth(2).getByTestId("episode-read-badge"),
    ).toHaveCount(0);

    const existingMergeDb = await page.evaluate(async (novelId) => {
      const services = window.__yommyServices!;
      const novel = await services.novelRepository.getNovelById(novelId);
      const ch3 = await services.chapterRepository.getChapter(novelId, 3);
      return {
        bookmarkChapterIndex: novel?.bookmarkChapterIndex ?? null,
        bookmarkScrollProgress: novel?.bookmarkScrollProgress ?? -1,
        lastReadAt: novel?.lastReadAt ?? null,
        ch3IsRead: ch3?.isRead ?? null,
      };
    }, SAMPLE_NOVEL_ID);

    expect(existingMergeDb).toEqual({
      bookmarkChapterIndex: 3,
      bookmarkScrollProgress: 0,
      lastReadAt: remoteIso,
      ch3IsRead: false,
    });

    // 4. 新規端末からの初回 Pull（mergeNewNovel）でも同様に最新4話目次取得＋第3話先頭進行＋lastReadAt 維持が行われること
    await page.evaluate(() => {
      localStorage.removeItem("yommy_sqlite_db_backup");
    });
    await page.goto("/");
    await waitForServicesReady(page);

    const novelCard = page.getByTestId("novel-card").first();
    await expect(novelCard.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第3話",
      { timeout: 15000 },
    );
    await expect(novelCard.getByTestId("novel-card-resume")).toHaveText(
      "第3話から読む",
    );

    const newMergeDb = await page.evaluate(async (novelId) => {
      const services = window.__yommyServices!;
      const novel = await services.novelRepository.getNovelById(novelId);
      const ch3 = await services.chapterRepository.getChapter(novelId, 3);
      return {
        bookmarkChapterIndex: novel?.bookmarkChapterIndex ?? null,
        bookmarkScrollProgress: novel?.bookmarkScrollProgress ?? -1,
        lastReadAt: novel?.lastReadAt ?? null,
        ch3IsRead: ch3?.isRead ?? null,
      };
    }, SAMPLE_NOVEL_ID);

    expect(newMergeDb).toEqual({
      bookmarkChapterIndex: 3,
      bookmarkScrollProgress: 0,
      lastReadAt: remoteIso,
      ch3IsRead: false,
    });
  });

  test("リーダー閲覧中に lastReadAt 未更新の TOC 自動進行が Pull 経由で発生した場合に競合ダイアログが出ず総話数が更新されること", async ({
    page,
  }) => {
    // 1. 2話のみでシードし、第2話をキャッシュ済み・既読・末尾しおり（2, 1.0）・lastReadAt=30m前で同期
    const thirtyMinAgo = await page.evaluate(async (workUrl) => {
      const services = window.__yommyServices!;
      await services.cloudSyncBridge?.signIn();
      const nowIso = new Date().toISOString();
      const response = await services.httpClient.getHtml({ url: workUrl });
      const parser = services.parserRegistry.requireParser(workUrl);
      const parsedIndex = parser.parseNovelIndex(response.html, workUrl);
      const novelId = `${parsedIndex.siteType}:${parsedIndex.remoteWorkId}`;

      await services.novelRepository.upsertNovelWithToc(
        {
          ...parsedIndex,
          chapters: parsedIndex.chapters.slice(0, 2),
        },
        nowIso,
      );

      const ep2Res = await services.httpClient.getHtml({
        url: parsedIndex.chapters[1].url,
      });
      const parsedEp2 = parser.parseChapterContent(
        ep2Res.html,
        parsedIndex.chapters[1].url,
      );
      await services.chapterRepository.saveChapterBody(
        novelId,
        2,
        parsedEp2,
        nowIso,
      );
      await services.chapterRepository.markChapterRead(novelId, 1, true);
      await services.chapterRepository.markChapterRead(novelId, 2, true);
      await services.novelRepository.updateBookmark(novelId, 2, 1.0);

      const pastIso = new Date(Date.now() - 30 * 60_000).toISOString();
      await services.databaseAdapter.execute(
        "UPDATE novels SET last_read_at = ?, updated_at = ? WHERE id = ?",
        [pastIso, pastIso, novelId],
      );
      await services.syncEngine?.sync();
      return pastIso;
    }, SAMPLE_NOVEL_URL);

    // 2. 第2話をリーダーで開き、オーバーレイ上の話数インジケーター（全2話）を確認
    await page.goto(
      `/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}/chapters/2`,
    );
    await waitForServicesReady(page);
    await expect(page.getByTestId("reader-view")).toBeVisible();
    await expect(page.getByTestId("reader-chapter-title")).toHaveText(
      "第1話 見知らぬ空",
    );

    await page.getByTestId("reader-bottom-touch-zone").click();
    await expect(page.getByTestId("reader-bottom-overlay")).toHaveClass(
      /translate-y-0/,
    );
    const chapterIndicator = page.getByTestId("reader-chapter-indicator");
    const nextChapterBtn = page.getByTestId("reader-next-chapter");
    await expect(chapterIndicator).toHaveText("第 2 話 / 全 2 話");
    await expect(nextChapterBtn).toBeDisabled();

    await installMockVisibilityClock(page);

    // 3. リモートの lastReadAt は未更新（thirtyMinAgo のまま）で totalChapters のみ 4 に増えた状態で60秒クールダウン経過後（65秒後）の復帰 Pull を実行
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 1.0,
      totalChapters: 4,
      lastReadAtIso: thirtyMinAgo,
    });

    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    // 4. TOC 補完と DB しおり自動進行（2 -> 3, lastReadAt 保持）が行われても競合ダイアログが出ず、リーダー上の総話数（全4話）が更新されること
    await expect
      .poll(
        async () =>
          page.evaluate(async (novelId) => {
            const novel =
              await window.__yommyServices!.novelRepository.getNovelById(
                novelId,
              );
            return {
              totalChapters: novel?.totalChapters ?? 0,
              bookmarkChapterIndex: novel?.bookmarkChapterIndex ?? null,
              bookmarkScrollProgress: novel?.bookmarkScrollProgress ?? -1,
              lastReadAt: novel?.lastReadAt ?? null,
            };
          }, SAMPLE_NOVEL_ID),
        { timeout: 10000 },
      )
      .toEqual({
        totalChapters: 4,
        bookmarkChapterIndex: 3,
        bookmarkScrollProgress: 0,
        lastReadAt: thirtyMinAgo,
      });

    await expect(chapterIndicator).toHaveText("第 2 話 / 全 4 話", {
      timeout: 10000,
    });
    await expect(nextChapterBtn).toBeEnabled();
    await expect(
      page.getByTestId("bookmark-conflict-dialog"),
    ).not.toBeVisible();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/2$/,
    );
  });

  test("Push 時の buildMergedSyncNovels による話末しおり自動進行（ローカル第2話末尾・最新lastReadAt vs リモート4話構成）", async ({
    page,
  }) => {
    // 1. ローカルを2話構成・第2話末尾しおり（progress=1.0）・lastReadAt=T1 でシードし初回同期
    const timeline = await page.evaluate(async (workUrl) => {
      const services = window.__yommyServices!;
      const novelId = "kakuyomu:16817330658027210412";
      await services.cloudSyncBridge?.signIn();

      const nowIso = new Date().toISOString();
      const indexRes = await services.httpClient.getHtml({ url: workUrl });
      const parser = services.parserRegistry.requireParser(workUrl);
      const parsedIndex = parser.parseNovelIndex(indexRes.html, workUrl);

      await services.novelRepository.upsertNovelWithToc(
        {
          ...parsedIndex,
          chapters: parsedIndex.chapters.slice(0, 2),
        },
        nowIso,
      );
      await services.chapterRepository.markChapterRead(novelId, 1, true);
      await services.chapterRepository.markChapterRead(novelId, 2, true);
      await services.novelRepository.updateBookmark(novelId, 2, 1.0);

      const t1 = new Date(Date.now() - 60_000).toISOString();
      const t0 = new Date(Date.now() - 120_000).toISOString();
      await services.databaseAdapter.execute(
        "UPDATE novels SET last_read_at = ?, updated_at = ? WHERE id = ?",
        [t1, t1, novelId],
      );
      await services.syncEngine?.sync();
      return { t0, t1 };
    }, SAMPLE_NOVEL_URL);

    // 2. 本棚画面をリロードして初回マウント同期を完了させ、第2話末尾しおり表示を確認
    await page.reload();
    await waitForServicesReady(page);
    await expect(page.getByTestId("novel-card")).toHaveCount(1);
    await expect(page.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第2話",
    );
    await page.evaluate(async () => {
      await window.__yommyServices!.syncEngine?.sync();
    });

    // 3. リモートを「4話構成・第1話先頭しおり・より古い時刻 T0」へ差し替え
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 1,
      bookmarkScrollProgress: 0,
      totalChapters: 4,
      lastReadAtIso: timeline.t0,
    });

    // 4. お気に入りトグル操作で notifyChanged() -> 2.5秒 auto-push（push のみ）を発火
    const favButton = page.getByTestId("novel-card-favorite-button");
    await favButton.click();
    await expect(favButton).toHaveAttribute("aria-pressed", "true");

    // 5. Push 後のリモートペイロード（yommy_mock_gdrive_file）で totalChapters=4, bookmarkChapterIndex=3, progress=0, lastReadAt=T1 へ自動進行していること
    await expect
      .poll(
        async () =>
          page.evaluate((novelId) => {
            const raw = localStorage.getItem("yommy_mock_gdrive_file");
            if (!raw) return null;
            const parsed = JSON.parse(raw) as {
              novels?: Record<
                string,
                {
                  totalChapters?: number;
                  bookmarkChapterIndex?: number | null;
                  bookmarkScrollProgress?: number;
                  lastReadAt?: string | null;
                  isFavorite?: number;
                }
              >;
            };
            const target = parsed?.novels?.[novelId];
            if (!target || target.isFavorite !== 1) return null;
            return {
              totalChapters: target.totalChapters ?? 0,
              bookmarkChapterIndex: target.bookmarkChapterIndex ?? null,
              bookmarkScrollProgress: target.bookmarkScrollProgress ?? -1,
              lastReadAt: target.lastReadAt ?? null,
              isFavorite: target.isFavorite,
            };
          }, SAMPLE_NOVEL_ID),
        { timeout: 10000 },
      )
      .toEqual({
        totalChapters: 4,
        bookmarkChapterIndex: 3,
        bookmarkScrollProgress: 0,
        lastReadAt: timeline.t1,
        isFavorite: 1,
      });
  });
});

test.describe("SCN-05 (Issue #418): 同期前読書開始時の進捗競合ダイアログ・閾値判定・統一自動Pull・終了Pushフラッシュ", () => {
  test.setTimeout(60000);

  test.beforeEach(async ({ page }) => {
    await installSyncBridgeSpyInitScript(page);
    await page.goto("/");
    await waitForServicesReady(page);
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.reload();
    await waitForServicesReady(page);
    await seedCloudConnectedSampleNovel(page);
  });

  test("起動直後（初期Pull完了前）に別話・途中進捗ありの作品を開いてもリモート上書きされず、Pull完了後の「移動する」で対象話と進捗率が復元される", async ({
    page,
  }) => {
    // 1. スマホローカルを未読（bookmark=null, last_read_at=null）とし、
    //    他端末（タブレット）が第2話・進捗率 0.75 まで読み進めた状態をリモートへ設定
    //    （初期ロードで updateBookmark(1, 0) / notifyChanged() が実際に発火し得る条件で保護を実質検証: No. 605）
    await page.evaluate(async (novelId) => {
      await window.__yommyServices!.databaseAdapter.execute(
        "UPDATE novels SET bookmark_chapter_index = NULL, bookmark_scroll_progress = 0, last_read_at = NULL WHERE id = ?",
        [novelId],
      );
    }, SAMPLE_NOVEL_ID);
    const tabletReadAt = await page.evaluate(() =>
      new Date(Date.now() - 60_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAtIso: tabletReadAt,
      readChapterIndexes: [1, 2],
    });

    // 2. 起動直後の初期 Pull を Promise ラッチで停止させて本棚を開く
    await page.evaluate(() => {
      sessionStorage.setItem("__yommy_latch_next_pull", "1");
    });
    await page.goto("/");
    await waitForServicesReady(page);

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as SpyWindow).__yommySyncSpy?.pullLatched ?? false,
        ),
      )
      .toBe(true);

    // 3. 初期 Pull 未完了のまま作品詳細 → 第1話リーダー画面（SCR-03）を開く
    const pushCountBeforeOpen = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pushCount ?? 0,
    );
    await page.getByTestId("novel-card-select").first().click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    await page.getByTestId("episode-item").first().click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );
    const readerView = page.getByTestId("reader-view");
    await expect(readerView).toBeVisible();

    // 4. 初期ロードでリモートしおりが上書きされていないこと（Push 未発生＆リモート値維持）
    const midState = await page.evaluate(() => {
      const spy = (window as SpyWindow).__yommySyncSpy;
      const raw = localStorage.getItem("yommy_mock_gdrive_file");
      const parsed = raw
        ? (JSON.parse(raw) as {
            novels?: Record<
              string,
              {
                bookmarkChapterIndex: number | null;
                bookmarkScrollProgress?: number;
                lastReadAt: string | null;
              }
            >;
          })
        : null;
      return {
        pushCount: spy?.pushCount ?? 0,
        pullLatched: spy?.pullLatched ?? false,
        remote: parsed?.novels?.["kakuyomu:16817330658027210412"] ?? null,
      };
    });
    expect(midState.pullLatched).toBe(true);
    expect(midState.pushCount).toBe(pushCountBeforeOpen);
    expect(midState.remote).toMatchObject({
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAt: tabletReadAt,
    });

    // 5. 初期 Pull ラッチを解放すると BookmarkConflictDialog が表示され、
    //    初期ロードで notifyChanged() が積まれていても Trailing Push 完了後にリモートしおりが保持されること（No. 605）
    await page.evaluate(() => {
      (window as SpyWindow).__yommySyncSpy?.releasePull?.();
    });

    const dialog = page.getByTestId("bookmark-conflict-dialog");
    await expect(dialog).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("bookmark-conflict-message")).toContainText(
      "第2話（75%）",
    );
    await expect(page.getByTestId("bookmark-conflict-message")).toContainText(
      "第1話（0%）",
    );

    // Trailing Push が実行された後でも Drive 上のリモートしおり（第2話・0.75・tabletReadAt）が上書きされず維持されること
    await expect
      .poll(
        () =>
          page.evaluate(
            (prevPushCount) =>
              ((window as SpyWindow).__yommySyncSpy?.pushCount ?? 0) >
              prevPushCount,
            pushCountBeforeOpen,
          ),
        { timeout: 10000 },
      )
      .toBe(true);

    const remoteAfterTrailingPush = await page.evaluate(() => {
      const raw = localStorage.getItem("yommy_mock_gdrive_file");
      const parsed = raw
        ? (JSON.parse(raw) as {
            novels?: Record<
              string,
              {
                bookmarkChapterIndex: number | null;
                bookmarkScrollProgress?: number;
                lastReadAt: string | null;
              }
            >;
          })
        : null;
      return parsed?.novels?.["kakuyomu:16817330658027210412"] ?? null;
    });
    expect(remoteAfterTrailingPush).toMatchObject({
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAt: tabletReadAt,
    });

    // 6. 「第2話（75%）へ移動する」選択で第2話・途中進捗率（0.75）および該当ページ位置が復元されること
    const moveButton = page.getByTestId("bookmark-conflict-move-button");
    await expect(moveButton).toHaveText("第2話（75%）へ移動する");
    await moveButton.click();

    await expect(dialog).not.toBeVisible();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/2$/,
    );
    await expect
      .poll(
        async () =>
          readerView.evaluate((el) => {
            const total = Number(el.getAttribute("data-total-pages"));
            const current = Number(el.getAttribute("data-current-page"));
            const expected = Math.round(0.75 * (total - 1)) + 1;
            return {
              ok: Number.isFinite(total) && total > 1 && current === expected,
              total,
              current,
              expected,
            };
          }),
        { timeout: 10000 },
      )
      .toMatchObject({ ok: true });

    const movedDb = await page.evaluate(async (novelId) => {
      const novel =
        await window.__yommyServices!.novelRepository.getNovelById(novelId);
      return {
        bookmarkChapterIndex: novel?.bookmarkChapterIndex ?? null,
        bookmarkScrollProgress: novel?.bookmarkScrollProgress ?? -1,
        lastReadAt: novel?.lastReadAt ?? null,
      };
    }, SAMPLE_NOVEL_ID);
    expect(movedDb).toEqual({
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAt: tabletReadAt,
    });
  });

  test("起動直後（初期Pull完了前）の競合ダイアログで「そのまま読む」を選択するとスマホ位置が維持され Drive へ Push される", async ({
    page,
  }) => {
    const tabletReadAt = await page.evaluate(() =>
      new Date(Date.now() - 60_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 3,
      bookmarkScrollProgress: 0.4,
      lastReadAtIso: tabletReadAt,
      readChapterIndexes: [1, 2, 3],
    });

    await page.evaluate(() => {
      sessionStorage.setItem("__yommy_latch_next_pull", "1");
    });
    await page.goto(
      `/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}/chapters/1`,
    );
    await waitForServicesReady(page);
    await expect(page.getByTestId("reader-view")).toBeVisible();

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as SpyWindow).__yommySyncSpy?.pullLatched ?? false,
        ),
      )
      .toBe(true);

    await page.evaluate(() => {
      (window as SpyWindow).__yommySyncSpy?.releasePull?.();
    });

    const dialog = page.getByTestId("bookmark-conflict-dialog");
    await expect(dialog).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("bookmark-conflict-message")).toContainText(
      "第3話（40%）",
    );

    const keepButton = page.getByTestId("bookmark-conflict-keep-button");
    await expect(keepButton).toHaveText("第1話（0%）のまま読む");
    await keepButton.click();

    await expect(dialog).not.toBeVisible();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );

    await expect
      .poll(
        async () =>
          page.evaluate(
            ({ novelId, prevRemoteIso }) => {
              const raw = localStorage.getItem("yommy_mock_gdrive_file");
              if (!raw) return null;
              const parsed = JSON.parse(raw) as {
                novels?: Record<
                  string,
                  {
                    bookmarkChapterIndex: number | null;
                    bookmarkScrollProgress?: number;
                    lastReadAt: string | null;
                  }
                >;
              };
              const target = parsed.novels?.[novelId];
              if (!target || !target.lastReadAt) return null;
              return {
                bookmarkChapterIndex: target.bookmarkChapterIndex,
                bookmarkScrollProgress: target.bookmarkScrollProgress,
                isNewer:
                  Date.parse(target.lastReadAt) > Date.parse(prevRemoteIso),
              };
            },
            { novelId: SAMPLE_NOVEL_ID, prevRemoteIso: tabletReadAt },
          ),
        { timeout: 10000 },
      )
      .toEqual({
        bookmarkChapterIndex: 1,
        bookmarkScrollProgress: 0,
        isNewer: true,
      });
  });

  test("同一話数内の進捗ズレ閾値（>=20%かつpaged時>=2ページ差でダイアログ表示、15%差および1ページ差はサイレント自動適用）が機能する", async ({
    page,
  }) => {
    // 1. 第2話のしおりを 0 でシードし、スマホ相当ビューポート（390x844）でリーダー（実効 paged モード・複数ページ）を開く
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(async (novelId) => {
      const services = window.__yommyServices!;
      await services.novelRepository.updateBookmark(novelId, 2, 0);
      const past = new Date(Date.now() - 30 * 60_000).toISOString();
      await services.databaseAdapter.execute(
        "UPDATE novels SET last_read_at = ?, updated_at = ? WHERE id = ?",
        [past, past, novelId],
      );
      await services.syncEngine?.sync();
    }, SAMPLE_NOVEL_ID);

    await page.goto(
      `/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}/chapters/2`,
    );
    await waitForServicesReady(page);
    const readerView = page.getByTestId("reader-view");
    await expect(readerView).toBeVisible();
    await expect(readerView).toHaveAttribute(
      "data-effective-paging-mode",
      "paged",
    );
    await expect
      .poll(async () =>
        Number(await readerView.getAttribute("data-total-pages")),
      )
      .toBeGreaterThanOrEqual(4);

    const totalPages = Number(
      await readerView.getAttribute("data-total-pages"),
    );

    await installMockVisibilityClock(page);

    // 2. 進捗差 < 20%（0.15）はダイアログ非表示でサイレント自動適用されること
    const iso15 = await page.evaluate(() =>
      new Date(Date.now() - 120_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.15,
      lastReadAtIso: iso15,
    });
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    await expect
      .poll(async () =>
        page.evaluate(async (novelId) => {
          const novel =
            await window.__yommyServices!.novelRepository.getNovelById(novelId);
          return {
            progress: novel?.bookmarkScrollProgress ?? -1,
            lastReadAt: novel?.lastReadAt ?? null,
          };
        }, SAMPLE_NOVEL_ID),
      )
      .toEqual({ progress: 0.15, lastReadAt: iso15 });
    const expectedPage15 = Math.round(0.15 * (totalPages - 1)) + 1;
    await expect(readerView).toHaveAttribute(
      "data-current-page",
      String(expectedPage15),
    );
    await expect(
      page.getByTestId("bookmark-conflict-dialog"),
    ).not.toBeVisible();

    // 3. 進捗差 >= 20% かつ paged ページ差 >= 2（0.15 -> 0.9）はダイアログ表示（第2話 Yページ目（Z%））＋ in-place 移動復元されること
    await advanceMockClock(page, 10_000);
    const currentPageAfter15 = Number(
      await readerView.getAttribute("data-current-page"),
    );
    const remoteProgressHigh = 0.9;
    const expectedRemotePageHigh =
      Math.round(remoteProgressHigh * (totalPages - 1)) + 1;
    expect(
      Math.abs(expectedRemotePageHigh - currentPageAfter15),
    ).toBeGreaterThanOrEqual(2);

    const isoHigh = await page.evaluate(() =>
      new Date(Date.now() - 90_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: remoteProgressHigh,
      lastReadAtIso: isoHigh,
    });
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    const dialog = page.getByTestId("bookmark-conflict-dialog");
    await expect(dialog).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("bookmark-conflict-message")).toContainText(
      `第2話 ${expectedRemotePageHigh}ページ目（90%）`,
    );

    await page.getByTestId("bookmark-conflict-move-button").click();
    await expect(dialog).not.toBeVisible();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/2$/,
    );
    await expect(readerView).toHaveAttribute(
      "data-current-page",
      String(expectedRemotePageHigh),
    );

    // 4. paged 時にページ差が 1 ページのみ（進捗差 >= 20% 境界含む: デスクトップ 1280x720 で totalPages <= 6）ならダイアログ非表示でサイレント自動適用されること
    await page.setViewportSize({ width: 1280, height: 720 });
    const resetPastIso = await page.evaluate(async (novelId) => {
      const services = window.__yommyServices!;
      const past = new Date(Date.now() - 30 * 60_000).toISOString();
      await services.novelRepository.updateBookmark(novelId, 2, 0);
      await services.databaseAdapter.execute(
        "UPDATE novels SET last_read_at = ?, updated_at = ? WHERE id = ?",
        [past, past, novelId],
      );
      return past;
    }, SAMPLE_NOVEL_ID);
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0,
      lastReadAtIso: resetPastIso,
    });

    await page.goto(
      `/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}/chapters/2`,
    );
    await waitForServicesReady(page);
    await expect(readerView).toBeVisible();
    await expect(readerView).toHaveAttribute(
      "data-effective-paging-mode",
      "paged",
    );
    await expect(readerView).toHaveAttribute("data-current-page", "1");
    await expect
      .poll(async () =>
        Number(await readerView.getAttribute("data-total-pages")),
      )
      .toBeGreaterThanOrEqual(2);

    const updatedTotalPages = Number(
      await readerView.getAttribute("data-total-pages"),
    );
    expect(updatedTotalPages).toBeLessThanOrEqual(6);
    const onePageStepProgress = 1 / (updatedTotalPages - 1);
    expect(onePageStepProgress).toBeGreaterThanOrEqual(0.2);
    await installMockVisibilityClock(page);

    const isoOnePageFresh = await page.evaluate(() =>
      new Date(Date.now() - 30_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: onePageStepProgress,
      lastReadAtIso: isoOnePageFresh,
    });
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    await expect
      .poll(async () =>
        page.evaluate(async (novelId) => {
          const novel =
            await window.__yommyServices!.novelRepository.getNovelById(novelId);
          return {
            progress: novel?.bookmarkScrollProgress ?? -1,
            lastReadAt: novel?.lastReadAt ?? null,
          };
        }, SAMPLE_NOVEL_ID),
      )
      .toEqual({
        progress: onePageStepProgress,
        lastReadAt: isoOnePageFresh,
      });
    await expect(
      page.getByTestId("bookmark-conflict-dialog"),
    ).not.toBeVisible();
  });

  test("アプリルート統一自動Pullにより画面往復で重複Pullが発生せず、visible復帰30秒で非発動・65秒で発動する", async ({
    page,
  }) => {
    // 1. 本棚起動と初回自動 Pull 完了を待機
    await page.goto("/");
    await waitForServicesReady(page);
    await waitForStartupAutoPullSettled(page);

    const pullCountAfterStartup = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pullCount ?? 0,
    );
    expect(pullCountAfterStartup).toBe(1);

    // 2. 本棚 ↔ 設定 ↔ 本棚 ↔ 作品詳細 ↔ リーダー ↔ 作品詳細 ↔ 本棚 の画面往復で重複 Pull が発生しないこと
    await page.getByTestId("tab-settings").click();
    await expect(page).toHaveURL("/settings");
    await page.getByTestId("tab-bookshelf").click();
    await expect(page).toHaveURL("/");
    await page.getByTestId("novel-card-select").first().click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    await page.getByTestId("episode-item").first().click();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/1$/,
    );
    await expect(page.getByTestId("reader-view")).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412$/,
    );
    await page.goBack();
    await expect(page).toHaveURL("/");

    // getAuthState() 解決・マイクロタスク消化後に重複 Pull 非発生を厳密検証（No. 608）
    await waitForSyncAuthChecksSettled(page);
    const pullCountAfterNavigation = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pullCount ?? 0,
    );
    expect(pullCountAfterNavigation).toBe(pullCountAfterStartup);

    // 3. 仮想時計を導入し、lastPullCompletedAt を仮想時計タイムラインへ揃える
    await installMockVisibilityClock(page);
    const pullCountBeforeCooldown = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pullCount ?? 0,
    );

    const newerIso = await page.evaluate(() =>
      new Date(Date.now() - 60_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 3,
      lastReadAtIso: newerIso,
      readChapterIndexes: [1, 2, 3],
    });

    // 4. 30 秒（< 60 秒クールダウン）の visible 復帰では Pull が発動しないこと
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 30_000);
    await waitForSyncAuthChecksSettled(page);
    await expect(page.getByTestId("novel-card-bookmark").first()).toHaveText(
      "しおり: 第1話",
    );
    const pullCountAt30s = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pullCount ?? 0,
    );
    expect(pullCountAt30s).toBe(pullCountBeforeCooldown);

    // 5. さらに 35 秒経過（累計 65 秒 >= 60 秒）した visible 復帰で自動 Pull が発動し本棚が更新されること
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 35_000);
    await expect(page.getByTestId("novel-card-bookmark").first()).toHaveText(
      "しおり: 第3話",
      { timeout: 10000 },
    );
    const pullCountAt65s = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pullCount ?? 0,
    );
    expect(pullCountAt65s).toBe(pullCountBeforeCooldown + 1);
  });

  test("hidden移行時の保留しおり＋Push即時フラッシュ、およびTR-13本棚2回バックキー終了時のPushフラッシュと2000msタイムアウト保護が機能する", async ({
    page,
  }) => {
    // 1. リーダーで第2話ページ送り直後に hidden 移行すると保留しおり保存＋デバウンス Push が即座にフラッシュ送信されること
    //    （仮想時計 -20m より前の 30m 前タイムスタンプで第2話先頭しおりを同期し、単調増加タイムラインを維持する）
    await page.evaluate(async (novelId) => {
      const services = window.__yommyServices!;
      await services.novelRepository.updateBookmark(novelId, 2, 0);
      const past = new Date(Date.now() - 30 * 60_000).toISOString();
      await services.databaseAdapter.execute(
        "UPDATE novels SET last_read_at = ?, updated_at = ? WHERE id = ?",
        [past, past, novelId],
      );
      await services.syncEngine?.sync();
    }, SAMPLE_NOVEL_ID);
    await page.goto(
      `/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}/chapters/2`,
    );
    await waitForServicesReady(page);
    const readerView = page.getByTestId("reader-view");
    await expect(readerView).toBeVisible();
    await expect(readerView).toHaveAttribute("data-current-page", "1");
    await expect
      .poll(async () =>
        Number(await readerView.getAttribute("data-total-pages")),
      )
      .toBeGreaterThanOrEqual(2);

    // R1-20: ページ操作前に起動時 Pull 完了待機＋仮想時計導入＋ベースライン Pull を同期し、
    //        初期第2話オープン由来の保留 Push 競合を排除してから hidden フラッシュを検証する
    await installMockVisibilityClock(page);

    const pushCountBeforeHidden = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pushCount ?? 0,
    );
    const readerBox = await readerView.boundingBox();
    expect(readerBox).not.toBeNull();
    if (readerBox) {
      await page.mouse.click(
        readerBox.x + readerBox.width * 0.1,
        readerBox.y + readerBox.height * 0.4,
      );
    }
    await expect(readerView).toHaveAttribute("data-current-page", "2");

    await triggerVisibilityChange(page, "hidden");

    // 2.5秒デバウンスを待たず 1500ms 以内にリモートへ Push 反映されること
    await expect
      .poll(
        async () =>
          page.evaluate(
            ({ novelId, prevPushCount }) => {
              const spy = (window as SpyWindow).__yommySyncSpy;
              const raw = localStorage.getItem("yommy_mock_gdrive_file");
              const parsed = raw
                ? (JSON.parse(raw) as {
                    novels?: Record<
                      string,
                      {
                        bookmarkChapterIndex: number | null;
                        bookmarkScrollProgress?: number;
                      }
                    >;
                  })
                : null;
              const novel = parsed?.novels?.[novelId];
              return {
                pushed: (spy?.pushCount ?? 0) > prevPushCount,
                chapter: novel?.bookmarkChapterIndex ?? null,
                hasProgress: (novel?.bookmarkScrollProgress ?? 0) > 0,
              };
            },
            { novelId: SAMPLE_NOVEL_ID, prevPushCount: pushCountBeforeHidden },
          ),
        { timeout: 1500 },
      )
      .toEqual({ pushed: true, chapter: 2, hasProgress: true });

    // 2. 本棚での TR-13 2回バックキー終了時に未送信 Push がフラッシュ送信されてから exitApp() が呼ばれること
    await triggerVisibilityChange(page, "visible");
    await page.goto("/");
    await waitForServicesReady(page);
    await expect(page.getByTestId("bookshelf-page")).toBeVisible();
    // R1-21: 起動時自動 Pull の完了を待機して Trailing Push 競合・偽陽性を排除する
    await waitForStartupAutoPullSettled(page);

    await page.evaluate(() => {
      const bridge = (
        window as unknown as { __yommyAppBridge?: { exitAppCount: number } }
      ).__yommyAppBridge;
      if (bridge) {
        bridge.exitAppCount = 0;
      }
    });
    const pushCountBeforeExit = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pushCount ?? 0,
    );

    // お気に入りトグル（2.5秒デバウンス未送信状態）
    const favButton = page.getByTestId("novel-card-favorite-button").first();
    await favButton.click();
    await expect(favButton).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(() =>
        page.evaluate(async (novelId) => {
          const novel =
            await window.__yommyServices!.novelRepository.getNovelById(novelId);
          return novel?.isFavorite ?? null;
        }, SAMPLE_NOVEL_ID),
      )
      .toBe(true);

    // R1-21: バックキー押下直前に自動 Push がまだ走っていないことをアサート
    const pushCountJustBeforeExit = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pushCount ?? 0,
    );
    expect(pushCountJustBeforeExit).toBe(pushCountBeforeExit);

    // 2回バックキー押下
    expect(await triggerAppBackButton(page)).toBe(true);
    await expect(page.getByTestId("exit-app-toast")).toBeVisible();
    expect(await triggerAppBackButton(page)).toBe(true);

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __yommyAppBridge?: { exitAppCount: number };
              }
            ).__yommyAppBridge?.exitAppCount ?? 0,
        ),
      )
      .toBe(1);

    const exitResult = await page.evaluate(
      ({ novelId, prevPushCount }) => {
        const spy = (window as SpyWindow).__yommySyncSpy;
        const raw = localStorage.getItem("yommy_mock_gdrive_file");
        const parsed = raw
          ? (JSON.parse(raw) as {
              novels?: Record<string, { isFavorite?: number }>;
            })
          : null;
        return {
          pushed: (spy?.pushCount ?? 0) > prevPushCount,
          remoteFavorite: parsed?.novels?.[novelId]?.isFavorite ?? -1,
        };
      },
      { novelId: SAMPLE_NOVEL_ID, prevPushCount: pushCountBeforeExit },
    );
    expect(exitResult).toEqual({ pushed: true, remoteFavorite: 1 });

    // 3. Drive pushFile がハングしても最大 2000ms（タイムアウト保護）以内に exitApp() が完了すること
    await page.goto("/");
    await waitForServicesReady(page);
    await expect(page.getByTestId("bookshelf-page")).toBeVisible();
    // R1-21: 起動時自動 Pull の完了を待機して Trailing Push 競合・偽陽性を排除する
    await waitForStartupAutoPullSettled(page);

    await page.evaluate(() => {
      const spy = (window as SpyWindow).__yommySyncSpy!;
      spy.hangNextPush = true;
      spy.pushHungStarted = false;
      const bridge = (
        window as unknown as { __yommyAppBridge?: { exitAppCount: number } }
      ).__yommyAppBridge;
      if (bridge) {
        bridge.exitAppCount = 0;
      }
    });

    // お気に入りトグル完了（setFavorite + notifyChanged() 呼び出し完了）を確実に待機してから2回バックキー終了を発火（No. 606）
    const hangFavButton = page
      .getByTestId("novel-card-favorite-button")
      .first();
    await expect(hangFavButton).toHaveAttribute("aria-pressed", "true");
    await hangFavButton.click();
    await expect(hangFavButton).toHaveAttribute("aria-pressed", "false");
    await expect
      .poll(() =>
        page.evaluate(async (novelId) => {
          const novel =
            await window.__yommyServices!.novelRepository.getNovelById(novelId);
          return novel?.isFavorite ?? null;
        }, SAMPLE_NOVEL_ID),
      )
      .toBe(false);

    // R1-21: バックキー押下直前にハング Push がまだ開始していないことをアサート
    const pushHungBeforeExit = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pushHungStarted ?? false,
    );
    expect(pushHungBeforeExit).toBe(false);

    const hangTiming = await page.evaluate(async () => {
      const appBridge = (
        window as unknown as {
          __yommyAppBridge: {
            triggerBackButton: () => Promise<void>;
            exitAppCount: number;
          };
        }
      ).__yommyAppBridge;
      await appBridge.triggerBackButton();
      const start = performance.now();
      await appBridge.triggerBackButton();
      const elapsedMs = performance.now() - start;
      const spy = (window as SpyWindow).__yommySyncSpy!;
      const hungStarted = spy.pushHungStarted;
      spy.releaseHungPush?.();
      return {
        exitAppCount: appBridge.exitAppCount,
        elapsedMs,
        hungStarted,
      };
    });

    expect(hangTiming.hungStarted).toBe(true);
    expect(hangTiming.exitAppCount).toBe(1);
    expect(hangTiming.elapsedMs).toBeGreaterThanOrEqual(1900);
    expect(hangTiming.elapsedMs).toBeLessThan(3500);
  });

  test("2段階 pullAndMerge() の Stage 2 HTTP 保留中に既存作品の Stage 1 更新が SQLite・UI へ先行反映され、ラッチ解放後に Stage 2 新規作品が完了する（R1-30）", async ({
    page,
  }) => {
    interface Stage2LatchWindow extends SpyWindow {
      __yommyStage2LatchStarted?: boolean;
      __yommyStage2Release?: (() => void) | null;
      __yommyStage2PullFinished?: boolean;
    }

    // 1. 本棚起動（既存カクヨム 1 作品・第1話・お気に入り OFF）と初回自動 Pull 完了を待機
    await page.goto("/");
    await waitForServicesReady(page);
    await waitForStartupAutoPullSettled(page);

    const novelCards = page.getByTestId("novel-card");
    await expect(novelCards).toHaveCount(1);
    await expect(
      novelCards.first().getByTestId("novel-card-bookmark"),
    ).toHaveText("しおり: 第1話");
    await expect(
      novelCards.first().getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "false");

    // 2. 新規リモート作品（narou:n9669bk）の Stage 2 HTTP 取得を Promise ラッチで保留し、
    //    リモート同期 JSON へ「既存カクヨム更新（第3話・0.5・お気に入り ON）」＋「新規なろう作品」を設定
    const narouNovelId = "narou:n9669bk";
    const narouWorkUrl = "https://ncode.syosetu.com/n9669bk/";
    const stage1Iso = await page.evaluate(
      async ({ existingNovelId, newNovelId, newWorkUrl }) => {
        const services = window.__yommyServices!;
        const win = window as Stage2LatchWindow;

        // 先に既存のデフォルト応答 HTML を確保してから Promise ラッチで上書きする
        const originalPage1Res = await services.httpClient.getHtml({
          url: newWorkUrl,
        });
        win.__yommyStage2LatchStarted = false;
        win.__yommyStage2Release = null;
        win.__yommyStage2PullFinished = false;

        const client = services.httpClient as unknown as MockHttpClientHandle;
        client.setResponse(newWorkUrl, async (options) => {
          win.__yommyStage2LatchStarted = true;
          await new Promise<void>((resolve) => {
            win.__yommyStage2Release = () => {
              win.__yommyStage2Release = null;
              resolve();
            };
          });
          return {
            status: 200,
            url: options.url,
            headers: {},
            html: originalPage1Res.html,
          };
        });

        const t1 = new Date(Date.now() - 60_000).toISOString();
        const raw = localStorage.getItem("yommy_mock_gdrive_file");
        if (!raw) throw new Error("yommy_mock_gdrive_file is missing");
        const parsed = JSON.parse(raw) as {
          version: number;
          lastSyncedAt: string;
          novels: Record<string, Record<string, unknown>>;
          deletedNovels: Record<string, string>;
        };
        const chapters =
          await services.chapterRepository.listChaptersByNovelId(
            existingNovelId,
          );
        const existing = parsed.novels[existingNovelId];
        existing.bookmarkChapterIndex = 3;
        existing.bookmarkScrollProgress = 0.5;
        existing.isFavorite = 1;
        existing.lastReadAt = t1;
        existing.updatedAt = t1;
        existing.readChapterIds = chapters
          .filter((ch) => ch.chapterIndex <= 3)
          .map((ch) => ch.remoteChapterId);

        parsed.novels[newNovelId] = {
          id: newNovelId,
          siteType: "narou",
          remoteWorkId: "n9669bk",
          canonicalUrl: newWorkUrl,
          title: "無職転生 - 異世界行ったら本気だす",
          author: "理不尽な孫の手",
          synopsis: "なろう複数ページ目次作品",
          totalChapters: 5,
          isFavorite: 1,
          hasNewUpdate: 0,
          latestEpisodePublishedAt: null,
          bookmarkChapterIndex: 4,
          bookmarkScrollProgress: 0.25,
          lastReadAt: t1,
          readChapterIds: ["4"],
          createdAt: t1,
          updatedAt: t1,
        };
        parsed.lastSyncedAt = t1;
        localStorage.setItem("yommy_mock_gdrive_file", JSON.stringify(parsed));
        return t1;
      },
      {
        existingNovelId: SAMPLE_NOVEL_ID,
        newNovelId: narouNovelId,
        newWorkUrl: narouWorkUrl,
      },
    );

    // 3. pullAndMerge() を非同期開始し、Stage 2 HTTP 取得がラッチ到達するまで待機
    await page.evaluate(() => {
      const win = window as Stage2LatchWindow;
      win.__yommyStage2PullFinished = false;
      void window.__yommyServices!.syncEngine!.pullAndMerge().then(() => {
        win.__yommyStage2PullFinished = true;
      });
    });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as Stage2LatchWindow).__yommyStage2LatchStarted ?? false,
        ),
      )
      .toBe(true);

    // 4. ラッチ解放前（Stage 2 未完了のまま）に既存作品の更新がローカル SQLite および本棚 UI へ先行反映されていること
    const midDbState = await page.evaluate(
      async ({ existingNovelId, newNovelId }) => {
        const services = window.__yommyServices!;
        const win = window as Stage2LatchWindow;
        const existing =
          await services.novelRepository.getNovelById(existingNovelId);
        const added = await services.novelRepository.getNovelById(newNovelId);
        return {
          pullFinished: win.__yommyStage2PullFinished ?? false,
          existing: existing
            ? {
                bookmarkChapterIndex: existing.bookmarkChapterIndex,
                bookmarkScrollProgress: existing.bookmarkScrollProgress,
                isFavorite: existing.isFavorite,
                lastReadAt: existing.lastReadAt,
                updatedAt: existing.updatedAt,
              }
            : null,
          addedExists: added !== null,
        };
      },
      { existingNovelId: SAMPLE_NOVEL_ID, newNovelId: narouNovelId },
    );
    expect(midDbState).toEqual({
      pullFinished: false,
      existing: {
        bookmarkChapterIndex: 3,
        bookmarkScrollProgress: 0.5,
        isFavorite: true,
        lastReadAt: stage1Iso,
        updatedAt: stage1Iso,
      },
      addedExists: false,
    });

    await expect(novelCards).toHaveCount(1);
    const kakuyomuCard = page.locator('[data-testid="novel-card"]', {
      hasText: "境界迷宮と異界の魔術師",
    });
    await expect(kakuyomuCard.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第3話",
    );
    await expect(
      kakuyomuCard.getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      await page.evaluate(
        () => (window as Stage2LatchWindow).__yommyStage2PullFinished ?? false,
      ),
    ).toBe(false);

    // 5. Stage 2 ラッチ解放後、新規作品（全 5 話）が SQLite・UI 双方へ補完完了すること
    await page.evaluate(() => {
      (window as Stage2LatchWindow).__yommyStage2Release?.();
    });

    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as Stage2LatchWindow).__yommyStage2PullFinished ?? false,
          ),
        { timeout: 10000 },
      )
      .toBe(true);

    await expect(novelCards).toHaveCount(2, { timeout: 10000 });
    const narouCard = page.locator('[data-testid="novel-card"]', {
      hasText: "無職転生 - 異世界行ったら本気だす",
    });
    await expect(narouCard).toBeVisible();
    await expect(narouCard.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第4話",
    );
    await expect(
      narouCard.getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "true");

    const finalNarouDb = await page.evaluate(async (novelId) => {
      const services = window.__yommyServices!;
      const novel = await services.novelRepository.getNovelById(novelId);
      const ch4 = await services.chapterRepository.getChapter(novelId, 4);
      return {
        totalChapters: novel?.totalChapters ?? 0,
        bookmarkChapterIndex: novel?.bookmarkChapterIndex ?? null,
        bookmarkScrollProgress: novel?.bookmarkScrollProgress ?? -1,
        isFavorite: novel?.isFavorite ?? false,
        ch4IsRead: ch4?.isRead ?? false,
      };
    }, narouNovelId);
    expect(finalNarouDb).toEqual({
      totalChapters: 5,
      bookmarkChapterIndex: 4,
      bookmarkScrollProgress: 0.25,
      isFavorite: true,
      ch4IsRead: true,
    });
  });

  test("双方向 doPushCurrentState() 実行に伴い、リモート側の新しいお気に入り・しおり・既読変更がローカル SQLite および本棚・詳細 UI へ双方向反映される（R1-30）", async ({
    page,
  }) => {
    const narouNovelId = "narou:n9669bk";
    const narouWorkUrl = "https://ncode.syosetu.com/n9669bk/";

    // 1. カクヨム（beforeEach シード済み）に加えなろう作品も 30 分前タイムスタンプで同期済み状態にする
    await page.evaluate(
      async ({ workUrl, novelId }) => {
        const services = window.__yommyServices!;
        const parser = services.parserRegistry.requireParser(workUrl);
        const parsedIndex = await services.fetchFullNovelIndex!(
          services.httpClient,
          parser,
          workUrl,
        );
        await services.novelRepository.upsertNovelWithToc(
          parsedIndex,
          new Date().toISOString(),
        );
        await services.novelRepository.updateBookmark(novelId, 1, 0);
        const thirtyMinAgo = new Date(Date.now() - 30 * 60_000).toISOString();
        await services.databaseAdapter.execute(
          "UPDATE novels SET last_read_at = ?, updated_at = ? WHERE id = ?",
          [thirtyMinAgo, thirtyMinAgo, novelId],
        );
        await services.syncEngine?.sync();
      },
      { workUrl: narouWorkUrl, novelId: narouNovelId },
    );

    await page.goto("/");
    await waitForServicesReady(page);
    await waitForStartupAutoPullSettled(page);

    const kakuyomuCard = page.locator('[data-testid="novel-card"]', {
      hasText: "境界迷宮と異界の魔術師",
    });
    const narouCard = page.locator('[data-testid="novel-card"]', {
      hasText: "無職転生 - 異世界行ったら本気だす",
    });
    await expect(kakuyomuCard).toBeVisible();
    await expect(narouCard).toBeVisible();
    await expect(
      narouCard.getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "false");
    await expect(narouCard.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第1話",
    );

    // 2. リモート（yommy_mock_gdrive_file）へ別端末による新しい変更（T1 = now - 60s）を設定
    //    - なろう: お気に入り ON（updatedAt=T1）、第3話・進捗 0.6（lastReadAt=T1）、第1〜3話既読
    //    - カクヨム: 第3話・進捗 0.4（lastReadAt=T1）、第3話既読（updatedAt は古いまま）
    const pushCountBefore = await page.evaluate(
      () => (window as SpyWindow).__yommySyncSpy?.pushCount ?? 0,
    );
    const remoteUpdateIso = await page.evaluate(
      async ({ existingKakuyomuId, existingNarouId }) => {
        const services = window.__yommyServices!;
        const t1 = new Date(Date.now() - 60_000).toISOString();
        const raw = localStorage.getItem("yommy_mock_gdrive_file");
        if (!raw) throw new Error("yommy_mock_gdrive_file is missing");
        const parsed = JSON.parse(raw) as {
          novels: Record<
            string,
            {
              isFavorite: number;
              updatedAt: string;
              bookmarkChapterIndex: number | null;
              bookmarkScrollProgress?: number;
              lastReadAt: string | null;
              readChapterIds: string[];
            }
          >;
        };
        const kakuyomuChapters =
          await services.chapterRepository.listChaptersByNovelId(
            existingKakuyomuId,
          );
        const ch3Id = kakuyomuChapters.find(
          (ch) => ch.chapterIndex === 3,
        )?.remoteChapterId;
        if (!ch3Id) throw new Error("Kakuyomu chapter 3 missing");

        parsed.novels[existingKakuyomuId].bookmarkChapterIndex = 3;
        parsed.novels[existingKakuyomuId].bookmarkScrollProgress = 0.4;
        parsed.novels[existingKakuyomuId].lastReadAt = t1;
        parsed.novels[existingKakuyomuId].readChapterIds = Array.from(
          new Set([...parsed.novels[existingKakuyomuId].readChapterIds, ch3Id]),
        );

        parsed.novels[existingNarouId].isFavorite = 1;
        parsed.novels[existingNarouId].updatedAt = t1;
        parsed.novels[existingNarouId].bookmarkChapterIndex = 3;
        parsed.novels[existingNarouId].bookmarkScrollProgress = 0.6;
        parsed.novels[existingNarouId].lastReadAt = t1;
        parsed.novels[existingNarouId].readChapterIds = ["1", "2", "3"];

        localStorage.setItem("yommy_mock_gdrive_file", JSON.stringify(parsed));
        return t1;
      },
      { existingKakuyomuId: SAMPLE_NOVEL_ID, existingNarouId: narouNovelId },
    );

    // 3. ローカルでカクヨムのみお気に入りトグル → notifyChanged() 経由で doPushCurrentState() のみ発火
    const kakuyomuFavBtn = kakuyomuCard.getByTestId(
      "novel-card-favorite-button",
    );
    await kakuyomuFavBtn.click();
    await expect(kakuyomuFavBtn).toHaveAttribute("aria-pressed", "true");

    // 4. Push 完了後にリモート JSON（yommy_mock_gdrive_file）へ双方向マージ結果が保存されること
    await expect
      .poll(
        () =>
          page.evaluate(
            ({ prevPushCount, kakuyomuId, narouId }) => {
              const spy = (window as SpyWindow).__yommySyncSpy;
              const raw = localStorage.getItem("yommy_mock_gdrive_file");
              if (!raw) return null;
              const parsed = JSON.parse(raw) as {
                novels?: Record<
                  string,
                  {
                    isFavorite?: number;
                    bookmarkChapterIndex?: number | null;
                    bookmarkScrollProgress?: number;
                    lastReadAt?: string | null;
                  }
                >;
              };
              const k = parsed.novels?.[kakuyomuId];
              const n = parsed.novels?.[narouId];
              if (!k || !n) return null;
              return {
                pushed: (spy?.pushCount ?? 0) > prevPushCount,
                kakuyomuFav: k.isFavorite,
                kakuyomuBookmark: k.bookmarkChapterIndex,
                kakuyomuProgress: k.bookmarkScrollProgress,
                narouFav: n.isFavorite,
                narouBookmark: n.bookmarkChapterIndex,
                narouProgress: n.bookmarkScrollProgress,
              };
            },
            {
              prevPushCount: pushCountBefore,
              kakuyomuId: SAMPLE_NOVEL_ID,
              narouId: narouNovelId,
            },
          ),
        { timeout: 10000 },
      )
      .toEqual({
        pushed: true,
        kakuyomuFav: 1,
        kakuyomuBookmark: 3,
        kakuyomuProgress: 0.4,
        narouFav: 1,
        narouBookmark: 3,
        narouProgress: 0.6,
      });

    // 5. pullAndMerge() を呼ばずとも、doPushCurrentState() の Stage 1 によりローカル SQLite へ双方向反映されていること
    const localDbAfterPush = await page.evaluate(
      async ({ kakuyomuId, narouId }) => {
        const services = window.__yommyServices!;
        const k = await services.novelRepository.getNovelById(kakuyomuId);
        const kCh3 = await services.chapterRepository.getChapter(kakuyomuId, 3);
        const n = await services.novelRepository.getNovelById(narouId);
        const nChs =
          await services.chapterRepository.listChaptersByNovelId(narouId);
        return {
          kakuyomu: {
            isFavorite: k?.isFavorite ?? false,
            bookmarkChapterIndex: k?.bookmarkChapterIndex ?? null,
            bookmarkScrollProgress: k?.bookmarkScrollProgress ?? -1,
            lastReadAt: k?.lastReadAt ?? null,
            ch3IsRead: kCh3?.isRead ?? false,
          },
          narou: {
            isFavorite: n?.isFavorite ?? false,
            bookmarkChapterIndex: n?.bookmarkChapterIndex ?? null,
            bookmarkScrollProgress: n?.bookmarkScrollProgress ?? -1,
            lastReadAt: n?.lastReadAt ?? null,
            updatedAt: n?.updatedAt ?? null,
            readIndexes: nChs
              .filter((ch) => ch.isRead)
              .map((ch) => ch.chapterIndex),
          },
        };
      },
      { kakuyomuId: SAMPLE_NOVEL_ID, narouId: narouNovelId },
    );
    expect(localDbAfterPush).toEqual({
      kakuyomu: {
        isFavorite: true,
        bookmarkChapterIndex: 3,
        bookmarkScrollProgress: 0.4,
        lastReadAt: remoteUpdateIso,
        ch3IsRead: true,
      },
      narou: {
        isFavorite: true,
        bookmarkChapterIndex: 3,
        bookmarkScrollProgress: 0.6,
        lastReadAt: remoteUpdateIso,
        updatedAt: remoteUpdateIso,
        readIndexes: [1, 2, 3],
      },
    });

    // 6. 本棚 UI（SCR-01）がリロードなしで自動更新され、作品詳細 UI（SCR-02）にも既読・しおり・お気に入りが反映されていること
    await expect(
      narouCard.getByTestId("novel-card-favorite-button"),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(narouCard.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第3話",
    );
    await expect(kakuyomuCard.getByTestId("novel-card-bookmark")).toHaveText(
      "しおり: 第3話",
    );

    await narouCard.getByTestId("novel-card-select").click();
    await expect(page).toHaveURL(/\/novels\/narou(%3A|:)n9669bk$/);
    await expect(page.getByTestId("detail-resume-button")).toHaveText(
      "続きから読む（第3話）",
    );
    await expect(
      page.getByTestId("detail-favorite-toggle-button"),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByTestId("episode-item").nth(2).getByTestId("episode-read-badge"),
    ).toBeVisible();
  });

  test("実効 scroll モード（横書き）での同一話 <20% サイレント適用・>=20% 競合ダイアログ（ページ番号なし）・in-place DOM スクロール復元および R1-12 同値境界再復元が機能する（AC-RD-31, AC-RD-39, R1-30）", async ({
    page,
  }) => {
    // 1. 横書き・連続スクロール設定かつ十分な縦スクロール量が発生するビューポートで第2話を開く
    await page.setViewportSize({ width: 390, height: 500 });
    await page.evaluate(async (novelId) => {
      const services = window.__yommyServices!;
      await services.settingsRepository.updateReaderSettings({
        writingMode: "horizontal-tb",
        pagingMode: "scroll",
      });
      await services.novelRepository.updateBookmark(novelId, 2, 0);
      const past = new Date(Date.now() - 30 * 60_000).toISOString();
      await services.databaseAdapter.execute(
        "UPDATE novels SET last_read_at = ?, updated_at = ? WHERE id = ?",
        [past, past, novelId],
      );
      await services.syncEngine?.sync();
    }, SAMPLE_NOVEL_ID);

    await page.goto(
      `/novels/${encodeURIComponent(SAMPLE_NOVEL_ID)}/chapters/2`,
    );
    await waitForServicesReady(page);
    const readerView = page.getByTestId("reader-view");
    await expect(readerView).toBeVisible();
    await expect(readerView).toHaveAttribute(
      "data-writing-mode",
      "horizontal-tb",
    );
    await expect(readerView).toHaveAttribute(
      "data-effective-paging-mode",
      "scroll",
    );

    await expect
      .poll(() =>
        readerView.evaluate((el) => el.scrollHeight - el.clientHeight),
      )
      .toBeGreaterThan(300);
    const maxScroll = await readerView.evaluate(
      (el) => el.scrollHeight - el.clientHeight,
    );
    expect(await readerView.evaluate((el) => el.scrollTop)).toBe(0);

    await installMockVisibilityClock(page);

    // 2. < 20% ズレ（0.0 -> 0.15）はダイアログ非表示でサイレント適用され、実 DOM scrollTop へ反映されること
    const iso15 = await page.evaluate(() =>
      new Date(Date.now() - 120_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.15,
      lastReadAtIso: iso15,
    });
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    await expect
      .poll(() =>
        page.evaluate(async (novelId) => {
          const novel =
            await window.__yommyServices!.novelRepository.getNovelById(novelId);
          return {
            progress: novel?.bookmarkScrollProgress ?? -1,
            lastReadAt: novel?.lastReadAt ?? null,
          };
        }, SAMPLE_NOVEL_ID),
      )
      .toEqual({ progress: 0.15, lastReadAt: iso15 });
    await expect(
      page.getByTestId("bookmark-conflict-dialog"),
    ).not.toBeVisible();
    const expectedScrollTop15 = 0.15 * maxScroll;
    await expect
      .poll(() =>
        readerView.evaluate(
          (el, expected) =>
            el.scrollTop > 0 && Math.abs(el.scrollTop - expected) <= 5,
          expectedScrollTop15,
        ),
      )
      .toBe(true);

    // 3. >= 20% ズレ（0.15 -> 0.75）はページ番号を含まない「第2話（75%）」ラベルで競合ダイアログが表示され、
    //    「移動する」押下で URL 遷移なしの in-place DOM scrollTop 復元が行われること
    await advanceMockClock(page, 10_000);
    const iso75 = await page.evaluate(() =>
      new Date(Date.now() - 90_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAtIso: iso75,
    });
    await triggerVisibilityChange(page, "hidden");
    await triggerVisibilityChange(page, "visible", 65_000);

    const dialog = page.getByTestId("bookmark-conflict-dialog");
    await expect(dialog).toBeVisible({ timeout: 10000 });
    const message = page.getByTestId("bookmark-conflict-message");
    await expect(message).toContainText("第2話（75%）");
    await expect(message).toContainText("第2話（15%）");
    await expect(message).not.toContainText("ページ目");
    await expect(page.getByTestId("bookmark-conflict-keep-button")).toHaveText(
      "第2話（15%）のまま読む",
    );
    const moveButton = page.getByTestId("bookmark-conflict-move-button");
    await expect(moveButton).toHaveText("第2話（75%）へ移動する");

    await moveButton.click();
    await expect(dialog).not.toBeVisible();
    await expect(page).toHaveURL(
      /\/novels\/kakuyomu(%3A|:)16817330658027210412\/chapters\/2$/,
    );

    const expectedScrollTop75 = 0.75 * maxScroll;
    await expect
      .poll(() =>
        readerView.evaluate(
          (el, expected) =>
            el.scrollTop > 0 && Math.abs(el.scrollTop - expected) <= 5,
          expectedScrollTop75,
        ),
      )
      .toBe(true);
    const dbAfterMove75 = await page.evaluate(async (novelId) => {
      const novel =
        await window.__yommyServices!.novelRepository.getNovelById(novelId);
      return {
        bookmarkChapterIndex: novel?.bookmarkChapterIndex ?? null,
        bookmarkScrollProgress: novel?.bookmarkScrollProgress ?? -1,
        lastReadAt: novel?.lastReadAt ?? null,
      };
    }, SAMPLE_NOVEL_ID);
    expect(dbAfterMove75).toEqual({
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAt: iso75,
    });

    // 4. R1-12 同値境界検証:
    //    initialScrollProgress が 0.75 のままユーザーが先頭（0.0）へ手動スクロールした後、
    //    再び remoteScrollProgress = 0.75（initialScrollProgress と同値）で競合「移動する」を選択しても、
    //    scrollRestoreKey インクリメントにより実 DOM scrollTop が 0 から 75% 位置へ確実に再復元されること
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await readerView.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect
      .poll(() =>
        page.evaluate(async (novelId) => {
          const novel =
            await window.__yommyServices!.novelRepository.getNovelById(novelId);
          return novel?.bookmarkScrollProgress ?? -1;
        }, SAMPLE_NOVEL_ID),
      )
      .toBe(0);
    expect(await readerView.evaluate((el) => el.scrollTop)).toBe(0);

    await triggerVisibilityChange(page, "hidden");
    await expect
      .poll(() =>
        page.evaluate((novelId) => {
          const raw = localStorage.getItem("yommy_mock_gdrive_file");
          if (!raw) return -1;
          const parsed = JSON.parse(raw) as {
            novels?: Record<string, { bookmarkScrollProgress?: number }>;
          };
          return parsed.novels?.[novelId]?.bookmarkScrollProgress ?? -1;
        }, SAMPLE_NOVEL_ID),
      )
      .toBe(0);

    await advanceMockClock(page, 10_000);
    const iso75Again = await page.evaluate(() =>
      new Date(Date.now() - 1_000).toISOString(),
    );
    await setMockRemoteState(page, {
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAtIso: iso75Again,
    });
    await triggerVisibilityChange(page, "visible", 65_000);

    await expect(dialog).toBeVisible({ timeout: 10000 });
    await expect(message).toContainText("第2話（75%）");
    await expect(message).toContainText("第2話（0%）");
    await expect(message).not.toContainText("ページ目");
    expect(await readerView.evaluate((el) => el.scrollTop)).toBe(0);

    await moveButton.click();
    await expect(dialog).not.toBeVisible();
    await expect
      .poll(() =>
        readerView.evaluate(
          (el, expected) =>
            el.scrollTop > 0 && Math.abs(el.scrollTop - expected) <= 5,
          expectedScrollTop75,
        ),
      )
      .toBe(true);
    const dbAfterEqualMove = await page.evaluate(async (novelId) => {
      const novel =
        await window.__yommyServices!.novelRepository.getNovelById(novelId);
      return {
        bookmarkChapterIndex: novel?.bookmarkChapterIndex ?? null,
        bookmarkScrollProgress: novel?.bookmarkScrollProgress ?? -1,
        lastReadAt: novel?.lastReadAt ?? null,
      };
    }, SAMPLE_NOVEL_ID);
    expect(dbAfterEqualMove).toEqual({
      bookmarkChapterIndex: 2,
      bookmarkScrollProgress: 0.75,
      lastReadAt: iso75Again,
    });
  });
});
