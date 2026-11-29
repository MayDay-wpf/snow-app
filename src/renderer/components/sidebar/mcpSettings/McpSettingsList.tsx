import {
  ChevronRight,
  KeyRound,
  Loader2,
  Pencil,
  Search,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useState } from "react";
import { useI18n } from "../../../i18n";
import { resolveToolDisplayName } from "../../mainContent/chatMessages/toolCalls/shared/toolDisplayName";
import type { McpServerTool } from "./types";

export type McpSettingsListItem = {
  serverId: string;
  name: string;
  enabled: boolean;
  globalEnabled: boolean;
  detail: string;
  canManage: boolean;
  /** 由项目内有效启用的工具插件派生，不提供独立启停。 */
  automatic?: boolean;
  unavailableReason?: string;
  /** 远程 HTTP 服务器：支持 OAuth 浏览器授权。 */
  authSupported?: boolean;
  /** 是否提供延迟加载开关：内置服务器按项目生效，全局内置视图不提供。 */
  deferSupported?: boolean;
  /** 当前是否延迟加载。 */
  deferred?: boolean;
};

const formatToolSchema = (inputSchemaJson: string): string => {
  try {
    return JSON.stringify(JSON.parse(inputSchemaJson), null, 2);
  } catch {
    return inputSchemaJson || "{}";
  }
};

type McpSettingsListProps = {
  servers: McpSettingsListItem[];
  isBusy: boolean;
  listTitle: string;
  emptyMessage: string;
  toolsByServerId: Readonly<Record<string, readonly McpServerTool[]>>;
  fetchingToolServerIds: ReadonlySet<string>;
  onToggleEnabled: (server: McpSettingsListItem) => void;
  onToggleDeferred: (server: McpSettingsListItem, deferred: boolean) => void;
  onFetchTools: (server: McpSettingsListItem) => void;
  onAuthorize: (server: McpSettingsListItem) => void;
  onToggleTool: (
    server: McpSettingsListItem,
    tool: McpServerTool,
    enabled: boolean,
  ) => void;
  onToggleAllTools: (server: McpSettingsListItem, enabled: boolean) => void;
  onEdit: (server: McpSettingsListItem) => void;
  onDelete: (server: McpSettingsListItem) => void;
};

