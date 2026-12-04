import { useEffect, useMemo, useState } from "react";
import type { ProxyBrowserSettings } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { CustomSelect } from "../../common/CustomSelect";
import { PROXY_BROWSER_SETTING_CODE } from "./proxyBrowserSettingsConstants";
import {
  formatProxyEndpoint,
  readProxyBrowserSettingsJson,
} from "./proxyBrowserSettingsUtils";

type ProxySettingSelectProps = {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
};

/** 配置级网络代理选择：默认跟随系统启用代理，可指定已保存的任意代理。 */
export function ProxySettingSelect({
  value,
  onChange,
  disabled = false,
}: ProxySettingSelectProps): React.JSX.Element {
  const { t } = useI18n();
  const [settings, setSettings] = useState<ProxyBrowserSettings | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.snow
      .getSystemSettingValue(PROXY_BROWSER_SETTING_CODE)
      .then((raw) => {
        if (!cancelled) {
          setSettings(readProxyBrowserSettingsJson(raw));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const options = useMemo(() => {
    const proxies = settings?.proxies ?? [];
    const active = proxies.find((profile) => profile.enabled);
    const followLabel = active
      ? t("settings.proxyFollowSystemActive", {
          values: { name: active.name },
          defaultValue: `跟随系统（${active.name}）`,
        })
      : t("settings.proxyFollowSystemNone", {
          defaultValue: "跟随系统（未启用代理）",
        });
    return [
      { value: "", label: followLabel },
      ...proxies.map((profile) => ({
        value: profile.id,
        label: `${profile.name} · ${formatProxyEndpoint(profile)}`,
      })),
    ];
  }, [settings, t]);

  return (
    <CustomSelect
      value={value}
      options={options}
      onChange={onChange}
      disabled={disabled}
      ariaLabel={t("settings.proxyForService", { defaultValue: "网络代理" })}
    />
  );
}
