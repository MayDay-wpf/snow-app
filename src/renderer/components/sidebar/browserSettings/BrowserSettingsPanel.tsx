import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bookmark,
  Bot,
  Check,
  Cookie,
  Download,
  Eye,
  EyeOff,
  Globe,
  History,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  ScanSearch,
  Search,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "../../../i18n";
import { TampermonkeyIcon } from "../../icons/tampermonkeyIcon";
import { AutoDismissNotice } from "../../AutoDismissNotice";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import { FormDialog } from "../../common/FormDialog";
import { useBrowserHomepage } from "../../rightPanel/browser/useBrowserHomepage";
import { useBrowserBookmarks } from "../../rightPanel/browser/useBrowserBookmarks";
import {
  BROWSER_LOGO_COMPONENTS,
  type BrowserLogoId,
} from "../../icons/browserLogos";
import {
  ApiSettingsFieldLabel,
  ApiSettingsHintIcon,
} from "../apiSettings/ApiSettingsFieldLabel";
import {
  BROWSER_CHROME_COMPAT_SETTING_CODE,
  BROWSER_CHROME_COMPAT_SETTING_NAME,
  BROWSER_CHROME_COMPAT_UA_SETTING_CODE,
  BROWSER_CHROME_COMPAT_UA_SETTING_NAME,
  resolveBrowserChromeCompatSetting,
} from "../../../../shared/browserChromeCompat";
import { UserscriptsSection } from "./UserscriptsSection";
import { DisplayDevicesSection } from "./DisplayDevicesSection";
import { HistorySection } from "./HistorySection";
import { AgentAccessSection } from "./AgentAccessSection";

type BrowserSettingsPanelProps = {
  /** 初始 tab（菜单「自定义设备…」经 browser-devices view 直达设备 tab） */
  initialTab?: BrowserSettingsTab;
};

/** 面板顶部 tab：浏览器设置 / 显示尺寸设备 / 用户脚本 / 历史记录 / Agent 授权 */
type BrowserSettingsTab =
  "settings" | "devices" | "userscripts" | "history" | "agent";

type PasswordRecord = {
  id: string;
  origin: string;
  username: string;
  createdAt: number;
  updatedAt: number;
};

type ImportSource = {
  id: string;
  name: string;
  profile: string;
  accountName: string;
  passwordDb: string;
  cookieDb: string;
  passwordCount: number;
  cookieCount: number;
  bookmarkCount: number;
  note: string;
};

const BROWSER_LOGOS = BROWSER_LOGO_COMPONENTS;

const displayHost = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

