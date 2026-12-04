import { Globe, MonitorCog } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { useI18n } from "../../i18n";
import { AutoDismissNotice } from "../AutoDismissNotice";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { BrowserSettingsTab } from "./proxyBrowserSettings/BrowserSettingsTab";
import { ProxyBrowserSettingsSummary } from "./proxyBrowserSettings/ProxyBrowserSettingsSummary";
import { ProxyProfileDialog } from "./proxyBrowserSettings/ProxyProfileDialog";
import { ProxySettingsTab } from "./proxyBrowserSettings/ProxySettingsTab";
import {
  DEFAULT_PROXY_BROWSER_SETTINGS,
  PROXY_BROWSER_SETTING_CODE,
  PROXY_BROWSER_SETTING_NAME,
  PROXY_BROWSER_SETTINGS_CHANGED_EVENT,
  RECOMMENDED_BLOCKED_PATTERNS,
} from "./proxyBrowserSettings/proxyBrowserSettingsConstants";
import {
  createProxyProfileForm,
  normalizeProxyBrowserSettings,
  readProxyBrowserSettingsJson,
  setFormProfileEnabled,
  toProxyBrowserForm,
  toProxyBrowserSettings,
} from "./proxyBrowserSettings/proxyBrowserSettingsUtils";
import type {
  ProxyBrowserSettingsForm as ProxyBrowserSettingsFormValue,
  ProxyBrowserSettingsValue,
  ProxyProfileForm,
} from "./proxyBrowserSettings/types";

type SettingsTab = "proxy" | "browser";

/** 待编辑的代理：create 新建，edit 修改已有条目。 */
type PendingProfile = {
  mode: "create" | "edit";
  profile: ProxyProfileForm;
};

