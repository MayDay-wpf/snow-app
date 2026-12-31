import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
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
  const [automatic, setAutomatic] = useState(false);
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
  return (
    <section className="storage-card" data-snow-sync="">
      <div className="storage-card-row">
        <div className="storage-card-text">
          <span className="storage-card-title">
            Snow Sync ·{" "}
            {t("跨设备会话同步（实验）", "Conversation sync (beta)")}
          </span>
          <small>
            {status?.last ||
              t(
                "仅同步勾选项目的对话、工具记录和摘要",
                "Sync chats, tool history and summaries for selected projects",
              )}
          </small>
        </div>
        <button
          type="button"
          className="general-storage-action"
          aria-expanded={open}
          disabled={working}
          onClick={() => {
            setToken("");
            setPassphrase("");
            setError("");
            setOpen(!open);
          }}
        >
          {open ? t("收起", "Close") : t("配置同步", "Configure")}
        </button>
      </div>
      {open && (
        <div className="storage-card-detail">
          <p>
            {t(
              "两台设备填写相同的项目别名和加密口令，使用不同的设备令牌。对话与工具结果可能包含敏感信息，请仅同步获准外传的项目。",
              "Use matching aliases and passphrases, with separate device tokens. Only sync authorized projects. Messages and tool outputs may contain secrets.",
            )}
          </p>
          {status && !status.secure && (
            <p role="alert">
              {t(
                "系统密钥环不可用，凭据只在本次运行有效。",
                "No secure keyring. Settings last only until exit.",
              )}
            </p>
          )}
          <fieldset
            disabled={disabled || !status}
            style={{ border: 0, padding: 0, minWidth: 0 }}
          >
            <div className="api-settings-form-grid">
              <label className="api-settings-field wide">
                <span>{t("私有服务器地址", "Private server URL")}</span>
                <input
                  type="url"
                  placeholder="https://sync.example.org"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </label>
              <label className="api-settings-field">
                <span>{t("设备令牌", "Device token")}</span>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder={retain}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                />
              </label>
              <label className="api-settings-field">
                <span>
                  {t(
                    "加密口令（至少 16 个字符）",
                    "Passphrase (16+ characters)",
                  )}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder={retain}
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                />
              </label>
            </div>
            <p>{t("本地项目与跨设备别名", "Local projects and aliases")}</p>
            {dirs.map(({ directoryId: id, name, path }) => (
              <div key={id} className="storage-card-row">
                <label title={path}>
                  <input
                    type="checkbox"
                    checked={selected.has(id)}
                    onChange={(e) => {
                      const map = new Map(selected);
                      if (e.target.checked) map.set(id, "");
                      else map.delete(id);
                      setSelected(map);
                    }}
                  />{" "}
                  {name || path}
                </label>
                {selected.has(id) && (
                  <label className="api-settings-field">
                    <input
                      aria-label={t("项目别名", "Project alias")}
                      placeholder={t("项目别名", "Project alias")}
                      value={selected.get(id)}
                      onChange={(e) =>
                        setSelected(new Map(selected).set(id, e.target.value))
                      }
                    />
                  </label>
                )}
              </div>
            ))}
            {Array.from(selected.keys())
              .filter((id) => !dirs.some((d) => d.directoryId === id))
              .map((id) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => {
                      const map = new Map(selected);
                      map.delete(id);
                      setSelected(map);
                    }}
                  />
                  {selected.get(id)} ·{" "}
                  {t(
                    "本机目录已失效，取消勾选以移除",
                    "Unavailable directory, uncheck to remove",
                  )}
                </label>
              ))}
            <label>
              <input
                type="checkbox"
                checked={automatic}
                onChange={(e) => setAutomatic(e.target.checked)}
              />{" "}
              {t(
                "启动后及每 5 分钟自动同步",
                "Sync after startup and every five minutes",
              )}
            </label>
            <div className="api-settings-form-actions">
              <button
                type="button"
                className="general-storage-action"
                onClick={() => submit("save")}
              >
                {t("保存设置", "Save")}
              </button>
              <button
                type="button"
                className="general-storage-action"
                onClick={() => submit("now")}
              >
                {disabled
                  ? t("处理中…", "Working…")
                  : t("保存并立即同步", "Save and sync now")}
              </button>
              <button
                type="button"
                className="general-storage-action"
                onClick={() => submit("clear")}
              >
                {t("停用并清除本机设置", "Disconnect and forget")}
              </button>
            </div>
          </fieldset>
          {error && <p role="alert">{error}</p>}
        </div>
      )}
    </section>
  );
}
