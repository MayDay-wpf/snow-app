import { useEffect, useState } from "react";
import {
  CircleAlert,
  Eye,
  EyeOff,
  LoaderCircle,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Unplug,
  X,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { ApiSettingsHintIcon } from "./apiSettings/ApiSettingsFieldLabel";
import type { SyncStatus } from "../../../preload/modules/snowSyncApi";
import type { WorkspaceDirectoryRecord } from "../../../preload/types/workspace";

export function SnowSyncSection() {
  const { locale } = useI18n();
  const t = (cn: string, en: string) => (locale.startsWith("zh") ? cn : en);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<SyncStatus>();
  const [dirs, setDirs] = useState<WorkspaceDirectoryRecord[]>([]);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");
  const [selected, setSelected] = useState<Map<string, string>>(new Map());
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  function load(s: SyncStatus) {
    setStatus(s);
    setUrl(s.url);
    setAutomatic(s.automatic);
    setSelected(new Map(s.projects.map((p) => [p.directoryId, p.alias])));
    setToken("");
    setPassphrase("");
  }
  useEffect(() => {
    if (!open) return;
    let live = true;
    Promise.all([
      window.snow.syncStatus(),
      window.snow.listWorkspaceDirectories(),
    ])
      .then(([s, d]) => {
        if (live) {
          load(s);
          setDirs(d.filter((p) => p.kind === "local"));
        }
      })
      .catch((e) => setError(String(e)));
    const interval = setInterval(() => {
      void window.snow
        .syncStatus()
        .then((s) => {
          if (live) setStatus(s);
        })
        .catch(() => {});
    }, 5000);
    return () => {
      live = false;
      clearInterval(interval);
    };
  }, [open]);
  const disabled = working || status?.running;
  async function submit(action: "save" | "now" | "clear") {
    setWorking(true);
    setError("");
    try {
      const projects = Array.from(selected, ([directoryId, alias]) => ({
        directoryId,
        alias,
      }));
      load(
        await window.snow.syncSave(
          action === "clear"
            ? null
            : {
                url: url.trim(),
                token: token.trim(),
                passphrase,
                projects,
                automatic,
              },
        ),
      );
      if (action === "now") setStatus(await window.snow.syncNow());
    } catch (e) {
      setError(String(e));
    } finally {
      setWorking(false);
    }
  }
  const retain =
    status?.configured && status.url === url
      ? t("留空以保留", "Leave blank to keep")
      : "";
  const unavailableSelected = Array.from(selected.entries()).filter(
    ([id]) => !dirs.some((d) => d.directoryId === id),
  );
  const normalizedQuery = projectQuery.trim().toLowerCase();
  const filteredDirs = normalizedQuery
    ? dirs.filter(({ directoryId, name, path }) =>
        [name || "", path, selected.get(directoryId) || ""].some((value) =>
          value.toLowerCase().includes(normalizedQuery),
        ),
      )
    : dirs;
  const filteredUnavailable = normalizedQuery
    ? unavailableSelected.filter(
        ([id, alias]) =>
          alias.toLowerCase().includes(normalizedQuery) ||
          id.toLowerCase().includes(normalizedQuery),
      )
    : unavailableSelected;
  const controlsDisabled = Boolean(disabled || !status);
  return (
    <section className="storage-card snow-sync-card" data-snow-sync="">
      <div className="storage-card-row snow-sync-header">
        <div className="storage-card-text">
          <span className="storage-card-title snow-sync-title">
            <span>
              {t("Snow Sync · 跨设备会话同步", "Snow Sync · Conversation sync")}
            </span>
            <ApiSettingsHintIcon
              hint={t(
                "两台设备填写相同的项目别名和加密口令，使用不同的设备令牌。对话与工具结果可能包含敏感信息，请仅同步获准外传的项目。",
                "Use matching aliases and passphrases, with separate device tokens. Only sync authorized projects. Messages and tool outputs may contain secrets.",
              )}
            />
          </span>
          <span className="snow-sync-card-desc">
            {t(
              "仅同步勾选项目的对话、工具记录和摘要",
              "Sync chats, tool history and summaries for selected projects",
            )}
          </span>
        </div>
        <div className="snow-sync-header-actions">
          {status?.configured && (
            <span
              className={`snow-sync-status${status.running ? " is-running" : ""}`}
            >
              {status.running
                ? t("同步中", "Syncing")
                : t("已配置", "Configured")}
            </span>
          )}
          <button
            type="button"
            className="general-storage-action"
            aria-expanded={open}
            disabled={working}
            onClick={() => {
              setToken("");
              setPassphrase("");
              setProjectQuery("");
              setError("");
              setOpen(!open);
            }}
          >
            {open ? t("收起", "Close") : t("配置同步", "Configure")}
          </button>
        </div>
      </div>
      {open && (
        <div className="storage-card-detail snow-sync-detail">
          {status && !status.secure && (
            <div className="snow-sync-notice" role="status">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>
                {t(
                  "系统密钥环不可用，凭据只在本次运行有效。",
                  "No secure keyring. Settings last only until exit.",
                )}
              </span>
            </div>
          )}
          {status?.last && (
            <div className="snow-sync-last">
              <span className="snow-sync-last-label">
                {t("最近记录", "Last result")}
              </span>
              <span className="snow-sync-last-value">{status.last}</span>
            </div>
          )}
          <fieldset className="snow-sync-form" disabled={controlsDisabled}>
            <div className="api-settings-form-grid snow-sync-grid">
              <label className="api-settings-field wide">
                <span>{t("私有服务器地址", "Private server URL")}</span>
                <input
                  type="url"
                  placeholder="https://sync.example.org"
                  autoComplete="off"
                  spellCheck={false}
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </label>
              <label className="api-settings-field">
                <span>{t("设备令牌", "Device token")}</span>
                <div className="api-settings-password-wrap">
                  <input
                    type={showToken ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={retain}
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                  />
                  <button
                    type="button"
                    className="api-settings-password-toggle"
                    tabIndex={-1}
                    aria-label={t(
                      "显示或隐藏设备令牌",
                      "Toggle device token visibility",
                    )}
                    onClick={() => setShowToken((value) => !value)}
                  >
                    {showToken ? (
                      <EyeOff size={14} aria-hidden="true" />
                    ) : (
                      <Eye size={14} aria-hidden="true" />
                    )}
                  </button>
                </div>
              </label>
              <label className="api-settings-field">
                <span>
                  {t(
                    "加密口令（至少 16 个字符）",
                    "Passphrase (16+ characters)",
                  )}
                </span>
                <div className="api-settings-password-wrap">
                  <input
                    type={showPassphrase ? "text" : "password"}
                    autoComplete="new-password"
                    spellCheck={false}
                    placeholder={retain}
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                  />
                  <button
                    type="button"
                    className="api-settings-password-toggle"
                    tabIndex={-1}
                    aria-label={t(
                      "显示或隐藏加密口令",
                      "Toggle passphrase visibility",
                    )}
                    onClick={() => setShowPassphrase((value) => !value)}
                  >
                    {showPassphrase ? (
                      <EyeOff size={14} aria-hidden="true" />
                    ) : (
                      <Eye size={14} aria-hidden="true" />
                    )}
                  </button>
                </div>
              </label>
            </div>
            <div className="snow-sync-projects">
              <div className="snow-sync-section-head">
                <span className="snow-sync-section-title">
                  {t("本地项目与跨设备别名", "Local projects and aliases")}
                </span>
                <span className="snow-sync-section-count">
                  {t(`已选 ${selected.size}`, `${selected.size} selected`)}
                </span>
              </div>
              <div className="snow-sync-search">
                <Search size={13} aria-hidden="true" />
                <input
                  type="text"
                  placeholder={t(
                    "搜索项目名称、路径或别名",
                    "Search name, path or alias",
                  )}
                  aria-label={t("搜索项目", "Search projects")}
                  autoComplete="off"
                  spellCheck={false}
                  value={projectQuery}
                  onChange={(e) => setProjectQuery(e.target.value)}
                />
                {projectQuery && (
                  <button
                    type="button"
                    className="snow-sync-search-clear"
                    aria-label={t("清空搜索", "Clear search")}
                    onClick={() => setProjectQuery("")}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="snow-sync-project-list">
                {filteredDirs.map(({ directoryId: id, name, path }) => (
                  <div
                    key={id}
                    className={`snow-sync-project-row${selected.has(id) ? " is-selected" : ""}`}
                  >
                    <label className="snow-sync-project-check" title={path}>
                      <input
                        type="checkbox"
                        checked={selected.has(id)}
                        onChange={(e) => {
                          const map = new Map(selected);
                          if (e.target.checked) map.set(id, name || path);
                          else map.delete(id);
                          setSelected(map);
                        }}
                      />
                      <span className="snow-sync-project-info">
                        <span className="snow-sync-project-name">
                          {name || path}
                        </span>
                        {name && (
                          <span className="snow-sync-project-path">{path}</span>
                        )}
                      </span>
                    </label>
                    {selected.has(id) && (
                      <input
                        className="snow-sync-alias-input"
                        aria-label={t("项目别名", "Project alias")}
                        placeholder={t("跨设备别名", "Remote alias")}
                        maxLength={100}
                        value={selected.get(id) ?? ""}
                        onChange={(e) =>
                          setSelected(new Map(selected).set(id, e.target.value))
                        }
                      />
                    )}
                  </div>
                ))}
                {filteredUnavailable.map(([id, alias]) => (
                  <div
                    key={id}
                    className="snow-sync-project-row is-unavailable"
                  >
                    <label className="snow-sync-project-check">
                      <input
                        type="checkbox"
                        checked
                        onChange={() => {
                          const map = new Map(selected);
                          map.delete(id);
                          setSelected(map);
                        }}
                      />
                      <span className="snow-sync-project-info">
                        <span className="snow-sync-project-name">
                          {alias || id}
                        </span>
                        <span className="snow-sync-project-path">
                          {t(
                            "本机目录已失效，取消勾选以移除",
                            "Unavailable directory, uncheck to remove",
                          )}
                        </span>
                      </span>
                    </label>
                    <span className="snow-sync-project-state">
                      {t("目录失效", "Missing")}
                    </span>
                  </div>
                ))}
                {filteredDirs.length === 0 &&
                  filteredUnavailable.length === 0 && (
                    <div className="snow-sync-project-empty">
                      {dirs.length === 0 && unavailableSelected.length === 0
                        ? t(
                            "暂无可同步的本地项目",
                            "No local projects available",
                          )
                        : t("没有匹配的项目", "No matching projects")}
                    </div>
                  )}
              </div>
            </div>
            <label className="snow-sync-auto">
              <input
                type="checkbox"
                checked={automatic}
                onChange={(e) => setAutomatic(e.target.checked)}
              />
              <span>
                {t(
                  "启动后及每 5 分钟自动同步",
                  "Sync after startup and every five minutes",
                )}
              </span>
            </label>
            <div className="snow-sync-actions">
              {status?.configured && (
                <button
                  type="button"
                  className="snow-sync-btn danger"
                  title={t("停用并清除本机设置", "Disconnect and forget")}
                  onClick={() => submit("clear")}
                >
                  <Unplug size={13} strokeWidth={1.8} aria-hidden="true" />
                  <span>{t("断开并清除", "Disconnect")}</span>
                </button>
              )}
              <div className="snow-sync-actions-main">
                <button
                  type="button"
                  className="snow-sync-btn secondary"
                  onClick={() => submit("save")}
                >
                  <Save size={13} strokeWidth={1.8} aria-hidden="true" />
                  <span>{t("保存设置", "Save")}</span>
                </button>
                <button
                  type="button"
                  className="snow-sync-btn primary"
                  onClick={() => submit("now")}
                >
                  {disabled ? (
                    <LoaderCircle
                      size={13}
                      strokeWidth={1.8}
                      className="tool-call-icon-spinning"
                      aria-hidden="true"
                    />
                  ) : (
                    <RefreshCw size={13} strokeWidth={1.8} aria-hidden="true" />
                  )}
                  <span>
                    {disabled
                      ? t("处理中…", "Working…")
                      : t("保存并立即同步", "Save and sync now")}
                  </span>
                </button>
              </div>
            </div>
          </fieldset>
          {error && (
            <div className="snow-sync-error" role="alert">
              <CircleAlert size={14} aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