export function ProxyBrowserSettingsPanel(): React.JSX.Element {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<SettingsTab>("proxy");
  const [form, setForm] = useState<ProxyBrowserSettingsFormValue>(() =>
    toProxyBrowserForm(DEFAULT_PROXY_BROWSER_SETTINGS),
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [isSelectingBrowser, setIsSelectingBrowser] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [pendingProfile, setPendingProfile] = useState<PendingProfile | null>(
    null,
  );
  const [pendingDelete, setPendingDelete] = useState<ProxyProfileForm | null>(
    null,
  );
  const isMountedRef = useRef(true);
  /** 事件回调与异步分支读取最新表单，避免闭包里的旧值。 */
  const formRef = useRef(form);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    formRef.current = form;
  }, [form]);

  const load = useCallback(async (): Promise<void> => {
    setIsLoading(true);
    setError("");
    try {
      const value = await window.snow.getSystemSettingValue(
        PROXY_BROWSER_SETTING_CODE,
      );
      const settings = readProxyBrowserSettingsJson(value);
      const nextForm = toProxyBrowserForm(settings);
      formRef.current = nextForm;
      setForm(nextForm);
    } catch (loadError) {
      setError(
        loadError instanceof Error
          ? loadError.message
          : t("settings.proxyBrowserLoadError", {
              defaultValue: "加载代理与浏览器设置失败",
            }),
      );
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const handleSettingsChanged = (): void => {
      void load();
    };
    window.addEventListener(
      PROXY_BROWSER_SETTINGS_CHANGED_EVENT,
      handleSettingsChanged,
    );
    return () => {
      window.removeEventListener(
        PROXY_BROWSER_SETTINGS_CHANGED_EVENT,
        handleSettingsChanged,
      );
    };
  }, [load]);

  const saveSettings = useCallback(
    async (settings: ProxyBrowserSettingsValue): Promise<void> => {
      setIsSaving(true);
      setError("");
      try {
        await window.snow.setSystemSetting(
          PROXY_BROWSER_SETTING_NAME,
          PROXY_BROWSER_SETTING_CODE,
          JSON.stringify(settings),
        );
        // 通知主进程重新应用会话代理（net.fetch / electron-updater）
        void window.snow.applyProxySettings();
        if (isMountedRef.current) {
          setStatus(
            t("settings.proxyBrowserSaveSuccess", {
              defaultValue: "已保存代理与浏览器设置。",
            }),
          );
        }
      } catch (saveError) {
        if (isMountedRef.current) {
          setError(
            saveError instanceof Error
              ? saveError.message
              : t("settings.proxyBrowserSaveError", {
                  defaultValue: "保存代理与浏览器设置失败",
                }),
          );
        }
      } finally {
        if (isMountedRef.current) {
          setIsSaving(false);
        }
      }
    },
    [t],
  );

  const validate = useCallback(
    (currentForm: ProxyBrowserSettingsFormValue): string | null => {
      const browserDebugPort = Number.parseInt(
        currentForm.browserDebugPort,
        10,
      );
      if (
        !Number.isInteger(browserDebugPort) ||
        browserDebugPort < 1 ||
        browserDebugPort > 65535
      ) {
        return t("settings.browserDebugPortValidationError", {
          defaultValue: "浏览器调试端口必须在 1 到 65535 之间。",
        });
      }

      const invalidProxy = currentForm.proxies.find((profile) => {
        const port = Number.parseInt(profile.port, 10);
        return !Number.isInteger(port) || port < 1 || port > 65535;
      });
      if (invalidProxy) {
        return t("settings.proxyPortValidationError", {
          defaultValue: "代理端口必须在 1 到 65535 之间。",
        });
      }

      const invalidPattern = currentForm.blockedPatternsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .find((line) => {
          try {
            new RegExp(line);
            return false;
          } catch {
            return true;
          }
        });
      if (invalidPattern) {
        return t("settings.blockedPatternsValidationError", {
          defaultValue: "无效的正则表达式：{{pattern}}",
          values: { pattern: invalidPattern },
        });
      }

      return null;
    },
    [t],
  );

  /** 更新表单并立即持久化；校验失败只提示，不写入。 */
  const applyForm = useCallback(
    (nextForm: ProxyBrowserSettingsFormValue): void => {
      formRef.current = nextForm;
      setForm(nextForm);
      const validationError = validate(nextForm);
      if (validationError) {
        setError(validationError);
        return;
      }
      void saveSettings(toProxyBrowserSettings(nextForm));
    },
    [saveSettings, validate],
  );

  /** 只更新表单不保存（输入过程中），提交时再走 applyForm。 */
  const updateForm = useCallback(
    (
      updater: (
        previous: ProxyBrowserSettingsFormValue,
      ) => ProxyBrowserSettingsFormValue,
    ): void => {
      setForm((previous) => {
        const next = updater(previous);
        formRef.current = next;
        return next;
      });
    },
    [],
  );

  const handleUpdateBrowserField =
    (field: keyof ProxyBrowserSettingsFormValue) =>
    (
      event: ChangeEvent<
        HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
      >,
    ): void => {
      const value =
        event.target instanceof HTMLInputElement &&
        event.target.type === "checkbox"
          ? event.target.checked
          : event.target.value;
      updateForm((previous) => ({ ...previous, [field]: value }));
    };

  const handleBrowserFieldCommit = (): void => {
    applyForm(formRef.current);
  };

  /** 搜索引擎勾选即生效；至少保留一个，避免搜索无处可去。 */
  const handleToggleSearchEngine = (engineId: string): void => {
    const current = formRef.current;
    const nextSearchEngines = current.searchEngines.includes(engineId)
      ? current.searchEngines.filter((id) => id !== engineId)
      : [...current.searchEngines, engineId];
    if (nextSearchEngines.length === 0) {
      return;
    }
    applyForm({ ...current, searchEngines: nextSearchEngines });
  };

  const handleApplyRecommended = (): void => {
    applyForm({
      ...formRef.current,
      blockedPatternsText: RECOMMENDED_BLOCKED_PATTERNS.join("\n"),
    });
  };

  /** 重置浏览器页：代理列表保持不变。 */
  const handleResetBrowser = (): void => {
    applyForm({
      ...formRef.current,
      browserPath: "",
      browserDebugPort: String(DEFAULT_PROXY_BROWSER_SETTINGS.browserDebugPort),
      searchEngines: [...DEFAULT_PROXY_BROWSER_SETTINGS.searchEngines],
      blockedPatternsText: "",
    });
  };

  const handleSelectBrowserExecutable = async (): Promise<void> => {
    setIsSelectingBrowser(true);
    setError("");
    setStatus("");
    try {
      const selectedPath = await window.snow.selectBrowserExecutable(
        t("settings.selectBrowserExecutableDialogTitle", {
          defaultValue: "选择浏览器可执行文件",
        }),
      );
      if (selectedPath) {
        applyForm({ ...formRef.current, browserPath: selectedPath });
      }
    } catch (selectError) {
      setError(
        selectError instanceof Error
          ? selectError.message
          : t("settings.browserExecutableSelectError", {
              defaultValue: "选择浏览器可执行文件失败",
            }),
      );
    } finally {
      setIsSelectingBrowser(false);
    }
  };

  const handleAddProfile = (): void => {
    const index = formRef.current.proxies.length + 1;
    setPendingProfile({
      mode: "create",
      profile: createProxyProfileForm(
        formRef.current.proxies,
        t("settings.proxyDefaultName", {
          values: { index },
          defaultValue: `代理 ${index}`,
        }),
      ),
    });
  };

  const handleEditProfile = (profile: ProxyProfileForm): void => {
    setPendingProfile({ mode: "edit", profile });
  };

  /** 编辑弹窗保存：新增或覆盖条目；启用时关闭其他代理。 */
  const handleProfileSave = (profile: ProxyProfileForm): void => {
    const current = formRef.current;
    const exists = current.proxies.some((item) => item.id === profile.id);
    let proxies = exists
      ? current.proxies.map((item) => (item.id === profile.id ? profile : item))
      : [...current.proxies, profile];
    if (profile.enabled) {
      proxies = proxies.map((item) => ({
        ...item,
        enabled: item.id === profile.id,
      }));
    }
    setPendingProfile(null);
    applyForm({ ...current, proxies });
  };

  const handleToggleProfile = (id: string, enabled: boolean): void => {
    applyForm(setFormProfileEnabled(formRef.current, id, enabled));
  };

  const handleConfirmDelete = (): void => {
    const target = pendingDelete;
    if (!target) {
      return;
    }
    setPendingDelete(null);
    applyForm({
      ...formRef.current,
      proxies: formRef.current.proxies.filter(
        (profile) => profile.id !== target.id,
      ),
    });
  };

  const handleImport = async (): Promise<void> => {
    setIsImporting(true);
    setError("");
    setStatus("");
    try {
      const settings = await window.snow.importSnowCliProxyConfig();
      const nextForm = toProxyBrowserForm(
        normalizeProxyBrowserSettings(settings),
      );
      formRef.current = nextForm;
      setForm(nextForm);
      void window.snow.applyProxySettings();
      setStatus(
        t("settings.proxyBrowserImportSuccess", {
          defaultValue: "已同步 Snow CLI 代理设置。",
        }),
      );
    } catch (importError) {
      setError(
        importError instanceof Error
          ? importError.message
          : t("settings.proxyBrowserImportError", {
              defaultValue: "同步 Snow CLI 代理设置失败",
            }),
      );
    } finally {
      setIsImporting(false);
    }
  };

  const preview = useMemo(() => toProxyBrowserSettings(form), [form]);
  const isBusy = isLoading || isSaving || isImporting || isSelectingBrowser;
  return (
    <div className="api-settings-page" role="region">
      <div className="import-settings-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "proxy"}
          className={`import-settings-tab ${
            activeTab === "proxy" ? "active" : ""
          }`}
          onClick={() => setActiveTab("proxy")}
        >
          <Globe size={13} strokeWidth={1.8} />
          {t("settings.proxyTab", { defaultValue: "代理" })}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "browser"}
          className={`import-settings-tab ${
            activeTab === "browser" ? "active" : ""
          }`}
          onClick={() => setActiveTab("browser")}
        >
          <MonitorCog size={13} strokeWidth={1.8} />
          {t("settings.browserTab", { defaultValue: "浏览器" })}
        </button>
      </div>

      <AutoDismissNotice
        message={error || status}
        tone={error ? "error" : "success"}
        onDismiss={() => {
          setError("");
          setStatus("");
        }}
      />

      {activeTab === "proxy" && (
        <>
          <ProxyBrowserSettingsSummary preview={preview} variant="proxy" />
          <ProxySettingsTab
            proxies={form.proxies}
            isBusy={isBusy}
            isImporting={isImporting}
            onAdd={handleAddProfile}
            onEdit={handleEditProfile}
            onDelete={setPendingDelete}
            onToggle={handleToggleProfile}
            onImport={() => void handleImport()}
          />
        </>
      )}

      {activeTab === "browser" && (
        <>
          <ProxyBrowserSettingsSummary preview={preview} variant="browser" />
          <BrowserSettingsTab
            form={form}
            isBusy={isBusy}
            isSelectingBrowser={isSelectingBrowser}
            onUpdateField={handleUpdateBrowserField}
            onToggleSearchEngine={handleToggleSearchEngine}
            onBlurSave={handleBrowserFieldCommit}
            onReset={handleResetBrowser}
            onSelectBrowserExecutable={() =>
              void handleSelectBrowserExecutable()
            }
            onApplyRecommended={handleApplyRecommended}
          />
        </>
      )}

      <ProxyProfileDialog
        open={pendingProfile !== null}
        mode={pendingProfile?.mode ?? "create"}
        initial={
          pendingProfile?.profile ??
          form.proxies[0] ?? {
            id: "",
            name: "",
            protocol: "http",
            host: "",
            port: "7890",
            requiresAuth: false,
            username: "",
            password: "",
            enabled: false,
          }
        }
        onCancel={() => setPendingProfile(null)}
        onSave={handleProfileSave}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        variant="danger"
        title={t("settings.proxyDeleteTitle", { defaultValue: "删除代理" })}
        message={t("settings.proxyDeleteMessage", {
          values: { name: pendingDelete?.name ?? "" },
          defaultValue: `删除代理「${pendingDelete?.name ?? ""}」？该代理的记录将被移除，其他代理不受影响。`,
        })}
        confirmLabel={t("settings.proxyDeleteShort", { defaultValue: "删除" })}
        cancelLabel={t("settings.cancel", { defaultValue: "取消" })}
        onConfirm={handleConfirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
