import { useEffect } from "react";

import { useI18n } from "../i18n";
import { loadPluginMessages } from "./manifest";
import { createPluginApi, type PluginRuntimeApi } from "./pluginApi";
import {
  injectPluginStyles,
  loadLucideIcons,
  loadPluginModule,
} from "./pluginRuntime";
import { pluginStore, usePluginStore } from "./pluginStore";
import type { PluginRendererHookDefinition, PluginView } from "./types";

export type PluginRendererHookContext = Readonly<{
  hookId: string;
  signal: AbortSignal;
  onStorageChange: (listener: () => void) => () => void;
}>;

type HookCleanup = void | (() => void) | { unmount?: () => void };

type MountedHook = {
  signature: string;
  controller: AbortController;
  dispose: () => void;
};

const invokeCleanup = (
  pluginId: string,
  hookId: string,
  result: HookCleanup,
): void => {
  try {
    if (typeof result === "function") {
      result();
    } else if (
      result &&
      typeof result === "object" &&
      typeof result.unmount === "function"
    ) {
      result.unmount();
    }
  } catch (error) {
    console.warn(
      `Plugin renderer hook cleanup failed (${pluginId}#${hookId})`,
      error,
    );
  }
};

const mountHook = (
  plugin: PluginView,
  hook: PluginRendererHookDefinition,
  locale: ReturnType<typeof useI18n>["locale"],
  signature: string,
): MountedHook => {
  const controller = new AbortController();
  let cleanupStyles: (() => void) | null = null;
  let cleanupHook: HookCleanup = undefined;
  let disposed = false;
  const storageListeners = new Set<() => void>();
  let activeApi: PluginRuntimeApi | null = null;
  let lastStorageRevision = pluginStore.getState().storageRevision ?? 0;

  const unsubscribeStore = pluginStore.subscribe(() => {
    if (disposed || controller.signal.aborted) {
      return;
    }
    const nextRevision = pluginStore.getState().storageRevision ?? 0;
    if (nextRevision === lastStorageRevision) {
      return;
    }
    lastStorageRevision = nextRevision;
    if (!activeApi || storageListeners.size === 0) {
      return;
    }
    void activeApi.storage
      .reload()
      .then(() => {
        if (disposed || controller.signal.aborted) {
          return;
        }
        for (const listener of [...storageListeners]) {
          try {
            listener();
          } catch (error) {
            console.warn(
              `Plugin renderer hook storage listener failed (${plugin.pluginId}#${hook.id})`,
              error,
            );
          }
        }
      })
      .catch(() => undefined);
  });

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    controller.abort();
    unsubscribeStore();
    storageListeners.clear();
    if (cleanupHook !== undefined) {
      invokeCleanup(plugin.pluginId, hook.id, cleanupHook);
      cleanupHook = undefined;
    }
    if (cleanupStyles) {
      try {
        cleanupStyles();
      } catch {
        // ignore style removal failure on teardown
      }
      cleanupStyles = null;
    }
  };

  void (async () => {
    const isCurrent = (): boolean => !disposed && !controller.signal.aborted;
    try {
      const [messages, icons] = await Promise.all([
        loadPluginMessages(plugin, locale, controller.signal),
        loadLucideIcons(),
      ]);
      if (!isCurrent()) {
        return;
      }
      const api = await createPluginApi({
        plugin,
        locale,
        messages,
        icons,
      });
      if (!isCurrent()) {
        return;
      }
      activeApi = api;
      cleanupStyles = await injectPluginStyles(
        plugin,
        controller.signal,
        isCurrent,
      );
      if (!isCurrent()) {
        cleanupStyles();
        cleanupStyles = null;
        return;
      }
      const module = await loadPluginModule({
        plugin,
        entry: hook.entry,
        api,
        locale,
        signal: controller.signal,
        isCurrent,
      });
      if (!isCurrent()) {
        return;
      }
      const candidate = module[hook.exportName] ?? module.default;
      if (typeof candidate !== "function") {
        throw new Error(
          `Plugin renderer hook '${hook.exportName}' is not exported`,
        );
      }
      const context: PluginRendererHookContext = {
        hookId: hook.id,
        signal: controller.signal,
        onStorageChange: (listener) => {
          if (disposed || typeof listener !== "function") {
            return () => undefined;
          }
          storageListeners.add(listener);
          return () => {
            storageListeners.delete(listener);
          };
        },
      };
      const maybeCleanup = await (
        candidate as (
          api: PluginRuntimeApi,
          context: PluginRendererHookContext,
        ) => Promise<HookCleanup> | HookCleanup
      )(api, context);
      if (!isCurrent()) {
        invokeCleanup(plugin.pluginId, hook.id, maybeCleanup);
        return;
      }
      cleanupHook = maybeCleanup;
    } catch (error) {
      if (
        disposed ||
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      console.warn(
        `Plugin renderer hook failed (${plugin.pluginId}#${hook.id})`,
        error,
      );
    }
  })();

  return { signature, controller, dispose };
};

/**
 * 常驻渲染层插件挂载桥：在主窗口启动并启用了 `contributions.rendererHooks` 的 ESM 插件，
 * 无需用户先打开右侧面板即可运行，并在插件停用 / 卸载 / 重载或语言切换时清理资源。
 */
export const PluginRendererHooksBridge = (): null => {
  const { locale } = useI18n();
  const { plugins } = usePluginStore();

  useEffect(() => {
    void pluginStore.ensureLoaded();
    return () => {
      for (const item of mountedRegistry.values()) {
        item.dispose();
      }
      mountedRegistry.clear();
    };
  }, []);

  // Keep a stable ref map across renders so unaffected hooks stay alive.
  useEffect(() => {
    const active = mountedRegistry;
    const nextKeys = new Set<string>();

    for (const plugin of plugins) {
      if (
        !plugin.enabled ||
        plugin.renderMode !== "esm" ||
        plugin.rendererHooks.length === 0
      ) {
        continue;
      }
      for (const hook of plugin.rendererHooks) {
        const key = `${plugin.pluginId}::${hook.id}`;
        const signature = [
          plugin.version,
          plugin.updatedAt,
          hook.entry,
          hook.exportName,
          locale,
        ].join("|");
        nextKeys.add(key);

        const existing = active.get(key);
        if (existing && existing.signature === signature) {
          continue;
        }
        if (existing) {
          existing.dispose();
          active.delete(key);
        }
        active.set(key, mountHook(plugin, hook, locale, signature));
      }
    }

    for (const [key, item] of active.entries()) {
      if (!nextKeys.has(key)) {
        item.dispose();
        active.delete(key);
      }
    }
  }, [plugins, locale]);

  return null;
};

const mountedRegistry = new Map<string, MountedHook>();
