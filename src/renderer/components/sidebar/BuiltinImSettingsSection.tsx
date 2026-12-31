import { useCallback, useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { AutoDismissNotice } from "../AutoDismissNotice";
import { ApiSettingsHintIcon } from "./apiSettings/ApiSettingsFieldLabel";
import { pluginStore, usePluginStore } from "../../plugins/pluginStore";
import { PluginPanelContent } from "../rightPanel/PluginPanelContent";

type BuiltinImKind = "feishu" | "telegram";

const CHANNEL_META: Record<
  BuiltinImKind,
  { pluginId: string; panelId: string }
> = {
  feishu: { pluginId: "com.snow.im-feishu", panelId: "feishu" },
  telegram: { pluginId: "com.snow.im-telegram", panelId: "telegram" },
};

export function BuiltinImSettingsSection({
  kind,
}: {
  kind: BuiltinImKind;
}): React.JSX.Element {
  const { t } = useI18n();
  const { pluginId, panelId } = CHANNEL_META[kind];
  const store = usePluginStore();
  const plugin =
    store.plugins.find((item) => item.pluginId === pluginId) ?? null;
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const dismissNotice = useCallback((): void => setNotice(null), []);

  const label =
    kind === "feishu"
      ? t("remoteControl.tabFeishu", { defaultValue: "飞书" })
      : t("remoteControl.tabTelegram", { defaultValue: "Telegram" });

  useEffect(() => {
    let disposed = false;
    setLoading(true);
    setLoadError(null);
    void (async () => {
      try {
        await window.snow.ensureBuiltinPlugins();
        await pluginStore.refresh();
      } catch (error) {
        if (!disposed) {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!disposed) setLoading(false);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [reloadToken]);

  const toggleEnabled = async (next: boolean): Promise<void> => {
    setBusy(true);
    try {
      await pluginStore.setEnabled(pluginId, next);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="remote-im-section">
      {notice ? (
        <AutoDismissNotice
          message={notice}
          tone="error"
          onDismiss={dismissNotice}
        />
      ) : null}
      <div className="remote-master-toggle remote-im-toggle">
        <div>
          <strong>
            {kind === "feishu"
              ? t("remoteControl.feishuEnableTitle", {
                  defaultValue: "启用飞书对接",
                })
              : t("remoteControl.telegramEnableTitle", {
                  defaultValue: "启用 Telegram 对接",
                })}
            <ApiSettingsHintIcon
              hint={t("remoteControl.imEnableDescription", {
                defaultValue:
                  "通过机器人长连接收发任务、流式回复与工具审批，独立于上方手机远控网页开关。",
              })}
            />
          </strong>
        </div>
        <label className="toggle-switch">
          <input
            type="checkbox"
            checked={plugin?.enabled ?? false}
            disabled={loading || busy || !plugin}
            onChange={(event) => void toggleEnabled(event.target.checked)}
            hidden
          />
          <span className="toggle-slider" aria-hidden="true" />
        </label>
      </div>

      {loadError ? (
        <div className="remote-im-error-block">
          <p className="remote-pairing-hint">{loadError}</p>
          <div className="remote-im-retry">
            <button
              type="button"
              className="api-settings-action-btn secondary"
              onClick={() => setReloadToken((token) => token + 1)}
              disabled={loading}
            >
              {t("common.retry", { defaultValue: "重试" })}
            </button>
          </div>
        </div>
      ) : null}

      {!loadError && loading && !plugin ? (
        <p className="remote-pairing-hint">
          {t("remoteControl.imLoading", { defaultValue: "正在加载模块…" })}
        </p>
      ) : null}

      {!loadError && !loading && !plugin ? (
        <p className="remote-pairing-hint">
          {t("remoteControl.imMissingHint", {
            values: { label },
            defaultValue: "{{label}}模块未安装，请点击重试。",
          })}
        </p>
      ) : null}

      {!loadError && plugin && !plugin.enabled ? (
        <p className="remote-pairing-hint">
          {t("remoteControl.imDisabledHint", {
            values: { label },
            defaultValue:
              "开启上方的{{label}}对接开关后，即可配置应用凭证与消息转发参数。",
          })}
        </p>
      ) : null}

      {!loadError && plugin?.enabled ? (
        <div className="remote-im-plugin-container">
          <PluginPanelContent pluginId={pluginId} panelId={panelId} isActive />
        </div>
      ) : null}
    </div>
  );
}
