import { useEffect, useRef } from "react";
import { useServices } from "../../../app/ServiceProvider";
import { isUpdateCheckTarget } from "../../../shared/utils/cache";

/**
 * 全画面共通のアプリ起動時・フォアグラウンド復帰時バックグラウンド更新確認フック。
 * AppContent ルートに常時マウントされ、isReady 到達時および visibilitychange → visible 復帰ごとに
 * 前回更新から 1 時間経過（UPDATE_CHECK_THRESHOLD_MS）した全作品を CacheScheduler へ自動投入する。
 */
export function useBackgroundUpdateCheck(): void {
  const { isReady, cacheScheduler, novelRepository } = useServices();
  const isScanningRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isReady || !cacheScheduler || !novelRepository?.listNovels) {
      return;
    }

    const runScan = async (): Promise<void> => {
      if (isScanningRef.current) {
        return;
      }
      isScanningRef.current = true;
      try {
        const novels = await novelRepository.listNovels();
        if (!isMountedRef.current) {
          return;
        }
        const now = Date.now();
        const staleIds = novels
          .filter((novel) => isUpdateCheckTarget(novel, now))
          .map((novel) => novel.id);
        if (staleIds.length > 0) {
          await cacheScheduler.enqueueUpdateCheck(staleIds, { force: false });
        }
      } catch {
        // バックグラウンド更新スキャン失敗時もアプリ継続を妨げない
      } finally {
        isScanningRef.current = false;
      }
    };

    void runScan();

    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        return;
      }
      void runScan();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [cacheScheduler, isReady, novelRepository]);
}
