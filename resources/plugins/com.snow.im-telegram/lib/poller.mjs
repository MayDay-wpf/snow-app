/**
 * Telegram 更新拉取（长轮询）。
 *
 * 与飞书的事件长连接对应，Telegram 这边不需要公网回调地址：用 getUpdates
 * 长轮询即可，也不开放任何入站端口。要点：
 * - 启动前先 `deleteWebhook`：webhook 与 getUpdates 互斥，有 webhook 时
 *   getUpdates 会一直返回 409 Conflict。
 * - offset 每次收到更新就前移，并落库，重启后不会重复消费。
 * - 429 按 `retry_after` 等待；其余错误按 2 → 4 → 8 … 秒退避（上限 30 秒）。
 */

const describe = (error) => (error instanceof Error ? error.message : String(error));
const MAX_BACKOFF_MS = 30000;

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

export const createPoller = ({ api, log, onUpdate, onOffset, onStatus, signal }) => {
  let generation = 0;
  let active = null;

  const stop = () => {
    generation += 1;
    active = null;
  };

  /**
   * 启动长轮询。`offset` 是本机已消费到的位置；返回时立即开始循环（不阻塞）。
   */
  const start = ({ token, offset = 0, botId = 0 }) => {
    stop();
    const mine = generation;
    active = { token, offset, botId };
    log("开始长轮询");

    void (async () => {
      let current = offset;
      let backoff = 2000;
      let webhookCleared = false;
      while (mine === generation && active && !signal?.aborted) {
        // webhook 与 getUpdates 互斥，首次进入时必须先删掉。
        if (!webhookCleared) {
          try {
            await api.deleteWebhook(token);
            webhookCleared = true;
            onStatus?.({ status: "connecting", detail: "已移除 webhook，正在建立长轮询" });
          } catch (error) {
            log(`移除 webhook 失败（继续尝试长轮询）：${describe(error)}`);
          }
        }
        try {
          const updates = await api.getUpdates(token, { offset: current });
          // 停止后可能还有一次在途请求返回，不能让它把状态改回「已连接」。
          if (mine !== generation || signal?.aborted) {
            return;
          }
          backoff = 2000;
          onStatus?.({ status: "online", detail: "" });
          if (!Array.isArray(updates) || updates.length === 0) {
            continue;
          }
          for (const update of updates) {
            if (mine !== generation || signal?.aborted) {
              return;
            }
            const updateId = Number(update?.update_id ?? 0);
            if (updateId >= current) {
              current = updateId + 1;
            }
            try {
              await onUpdate(update);
            } catch (error) {
              log(`处理更新失败（update_id=${updateId}）：${describe(error)}`);
            }
            await onOffset(current);
          }
        } catch (error) {
          if (mine !== generation || signal?.aborted) {
            return;
          }
          const info = error?.telegram ?? {};
          const message = describe(error);
          if (info.code === 401 || /unauthorized/i.test(message)) {
            log("Bot Token 无效或已被吊销，长轮询停止");
            onStatus?.({ status: "error", detail: "Bot Token 无效或已被吊销" });
            return;
          }
          if (info.code === 409) {
            // 有别的进程/环境在用同一个 bot，或者 webhook 又被人设回来了。
            webhookCleared = false;
            log("getUpdates 冲突（409）：可能有另一个实例在轮询或 webhook 被重新设置");
            onStatus?.({ status: "reconnecting", detail: "与其他实例冲突，正在重试" });
            await sleep(backoff, signal);
            continue;
          }
          if (info.code === 429) {
            const waitMs = Math.max(1000, Number(info.retryAfter ?? 3) * 1000);
            log(`Telegram 限流，等待 ${Math.round(waitMs / 1000)} 秒`);
            onStatus?.({ status: "reconnecting", detail: "限流中，等待重试" });
            await sleep(waitMs, signal);
            continue;
          }
          log(`长轮询失败：${message}`);
          onStatus?.({ status: "reconnecting", detail: message.slice(0, 160) });
          await sleep(backoff, signal);
          backoff = Math.min(MAX_BACKOFF_MS, Math.round(backoff * 1.8));
        }
      }
    })();
  };

  return { start, stop };
};
