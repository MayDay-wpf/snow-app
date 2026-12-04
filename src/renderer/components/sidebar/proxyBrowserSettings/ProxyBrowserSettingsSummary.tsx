import {
  Ban,
  Globe,
  ListOrdered,
  MonitorCog,
  Route,
  Search,
} from "lucide-react";
import { useI18n } from "../../../i18n";
import { getSearchEngineLabel, SearchEngineIcon } from "./SearchEngineIcon";
import { formatProxyEndpoint } from "./proxyBrowserSettingsUtils";
import type { ProxyBrowserSettingsValue } from "./types";

type ProxyBrowserSettingsSummaryProps = {
  preview: ProxyBrowserSettingsValue;
  /** proxy：代理概览；browser：浏览器与搜索概览。 */
  variant?: "proxy" | "browser";
};

export function ProxyBrowserSettingsSummary({
  preview,
  variant = "proxy",
}: ProxyBrowserSettingsSummaryProps): React.JSX.Element {
  const { t } = useI18n();
  const active = preview.proxies.find(
    (profile) => profile.id === preview.activeProxyId,
  );
  const engineLabels =
    preview.searchEngines.map(getSearchEngineLabel).join(" · ") || "-";
  const browserLabel =
    preview.browserPath ||
    t("settings.autoDetectBrowser", { defaultValue: "自动检测" });

  if (variant === "browser") {
    return (
      <div className="api-settings-summary-grid proxy-browser-settings-summary-grid is-browser">
        <div className="api-settings-summary-card">
          <MonitorCog size={15} strokeWidth={1.8} />
          <span title={browserLabel}>{browserLabel}</span>
          <small>
            {t("settings.browserPath", {
              defaultValue: "浏览器可执行文件路径",
            })}
          </small>
        </div>
        <div className="api-settings-summary-card">
          <Route size={15} strokeWidth={1.8} />
          <span>{preview.browserDebugPort}</span>
          <small>
            {t("settings.browserDebugPort", { defaultValue: "浏览器调试端口" })}
          </small>
        </div>
        <div className="api-settings-summary-card">
          <SearchEngineIcon
            value={preview.searchEngines[0] ?? "duckduckgo"}
            size={15}
          />
          <span>{engineLabels}</span>
          <small>
            {t("settings.searchEngines", { defaultValue: "搜索引擎" })}
          </small>
        </div>
        <div className="api-settings-summary-card">
          <Ban size={15} strokeWidth={1.8} />
          <span>
            {preview.blockedPatterns.length > 0
              ? preview.blockedPatterns.length
              : "-"}
          </span>
          <small>
            {t("settings.blockedRulesCount", { defaultValue: "拦截规则" })}
          </small>
        </div>
      </div>
    );
  }

  return (
    <div className="api-settings-summary-grid proxy-browser-settings-summary-grid">
      <div className="api-settings-summary-card">
        <Globe size={15} strokeWidth={1.8} />
        <span>
          {preview.enabled
            ? t("settings.enabled", { defaultValue: "已启用" })
            : t("settings.disabled", { defaultValue: "已禁用" })}
        </span>
        <small>{t("settings.proxyStatus", { defaultValue: "代理" })}</small>
      </div>
      <div className="api-settings-summary-card">
        <Route size={15} strokeWidth={1.8} />
        <span title={active ? active.name : "-"}>
          {active ? formatProxyEndpoint(active) : "-"}
        </span>
        <small>
          {t("settings.proxyActiveEndpoint", { defaultValue: "当前代理" })}
        </small>
      </div>
      <div className="api-settings-summary-card">
        <ListOrdered size={15} strokeWidth={1.8} />
        <span>{preview.proxies.length}</span>
        <small>
          {t("settings.proxyProfileCount", { defaultValue: "已配置代理" })}
        </small>
      </div>
      <div className="api-settings-summary-card">
        <Search size={15} strokeWidth={1.8} />
        <span>{engineLabels}</span>
        <small>
          {t("settings.searchEngines", { defaultValue: "搜索引擎" })}
        </small>
      </div>
      <div className="api-settings-summary-card">
        <MonitorCog size={15} strokeWidth={1.8} />
        <span title={browserLabel}>{browserLabel}</span>
        <small>
          {t("settings.browserPath", { defaultValue: "浏览器可执行文件路径" })}
        </small>
      </div>
    </div>
  );
}
