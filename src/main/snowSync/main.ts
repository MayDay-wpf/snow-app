import {
  app,
  ipcMain,
  safeStorage,
  utilityProcess,
  type IpcMainInvokeEvent,
} from "electron";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { lockAppOnStartup } from "../app/appLock";
import { getMainWindow } from "../app/mainWindow";
import {
  getDetachedConversationIds,
  subscribeDetachedConversationOwners,
} from "../app/detachedPanelWindow";
import { storageReady } from "../app/storageReady";
import type { NativeBridge } from "../native/types";
import { safeSend } from "../utils/safeSend";
import { validate, type SyncConfig } from "./transport";
import type { synchronize } from "./engine";

type Stats = Awaited<ReturnType<typeof synchronize>>;
const secure = () =>
  safeStorage.isEncryptionAvailable() &&
  (process.platform !== "linux" ||
    !["basic_text", "unknown"].includes(
      safeStorage.getSelectedStorageBackend(),
    ));

export function registerSnowSync(native: NativeBridge) {
  const file = join(app.getPath("userData"), "snow-sync-v1.bin");
  let config: SyncConfig | undefined;
  let last = "";
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let worker: Electron.UtilityProcess | undefined;
  let busy = new Set<string>();

  // Only this allow-list may cross back into the renderer.
  const status = () => ({
    running,
    last,
    secure: secure(),
    configured: !!config,
    url: config?.url ?? "",
    automatic: config?.automatic ?? false,
    projects: config?.projects ?? [],
  });
  const assertMain = (e: IpcMainInvokeEvent) => {
    if (
      e.sender !== getMainWindow()?.webContents ||
      e.senderFrame !== e.sender.mainFrame
    )
      throw Error("Main window only");
  };
  const unlocked = async () => {
    await storageReady;
    await lockAppOnStartup();
    return !(await native.getAppLockState()).locked;
  };
  const schedule = (delay = 300000) => {
    clearTimeout(timer);
    if (config?.automatic) timer = setTimeout(() => void run(), delay).unref();
  };

  async function run() {
    if (running || !config) return status();
    running = true;
    try {
      if (!(await unlocked())) return;
      const { databasePath } = await native.initializeAppStorage();
      // Snow's Rust binding and node:sqlite embed separate SQLite libraries.
      // Keep them in separate processes so their WAL/file locks coordinate.
      const stats = await new Promise<Stats>((resolve, reject) => {
        worker = utilityProcess.fork(
          join(import.meta.dirname, "snowSyncWorker.js"),
        );
        worker.postMessage({
          config,
          path: databasePath,
          busy: [...busy, ...getDetachedConversationIds()],
        });
        worker.once("message", ({ stats, error }) =>
          error ? reject(Error(error)) : resolve(stats),
        );
        worker.once("error", () => reject(Error("Sync worker unavailable")));
        worker.once("exit", () => reject(Error("Sync worker stopped")));
      });
      last = `${new Date().toLocaleString()} · ↑ ${stats.pushed} ↓ ${stats.pulled} · forks ${stats.branches} · skipped ${stats.skipped}`;
      const window = getMainWindow();
      if (window && stats.changed.length)
        safeSend(window.webContents, "snow-sync:changed", stats.changed);
    } catch (e) {
      last = e instanceof Error ? e.message : "Sync failed";
    } finally {
      worker?.kill();
      worker = undefined;
      running = false;
      schedule();
    }
    return status();
  }

  // A new owner or generation during network I/O invalidates the worker's
  // snapshot. The worker checks the flag inside the import transaction too.
  const invalidate = () => worker?.postMessage("invalidate");
  const unsubscribe = subscribeDetachedConversationOwners(invalidate);
  ipcMain.handle("snow-sync:busy", (e, ids: string[]) => {
    assertMain(e);
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
      throw Error("Invalid IDs");
    if (ids.some((id) => !busy.has(id))) invalidate();
    busy = new Set(ids);
  });
  ipcMain.handle("snow-sync:status", async (e) => {
    assertMain(e);
    if (!(await unlocked())) throw Error("Unlock Snow first");
    return status();
  });
  ipcMain.handle("snow-sync:run", async (e) => {
    assertMain(e);
    if (!config) throw Error("Sync is not configured");
    const result = await run();
    if (!result) throw Error("Unlock Snow first");
    return result;
  });
  ipcMain.handle("snow-sync:save", async (e, value: SyncConfig | null) => {
    assertMain(e);
    if (!(await unlocked())) throw Error("Unlock Snow first");
    if (running) throw Error("Sync in progress");
    if (!value) {
      rmSync(file, { force: true });
      config = undefined;
    } else {
      // Never send saved credentials to a newly entered server.
      const existing = value.url === config?.url ? config : undefined;
      const next = validate({
        ...value,
        token: value.token || existing?.token || "",
        passphrase: value.passphrase || existing?.passphrase || "",
      });
      if (secure()) {
        writeFileSync(
          file + ".tmp",
          safeStorage.encryptString(JSON.stringify(next)),
          { mode: 0o600 },
        );
        renameSync(file + ".tmp", file);
      } else if (existsSync(file)) {
        throw Error("Unlock or remove existing settings first");
      }
      config = next;
    }
    last = "";
    schedule();
    return status();
  });

  app.once("before-quit", () => {
    unsubscribe();
    clearTimeout(timer);
    config = undefined;
    worker?.kill();
  });
  if (existsSync(file)) {
    try {
      if (!secure()) throw Error();
      config = validate(
        JSON.parse(safeStorage.decryptString(readFileSync(file))),
      );
      schedule(15000);
    } catch {
      last = "Cannot unlock stored settings";
    }
  }
}
