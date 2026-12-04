import { Download, Loader2, Pencil, Plus, Server, Trash2 } from "lucide-react";
import { useI18n } from "../../../i18n";
import { ApiSettingsHintIcon } from "../apiSettings/ApiSettingsFieldLabel";
import { formatProxyEndpoint } from "./proxyBrowserSettingsUtils";
import type { ProxyProfileForm } from "./types";

type ProxySettingsTabProps = {
  proxies: ProxyProfileForm[];
  isBusy: boolean;
  isImporting: boolean;
  onAdd: () => void;
  onEdit: (profile: ProxyProfileForm) => void;
  onDelete: (profile: ProxyProfileForm) => void;
  onToggle: (id: string, enabled: boolean) => void;
  onImport: () => void;
};

export function ProxySettingsTab({
  proxies,
  isBusy,
  isImporting,
  onAdd,
  onEdit,
  onDelete,
  onToggle,
  onImport,
}: ProxySettingsTabProps): React.JSX.Element {
  const { t } = useI18n();

  return (
    <div className="api-settings-manual-form">
      <div className="proxy-profiles-header">
        <strong>
          {t("settings.proxyProfilesTitle", { defaultValue: "代理配置" })}
          <ApiSettingsHintIcon
            hint={t("settings.proxyProfilesInfo", {
              defaultValue:
                "可保存多套代理，同一时间只允许启用一套；启用后所有 API 请求、内置浏览器与联网搜索都会经该代理转发。",
            })}
          />
        </strong>
        <div className="proxy-profiles-header-actions">
          <button
            type="button"
            className="api-settings-inline-btn"
            onClick={onImport}
            disabled={isBusy}
            title={t("settings.syncSnowCliProxyHint", {
              defaultValue:
                "读取 ~/.snow/proxy-config.json，只新增或更新一条 Snow CLI 代理，不会删除已有代理。",
            })}
          >
            {isImporting ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <Download size={13} strokeWidth={1.9} />
            )}
            <span>
              {t("settings.syncSnowCliProxyShort", {
                defaultValue: "同步 Snow CLI",
              })}
            </span>
          </button>
          <button
            type="button"
            className="api-settings-inline-btn"
            onClick={onAdd}
            disabled={isBusy}
          >
            <Plus size={13} strokeWidth={1.9} />
            <span>{t("settings.proxyAdd", { defaultValue: "新增代理" })}</span>
          </button>
        </div>
      </div>

      <div className="api-settings-form-body">
        {proxies.length === 0 ? (
          <div className="proxy-profiles-empty">
            <Server size={18} strokeWidth={1.6} aria-hidden="true" />
            <span>
              {t("settings.proxyProfilesEmpty", {
                defaultValue: "还没有配置代理",
              })}
            </span>
            <small>
              {t("settings.proxyProfilesEmptyHint", {
                defaultValue:
                  "不添加代理时保持系统网络与系统代理设置；添加后可随时切换启用项。",
              })}
            </small>
          </div>
        ) : (
          <div className="proxy-profile-list">
            {proxies.map((profile) => (
              <div
                key={profile.id}
                className={`proxy-profile-card${
                  profile.enabled ? " active" : ""
                }`}
              >
                <label
                  className="toggle-switch"
                  title={
                    profile.enabled
                      ? t("settings.proxyDisableAction", {
                          defaultValue: "停用此代理",
                        })
                      : t("settings.proxyEnableAction", {
                          defaultValue: "启用此代理",
                        })
                  }
                >
                  <input
                    type="checkbox"
                    checked={profile.enabled}
                    onChange={(event) =>
                      onToggle(profile.id, event.target.checked)
                    }
                    disabled={isBusy}
                    hidden
                  />
                  <span className="toggle-slider" aria-hidden="true" />
                </label>
                <div className="proxy-profile-main">
                  <div className="proxy-profile-title-row">
                    <span className="proxy-profile-name" title={profile.name}>
                      {profile.name}
                    </span>
                    {profile.requiresAuth && (
                      <span className="proxy-profile-tag">
                        {t("settings.proxyAuthTag", { defaultValue: "认证" })}
                      </span>
                    )}
                    {profile.enabled && (
                      <span className="proxy-profile-tag active">
                        {t("settings.proxyActiveTag", {
                          defaultValue: "生效中",
                        })}
                      </span>
                    )}
                  </div>
                  <span
                    className="proxy-profile-endpoint"
                    title={formatProxyEndpoint(profile)}
                  >
                    {formatProxyEndpoint(profile)}
                  </span>
                </div>
                <div className="proxy-profile-actions">
                  <button
                    type="button"
                    className="icon-btn ghost"
                    onClick={() => onEdit(profile)}
                    disabled={isBusy}
                    title={t("settings.proxyEdit", {
                      defaultValue: "编辑代理",
                    })}
                    aria-label={t("settings.proxyEdit", {
                      defaultValue: "编辑代理",
                    })}
                  >
                    <Pencil size={13} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn ghost danger"
                    onClick={() => onDelete(profile)}
                    disabled={isBusy}
                    title={t("settings.proxyDelete", {
                      defaultValue: "删除代理",
                    })}
                    aria-label={t("settings.proxyDelete", {
                      defaultValue: "删除代理",
                    })}
                  >
                    <Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
