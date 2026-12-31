import { BrowserWindow } from "electron";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BUILTIN_PLUGINS_DIR } from "../app/constants";
import { syncPluginBackgrounds } from "../pluginBackground/pluginBackgroundHost";
import type { NativeBridge } from "../native/types";
import { safeSend } from "../utils/safeSend";
import { snowLog } from "../../utils/snowLogger";

const MARKER_PATH = join(homedir(), ".snowapp", "builtin-plugins.json");

type MarkerData = Record<string, string>;

let inflight: Promise<void> | null = null;

const readDirFiles = async (root: string, rel = ""): Promise<string[]> => {
  const entries = await readdir(join(root, rel), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".git")) continue;
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await readDirFiles(root, next)));
    } else if (entry.isFile()) {
      files.push(next);
    }
  }
  return files.sort();
};

const fingerprintDir = async (dir: string): Promise<string> => {
  const hash = createHash("sha256");
  for (const rel of await readDirFiles(dir)) {
    hash.update(rel);
    hash.update("\0");
    hash.update(await readFile(join(dir, rel)));
    hash.update("\0");
  }
  return hash.digest("hex");
};

const readVersion = async (dir: string): Promise<string> => {
  try {
    const raw: unknown = JSON.parse(
      await readFile(join(dir, "plugin.json"), "utf8"),
    );
    return typeof (raw as { version?: unknown })?.version === "string"
      ? ((raw as { version: string }).version ?? "0.0.0")
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
};

const compareVersions = (a: string, b: string): number => {
  const pa = a
    .split("-")[0]
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = b
    .split("-")[0]
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

const readMarker = async (): Promise<MarkerData> => {
  try {
    const raw: unknown = JSON.parse(await readFile(MARKER_PATH, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
};

const readInstalledVersion = (manifestJson: string): string => {
  try {
    const raw = JSON.parse(manifestJson) as { version?: unknown };
    return typeof raw.version === "string" ? raw.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
};

const broadcastPluginsChanged = (): void => {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      safeSend(win.webContents, "plugins:changed");
    }
  }
};

const runEnsure = async (native: NativeBridge): Promise<void> => {
  let dirs: string[] = [];
  try {
    const entries = await readdir(BUILTIN_PLUGINS_DIR, {
      withFileTypes: true,
    });
    dirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(BUILTIN_PLUGINS_DIR, entry.name))
      .sort();
  } catch (error) {
    snowLog.warn({
      module: "app/plugins",
      func: "ensureBuiltinPlugins",
      message: "Builtin plugins dir not found, skipping",
      context: BUILTIN_PLUGINS_DIR,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  if (dirs.length === 0) return;

  const installed = await native.listPlugins();
  const marker = await readMarker();
  const nextMarker: MarkerData = { ...marker };
  let changed = false;

  for (const dir of dirs) {
    try {
      const manifestRaw: unknown = JSON.parse(
        await readFile(join(dir, "plugin.json"), "utf8"),
      );
      const pluginId = (manifestRaw as { id?: unknown })?.id;
      if (typeof pluginId !== "string" || !pluginId) continue;

      const existing = installed.find((p) => p.pluginId === pluginId);
      const bundledVersion = await readVersion(dir);
      const fingerprint = await fingerprintDir(dir);
      const shouldInstall =
        !existing ||
        compareVersions(
          bundledVersion,
          readInstalledVersion(existing.manifestJson),
        ) > 0 ||
        (marker[pluginId] !== undefined && marker[pluginId] !== fingerprint);

      if (shouldInstall) {
        await native.installPlugin(dir);
        changed = true;
      }
      nextMarker[pluginId] = fingerprint;
    } catch (error) {
      snowLog.warn({
        module: "app/plugins",
        func: "ensureBuiltinPlugins",
        message: `Failed to install builtin plugin: ${dir}`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await mkdir(dirname(MARKER_PATH), { recursive: true });
  await writeFile(MARKER_PATH, JSON.stringify(nextMarker), "utf8").catch(
    () => undefined,
  );

  if (changed) {
    void syncPluginBackgrounds();
    broadcastPluginsChanged();
  }
};

export const ensureBuiltinPlugins = (native: NativeBridge): Promise<void> => {
  if (!inflight) {
    inflight = runEnsure(native).finally(() => {
      inflight = null;
    });
  }
  return inflight;
};
