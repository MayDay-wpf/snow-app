import type { PluginRuntimeApi, PluginWriteApi } from "./pluginApi";
import { WRITE_ACTION_IDS } from "./writes";
import {
  authorizePluginProjectContext,
  type PromptContextReport,
  type PromptContextSource,
} from "./pluginAi";

export type PluginChatInputActionResult = {
  message?: string;
  preview?: string;
  apply?: () => Promise<PluginChatInputActionResult>;
  undo?: () => Promise<void>;
  details?: {
    originalText: string;
    contextReport?: PromptContextReport;
    warnings?: string[];
  };
  sourceSelection?: {
    sources: PromptContextSource[];
    defaultSelectedIds: string[];
    contextHandle: string;
    apply: (sourceIds: string[]) => Promise<PluginChatInputActionResult>;
  };
};

export type PluginChatInputActionContext = {
  api: PluginRuntimeApi;
  signal: AbortSignal;
  onStatus: (message: string) => void;
  confirm: (message: string) => Promise<boolean>;
};

export type PluginChatInputAction = (
  context: PluginChatInputActionContext,
) => Promise<PluginChatInputActionResult>;

export const assertPluginActionActive = (signal: AbortSignal): void => {
  if (signal.aborted) throw new DOMException("Action cancelled", "AbortError");
};

/** Scope a fresh API instance to this action, not to the configuration panel.
 * Late, non-cooperative plugin continuations cannot start AI or write drafts.
 * All write calls retain the standard response shape and privacy checks.
 */
export const scopePluginActionApi = (
  api: PluginRuntimeApi,
  signal: AbortSignal,
  isCurrent: () => boolean,
  hostConfirm?: (message: string) => Promise<boolean>,
  hostProgress?: (phase: string) => void,
): PluginRuntimeApi => {
  const check = (): void => {
    assertPluginActionActive(signal);
    if (!isCurrent())
      throw new DOMException("Action context changed", "AbortError");
  };
  const run: PluginWriteApi["run"] = async (actionId, params) => {
    if (signal.aborted || !isCurrent()) {
      return {
        ok: false,
        action: actionId,
        error: "Action cancelled or context changed",
      };
    }
    return api.write.run(actionId, params);
  };
  const write: Record<string, unknown> = { run, domains: api.write.domains };
  for (const id of WRITE_ACTION_IDS) {
    const separator = id.indexOf(".");
    const domain = id.slice(0, separator);
    const action = id.slice(separator + 1);
    const group = (write[domain] ?? {}) as Record<string, unknown>;
    group[action] = (params?: Record<string, unknown>) => run(id, params);
    write[domain] = group;
  }
  const scopedCompleteText = api.ai.completeText
    ? async (
        options: Parameters<NonNullable<PluginRuntimeApi["ai"]["completeText"]>>[0],
      ) => {
        check();
        const combined = options.signal
          ? AbortSignal.any([signal, options.signal])
          : signal;
        assertPluginActionActive(combined);
        const result = await api.ai.completeText!({
          ...options,
          signal: combined,
          onChunk: (delta) => {
            if (!combined.aborted && isCurrent()) options.onChunk?.(delta);
          },
        });
        check();
        return result;
      }
    : undefined;
  return {
    ...api,
    write: write as PluginWriteApi,
    ai:
      api.ai.optimizePrompt || scopedCompleteText
        ? {
            ...api.ai,
            ...(scopedCompleteText ? { completeText: scopedCompleteText } : {}),
            ...(api.ai.getProjectContext
              ? {
                  getProjectContext: async (options) => {
                    check();
                    const result = await api.ai.getProjectContext!(options);
                    check();
                    return result;
                  },
                }
              : {}),
            ...(api.ai.revokeProjectContextAccess
              ? {
                  revokeProjectContextAccess: async (options) => {
                    check();
                    const result =
                      await api.ai.revokeProjectContextAccess!(options);
                    check();
                    return result;
                  },
                }
              : {}),
            ...(api.ai.optimizePrompt
              ? {
                  optimizePrompt: async (options) => {
                    check();
                    const combined = options.signal
                      ? AbortSignal.any([signal, options.signal])
                      : signal;
                    const snapshot = {
                      ...options,
                      signal: combined,
                      codebaseContext: options.codebaseContext
                        ? structuredClone(options.codebaseContext)
                        : undefined,
                      selectedSourceIds: options.selectedSourceIds
                        ? [...options.selectedSourceIds]
                        : undefined,
                    };
                    await authorizePluginProjectContext(
                      api.ai,
                      snapshot,
                      async (message) => {
                        check();
                        assertPluginActionActive(combined);
                        const accepted = hostConfirm
                          ? await hostConfirm(message)
                          : false;
                        check();
                        assertPluginActionActive(combined);
                        return accepted;
                      },
                    );
                    check();
                    assertPluginActionActive(combined);
                    const result = await api.ai.optimizePrompt!({
                      ...snapshot,
                      onProgress: (phase) => {
                        if (!combined.aborted && isCurrent()) {
                          hostProgress?.(phase);
                          options.onProgress?.(phase);
                        }
                      },
                      onChunk: (delta) => {
                        if (!combined.aborted && isCurrent())
                          options.onChunk?.(delta);
                      },
                    });
                    check();
                    return result;
                  },
                }
              : {}),
          }
        : {},
  };
};