export function McpSettingsList({
  servers,
  isBusy,
  listTitle,
  emptyMessage,
  toolsByServerId,
  fetchingToolServerIds,
  onToggleEnabled,
  onToggleDeferred,
  onFetchTools,
  onAuthorize,
  onToggleTool,
  onToggleAllTools,
  onEdit,
  onDelete,
}: McpSettingsListProps): React.JSX.Element {
  const { t } = useI18n();
  const [expandedServerIds, setExpandedServerIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [toolFilters, setToolFilters] = useState<Record<string, string>>({});
  const [expandedToolNames, setExpandedToolNames] = useState<
    Record<string, Set<string>>
  >(() => ({}));

  const toggleServerExpanded = (server: McpSettingsListItem): void => {
    setExpandedServerIds((previous) => {
      const next = new Set(previous);
      if (next.has(server.serverId)) {
        next.delete(server.serverId);
      } else {
        next.add(server.serverId);
      }
      return next;
    });
  };

  const setToolFilter = (serverId: string, value: string): void => {
    setToolFilters((previous) => ({ ...previous, [serverId]: value }));
  };

  const toggleToolExpanded = (serverId: string, toolName: string): void => {
    setExpandedToolNames((previous) => {
      const current = previous[serverId] ?? new Set<string>();
      const next = new Set(current);
      if (next.has(toolName)) {
        next.delete(toolName);
      } else {
        next.add(toolName);
      }
      return { ...previous, [serverId]: next };
    });
  };

  return (
    <div className="api-settings-form-section">
      <div className="api-settings-form-section-header">
        <strong className="api-settings-form-section-title">{listTitle}</strong>
      </div>

      <div className="system-prompt-list mcp-server-list">
        {servers.length === 0 ? (
          <div className="system-prompt-empty">{emptyMessage}</div>
        ) : (
          servers.map((server) => {
            const globallyUnavailable = !server.globalEnabled;
            const unavailable =
              globallyUnavailable || !!server.unavailableReason;
            const activeLabel = server.unavailableReason
              ? server.unavailableReason
              : globallyUnavailable
                ? t("settings.mcpGloballyDisabled", {
                    defaultValue: "Disabled in global scope",
                  })
                : server.enabled
                  ? t("settings.mcpDisableServer", { defaultValue: "Disable" })
                  : t("settings.mcpEnableServer", { defaultValue: "Enable" });
            const activeStateLabel = server.unavailableReason
              ? t("settings.inactive", { defaultValue: "Inactive" })
              : globallyUnavailable
                ? t("settings.mcpGlobalDisabledShort", {
                    defaultValue: "Global off",
                  })
                : server.enabled
                  ? t("settings.active", { defaultValue: "Active" })
                  : t("settings.inactive", { defaultValue: "Inactive" });
            const isFetchingTools = fetchingToolServerIds.has(server.serverId);
            const tools = toolsByServerId[server.serverId];
            const toolCount = tools?.length;
            const isExpanded = expandedServerIds.has(server.serverId);
            const toolFilter = toolFilters[server.serverId] ?? "";
            const normalizedFilter = toolFilter.trim().toLowerCase();
            const filteredTools = (tools ?? []).filter(
              (tool) =>
                !normalizedFilter ||
                resolveToolDisplayName(t, tool.name)
                  .toLowerCase()
                  .includes(normalizedFilter) ||
                tool.description.toLowerCase().includes(normalizedFilter),
            );
            const fetchToolsLabel = t("settings.mcpFetchTools", {
              defaultValue: "Fetch tools",
            });

            return (
              <div
                key={server.serverId}
                className={`system-prompt-item ${
                  server.enabled && !unavailable ? "active" : ""
                }`}
              >
                <div className="system-prompt-item-main">
                  {server.automatic ? (
                    <span className="system-prompt-switch">
                      <span>{activeStateLabel}</span>
                    </span>
                  ) : (
                    <label
                      className="toggle-switch system-prompt-switch"
                      aria-label={activeLabel}
                      title={activeLabel}
                    >
                      <input
                        type="checkbox"
                        checked={server.enabled && !unavailable}
                        onChange={() => onToggleEnabled(server)}
                        disabled={isBusy || unavailable}
                        hidden
                      />
                      <span className="toggle-slider" />
                      <span>{activeStateLabel}</span>
                    </label>
                  )}
                  <div className="system-prompt-item-info">
                    <strong>{server.name}</strong>
                    <span title={server.detail}>{server.detail || "-"}</span>
                  </div>
                </div>
                <div className="system-prompt-item-actions">
                  {server.deferSupported ? (
                    <label
                      className="toggle-switch mcp-defer-switch"
                      title={t("settings.mcpDeferLoadingHint", {
                        defaultValue:
                          "This server's tool schemas stay out of the request context; the agent finds them with toolSearch-discover and loads matched tools on demand.",
                      })}
                    >
                      <input
                        aria-label={t("settings.mcpDeferLoading", {
                          defaultValue: "Defer tool loading (tool search)",
                        })}
                        type="checkbox"
                        checked={server.deferred === true}
                        onChange={(event) =>
                          onToggleDeferred(server, event.target.checked)
                        }
                        disabled={isBusy || unavailable || !server.enabled}
                        hidden
                      />
                      <span className="toggle-slider" />
                      <span>
                        {t("settings.mcpDeferLoadingShort", {
                          defaultValue: "Deferred",
                        })}
                      </span>
                    </label>
                  ) : null}
                  <button
                    className="mcp-tools-count-button"
                    onClick={() => {
                      if (tools === undefined) {
                        onFetchTools(server);
                      }
                      toggleServerExpanded(server);
                    }}
                    type="button"
                    aria-label={fetchToolsLabel}
                    title={fetchToolsLabel}
                    disabled={isBusy || isFetchingTools}
                  >
                    {isFetchingTools ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Wrench size={13} strokeWidth={1.9} />
                    )}
                    <span>{toolCount ?? "-"}</span>
                  </button>
                  {server.authSupported && (
                    <button
                      className="icon-btn ghost"
                      onClick={() => onAuthorize(server)}
                      type="button"
                      aria-label={t("settings.mcpOAuthAction", {
                        defaultValue: "OAuth sign-in",
                      })}
                      title={t("settings.mcpOAuthAction", {
                        defaultValue: "OAuth sign-in",
                      })}
                      disabled={isBusy}
                    >
                      <KeyRound size={14} strokeWidth={1.9} />
                    </button>
                  )}
                  {server.canManage && (
                    <>
                      <button
                        className="icon-btn ghost"
                        onClick={() => onEdit(server)}
                        type="button"
                        aria-label={t("settings.edit", {
                          defaultValue: "Edit",
                        })}
                        title={t("settings.edit", { defaultValue: "Edit" })}
                        disabled={isBusy}
                      >
                        <Pencil size={14} strokeWidth={1.9} />
                      </button>
                      <button
                        className="icon-btn ghost danger"
                        onClick={() => onDelete(server)}
                        type="button"
                        aria-label={t("settings.delete", {
                          defaultValue: "Delete",
                        })}
                        title={t("settings.delete", { defaultValue: "Delete" })}
                        disabled={isBusy}
                      >
                        <Trash2 size={14} strokeWidth={1.9} />
                      </button>
                    </>
                  )}
                </div>

                {isExpanded && (
                  <div className="mcp-server-expanded">
                    <div className="mcp-server-expanded-header">
                      <div className="mcp-tool-details-search">
                        <Search size={12} strokeWidth={1.9} />
                        <input
                          type="text"
                          value={toolFilter}
                          onChange={(event) =>
                            setToolFilter(server.serverId, event.target.value)
                          }
                          placeholder={t("settings.mcpToolFilterPlaceholder", {
                            defaultValue: "Filter tools by name or description",
                          })}
                        />
                        {toolFilter && (
                          <button
                            type="button"
                            className="mcp-tool-details-search-clear"
                            onClick={() => setToolFilter(server.serverId, "")}
                            title={t("settings.mcpToolFilterClear", {
                              defaultValue: "Clear filter",
                            })}
                          >
                            <X size={12} strokeWidth={1.9} />
                          </button>
                        )}
                      </div>
                      {!server.automatic ? (
                        <div className="mcp-server-expanded-bulk">
                          <button
                            type="button"
                            className="api-settings-form-btn secondary compact"
                            onClick={() => onToggleAllTools(server, true)}
                            disabled={isBusy || !server.enabled || unavailable}
                          >
                            {t("settings.mcpToolsEnableAll", {
                              defaultValue: "Enable all",
                            })}
                          </button>
                          <button
                            type="button"
                            className="api-settings-form-btn secondary compact"
                            onClick={() => onToggleAllTools(server, false)}
                            disabled={isBusy || !server.enabled || unavailable}
                          >
                            {t("settings.mcpToolsDisableAll", {
                              defaultValue: "Disable all",
                            })}
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {isFetchingTools ? (
                      <div className="mcp-server-expanded-state">
                        <Loader2 size={14} className="spin" />
                      </div>
                    ) : !tools || tools.length === 0 ? (
                      <div className="mcp-tool-details-empty">
                        {t("settings.mcpToolDetailsEmpty", {
                          defaultValue: "This server did not return any tools.",
                        })}
                      </div>
                    ) : filteredTools.length === 0 ? (
                      <div className="mcp-tool-details-empty">
                        {t("settings.mcpToolFilterEmpty", {
                          defaultValue: "No tools match the current filter.",
                        })}
                      </div>
                    ) : (
                      <div className="mcp-server-expanded-tools">
                        {filteredTools.map((tool) => {
                          const isToolExpanded =
                            expandedToolNames[server.serverId]?.has(
                              tool.name,
                            ) ?? false;
                          const toolGloballyDisabled =
                            tool.globalEnabled === false;
                          const toolToggleLabel =
                            server.unavailableReason ??
                            (toolGloballyDisabled
                              ? t("settings.mcpToolGlobalDisabled", {
                                  defaultValue:
                                    "Disabled in global settings; the project toggle cannot override it.",
                                })
                              : tool.enabled
                                ? t("settings.mcpToolDisable", {
                                    defaultValue: "Disable tool",
                                  })
                                : t("settings.mcpToolEnable", {
                                    defaultValue: "Enable tool",
                                  }));
                          const detailsLabel = isToolExpanded
                            ? t("settings.mcpToolDetailsCollapse", {
                                defaultValue: "Collapse details",
                              })
                            : t("settings.mcpToolDetailsExpand", {
                                defaultValue: "View tool details",
                              });
                          return (
                            <div className="mcp-tool-row" key={tool.name}>
                              <button
                                type="button"
                                className="mcp-tool-row-main"
                                aria-expanded={isToolExpanded}
                                aria-label={detailsLabel}
                                title={detailsLabel}
                                onClick={() =>
                                  toggleToolExpanded(server.serverId, tool.name)
                                }
                              >
                                <Wrench size={14} strokeWidth={1.9} />
                                <div className="mcp-tool-row-content">
                                  <strong>
                                    {resolveToolDisplayName(t, tool.name)}
                                  </strong>
                                  <span>{tool.description || "-"}</span>
                                </div>
                                <ChevronRight
                                  size={13}
                                  strokeWidth={1.9}
                                  className="mcp-tool-row-chevron"
                                />
                              </button>
                              {!server.automatic ? (
                                <label
                                  className="toggle-switch"
                                  aria-label={toolToggleLabel}
                                  title={toolToggleLabel}
                                >
                                  <input
                                    type="checkbox"
                                    checked={
                                      tool.enabled && !server.unavailableReason
                                    }
                                    disabled={
                                      isBusy ||
                                      unavailable ||
                                      !server.enabled ||
                                      toolGloballyDisabled
                                    }
                                    hidden
                                    onChange={(event) =>
                                      onToggleTool(
                                        server,
                                        tool,
                                        event.target.checked,
                                      )
                                    }
                                  />
                                  <span className="toggle-slider" />
                                </label>
                              ) : null}
                              {isToolExpanded && (
                                <div className="mcp-tool-row-details">
                                  {tool.description ? (
                                    <p>{tool.description}</p>
                                  ) : null}
                                  <div className="mcp-tool-row-schema">
                                    <span>
                                      {t("settings.mcpToolSchemaTitle", {
                                        defaultValue: "Input schema",
                                      })}
                                    </span>
                                    <pre>
                                      {formatToolSchema(tool.inputSchemaJson)}
                                    </pre>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
