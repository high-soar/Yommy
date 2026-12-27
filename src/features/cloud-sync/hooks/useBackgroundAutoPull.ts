import { useCallback, useEffect, useRef } from "react";
import { useServices } from "../../../app/ServiceProvider";

/** フォアグラウンド復帰時の自動 Pull クールダウン間隔（60秒、Issue #418） */
export const AUTO_PULL_COOLDOWN_MS = 60_000;

/** 後方互換エイリアス（旧 5 分定数を参照するテスト/呼び出し元の段階的移行用） */
export const BACKGROUND_SYNC_THRESHOLD_MS = AUTO_PULL_COOLDOWN_MS;

/**
 * 全画面共通のクラウド同期ライフサイクルフック（Issue #342, #418）。
 * AppContent ルートに常時マウントされ、以下を統一管理する:
 * 1. アプリ起動時（isReady === true 到達時に 1 回）の自動 Pull
 * 2. フォアグラウンド復帰時（visible）の 60 秒クールダウン付き自動 Pull（後方時刻ズレ保護あり）
 * 3. バックグラウンド移行時（hidden）の単一 Push フラッシュ（SyncEngine.flushDebouncedPush 先頭でアクティブリーダーの flushPendingBookmark を先行待機、R1-15）
 */
export function useBackgroundAutoPull(): void {
  const { syncEngine, cloudSyncBridge, isReady } = useServices();
  const didStartupPullRef = useRef<boolean>(false);
  const isPullingRef = useRef<boolean>(false);

  const runPullIfConnected = useCallback(() => {
    if (!syncEngine || isPullingRef.current) {
      return;
    }

    isPullingRef.current = true;
    void (async () => {
      try {
        if (cloudSyncBridge?.getAuthState) {
          const authState = await cloudSyncBridge.getAuthState();
          if (authState.status !== "connected") {
            return;
          }
        }
        await syncEngine.pullAndMerge();
      } catch {
        // 自動 Pull 失敗時は既存表示を維持しアプリをクラッシュさせない
      } finally {
        isPullingRef.current = false;
      }
    })();
  }, [cloudSyncBridge, syncEngine]);

  // 1. アプリ起動時の自動 Pull（isReady === true 到達時に 1 回のみ）
  useEffect(() => {
    if (!isReady || !syncEngine || didStartupPullRef.current) {
      return;
    }
    didStartupPullRef.current = true;
    runPullIfConnected();
  }, [isReady, runPullIfConnected, syncEngine]);

  // 2. フォアグラウンド復帰時 Pull（60 秒クールダウン） / バックグラウンド移行時 Push フラッシュ
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        void syncEngine?.flushDebouncedPush?.().catch(() => {});
        return;
      }

      if (document.visibilityState !== "visible" || !syncEngine) {
        return;
      }

      const lastPullAt = syncEngine.getLastPullCompletedAt?.() ?? null;
      const now = Date.now();
      if (
        lastPullAt !== null &&
        now >= lastPullAt &&
        now - lastPullAt < AUTO_PULL_COOLDOWN_MS
      ) {
        return;
      }

      runPullIfConnected();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [runPullIfConnected, syncEngine]);
}
