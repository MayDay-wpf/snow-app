import { FolderOpen, ListPlus, Loader2, RotateCcw } from "lucide-react";
import { type ChangeEvent } from "react";
import { useI18n } from "../../../i18n";
import { ApiSettingsHintIcon } from "../apiSettings/ApiSettingsFieldLabel";
import { SEARCH_ENGINE_OPTIONS } from "./proxyBrowserSettingsConstants";
import { SearchEngineIcon } from "./SearchEngineIcon";
import type { ProxyBrowserSettingsForm as ProxyBrowserSettingsFormValue } from "./types";

type BrowserSettingsTabProps = {
  form: ProxyBrowserSettingsFormValue;
  isBusy: boolean;
  isSelectingBrowser: boolean;
  onUpdateField: (
    field: keyof ProxyBrowserSettingsFormValue,
  ) => (
    event: ChangeEvent<
      HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    >,
  ) => void;
  onToggleSearchEngine: (engineId: string) => void;
  onBlurSave: () => void;
  onReset: () => void;
  onSelectBrowserExecutable: () => void;
  onApplyRecommended: () => void;
};

/** 浏览器页：可执行文件、调试端口、搜索引擎与站点拦截规则。 */
export function BrowserSettingsTab({
  form,
  isBusy,
  isSelectingBrowser,
  onUpdateField,
  onToggleSearchEngine,
  onBlurSave,
  onReset,
  onSelectBrowserExecutable,
  onApplyRecommended,
}: BrowserSettingsTabProps): React.JSX.Element {
  const { t } = useI18n();

  return (
    <div className="api-settings-manual-form">
      <div className="api-settings-manual-header">
        <strong>
          {t("settings.proxyBrowserManualTitle", {
            defaultValue: "浏览器与搜索",
          })}
          <ApiSettingsHintIcon
            hint={t("settings.proxyBrowserManualInfo", {
              defaultValue:
                "控制内置浏览器与联网搜索使用的浏览器、搜索引擎与站点拦截规则。",
            })}
          />
        </strong>
      </div>

      <div className="api-settings-form-body">
        <div className="api-settings-form-section">
          <strong className="api-settings-form-section-title">
            {t("settings.formBrowser", { defaultValue: "浏览器" })}
          </strong>
          <div className="api-settings-form-grid">
            <label className="api-settings-field wide">
              <span>
                {t("settings.browserPath", {
                  defaultValue: "浏览器可执行文件路径",
                })}
              </span>
              <div className="api-settings-inline-field">
                <input
                  value={form.browserPath}
                  onChange={onUpdateField("browserPath")}
                  onBlur={() => onBlurSave()}
                  placeholder={t("settings.browserPathPlaceholder", {
                    defaultValue: "留空将自动检测 Chrome / Edge / Chromium",
                  })}
                  disabled={isBusy}
                />
                <button
                  className="api-settings-inline-btn"
                  onClick={onSelectBrowserExecutable}
                  type="button"
                  disabled={isBusy}
                  aria-label={t("settings.selectBrowserExecutable", {
                    defaultValue: "浏览",
                  })}
                  title={t("settings.selectBrowserExecutable", {
                    defaultValue: "浏览",
                  })}
                >
                  {isSelectingBrowser ? (
                    <Loader2 size={14} className="spin" />
                  ) : (
                    <FolderOpen size={14} strokeWidth={1.9} />
                  )}
                  <span>
                    {t("settings.selectBrowserExecutable", {
                      defaultValue: "浏览",
                    })}
                  </span>
                </button>
              </div>
            </label>
            <label className="api-settings-field">
              <span>
                {t("settings.browserDebugPort", {
                  defaultValue: "浏览器调试端口",
                })}
              </span>
              <input
                value={form.browserDebugPort}
                onChange={onUpdateField("browserDebugPort")}
                onBlur={() => onBlurSave()}
                placeholder="9222"
                type="number"
                min={1}
                max={65535}
                disabled={isBusy}
              />
            </label>
          </div>
        </div>

        <div className="api-settings-form-section">
          <div className="api-settings-form-section-header">
            <strong className="api-settings-form-section-title">
              {t("settings.searchEngines", {
                defaultValue: "搜索引擎",
              })}
            </strong>
          </div>
          <div className="api-settings-field wide">
            <span>
              {t("settings.searchEnginesMulti", {
                defaultValue: "参与联网搜索的引擎（可多选，至少一个）",
              })}
            </span>
            <div className="search-engine-checklist">
              {SEARCH_ENGINE_OPTIONS.map((option) => (
                <label key={option.value} className="search-engine-check">
                  <input
                    type="checkbox"
                    checked={form.searchEngines.includes(option.value)}
                    onChange={() => onToggleSearchEngine(option.value)}
                    disabled={isBusy}
                  />
                  <span className="search-engine-option">
                    <SearchEngineIcon value={option.value} />
                    <span>{option.label}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
        </div>

        <div className="api-settings-form-section">
          <div className="api-settings-form-section-header">
            <strong className="api-settings-form-section-title">
              {t("settings.formBlockedSites", {
                defaultValue: "屏蔽站点",
              })}
            </strong>
            <button
              className="api-settings-inline-btn"
              onClick={onApplyRecommended}
              type="button"
              disabled={isBusy}
              title={t("settings.recommendedTemplateInfo", {
                defaultValue:
                  "一键填入推荐规则：腾讯云计算、百度文库、百度智能云、百度开发者中心、CSDN（含全部二级域名）",
              })}
            >
              <ListPlus size={13} strokeWidth={1.9} />
              <span>
                {t("settings.recommendedTemplate", {
                  defaultValue: "推荐模板",
                })}
              </span>
            </button>
          </div>
          <label className="api-settings-field wide">
            <span>
              {t("settings.blockedPatterns", {
                defaultValue: "正则拦截规则",
              })}
              <ApiSettingsHintIcon
                hint={t("settings.blockedPatternsInfo", {
                  defaultValue: "匹配的站点将从搜索结果中过滤，且无法被抓取。",
                })}
              />
            </span>
            <textarea
              className="api-settings-field-textarea"
              value={form.blockedPatternsText}
              onChange={onUpdateField("blockedPatternsText")}
              onBlur={() => onBlurSave()}
              placeholder={t("settings.blockedPatternsPlaceholder", {
                defaultValue:
                  "每行一条正则，例如 example\\.com 或 \\.seo\\-\\d+\\.xyz",
              })}
              rows={5}
              spellCheck={false}
              disabled={isBusy}
            />
          </label>
        </div>
      </div>

      <div className="api-settings-form-actions">
        <button
          className="api-settings-form-btn secondary"
          onClick={onReset}
          type="button"
          disabled={isBusy}
        >
          <RotateCcw size={15} strokeWidth={1.9} />
          <span>
            {t("settings.resetBrowserSettings", {
              defaultValue: "重置浏览器设置",
            })}
          </span>
        </button>
      </div>
    </div>
  );
}
