/**
 * 常驻后台模块：随应用启动（窗口关闭后仍在主进程运行），维护 Telegram
 * 长轮询、配置热更新与消息路由。
 *
 * 与面板的分工：面板负责界面与配置（写入插件存储），本模块负责一切网络、
 * 密钥与路由。Bot Token 由面板写入一次性交接键，本模块发现后立即写入
 * `ctx.secrets`（Electron safeStorage）并删除交接键，明文不在存储中留存。
 */

import { createHash } from "node:crypto";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SECRET_NAME = "telegram-bot-token";
const LOOP_INTERVAL_MS = 1000;
const CACHE_ROOT = join(tmpdir(), "snow-im-telegram-lib");

const describe = (error) => (error instanceof Error ? error.message : String(error));

const exists = async (path) => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * 计算 lib/ 的内容指纹（名称 + 大小 + mtime）。
 *
 * 后台入口每次启动都会被重新读取，但它 import 的 `lib/*.mjs` 会被主进程的 ESM
 * 缓存复用：只重装插件（不彻底退出应用）时，改过的 lib 不会生效，很容易被误认为
 * 「改动没起作用」。这里把 lib 拷到按指纹命名的临时目录后再导入，URL 一变就是新
 * 模块，因此重装即可生效，不需要重启应用。
 */
const fingerprint = async (dir) => {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".mjs")).sort();
  const hash = createHash("sha1");
  for (const name of names) {
    const info = await stat(join(dir, name));
    hash.update(`${name}:${info.size}:${info.mtimeMs}`);
  }
  return hash.digest("hex").slice(0, 16);
};