const SITE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** 归一化用户手填站点为 URL origin；无法识别或非 http(s) 返回 null。 */
const resolveSiteOrigin = (value: string): string | null => {
  const raw = value.trim();
  if (!raw) {
    return null;
  }
  try {
    const url = new URL(SITE_SCHEME_RE.test(raw) ? raw : `https://${raw}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
};

export function BrowserSettingsPanel({
  initialTab = "settings",
}: BrowserSettingsPanelProps): React.JSX.Element {
  const { t } = useI18n();
  const { homepage, setHomepage } = useBrowserHomepage();
  const {
    bookmarks: storedBookmarks,
    addBookmark,
    removeBookmark,
    updateBookmark,
  } = useBrowserBookmarks();

  // ---- 顶部 Tab：浏览器设置 / 显示尺寸设备 / 用户脚本 ----
  const [activeTab, setActiveTab] = useState<BrowserSettingsTab>(initialTab);

  // ---- 起始页 ----
  const [homepageDraft, setHomepageDraft] = useState(homepage);
  useEffect(() => {
    setHomepageDraft(homepage);
  }, [homepage]);

  const handleSaveHomepage = useCallback(async (): Promise<void> => {
    const value = homepageDraft.trim();
    // 未改动不重复保存，也不弹提示
    if (value === homepage) {
      return;
    }
    try {
      await setHomepage(value);
      setStatus(
        t("settings.browserHomepageSaved", { defaultValue: "Homepage saved" }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [homepage, homepageDraft, setHomepage, t]);

  // ---- 密码管理 ----
  const [records, setRecords] = useState<PasswordRecord[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleId, setVisibleId] = useState<string | null>(null);
  const [plaintext, setPlaintext] = useState<Record<string, string>>({});
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [batchDeleteConfirm, setBatchDeleteConfirm] = useState(false);
  const [deletingBatch, setDeletingBatch] = useState(false);
  const [newPasswordSite, setNewPasswordSite] = useState("");
  const [newPasswordUser, setNewPasswordUser] = useState("");
  const [newPasswordValue, setNewPasswordValue] = useState("");
  const [addingPassword, setAddingPassword] = useState(false);
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [passwordDialogError, setPasswordDialogError] = useState("");
  const passwordSiteInputRef = useRef<HTMLInputElement | null>(null);

  const loadRecords = useCallback(async (): Promise<void> => {
    setRecordsLoading(true);
    try {
      setRecords(await window.snow.browserPasswordsList());
    } catch {
      // 列表加载失败时保留旧数据
    } finally {
      setRecordsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRecords();
  }, [loadRecords]);

  const handleToggleVisible = async (id: string): Promise<void> => {
    if (visibleId === id) {
      setVisibleId(null);
      return;
    }
    setVisibleId(id);
    if (plaintext[id] === undefined) {
      try {
        const record = await window.snow.browserPasswordGet(id);
        setPlaintext((prev) => ({
          ...prev,
          [id]: record?.password ?? "",
        }));
      } catch {
        setPlaintext((prev) => ({ ...prev, [id]: "" }));
      }
    }
  };

  const handleDeleteRecord = async (id: string): Promise<void> => {
    setDeletingId(id);
    try {
      await window.snow.browserPasswordDelete(id);
      setRecords((prev) => prev.filter((item) => item.id !== id));
      setSelectedIds((prev) => {
        if (!prev.has(id)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    } catch {
      // 删除失败静默
    } finally {
      setDeletingId(null);
    }
  };

  const toggleSelectRecord = (id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleSelectAll = (): void => {
    setSelectedIds((prev) => {
      const allSelected =
        filteredRecords.length > 0 &&
        filteredRecords.every((record) => prev.has(record.id));
      return allSelected
        ? new Set()
        : new Set(filteredRecords.map((r) => r.id));
    });
  };

  const handleBatchDelete = async (): Promise<void> => {
    const ids = [...selectedIds];
    if (ids.length === 0) {
      setBatchDeleteConfirm(false);
      return;
    }
    setDeletingBatch(true);
    try {
      await window.snow.browserPasswordDeleteBatch(ids);
      const idSet = new Set(ids);
      setRecords((prev) => prev.filter((item) => !idSet.has(item.id)));
      setSelectedIds(new Set());
      setPlaintext((prev) => {
        const next = { ...prev };
        for (const id of ids) {
          delete next[id];
        }
        return next;
      });
      setVisibleId((prev) => (prev !== null && idSet.has(prev) ? null : prev));
    } catch {
      // 删除失败静默
    } finally {
      setDeletingBatch(false);
      setBatchDeleteConfirm(false);
    }
  };

  const filteredRecords = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) {
      return records;
    }
    return records.filter((record) => {
      const host = displayHost(record.origin).toLowerCase();
      const username = record.username.toLowerCase();
      return host.includes(query) || username.includes(query);
    });
  }, [records, searchQuery]);

  const newPasswordOrigin = resolveSiteOrigin(newPasswordSite);
  const canAddPassword =
    newPasswordOrigin !== null && newPasswordValue.length > 0;

  const openPasswordDialog = (): void => {
    setPasswordDialogError("");
    setNewPasswordSite("");
    setNewPasswordUser("");
    setNewPasswordValue("");
    setPasswordDialogOpen(true);
  };

  const closePasswordDialog = (): void => {
    if (addingPassword) {
      return;
    }
    setPasswordDialogOpen(false);
    setPasswordDialogError("");
  };

  const handleAddPassword = async (): Promise<void> => {
    if (!newPasswordOrigin || !newPasswordValue || addingPassword) {
      return;
    }
    setAddingPassword(true);
    setPasswordDialogError("");
    try {
      const result = await window.snow.browserPasswordSave({
        origin: newPasswordOrigin,
        username: newPasswordUser.trim(),
        password: newPasswordValue,
      });
      await loadRecords();
      setPlaintext((prev) => {
        const next = { ...prev };
        delete next[result.id];
        return next;
      });
      setNewPasswordSite("");
      setNewPasswordUser("");
      setNewPasswordValue("");
      setPasswordDialogOpen(false);
      setStatus(
        t(
          result.updated
            ? "settings.browserPasswordUpdated"
            : "settings.browserPasswordAdded",
          {
            defaultValue: result.updated
              ? "Password updated for this site"
              : "Password saved",
          },
        ),
      );
    } catch (err) {
      setPasswordDialogError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingPassword(false);
    }
  };

  // ---- 书签管理 ----
  const [bookmarkSearchQuery, setBookmarkSearchQuery] = useState("");
  const [newBookmarkTitle, setNewBookmarkTitle] = useState("");
  const [newBookmarkUrl, setNewBookmarkUrl] = useState("");
  const [newBookmarkFolder, setNewBookmarkFolder] = useState("");
  const [addingBookmark, setAddingBookmark] = useState(false);
  const [selectedBookmarkIds, setSelectedBookmarkIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [bookmarkBatchDeleteConfirm, setBookmarkBatchDeleteConfirm] =
    useState(false);
  const [deletingBookmarkBatch, setDeletingBookmarkBatch] = useState(false);
  const [deletingBookmarkId, setDeletingBookmarkId] = useState<string | null>(
    null,
  );
  // 行内编辑：editingBookmarkId 非空时该行三列变输入框。
  const [editingBookmarkId, setEditingBookmarkId] = useState<string | null>(
    null,
  );
  const [bookmarkEditDraft, setBookmarkEditDraft] = useState({
    title: "",
    url: "",
    folder: "",
  });

  const filteredBookmarks = useMemo(() => {
    const query = bookmarkSearchQuery.trim().toLowerCase();
    if (!query) {
      return storedBookmarks;
    }
    return storedBookmarks.filter(
      (bookmark) =>
        bookmark.title.toLowerCase().includes(query) ||
        bookmark.url.toLowerCase().includes(query) ||
        bookmark.folder.toLowerCase().includes(query),
    );
  }, [storedBookmarks, bookmarkSearchQuery]);

  const handleAddBookmark = async (): Promise<void> => {
    const url = newBookmarkUrl.trim();
    if (!url || addingBookmark) {
      return;
    }
    setAddingBookmark(true);
    try {
      await addBookmark(url, newBookmarkTitle.trim(), newBookmarkFolder.trim());
      setNewBookmarkTitle("");
      setNewBookmarkUrl("");
      setNewBookmarkFolder("");
    } catch {
      // 新增失败（URL 非法等）静默，输入保留可修正
    } finally {
      setAddingBookmark(false);
    }
  };

  const toggleSelectBookmark = (id: string): void => {
    setSelectedBookmarkIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleSelectAllBookmarks = (): void => {
    setSelectedBookmarkIds((prev) => {
      const allSelected =
        filteredBookmarks.length > 0 &&
        filteredBookmarks.every((bookmark) => prev.has(bookmark.id));
      return allSelected
        ? new Set()
        : new Set(filteredBookmarks.map((bookmark) => bookmark.id));
    });
  };

  const startEditBookmark = (bookmark: {
    id: string;
    title: string;
    url: string;
    folder: string;
  }): void => {
    setEditingBookmarkId(bookmark.id);
    setBookmarkEditDraft({
      title: bookmark.title,
      url: bookmark.url,
      folder: bookmark.folder,
    });
  };

  const handleSaveBookmark = async (): Promise<void> => {
    if (!editingBookmarkId) {
      return;
    }
    const url = bookmarkEditDraft.url.trim();
    if (!url) {
      return;
    }
    try {
      await updateBookmark(
        editingBookmarkId,
        url,
        bookmarkEditDraft.title,
        bookmarkEditDraft.folder,
      );
    } catch {
      // 保存失败（URL 非法等）静默，编辑状态退出
    } finally {
      setEditingBookmarkId(null);
    }
  };

  const handleDeleteBookmark = async (id: string): Promise<void> => {
    setDeletingBookmarkId(id);
    try {
      await removeBookmark(id);
      setSelectedBookmarkIds((prev) => {
        if (!prev.has(id)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setEditingBookmarkId((prev) => (prev === id ? null : prev));
    } catch {
      // 删除失败静默
    } finally {
      setDeletingBookmarkId(null);
    }
  };

  const handleBatchDeleteBookmarks = async (): Promise<void> => {
    const ids = [...selectedBookmarkIds];
    if (ids.length === 0) {
      setBookmarkBatchDeleteConfirm(false);
      return;
    }
    setDeletingBookmarkBatch(true);
    try {
      await window.snow.browserBookmarkDeleteBatch(ids);
      const idSet = new Set(ids);
      setSelectedBookmarkIds(new Set());
      setEditingBookmarkId((prev) =>
        prev !== null && idSet.has(prev) ? null : prev,
      );
    } catch {
      // 删除失败静默
    } finally {
      setDeletingBookmarkBatch(false);
      setBookmarkBatchDeleteConfirm(false);
    }
  };

  // ---- 导入 ----
  // sources 为 null 表示尚未检测过本机浏览器（进入界面不自动检测）
  const [sources, setSources] = useState<ImportSource[] | null>(null);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [importPasswords, setImportPasswords] = useState(true);
  const [importCookies, setImportCookies] = useState(true);
  const [importBookmarksChecked, setImportBookmarksChecked] = useState(true);
  const [importing, setImporting] = useState(false);
  const [status, setStatus] = useState("");
  const [warning, setWarning] = useState("");
  const [error, setError] = useState("");
  const isMountedRef = useRef(true);

  // ---- 浏览器环境兼容（默认开启） ----
  const [chromeCompatEnabled, setChromeCompatEnabled] = useState(true);
  const [chromeCompatUa, setChromeCompatUa] = useState("");
  const [chromeCompatUaDraft, setChromeCompatUaDraft] = useState("");
  const [defaultChromeUa, setDefaultChromeUa] = useState("");

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      window.snow.getSystemSettingValue(BROWSER_CHROME_COMPAT_SETTING_CODE),
      window.snow.getSystemSettingValue(BROWSER_CHROME_COMPAT_UA_SETTING_CODE),
      window.snow.browserDefaultUserAgent().catch(() => ""),
    ])
      .then(([compatRaw, userAgentRaw, defaultUserAgent]) => {
        if (cancelled) {
          return;
        }
        setChromeCompatEnabled(resolveBrowserChromeCompatSetting(compatRaw));
        const savedUserAgent = (userAgentRaw ?? "").trim();
        setChromeCompatUa(savedUserAgent);
        // 输入框直接显示生效值：未自定义时展示内核默认 UA。
        setChromeCompatUaDraft(savedUserAgent || defaultUserAgent);
        setDefaultChromeUa(defaultUserAgent);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const handleChromeCompatChange = useCallback(
    async (enabled: boolean): Promise<void> => {
      const previous = chromeCompatEnabled;
      setChromeCompatEnabled(enabled);
      try {
        await window.snow.setSystemSetting(
          BROWSER_CHROME_COMPAT_SETTING_NAME,
          BROWSER_CHROME_COMPAT_SETTING_CODE,
          enabled ? "true" : "false",
        );
        setStatus(
          t("settings.browserCompatSaved", {
            defaultValue: "Saved. Reload open pages to apply.",
          }),
        );
      } catch (err) {
        setChromeCompatEnabled(previous);
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [chromeCompatEnabled, t],
  );

  const handleChromeCompatUaSave = useCallback(async (): Promise<void> => {
    const value = chromeCompatUaDraft.trim();
    // 与内核默认值相同按「留空」存储，避免升级内核后仍固定旧版本。
    const next = value === "" || value === defaultChromeUa ? "" : value;
    if (next === chromeCompatUa) {
      setChromeCompatUaDraft(next || defaultChromeUa);
      return;
    }
    try {
      await window.snow.setSystemSetting(
        BROWSER_CHROME_COMPAT_UA_SETTING_NAME,
        BROWSER_CHROME_COMPAT_UA_SETTING_CODE,
        next,
      );
      setChromeCompatUa(next);
      setChromeCompatUaDraft(next || defaultChromeUa);
      setStatus(
        t("settings.browserCompatSaved", {
          defaultValue: "Saved. Reload open pages to apply.",
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [chromeCompatUa, chromeCompatUaDraft, defaultChromeUa, t]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadSources = useCallback(async (): Promise<void> => {
    setSourcesLoading(true);
    setError("");
    try {
      const list = await window.snow.browserImportSources();
      if (!isMountedRef.current) {
        return;
      }
      setSources(list);
      setSelectedIndex((prev) =>
        prev !== null && prev < list.length ? prev : list.length > 0 ? 0 : null,
      );
    } catch (err) {
      if (isMountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isMountedRef.current) {
        setSourcesLoading(false);
      }
    }
  }, []);

  const current =
    selectedIndex !== null && sources !== null ? sources[selectedIndex] : null;

  const canImport =
    current !== null &&
    !importing &&
    ((importPasswords && current.passwordCount > 0) ||
      (importCookies && current.cookieCount > 0) ||
      (importBookmarksChecked && current.bookmarkCount > 0));

  const handleImport = async (): Promise<void> => {
    if (!current) {
      return;
    }
    setImporting(true);
    setError("");
    setWarning("");
    setStatus("");
    try {
      const passwords =
        importPasswords && current.passwordCount > 0
          ? await window.snow.browserImportPasswords(
              current.id,
              current.profile,
            )
          : null;
      const cookies =
        importCookies && current.cookieCount > 0
          ? await window.snow.browserImportCookies(current.id, current.profile)
          : null;
      const bookmarks =
        importBookmarksChecked && current.bookmarkCount > 0
          ? await window.snow.browserImportBookmarks(
              current.id,
              current.profile,
            )
          : null;
      if (isMountedRef.current) {
        await loadRecords();
        // 汇总弹出式提示（AutoDismissNotice）。
        const parts: string[] = [];
        let failed = 0;
        if (passwords) {
          parts.push(
            t("settings.browserImportPasswordsResult", {
              values: {
                imported: passwords.imported,
                total: passwords.total,
              },
            }),
          );
          failed += passwords.skipped;
        }
        if (cookies) {
          parts.push(
            t("settings.browserImportCookiesResult", {
              values: {
                imported: cookies.imported,
                total: cookies.total,
              },
            }),
          );
          failed += cookies.failed;
        }
        if (bookmarks) {
          parts.push(
            t("settings.browserImportBookmarksResult", {
              values: {
                imported: bookmarks.imported,
                total: bookmarks.total,
              },
            }),
          );
          failed += bookmarks.skipped;
        }
        if (parts.length > 0) {
          if (failed > 0) {
            // 部分失败：以警告提示展示完整统计。
            setStatus("");
            setWarning(
              `${parts.join("、")}（${t("settings.browserImportPartialFail", {
                values: { failed },
                defaultValue: "{{failed}} items failed",
              })}）`,
            );
          } else {
            setStatus(parts.join("、"));
          }
        }
      }
    } catch (err) {
      if (isMountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isMountedRef.current) {
        setImporting(false);
      }
    }
  };

  return (
    <div
      className={`api-settings-page${
        activeTab === "history" ? " browser-history-page" : ""
      }`}
      role="region"
    >
      {/* 顶部 Tab：浏览器设置 / 显示尺寸设备 / 用户脚本 */}
      <div className="import-settings-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "settings"}
          className={`import-settings-tab ${activeTab === "settings" ? "active" : ""}`}
          onClick={() => setActiveTab("settings")}
        >
          {t("settings.browserSettingsTitle", {
            defaultValue: "Browser settings",
          })}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "devices"}
          className={`import-settings-tab ${activeTab === "devices" ? "active" : ""}`}
          onClick={() => setActiveTab("devices")}
        >
          <Smartphone size={13} strokeWidth={1.8} />
          {t("settings.browserDevicesTitle")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "userscripts"}
          className={`import-settings-tab ${
            activeTab === "userscripts" ? "active" : ""
          }`}
          onClick={() => setActiveTab("userscripts")}
        >
          <TampermonkeyIcon size={13} />
          {t("userscripts.title")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "history"}
          className={`import-settings-tab ${
            activeTab === "history" ? "active" : ""
          }`}
          onClick={() => setActiveTab("history")}
        >
          <History size={13} strokeWidth={1.8} />
          {t("settings.browserHistory")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "agent"}
          className={`import-settings-tab ${
            activeTab === "agent" ? "active" : ""
          }`}
          onClick={() => setActiveTab("agent")}
        >
          <Bot size={13} strokeWidth={1.8} />
          {t("settings.browserAgentAccess")}
        </button>
      </div>

      {activeTab === "userscripts" ? (
        <UserscriptsSection />
      ) : activeTab === "devices" ? (
        <DisplayDevicesSection />
      ) : activeTab === "history" ? (
        <HistorySection />
      ) : activeTab === "agent" ? (
        <AgentAccessSection />
      ) : (
        <>
          {/* 概览卡片 */}
          <div className="api-settings-summary-grid browser-settings-summary-grid">
            <div className="api-settings-summary-card">
              <KeyRound size={15} strokeWidth={1.8} />
              <span>{records.length}</span>
              <small>
                {t("settings.browserSavedPasswords", {
                  defaultValue: "Saved passwords",
                })}
              </small>
            </div>
            <div className="api-settings-summary-card">
              <Cookie size={15} strokeWidth={1.8} />
              <span>
                {sources?.reduce(
                  (sum, source) => sum + source.cookieCount,
                  0,
                ) ?? 0}
              </span>
              <small>
                {t("settings.browserLocalCookies", {
                  defaultValue: "Cookies on this device",
                })}
              </small>
            </div>
            <div className="api-settings-summary-card">
              <Bookmark size={15} strokeWidth={1.8} />
              <span>{storedBookmarks.length}</span>
              <small>
                {t("settings.browserBookmarks", {
                  defaultValue: "Bookmarks",
                })}
              </small>
            </div>
            <div className="api-settings-summary-card wide">
              <Globe size={15} strokeWidth={1.8} />
              <span className="browser-settings-homepage-value">
                {homepage || "—"}
              </span>
              <small>
                {t("settings.browserHomepage", { defaultValue: "Homepage" })}
              </small>
            </div>
          </div>

          {/* 浏览器环境兼容 */}
          <div className="browser-settings-section">
            <div className="api-settings-form-section-header">
              <span className="api-settings-form-section-title">
                {t("settings.browserCompatTitle", {
                  defaultValue: "Browser environment compatibility",
                })}
                <ApiSettingsHintIcon
                  hint={t("settings.browserCompatHint", {
                    defaultValue:
                      "Report a standard Chrome identity (UA and window.chrome) so Cloudflare and similar checks accept the built-in browser. Turn off to restore the Electron identity. Reload open pages to apply.",
                  })}
                />
              </span>
            </div>
            <label className="toggle-switch system-prompt-switch">
              <input
                type="checkbox"
                checked={chromeCompatEnabled}
                onChange={(event) =>
                  void handleChromeCompatChange(event.target.checked)
                }
                hidden
              />
              <span className="toggle-slider" />
              <span>
                {chromeCompatEnabled
                  ? t("settings.enabled", { defaultValue: "Enabled" })
                  : t("settings.inactive", { defaultValue: "Disabled" })}
              </span>
            </label>
            <label className="api-settings-field wide">
              <ApiSettingsFieldLabel
                hint={t("settings.browserCompatUaHint", {
                  defaultValue:
                    "Clear the field to fall back to the kernel default. Must be a full UA starting with Mozilla/; keep the Chrome major version aligned with the Electron kernel, otherwise human verification may fail.",
                })}
              >
                {t("settings.browserCompatUa", { defaultValue: "User-Agent" })}
              </ApiSettingsFieldLabel>
              <input
                value={chromeCompatUaDraft}
                onChange={(event) => setChromeCompatUaDraft(event.target.value)}
                onBlur={() => void handleChromeCompatUaSave()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleChromeCompatUaSave();
                  }
                }}
                spellCheck={false}
                disabled={!chromeCompatEnabled}
              />
            </label>
          </div>

          {/* 起始页 */}
          <div className="browser-settings-section">
            <div className="api-settings-form-section-header">
              <span className="api-settings-form-section-title">
                {t("settings.browserHomepage", { defaultValue: "Homepage" })}
                <ApiSettingsHintIcon
                  hint={t("settings.browserHomepageHint", {
                    defaultValue: "Empty means a blank page",
                  })}
                />
              </span>
            </div>
            <div className="browser-settings-homepage-row">
              <input
                type="text"
                className="browser-settings-input"
                value={homepageDraft}
                onChange={(e) => setHomepageDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleSaveHomepage();
                  }
                }}
                onBlur={() => void handleSaveHomepage()}
                placeholder={t("settings.browserHomepagePlaceholder", {
                  defaultValue: "Enter URL, leave empty for blank page",
                })}
                spellCheck={false}
              />
            </div>
          </div>

          {/* 从本机浏览器导入 */}
          <div className="browser-settings-section">
            <div className="api-settings-form-section-header">
              <span className="api-settings-form-section-title">
                {t("settings.browserImport", { defaultValue: "Import" })}
                <ApiSettingsHintIcon
                  hint={t("settings.browserImportHint", {
                    defaultValue:
                      "Imported passwords are encrypted into the vault; cookies are written into the current browser session",
                  })}
                />
              </span>
            </div>

            {sourcesLoading ? (
              <div className="browser-settings-loading">
                <Loader2 size={16} strokeWidth={1.8} className="spin" />
              </div>
            ) : sources === null ? (
              <div className="browser-settings-empty">
                <button
                  type="button"
                  className="browser-settings-scan-action"
                  onClick={() => void loadSources()}
                >
                  <ScanSearch size={13} strokeWidth={1.8} />
                  <span>
                    {t("settings.browserImportScan", {
                      defaultValue: "Scan local browsers",
                    })}
                  </span>
                </button>
              </div>
            ) : sources.length === 0 ? (
              <div className="browser-settings-empty">
                <span>
                  {t("settings.browserImportNoSources", {
                    defaultValue:
                      "No local browser data detected (close the browser first and retry)",
                  })}
                </span>
                <button
                  type="button"
                  className="browser-settings-scan-action"
                  onClick={() => void loadSources()}
                >
                  <ScanSearch size={13} strokeWidth={1.8} />
                  <span>
                    {t("settings.browserImportRescan", {
                      defaultValue: "Rescan",
                    })}
                  </span>
                </button>
              </div>
            ) : (
              <>
                <div className="browser-settings-source-list">
                  {sources.map((source, index) => (
                    <label
                      key={`${source.id}-${source.profile}`}
                      className={`browser-settings-source${
                        selectedIndex === index ? " is-selected" : ""
                      }`}
                    >
                      <input
                        type="radio"
                        name="browser-import-source"
                        checked={selectedIndex === index}
                        onChange={() => {
                          setSelectedIndex(index);
                        }}
                      />
                      {(() => {
                        const BrowserLogo =
                          BROWSER_LOGOS[source.id as BrowserLogoId];
                        return BrowserLogo ? (
                          <BrowserLogo
                            size={24}
                            className="browser-settings-source-logo"
                          />
                        ) : null;
                      })()}
                      <span className="browser-settings-source-info">
                        <span className="browser-settings-source-name">
                          {source.name}
                          {source.profile !== "Default" && (
                            <span className="browser-settings-source-profile">
                              {source.profile}
                            </span>
                          )}
                          {source.accountName && (
                            <span className="browser-settings-source-account">
                              {source.accountName}
                            </span>
                          )}
                        </span>
                        <span className="browser-settings-source-counts">
                          {t("settings.browserImportCounts", {
                            values: {
                              passwords: source.passwordCount,
                              cookies: source.cookieCount,
                              bookmarks: source.bookmarkCount,
                            },
                            defaultValue:
                              "{{passwords}} passwords · {{cookies}} cookies · {{bookmarks}} bookmarks",
                          })}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>

                {current?.note && (
                  <div className="browser-settings-warning">
                    <AlertTriangle size={13} strokeWidth={1.8} />
                    <span>{current.note}</span>
                  </div>
                )}

                {current && (
                  <div className="browser-settings-import-options">
                    <label className="browser-settings-import-option">
                      <input
                        type="checkbox"
                        checked={importPasswords}
                        disabled={current.passwordCount === 0}
                        onChange={(e) => setImportPasswords(e.target.checked)}
                      />
                      <KeyRound size={13} strokeWidth={1.8} />
                      <span>
                        {t("settings.browserImportPasswordsOption", {
                          values: { count: current.passwordCount },
                          defaultValue: "Import passwords ({{count}})",
                        })}
                      </span>
                    </label>
                    <label className="browser-settings-import-option">
                      <input
                        type="checkbox"
                        checked={importCookies}
                        disabled={current.cookieCount === 0}
                        onChange={(e) => setImportCookies(e.target.checked)}
                      />
                      <Cookie size={13} strokeWidth={1.8} />
                      <span>
                        {t("settings.browserImportCookiesOption", {
                          values: { count: current.cookieCount },
                          defaultValue: "Import cookies ({{count}})",
                        })}
                      </span>
                    </label>
                    <label className="browser-settings-import-option">
                      <input
                        type="checkbox"
                        checked={importBookmarksChecked}
                        disabled={current.bookmarkCount === 0}
                        onChange={(e) =>
                          setImportBookmarksChecked(e.target.checked)
                        }
                      />
                      <Bookmark size={13} strokeWidth={1.8} />
                      <span>
                        {t("settings.browserImportBookmarksOption", {
                          values: { count: current.bookmarkCount },
                          defaultValue: "Import bookmarks ({{count}})",
                        })}
                      </span>
                    </label>
                  </div>
                )}
              </>
            )}
          </div>

          {sources !== null && sources.length > 0 && (
            <div className="api-settings-actions browser-settings-actions">
              <button
                className="api-settings-action-btn primary"
                onClick={() => void handleImport()}
                type="button"
                disabled={!canImport}
              >
                {importing ? (
                  <Loader2 size={15} className="spin" />
                ) : (
                  <Download size={15} />
                )}
                <span>
                  {t("settings.browserImportAction", {
                    defaultValue: "Import selected",
                  })}
                </span>
              </button>
            </div>
          )}

          {/* 密码管理 */}
          <div className="browser-settings-section">
            <div className="api-settings-form-section-header">
              <span className="api-settings-form-section-title">
                {t("settings.browserPasswords", { defaultValue: "Passwords" })}
              </span>
              <button
                type="button"
                className="browser-settings-scan-action"
                onClick={openPasswordDialog}
                title={t("settings.browserPasswordAddAction", {
                  defaultValue: "Add password",
                })}
              >
                <Plus size={13} strokeWidth={2} />
                <span>
                  {t("settings.browserPasswordAddAction", {
                    defaultValue: "Add password",
                  })}
                </span>
              </button>
            </div>

            <div className="api-settings-manual-form">
              <div className="api-settings-manual-header">
                <strong>
                  {t("settings.browserPasswordsManualTitle", {
                    defaultValue: "Manage saved passwords",
                  })}
                  <ApiSettingsHintIcon
                    hint={t("settings.browserPasswordsHint", {
                      defaultValue:
                        "Stored AES-256-GCM encrypted, key protected by the OS keychain",
                    })}
                  />
                </strong>
              </div>

              <div className="api-settings-form-body">
                {recordsLoading ? (
                  <div className="browser-settings-loading">
                    <Loader2 size={16} strokeWidth={1.8} className="spin" />
                  </div>
                ) : records.length === 0 ? (
                  <div className="browser-settings-empty">
                    {t("settings.browserPasswordsEmpty", {
                      defaultValue:
                        "No saved passwords yet. Add one above, let them save automatically when you submit a login form, or import them from another browser below.",
                    })}
                  </div>
                ) : (
                  <>
                    <div className="browser-settings-search-row">
                      <Search size={13} strokeWidth={1.8} />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder={t("settings.browserPasswordSearch", {
                          defaultValue: "Search site or username",
                        })}
                        spellCheck={false}
                      />
                      {searchQuery && (
                        <button
                          type="button"
                          className="browser-settings-search-clear"
                          onClick={() => setSearchQuery("")}
                          aria-label={t("common.clear", {
                            defaultValue: "Clear",
                          })}
                          title={t("common.clear", { defaultValue: "Clear" })}
                        >
                          <X size={13} strokeWidth={1.8} />
                        </button>
                      )}
                      {searchQuery && (
                        <span className="browser-settings-search-count">
                          {filteredRecords.length}/{records.length}
                        </span>
                      )}
                    </div>

                    {selectedIds.size > 0 && (
                      <div className="browser-settings-batch-bar">
                        <span>
                          {t("settings.browserPasswordSelectedCount", {
                            values: { count: selectedIds.size },
                            defaultValue: "{{count}} selected",
                          })}
                        </span>
                        <button
                          type="button"
                          className="browser-settings-batch-delete"
                          onClick={() => setBatchDeleteConfirm(true)}
                          disabled={deletingBatch}
                        >
                          {deletingBatch ? (
                            <Loader2
                              size={13}
                              strokeWidth={1.8}
                              className="spin"
                            />
                          ) : (
                            <Trash2 size={13} strokeWidth={1.8} />
                          )}
                          <span>
                            {t("settings.browserPasswordDeleteSelected", {
                              defaultValue: "Delete selected",
                            })}
                          </span>
                        </button>
                      </div>
                    )}

                    {filteredRecords.length === 0 ? (
                      <div className="browser-settings-empty">
                        {t("settings.browserPasswordSearchEmpty", {
                          defaultValue: "No passwords match your search",
                        })}
                      </div>
                    ) : (
                      <div className="browser-settings-table-wrap">
                        <table className="browser-settings-table">
                          <thead>
                            <tr>
                              <th className="browser-settings-table-select">
                                <input
                                  type="checkbox"
                                  checked={
                                    filteredRecords.length > 0 &&
                                    filteredRecords.every((record) =>
                                      selectedIds.has(record.id),
                                    )
                                  }
                                  ref={(el) => {
                                    if (el) {
                                      el.indeterminate =
                                        filteredRecords.some((record) =>
                                          selectedIds.has(record.id),
                                        ) &&
                                        !filteredRecords.every((record) =>
                                          selectedIds.has(record.id),
                                        );
                                    }
                                  }}
                                  onChange={toggleSelectAll}
                                  aria-label={t(
                                    "settings.browserPasswordSelectAll",
                                    { defaultValue: "Select all" },
                                  )}
                                  title={t(
                                    "settings.browserPasswordSelectAll",
                                    {
                                      defaultValue: "Select all",
                                    },
                                  )}
                                />
                              </th>
                              <th>
                                {t("settings.browserPasswordSite", {
                                  defaultValue: "Site",
                                })}
                              </th>
                              <th>
                                {t("settings.browserPasswordUser", {
                                  defaultValue: "Username",
                                })}
                              </th>
                              <th>
                                {t("settings.browserPasswordValue", {
                                  defaultValue: "Password",
                                })}
                              </th>
                              <th className="browser-settings-table-actions" />
                            </tr>
                          </thead>
                          <tbody>
                            {filteredRecords.map((record) => (
                              <tr
                                key={record.id}
                                className={
                                  selectedIds.has(record.id)
                                    ? "is-selected"
                                    : ""
                                }
                              >
                                <td className="browser-settings-table-select">
                                  <input
                                    type="checkbox"
                                    checked={selectedIds.has(record.id)}
                                    onChange={() =>
                                      toggleSelectRecord(record.id)
                                    }
                                    aria-label={t(
                                      "settings.browserPasswordSelectRecord",
                                      { defaultValue: "Select this password" },
                                    )}
                                  />
                                </td>
                                <td className="browser-settings-table-host">
                                  {displayHost(record.origin)}
                                </td>
                                <td className="browser-settings-table-user">
                                  {record.username || "—"}
                                </td>
                                <td className="browser-settings-table-secret">
                                  {visibleId === record.id
                                    ? plaintext[record.id] || "••••••"
                                    : "••••••"}
                                </td>
                                <td className="browser-settings-table-actions">
                                  <button
                                    type="button"
                                    className="browser-settings-icon-btn"
                                    onClick={() =>
                                      void handleToggleVisible(record.id)
                                    }
                                    aria-label={t(
                                      visibleId === record.id
                                        ? "settings.browserPasswordHide"
                                        : "settings.browserPasswordShow",
                                    )}
                                    title={t(
                                      visibleId === record.id
                                        ? "settings.browserPasswordHide"
                                        : "settings.browserPasswordShow",
                                    )}
                                  >
                                    {visibleId === record.id ? (
                                      <EyeOff size={14} strokeWidth={1.8} />
                                    ) : (
                                      <Eye size={14} strokeWidth={1.8} />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    className="browser-settings-icon-btn is-danger"
                                    onClick={() =>
                                      void handleDeleteRecord(record.id)
                                    }
                                    disabled={deletingId === record.id}
                                    aria-label={t("common.delete", {
                                      defaultValue: "Delete",
                                    })}
                                    title={t("common.delete", {
                                      defaultValue: "Delete",
                                    })}
                                  >
                                    {deletingId === record.id ? (
                                      <Loader2
                                        size={14}
                                        strokeWidth={1.8}
                                        className="spin"
                                      />
                                    ) : (
                                      <Trash2 size={14} strokeWidth={1.8} />
                                    )}
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>

          {/* 书签管理 */}
          <div className="browser-settings-section">
            <div className="api-settings-form-section-header">
              <span className="api-settings-form-section-title">
                {t("settings.browserBookmarks", {
                  defaultValue: "Bookmarks",
                })}
              </span>
            </div>

            <div className="api-settings-manual-form">
              <div className="api-settings-manual-header">
                <strong>
                  {t("settings.browserBookmarksManageTitle", {
                    defaultValue: "Manage bookmarks",
                  })}
                  <ApiSettingsHintIcon
                    hint={t("settings.browserBookmarksHint", {
                      defaultValue:
                        "Imported from local browsers or saved from the embedded browser, shown in the bookmarks bar",
                    })}
                  />
                </strong>
              </div>

              <div className="api-settings-form-body">
                {storedBookmarks.length === 0 ? (
                  <div className="browser-settings-empty">
                    {t("settings.browserBookmarksEmpty", {
                      defaultValue:
                        "No bookmarks yet. Import them above or click the star in the embedded browser",
                    })}
                  </div>
                ) : (
                  <>
                    <div className="browser-settings-search-row">
                      <Search size={13} strokeWidth={1.8} />
                      <input
                        type="text"
                        value={bookmarkSearchQuery}
                        onChange={(e) => setBookmarkSearchQuery(e.target.value)}
                        placeholder={t("settings.browserBookmarkSearch", {
                          defaultValue: "Search title, URL or folder",
                        })}
                        spellCheck={false}
                      />
                      {bookmarkSearchQuery && (
                        <button
                          type="button"
                          className="browser-settings-search-clear"
                          onClick={() => setBookmarkSearchQuery("")}
                          aria-label={t("common.clear", {
                            defaultValue: "Clear",
                          })}
                          title={t("common.clear", {
                            defaultValue: "Clear",
                          })}
                        >
                          <X size={13} strokeWidth={1.8} />
                        </button>
                      )}
                      {bookmarkSearchQuery && (
                        <span className="browser-settings-search-count">
                          {filteredBookmarks.length}/{storedBookmarks.length}
                        </span>
                      )}
                    </div>

                    {/* 新增行：标题 / URL / 文件夹 + 添加 */}
                    <div className="browser-settings-add-row">
                      <input
                        type="text"
                        className="browser-settings-add-input"
                        value={newBookmarkTitle}
                        onChange={(e) => setNewBookmarkTitle(e.target.value)}
                        placeholder={t("settings.browserBookmarkTitle", {
                          defaultValue: "Title",
                        })}
                        spellCheck={false}
                      />
                      <input
                        type="text"
                        className="browser-settings-add-input is-url"
                        value={newBookmarkUrl}
                        onChange={(e) => setNewBookmarkUrl(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleAddBookmark();
                          }
                        }}
                        placeholder={t("settings.browserBookmarkUrl", {
                          defaultValue: "URL",
                        })}
                        spellCheck={false}
                      />
                      <input
                        type="text"
                        className="browser-settings-add-input"
                        value={newBookmarkFolder}
                        onChange={(e) => setNewBookmarkFolder(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleAddBookmark();
                          }
                        }}
                        placeholder={t(
                          "settings.browserBookmarkFolderPlaceholder",
                          {
                            defaultValue: "Folder (optional, e.g. News/Tech)",
                          },
                        )}
                        spellCheck={false}
                      />
                      <button
                        type="button"
                        className="browser-settings-add-btn"
                        onClick={() => void handleAddBookmark()}
                        disabled={!newBookmarkUrl.trim() || addingBookmark}
                        aria-label={t("settings.browserBookmarkAddAction", {
                          defaultValue: "Add bookmark",
                        })}
                        title={t("settings.browserBookmarkAddAction", {
                          defaultValue: "Add bookmark",
                        })}
                      >
                        {addingBookmark ? (
                          <Loader2
                            size={13}
                            strokeWidth={1.8}
                            className="spin"
                          />
                        ) : (
                          <Plus size={13} strokeWidth={2} />
                        )}
                      </button>
                    </div>

                    {selectedBookmarkIds.size > 0 && (
                      <div className="browser-settings-batch-bar">
                        <span>
                          {t("settings.browserBookmarkSelectedCount", {
                            values: { count: selectedBookmarkIds.size },
                            defaultValue: "{{count}} selected",
                          })}
                        </span>
                        <button
                          type="button"
                          className="browser-settings-batch-delete"
                          onClick={() => setBookmarkBatchDeleteConfirm(true)}
                          disabled={deletingBookmarkBatch}
                        >
                          {deletingBookmarkBatch ? (
                            <Loader2
                              size={13}
                              strokeWidth={1.8}
                              className="spin"
                            />
                          ) : (
                            <Trash2 size={13} strokeWidth={1.8} />
                          )}
                          <span>
                            {t("settings.browserBookmarkDeleteSelected", {
                              defaultValue: "Delete selected",
                            })}
                          </span>
                        </button>
                      </div>
                    )}

                    {filteredBookmarks.length === 0 ? (
                      <div className="browser-settings-empty">
                        {t("settings.browserBookmarkSearchEmpty", {
                          defaultValue: "No bookmarks match your search",
                        })}
                      </div>
                    ) : (
                      <div className="browser-settings-table-wrap">
                        <table className="browser-settings-table">
                          <thead>
                            <tr>
                              <th className="browser-settings-table-select">
                                <input
                                  type="checkbox"
                                  checked={
                                    filteredBookmarks.length > 0 &&
                                    filteredBookmarks.every((bookmark) =>
                                      selectedBookmarkIds.has(bookmark.id),
                                    )
                                  }
                                  ref={(el) => {
                                    if (el) {
                                      el.indeterminate =
                                        filteredBookmarks.some((bookmark) =>
                                          selectedBookmarkIds.has(bookmark.id),
                                        ) &&
                                        !filteredBookmarks.every((bookmark) =>
                                          selectedBookmarkIds.has(bookmark.id),
                                        );
                                    }
                                  }}
                                  onChange={toggleSelectAllBookmarks}
                                  aria-label={t(
                                    "settings.browserPasswordSelectAll",
                                    { defaultValue: "Select all" },
                                  )}
                                  title={t(
                                    "settings.browserPasswordSelectAll",
                                    {
                                      defaultValue: "Select all",
                                    },
                                  )}
                                />
                              </th>
                              <th>
                                {t("settings.browserBookmarkFolder", {
                                  defaultValue: "Folder",
                                })}
                              </th>
                              <th>
                                {t("settings.browserBookmarkTitle", {
                                  defaultValue: "Title",
                                })}
                              </th>
                              <th>
                                {t("settings.browserBookmarkUrl", {
                                  defaultValue: "URL",
                                })}
                              </th>
                              <th className="browser-settings-table-actions" />
                            </tr>
                          </thead>
                          <tbody>
                            {filteredBookmarks.map((bookmark) =>
                              editingBookmarkId === bookmark.id ? (
                                <tr key={bookmark.id} className="is-editing">
                                  <td className="browser-settings-table-select" />
                                  <td className="browser-bookmark-folder-cell">
                                    <input
                                      type="text"
                                      className="browser-bookmark-edit-input"
                                      value={bookmarkEditDraft.folder}
                                      onChange={(e) =>
                                        setBookmarkEditDraft((prev) => ({
                                          ...prev,
                                          folder: e.target.value,
                                        }))
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                          e.preventDefault();
                                          void handleSaveBookmark();
                                        } else if (e.key === "Escape") {
                                          e.preventDefault();
                                          setEditingBookmarkId(null);
                                        }
                                      }}
                                      spellCheck={false}
                                    />
                                  </td>
                                  <td className="browser-bookmark-title-cell">
                                    <input
                                      type="text"
                                      className="browser-bookmark-edit-input"
                                      value={bookmarkEditDraft.title}
                                      onChange={(e) =>
                                        setBookmarkEditDraft((prev) => ({
                                          ...prev,
                                          title: e.target.value,
                                        }))
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                          e.preventDefault();
                                          void handleSaveBookmark();
                                        } else if (e.key === "Escape") {
                                          e.preventDefault();
                                          setEditingBookmarkId(null);
                                        }
                                      }}
                                      spellCheck={false}
                                    />
                                  </td>
                                  <td className="browser-bookmark-url-cell">
                                    <input
                                      type="text"
                                      className="browser-bookmark-edit-input is-url"
                                      value={bookmarkEditDraft.url}
                                      onChange={(e) =>
                                        setBookmarkEditDraft((prev) => ({
                                          ...prev,
                                          url: e.target.value,
                                        }))
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                          e.preventDefault();
                                          void handleSaveBookmark();
                                        } else if (e.key === "Escape") {
                                          e.preventDefault();
                                          setEditingBookmarkId(null);
                                        }
                                      }}
                                      spellCheck={false}
                                    />
                                  </td>
                                  <td className="browser-settings-table-actions">
                                    <button
                                      type="button"
                                      className="browser-settings-icon-btn is-primary"
                                      onClick={() => void handleSaveBookmark()}
                                      aria-label={t("common.save", {
                                        defaultValue: "Save",
                                      })}
                                      title={t("common.save", {
                                        defaultValue: "Save",
                                      })}
                                    >
                                      <Check size={14} strokeWidth={1.8} />
                                    </button>
                                    <button
                                      type="button"
                                      className="browser-settings-icon-btn"
                                      onClick={() => setEditingBookmarkId(null)}
                                      aria-label={t("common.cancel", {
                                        defaultValue: "Cancel",
                                      })}
                                      title={t("common.cancel", {
                                        defaultValue: "Cancel",
                                      })}
                                    >
                                      <X size={14} strokeWidth={1.8} />
                                    </button>
                                  </td>
                                </tr>
                              ) : (
                                <tr
                                  key={bookmark.id}
                                  className={
                                    selectedBookmarkIds.has(bookmark.id)
                                      ? "is-selected"
                                      : ""
                                  }
                                >
                                  <td className="browser-settings-table-select">
                                    <input
                                      type="checkbox"
                                      checked={selectedBookmarkIds.has(
                                        bookmark.id,
                                      )}
                                      onChange={() =>
                                        toggleSelectBookmark(bookmark.id)
                                      }
                                      aria-label={t(
                                        "settings.browserBookmarkSelectRecord",
                                        {
                                          defaultValue: "Select this bookmark",
                                        },
                                      )}
                                    />
                                  </td>
                                  <td
                                    className="browser-bookmark-folder-cell"
                                    title={bookmark.folder}
                                  >
                                    {bookmark.folder || "—"}
                                  </td>
                                  <td
                                    className="browser-bookmark-title-cell"
                                    title={bookmark.title}
                                  >
                                    {bookmark.title}
                                  </td>
                                  <td className="browser-bookmark-url-cell">
                                    <span title={bookmark.url}>
                                      {bookmark.url}
                                    </span>
                                  </td>
                                  <td className="browser-settings-table-actions">
                                    <button
                                      type="button"
                                      className="browser-settings-icon-btn"
                                      onClick={() =>
                                        startEditBookmark(bookmark)
                                      }
                                      aria-label={t("common.edit", {
                                        defaultValue: "Edit",
                                      })}
                                      title={t("common.edit", {
                                        defaultValue: "Edit",
                                      })}
                                    >
                                      <Pencil size={14} strokeWidth={1.8} />
                                    </button>
                                    <button
                                      type="button"
                                      className="browser-settings-icon-btn is-danger"
                                      onClick={() =>
                                        void handleDeleteBookmark(bookmark.id)
                                      }
                                      disabled={
                                        deletingBookmarkId === bookmark.id
                                      }
                                      aria-label={t("common.delete", {
                                        defaultValue: "Delete",
                                      })}
                                      title={t("common.delete", {
                                        defaultValue: "Delete",
                                      })}
                                    >
                                      {deletingBookmarkId === bookmark.id ? (
                                        <Loader2
                                          size={14}
                                          strokeWidth={1.8}
                                          className="spin"
                                        />
                                      ) : (
                                        <Trash2 size={14} strokeWidth={1.8} />
                                      )}
                                    </button>
                                  </td>
                                </tr>
                              ),
                            )}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      <ConfirmDialog
        open={batchDeleteConfirm}
        title={t("settings.browserPasswordBatchDeleteTitle", {
          defaultValue: "Delete selected passwords",
        })}
        message={t("settings.browserPasswordBatchDeleteMessage", {
          values: { count: selectedIds.size },
          defaultValue:
            "Delete the {{count}} selected passwords? This action cannot be undone.",
        })}
        confirmLabel={t("common.delete", { defaultValue: "Delete" })}
        cancelLabel={t("common.cancel", { defaultValue: "Cancel" })}
        variant="danger"
        onConfirm={() => void handleBatchDelete()}
        onCancel={() => setBatchDeleteConfirm(false)}
      />

      <ConfirmDialog
        open={bookmarkBatchDeleteConfirm}
        title={t("settings.browserBookmarkBatchDeleteTitle", {
          defaultValue: "Delete selected bookmarks",
        })}
        message={t("settings.browserBookmarkBatchDeleteMessage", {
          values: { count: selectedBookmarkIds.size },
          defaultValue:
            "Delete the {{count}} selected bookmarks? This action cannot be undone.",
        })}
        confirmLabel={t("common.delete", { defaultValue: "Delete" })}
        cancelLabel={t("common.cancel", { defaultValue: "Cancel" })}
        variant="danger"
        onConfirm={() => void handleBatchDeleteBookmarks()}
        onCancel={() => setBookmarkBatchDeleteConfirm(false)}
      />

      <FormDialog
        cancelLabel={t("common.cancel", { defaultValue: "Cancel" })}
        closeLabel={t("common.close", { defaultValue: "Close" })}
        confirmDisabled={!canAddPassword || addingPassword}
        confirmLabel={t("common.save", { defaultValue: "Save" })}
        initialFocusRef={passwordSiteInputRef}
        isSubmitting={addingPassword}
        onCancel={closePasswordDialog}
        onConfirm={() => void handleAddPassword()}
        open={passwordDialogOpen}
        title={t("settings.browserPasswordAddAction", {
          defaultValue: "Add password",
        })}
      >
        <label className="form-dialog-field">
          <span className="form-dialog-label">
            {t("settings.browserPasswordSite", { defaultValue: "Site" })}
          </span>
          <input
            ref={passwordSiteInputRef}
            className="form-dialog-input"
            disabled={addingPassword}
            onChange={(e) => setNewPasswordSite(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAddPassword();
              }
            }}
            placeholder={t("settings.browserPasswordSitePlaceholder", {
              defaultValue: "Site, e.g. example.com",
            })}
            spellCheck={false}
            value={newPasswordSite}
          />
        </label>
        <label className="form-dialog-field">
          <span className="form-dialog-label">
            {t("settings.browserPasswordUser", { defaultValue: "Username" })}
          </span>
          <input
            className="form-dialog-input"
            disabled={addingPassword}
            onChange={(e) => setNewPasswordUser(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAddPassword();
              }
            }}
            placeholder={t("settings.browserPasswordUserPlaceholder", {
              defaultValue: "Username (optional)",
            })}
            spellCheck={false}
            value={newPasswordUser}
          />
        </label>
        <label className="form-dialog-field">
          <span className="form-dialog-label">
            {t("settings.browserPasswordValue", { defaultValue: "Password" })}
          </span>
          <input
            type="password"
            className="form-dialog-input"
            disabled={addingPassword}
            autoComplete="new-password"
            onChange={(e) => setNewPasswordValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAddPassword();
              }
            }}
            placeholder={t("settings.browserPasswordValuePlaceholder", {
              defaultValue: "Password",
            })}
            spellCheck={false}
            value={newPasswordValue}
          />
        </label>
        {passwordDialogError ? (
          <span className="form-dialog-error">{passwordDialogError}</span>
        ) : null}
      </FormDialog>

      <AutoDismissNotice
        message={error || warning || status}
        tone={error ? "error" : warning ? "warning" : "success"}
        onDismiss={() => {
          setError("");
          setWarning("");
          setStatus("");
        }}
      />
    </div>
  );
}
