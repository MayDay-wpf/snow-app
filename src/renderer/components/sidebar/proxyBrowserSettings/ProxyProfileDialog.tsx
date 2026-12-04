import { Loader2, Router, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../../i18n";
import { AutoDismissNotice } from "../../AutoDismissNotice";
import { CustomSelect } from "../../common/CustomSelect";
import { PROXY_PROTOCOL_OPTIONS } from "./proxyBrowserSettingsConstants";
import type { ProxyProfileForm } from "./types";

type ProxyProfileDialogProps = {
  open: boolean;
  mode: "create" | "edit";
  initial: ProxyProfileForm;
  onCancel: () => void;
  onSave: (profile: ProxyProfileForm) => void;
};

/** 代理编辑弹窗：名称 / 协议 / 主机 / 端口 / 认证 / 启用 / 测试出口。 */
export function ProxyProfileDialog({
  open,
  mode,
  initial,
  onCancel,
  onSave,
}: ProxyProfileDialogProps): React.JSX.Element {
  const { t } = useI18n();
  const [draft, setDraft] = useState<ProxyProfileForm>(initial);
  const [validationError, setValidationError] = useState("");
  const [isTesting, setIsTesting] = useState(false);
  const [notice, setNotice] = useState<{
    message: string;
    tone: "success" | "error";
  } | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    setDraft(initial);
    setValidationError("");
    setIsTesting(false);
    setNotice(null);
  }, [open, initial.id]);

  const updateField = <Key extends keyof ProxyProfileForm>(
    key: Key,
    value: ProxyProfileForm[Key],
  ): void => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setValidationError("");
    // 参数变化后旧的探测结果不再可信
    setNotice(null);
  };

  /** 校验并返回规范化后的端口；非法时写入错误文案。 */
  const readPort = (): number | null => {
    const port = Number.parseInt(draft.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setValidationError(
        t("settings.proxyPortValidationError", {
          defaultValue: "代理端口必须在 1 到 65535 之间。",
        }),
      );
      return null;
    }
    return port;
  };

  const handleTest = async (): Promise<void> => {
    if (isTesting) {
      return;
    }
    setNotice(null);
    const host = draft.host.trim();
    if (!host) {
      setValidationError(
        t("settings.proxyHostRequired", { defaultValue: "请填写代理主机。" }),
      );
      return;
    }
    const port = readPort();
    if (port === null) {
      return;
    }

    setIsTesting(true);
    try {
      const result = await window.snow.testProxy({
        protocol: draft.protocol,
        host,
        port,
        username: draft.requiresAuth ? draft.username.trim() : "",
        password: draft.requiresAuth ? draft.password : "",
      });
      if (!result.ok) {
        setNotice({
          message: result.error || t("settings.proxyTestFailed"),
          tone: "error",
        });
        return;
      }
      setNotice({
        message: t("settings.proxyTestSuccess", {
          values: { ip: result.ip, latency: result.latencyMs },
          defaultValue: `出口 IP ${result.ip} · ${result.latencyMs} ms`,
        }),
        tone: "success",
      });
    } catch (error) {
      setNotice({
        message:
          error instanceof Error
            ? error.message
            : t("settings.proxyTestFailed", { defaultValue: "测试失败" }),
        tone: "error",
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleSave = (): void => {
    const name = draft.name.trim();
    if (!name) {
      setValidationError(
        t("settings.proxyNameRequired", { defaultValue: "请填写代理名称。" }),
      );
      return;
    }
    const host = draft.host.trim();
    if (!host) {
      setValidationError(
        t("settings.proxyHostRequired", { defaultValue: "请填写代理主机。" }),
      );
      return;
    }
    const port = readPort();
    if (port === null) {
      return;
    }
    const username = draft.username.trim();
    if (draft.requiresAuth && !username) {
      setValidationError(
        t("settings.proxyUsernameRequired", {
          defaultValue: "启用认证后请填写用户名。",
        }),
      );
      return;
    }

    onSave({
      ...draft,
      name,
      host,
      port: String(port),
      username: draft.requiresAuth ? username : "",
      password: draft.requiresAuth ? draft.password : "",
    });
  };

  return createPortal(
    open && (
      <div
        className="confirm-dialog-overlay"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!isTesting) {
              onCancel();
            }
          }
        }}
      >
        <div
          className="confirm-dialog proxy-profile-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="proxy-profile-dialog-title"
        >
          <div className="confirm-dialog-header">
            <div
              className="confirm-dialog-title"
              id="proxy-profile-dialog-title"
            >
              <Router size={16} strokeWidth={1.8} />
              <span>
                {mode === "create"
                  ? t("settings.proxyAdd", { defaultValue: "新增代理" })
                  : t("settings.proxyEdit", { defaultValue: "编辑代理" })}
              </span>
            </div>
            <button
              type="button"
              className="proxy-profile-dialog-close"
              onClick={onCancel}
              disabled={isTesting}
              title={t("settings.cancel", { defaultValue: "取消" })}
              aria-label={t("settings.cancel", { defaultValue: "取消" })}
            >
              <X size={15} strokeWidth={1.8} />
            </button>
          </div>

          <AutoDismissNotice
            message={notice?.message ?? ""}
            tone={notice?.tone ?? "success"}
            durationMs={4000}
            onDismiss={() => setNotice(null)}
          />

          <div className="confirm-dialog-body proxy-profile-dialog-body">
            <label className="api-settings-field">
              <span>{t("settings.proxyName", { defaultValue: "名称" })}</span>
              <input
                value={draft.name}
                onChange={(event) => updateField("name", event.target.value)}
                placeholder={t("settings.proxyNamePlaceholder", {
                  defaultValue: "例如：公司代理",
                })}
                autoFocus
              />
            </label>

            <div className="proxy-profile-dialog-grid">
              <label className="api-settings-field">
                <span>
                  {t("settings.proxyProtocol", { defaultValue: "协议" })}
                </span>
                <CustomSelect
                  value={draft.protocol}
                  options={PROXY_PROTOCOL_OPTIONS}
                  onChange={(value) =>
                    updateField(
                      "protocol",
                      value === "https" || value === "socks5" ? value : "http",
                    )
                  }
                  ariaLabel={t("settings.proxyProtocol", {
                    defaultValue: "协议",
                  })}
                  portal
                />
              </label>
              <label className="api-settings-field">
                <span>{t("settings.proxyHost", { defaultValue: "主机" })}</span>
                <input
                  value={draft.host}
                  onChange={(event) => updateField("host", event.target.value)}
                  placeholder="127.0.0.1"
                  spellCheck={false}
                />
              </label>
              <label className="api-settings-field">
                <span>{t("settings.proxyPort", { defaultValue: "端口" })}</span>
                <input
                  value={draft.port}
                  onChange={(event) => updateField("port", event.target.value)}
                  placeholder="7890"
                  type="number"
                  min={1}
                  max={65535}
                />
              </label>
            </div>

            <p className="proxy-profile-dialog-hint">
              {t("settings.proxyAddressHint", {
                defaultValue:
                  "地址由本机直接访问，请确保代理服务已在该地址上运行。",
              })}
            </p>

            <label className="confirm-dialog-check">
              <input
                type="checkbox"
                checked={draft.requiresAuth}
                onChange={(event) =>
                  updateField("requiresAuth", event.target.checked)
                }
              />
              <span>
                {t("settings.proxyRequiresAuth", {
                  defaultValue: "需要用户名和密码（可选）",
                })}
              </span>
            </label>

            {draft.requiresAuth && (
              <div className="api-settings-form-grid">
                <label className="api-settings-field">
                  <span>
                    {t("settings.proxyUsername", { defaultValue: "用户名" })}
                  </span>
                  <input
                    value={draft.username}
                    onChange={(event) =>
                      updateField("username", event.target.value)
                    }
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <label className="api-settings-field">
                  <span>
                    {t("settings.proxyPassword", { defaultValue: "密码" })}
                  </span>
                  <input
                    value={draft.password}
                    onChange={(event) =>
                      updateField("password", event.target.value)
                    }
                    type="password"
                    autoComplete="new-password"
                  />
                </label>
              </div>
            )}

            <label className="toggle-switch proxy-profile-dialog-toggle">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) =>
                  updateField("enabled", event.target.checked)
                }
                hidden
              />
              <span className="toggle-slider" aria-hidden="true" />
              <span className="proxy-profile-dialog-toggle-text">
                {t("settings.proxyEnableLabel", {
                  defaultValue: "启用此代理",
                })}
                <small>
                  {t("settings.proxyEnableHint", {
                    defaultValue:
                      "同一时间只允许一个代理生效；启用后会替代其他代理。",
                  })}
                </small>
              </span>
            </label>

            {validationError && (
              <div role="alert" className="proxy-profile-dialog-error">
                {validationError}
              </div>
            )}
          </div>

          <div className="confirm-dialog-actions">
            <button
              type="button"
              className="confirm-dialog-btn cancel"
              onClick={onCancel}
              disabled={isTesting}
            >
              {t("settings.cancel", { defaultValue: "取消" })}
            </button>
            <button
              type="button"
              className="confirm-dialog-btn cancel"
              onClick={() => void handleTest()}
              disabled={isTesting}
            >
              {isTesting ? (
                <Loader2 size={13} className="spin" aria-hidden="true" />
              ) : null}
              {isTesting
                ? t("settings.proxyTesting", { defaultValue: "测试中..." })
                : t("settings.proxyTest", { defaultValue: "测试出口" })}
            </button>
            <button
              type="button"
              className="confirm-dialog-btn primary"
              onClick={handleSave}
              disabled={isTesting}
            >
              {t("settings.proxySave", { defaultValue: "保存" })}
            </button>
          </div>
        </div>
      </div>
    ),
    document.body,
  );
}
