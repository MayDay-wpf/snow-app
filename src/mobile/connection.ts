import type { SnowRemoteState } from "../renderer/types/remoteControl";
import { fetchState, isUnauthorizedError } from "./api";
import { t } from "./i18n";
import {
  initLive,
  isLiveReady,
  setLivePaused,
  startLive,
  stopLive,
  syncLive,
  wakeLive,
} from "./live";

const POLL_MS = 1_000;
const MAX_BACKOFF_MS = 15_000;
const IDLE_CHECK_MS = 30_000;

/** 实时快照优先，HTTP 兜底。只有配对失效才停止恢复，等待用户解锁。 */
export const createConnection = (
  onState: (state: SnowRemoteState) => void,
  onUnavailable: (
    message: string,
    unauthorized: boolean,
    silent: boolean,
  ) => void,
) => {
  let locked = false;
  let generation = 0;
  let refreshing = false;
  let delay = POLL_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;

  // 推送、断网、重新解锁均使旧请求失效，包括仍在等 sync 确认的请求。
  const invalidate = (): void => {
    generation += 1;
    refreshing = false;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const schedule = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (locked || refreshing) return;
    // 正常推送会重置计时；仅前台长时间无新帧时探测一次，处理手机切网后的半开连接。
    if (isLiveReady() && document.hidden) return;
    const wait = isLiveReady()
      ? IDLE_CHECK_MS
      : Math.max(delay, document.hidden ? 5_000 : 0);
    timer = setTimeout(() => void refresh(true), wait);
  };

  const accept = (state: SnowRemoteState): void => {
    delay = POLL_MS;
    onState(state);
  };

  const fail = (
    message: string,
    unauthorized: boolean,
    silent: boolean,
  ): void => {
    if (unauthorized) {
      locked = true;
      stopLive();
    } else {
      delay = Math.min(delay * 2, MAX_BACKOFF_MS);
    }
    onUnavailable(
      unauthorized ? t("remote.error.unauthorized") : message,
      unauthorized,
      silent,
    );
  };

  // 写操作后的 refresh 必须在写入后重新采集，不能复用写入前的请求。
  const refresh = async (silent = false): Promise<void> => {
    if (locked) return;
    invalidate();
    const ticket = generation;
    refreshing = true;
    try {
      if (isLiveReady()) {
        const synced = await syncLive();
        if (ticket !== generation || synced) return;
        // 同步超时：废弃这条看似在线的连接，避免后续请求反复等待超时。
        stopLive();
      }
      const next = await fetchState();
      if (ticket !== generation) return;
      accept(next);
      startLive();
    } catch (error) {
      if (ticket !== generation) return;
      const message =
        error instanceof Error && !(error instanceof TypeError)
          ? error.message
          : t("remote.error.offline");
      fail(message, isUnauthorizedError(error), silent);
    } finally {
      if (ticket === generation) {
        refreshing = false;
        schedule();
      }
    }
  };

  const resume = (): void => {
    if (locked || document.hidden || refreshing) return;
    wakeLive();
    void refresh(true);
  };

  const start = (): void => {
    initLive({
      onState: (state) => {
        invalidate();
        accept(state);
        schedule();
      },
      onError: (status, message) => {
        invalidate();
        fail(message || t("remote.error.offline"), status === 401, true);
        schedule();
      },
      onClose: (unauthorized) => {
        invalidate();
        if (unauthorized) fail("", true, true);
        else void refresh(true);
      },
    });
    document.addEventListener("visibilitychange", () => {
      setLivePaused(document.hidden);
      if (document.hidden) schedule();
      else resume();
    });
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("offline", () => {
      if (locked) return;
      invalidate();
      stopLive();
      fail(t("remote.error.offline"), false, true);
      // 浏览器可能在局域网可达时报告离线，保留低频探测和手动重试。
      schedule();
    });
    window.addEventListener("online", () => {
      if (!locked) void refresh(true);
    });
    setLivePaused(document.hidden);
    startLive();
    schedule();
  };

  return {
    start,
    refresh,
    retry: () => {
      if (!locked) wakeLive();
      return refresh(false);
    },
    unlock: () => {
      locked = false;
      delay = POLL_MS;
      return refresh(false);
    },
  };
};