const loadLibs = async (ctx) => {
  const fallback = async () => ({
    store: await import("./lib/store.mjs"),
    telegram: await import("./lib/telegram.mjs"),
    poller: await import("./lib/poller.mjs"),
    router: await import("./lib/router.mjs"),
  });

  if (!ctx.installPath) {
    return fallback();
  }
  try {
    const source = join(ctx.installPath, "lib");
    const key = await fingerprint(source);
    const target = join(CACHE_ROOT, key, "lib");
    if (!(await exists(join(target, "router.mjs")))) {
      await mkdir(join(CACHE_ROOT, key), { recursive: true });
      await cp(source, target, { recursive: true, force: true });
      // 只保留当前这份拷贝，避免临时目录里堆历史版本。
      for (const name of await readdir(CACHE_ROOT)) {
        if (name !== key) {
          await rm(join(CACHE_ROOT, name), { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    const load = (name) => import(pathToFileURL(join(target, name)).href);
    const [store, telegram, poller, router] = await Promise.all([
      load("store.mjs"),
      load("telegram.mjs"),
      load("poller.mjs"),
      load("router.mjs"),
    ]);
    return { store, telegram, poller, router };
  } catch (error) {
    ctx.log(`版本化加载 lib 失败，回退直接导入：${describe(error)}`);
    return fallback();
  }
};

const ZH_COMMANDS = [
  { command: "new", description: "新建会话并绑定本聊天" },
  { command: "stop", description: "中止当前回合" },
  { command: "status", description: "查看连接与绑定状态" },
  { command: "model", description: "查看或切换 API 档案" },
  { command: "unbind", description: "解除本聊天与会话的绑定" },
  { command: "help", description: "显示帮助" },
];

const EN_COMMANDS = [
  { command: "new", description: "Start a new conversation and bind this chat" },
  { command: "stop", description: "Abort the running turn" },
  { command: "status", description: "Show connection and binding status" },
  { command: "model", description: "Show or switch the API profile" },
  { command: "unbind", description: "Unbind this chat from its conversation" },
  { command: "help", description: "Show help" },
];

export async function start(ctx) {
  const libs = await loadLibs(ctx);
  const { createStore } = libs.store;
  const { DEFAULT_BASE_URL, createTelegramApi } = libs.telegram;
  const { createPoller } = libs.poller;
  const { createRouter } = libs.router;

  const store = createStore(ctx);
  const log = (message) => {
    ctx.log(message);
    void store.log("info", message);
  };

  let credentials = null;
  let secretCache = null;
  let lastKey = "";
  let registeredFingerprint = "";

  const readSecret = async (force = false) => {
    if (!force && secretCache !== null) {
      return secretCache;
    }
    try {
      secretCache = (await ctx.secrets.get(SECRET_NAME)) ?? "";
    } catch (error) {
      log(`读取系统安全存储失败：${describe(error)}`);
      secretCache = "";
    }
    return secretCache;
  };

  const api = createTelegramApi({
    fetch: ctx.net.fetch,
    log: (message) => log(`[Telegram 接口] ${message}`),
    baseUrl: DEFAULT_BASE_URL,
  });

  const router = createRouter({
    ctx,
    store,
    api,
    log,
    credentials: () => credentials,
  });

  const poller = createPoller({
    api,
    log,
    signal: ctx.signal,
    onUpdate: (update) => router.handleUpdate(update),
    onOffset: async (offset) => {
      await store.saveCursor({ offset, botId: credentials?.botId ?? 0 });
    },
    onStatus: ({ status, detail }) => {
      void store.patchState({
        status,
        detail,
        ...(status === "online" ? { connectedAt: Date.now() } : {}),
      });
    },
  });

  /** 注册命令菜单（中文默认 + 英文 scope），失败不影响收发消息。 */
  const registerCommands = async (token) => {
    try {
      await api.setMyCommands(token, ZH_COMMANDS);
      await api.setMyCommands(token, EN_COMMANDS, "en");
    } catch (error) {
      log(`注册命令菜单失败（不影响使用）：${describe(error)}`);
    }
  };

  const sync = async () => {
    const handoff = await store.handoff();
    if (handoff?.botToken || handoff?.clear) {
      try {
        if (handoff.clear) {
          await ctx.secrets.remove(SECRET_NAME);
          await readSecret(true);
          await store.log("info", "Bot Token 已从系统安全存储清除");
        } else {
          await ctx.secrets.set(SECRET_NAME, String(handoff.botToken));
          await readSecret(true);
          await store.log("info", "Bot Token 已写入系统安全存储");
        }
      } catch (error) {
        await store.log("error", `更新 Bot Token 失败：${describe(error)}`);
      }
      await store.clearHandoff();
    }

    const config = await store.config();
    const secret = await readSecret();
    api.setBaseUrl(config.baseUrl);

    const key = JSON.stringify([
      config.enabled,
      config.baseUrl,
      secret ? secret.slice(-8) : "",
      Boolean(secret),
      config.allowAllDirect,
      config.allowUserIds ?? [],
      config.ignoredUserIds ?? [],
    ]);
    if (key === lastKey) {
      return;
    }
    lastKey = key;

    const state = await store.state();
    const pendingUsers = (state.pendingUsers ?? []).filter(
      (item) =>
        !config.allowAllDirect &&
        !(config.allowUserIds ?? []).map(String).includes(String(item.userId)) &&
        !(config.ignoredUserIds ?? []).map(String).includes(String(item.userId)),
    );
    await store.patchState({
      hasToken: Boolean(secret),
      pendingUsers,
      ...(config.enabled ? {} : { status: "idle", detail: "插件已停用" }),
    });

    if (!config.enabled || !secret) {
      credentials = null;
      poller.stop();
      if (!config.enabled) {
        log("插件已停用，长轮询不启动");
      } else {
        log("未保存 Bot Token，长轮询不启动");
        await store.patchState({ status: "idle", detail: "尚未配置 Bot Token" });
      }
      return;
    }

    // 令牌变更才重新校验并注册命令；配置项变化只需重启轮询。
    const fingerprint = secret.slice(-8);
    if (fingerprint !== registeredFingerprint) {
      registeredFingerprint = fingerprint;
      await store.patchState({ status: "connecting", detail: "正在校验 Bot Token" });
      try {
        const me = await api.getMe(secret);
        credentials = {
          token: secret,
          botId: Number(me?.id ?? 0),
          botUsername: String(me?.username ?? ""),
        };
        await store.patchState({
          botId: credentials.botId,
          botUsername: credentials.botUsername,
          botName: String(me?.first_name ?? ""),
        });
        await store.log(
          "info",
          `Bot 校验通过：@${credentials.botUsername || me?.id || "unknown"}`,
        );
        await registerCommands(secret);
      } catch (error) {
        credentials = null;
        registeredFingerprint = "";
        poller.stop();
        await store.patchState({
          status: "error",
          detail: `Bot Token 校验失败：${describe(error)}`,
        });
        return;
      }
    } else {
      credentials = {
        token: secret,
        botId: Number(state.botId ?? 0),
        botUsername: String(state.botUsername ?? ""),
      };
    }

    const cursor = await store.cursor();
    const botId = credentials.botId;
    const offset = Number(cursor.botId) === botId ? Number(cursor.offset) || 0 : 0;
    if (Number(cursor.botId) !== botId) {
      await store.saveCursor({ offset: 0, botId });
    }
    poller.start({ token: secret, offset, botId });
  };

  let ticking = false;
  const stopTimer = ctx.every(LOOP_INTERVAL_MS, () => {
    if (ticking) {
      return;
    }
    ticking = true;
    void (async () => {
      await sync();
      await router.tick();
    })()
      .catch((error) => {
        log(`后台循环失败：${describe(error)}`);
      })
      .finally(() => {
        ticking = false;
      });
  });

  const abort = () => {
    stopTimer();
    router.reset();
    poller.stop();
  };
  ctx.signal?.addEventListener("abort", abort, { once: true });

  await sync().catch((error) => {
    log(`首次同步失败：${describe(error)}`);
  });
  log("Telegram 连接后台模块已启动");

  return () => {
    ctx.signal?.removeEventListener("abort", abort);
    abort();
  };
}
