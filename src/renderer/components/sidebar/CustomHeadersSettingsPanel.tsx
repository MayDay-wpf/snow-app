import { Download, Loader2, Plus, Upload } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import type { ConfigTransferImportOutcome } from "../../../preload";
import { AutoDismissNotice } from "../AutoDismissNotice";
import { Modal } from "../common/Modal";
import { ConfigTransferChoiceModal } from "./apiSettings/ConfigTransferChoiceModal";
import { ImportConflictModal } from "./apiSettings/ImportConflictModal";
import {
  CustomHeadersEditor,
  CustomHeadersEditorActions,
} from "./customHeaders/CustomHeadersEditor";
import { CustomHeadersSchemeList } from "./customHeaders/CustomHeadersSchemeList";
import { CustomHeadersSummary } from "./customHeaders/CustomHeadersSummary";
import {
  EMPTY_CUSTOM_HEADERS_DRAFT,
  createHeaderPair,
  hasDuplicateHeaderKey,
  toHeaderPairs,
  toHeadersJson,
} from "./customHeaders/customHeadersUtils";
import type { CustomHeaderScheme, SchemeDraft } from "./customHeaders/types";

/** 导入来源：文件路径或剪贴板文本。 */
type SchemeImportSource =
  { kind: "file"; filePath: string } | { kind: "clipboard"; content: string };

/** 导入内容中与现有方案同名的待确认状态。 */
type PendingSchemeImport = {
  source: SchemeImportSource;
  totalCount: number;
  conflictNames: string[];
};

export function CustomHeadersSettingsPanel(): React.JSX.Element {
  const { t } = useI18n();
  const [schemes, setSchemes] = useState<CustomHeaderScheme[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isTransferring, setIsTransferring] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [draft, setDraft] = useState<SchemeDraft | null>(null);
  const [pendingImport, setPendingImport] =
    useState<PendingSchemeImport | null>(null);
  const [transferChoice, setTransferChoice] = useState<
    "import" | "export" | null
  >(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  const isBusy = isLoading || isSaving || isTransferring || isExporting;

  const load = useCallback(async () => {
    setIsLoading(true);
    setError("");

    try {
      const items = await window.snow.listCustomHeaderSchemes();
      setSchemes(items);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersLoadError", {
              defaultValue: "Failed to load custom headers",
            }),
      );
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleImport = async () => {
    setIsLoading(true);
    setError("");
    setStatus("");

    try {
      const items = await window.snow.importSnowCliCustomHeadersConfig();
      setSchemes(items);
      setDraft(null);
      setStatus(
        t("settings.customHeadersImportSuccess", {
          defaultValue: "Synced custom headers from Snow CLI.",
        }),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersImportError", {
              defaultValue: "Failed to sync Snow CLI custom headers",
            }),
      );
    } finally {
      setIsLoading(false);
    }
  };

  /** 把导入结果拼成一条状态提示（覆盖/副本/忽略条目数按需追加）。 */
  const buildImportStatus = (outcome: ConfigTransferImportOutcome): string => {
    let message = t("settings.customHeadersImportFileSuccess", {
      defaultValue: "Imported {count} custom header scheme(s).",
    }).replace("{count}", String(outcome.importedCount));

    if (outcome.overwrittenCount > 0) {
      message += ` ${t("settings.customHeadersImportOverwriteCount", {
        defaultValue: "Overwrote {count} same-name scheme(s).",
      }).replace("{count}", String(outcome.overwrittenCount))}`;
    }
    if (outcome.renamedCount > 0) {
      message += ` ${t("settings.customHeadersImportRenamedCount", {
        defaultValue: "Kept {count} as new copies.",
      }).replace("{count}", String(outcome.renamedCount))}`;
    }
    if (outcome.skippedCount > 0) {
      message += ` ${t("settings.customHeadersImportSkippedCount", {
        defaultValue: "Skipped {count} unrecognized entries.",
      }).replace("{count}", String(outcome.skippedCount))}`;
    }

    return message;
  };

  const applyImport = async (
    source: SchemeImportSource,
    conflictStrategy: "overwrite" | "duplicate",
  ) => {
    setIsTransferring(true);
    setError("");
    setStatus("");

    try {
      const result =
        source.kind === "file"
          ? await window.snow.importCustomHeaderSchemesFile(
              source.filePath,
              conflictStrategy,
            )
          : await window.snow.importCustomHeaderSchemesContent(
              source.content,
              conflictStrategy,
            );
      setSchemes(result.items);
      setDraft(null);
      setPendingImport(null);
      setStatus(buildImportStatus(result.outcome));
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersImportFileError", {
              defaultValue: "Failed to import custom header schemes",
            }),
      );
    } finally {
      setIsTransferring(false);
    }
  };

  /** 按预览结果决定直接导入或弹出同名冲突确认。 */
  const resolveImportPreview = async (
    source: SchemeImportSource,
    names: string[],
  ) => {
    const existingNames = new Set(schemes.map((scheme) => scheme.name));
    const conflictNames = names.filter((name) => existingNames.has(name));
    if (conflictNames.length > 0) {
      setPendingImport({ source, totalCount: names.length, conflictNames });
      return;
    }
    await applyImport(source, "overwrite");
  };

  const handleImportFile = async () => {
    setTransferChoice(null);
    setIsTransferring(true);
    setError("");
    setStatus("");

    try {
      const result = await window.snow.pickCustomHeaderImportFile();
      if (result.canceled || !result.preview) {
        return;
      }
      await resolveImportPreview(
        { kind: "file", filePath: result.filePath },
        result.preview.names,
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersImportFileError", {
              defaultValue: "Failed to import custom header schemes",
            }),
      );
    } finally {
      setIsTransferring(false);
    }
  };

  const handleImportClipboard = async () => {
    setTransferChoice(null);
    setIsTransferring(true);
    setError("");
    setStatus("");

    try {
      const content = await window.snow.readClipboardText();
      if (!content.trim()) {
        setError(
          t("settings.configTransferClipboardEmpty", {
            defaultValue: "The clipboard does not contain any text.",
          }),
        );
        return;
      }
      const preview =
        await window.snow.inspectCustomHeaderImportContent(content);
      await resolveImportPreview({ kind: "clipboard", content }, preview.names);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersImportFileError", {
              defaultValue: "Failed to import custom header schemes",
            }),
      );
    } finally {
      setIsTransferring(false);
    }
  };

  const handleExport = () => {
    setError("");
    setStatus("");
    setTransferChoice("export");
  };

  const exportToFile = async () => {
    setTransferChoice(null);
    setIsExporting(true);
    setError("");
    setStatus("");

    try {
      const result = await window.snow.exportCustomHeaderSchemesFile();
      if (result.canceled) {
        return;
      }

      setStatus(
        `${t("settings.customHeadersExportSuccess", {
          defaultValue: "Exported {count} custom header scheme(s) to {path}.",
        })
          .replace("{count}", String(result.exportedCount))
          .replace("{path}", result.filePath)} ${t(
          "settings.customHeadersExportValuesWarning",
          {
            defaultValue:
              "The exported file contains header values in plain text. Keep it safe.",
          },
        )}`,
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersExportError", {
              defaultValue: "Failed to export custom header schemes",
            }),
      );
    } finally {
      setIsExporting(false);
    }
  };

  const exportToClipboard = async () => {
    setTransferChoice(null);
    setIsExporting(true);
    setError("");
    setStatus("");

    try {
      const result = await window.snow.exportCustomHeaderSchemesClipboard();
      setStatus(
        `${t("settings.customHeadersExportClipboardSuccess", {
          defaultValue:
            "Copied {count} custom header scheme(s) to the clipboard.",
        }).replace("{count}", String(result.exportedCount))} ${t(
          "settings.customHeadersExportValuesWarning",
          {
            defaultValue:
              "The exported file contains header values in plain text. Keep it safe.",
          },
        )}`,
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersExportError", {
              defaultValue: "Failed to export custom header schemes",
            }),
      );
    } finally {
      setIsExporting(false);
    }
  };

  const startAdd = () => {
    setDraft({
      ...EMPTY_CUSTOM_HEADERS_DRAFT,
      headers: [createHeaderPair()],
    });
    setError("");
    setStatus("");
  };

  const startEdit = (scheme: CustomHeaderScheme) => {
    const headers = toHeaderPairs(scheme.headersJson);
    setDraft({
      schemeId: scheme.schemeId,
      name: scheme.name,
      headers: headers.length > 0 ? headers : [createHeaderPair()],
    });
    setError("");
    setStatus("");
  };

  const cancelDraft = () => {
    setDraft(null);
    setError("");
  };

  const updateHeaderPair = (
    pairId: string,
    field: "key" | "value",
    value: string,
  ) => {
    setDraft((previous) =>
      previous
        ? {
            ...previous,
            headers: previous.headers.map((pair) =>
              pair.id === pairId ? { ...pair, [field]: value } : pair,
            ),
          }
        : null,
    );
  };

  const addHeaderPair = () => {
    setDraft((previous) =>
      previous
        ? { ...previous, headers: [...previous.headers, createHeaderPair()] }
        : null,
    );
  };

  const removeHeaderPair = (pairId: string) => {
    setDraft((previous) =>
      previous
        ? {
            ...previous,
            headers:
              previous.headers.length > 1
                ? previous.headers.filter((pair) => pair.id !== pairId)
                : [createHeaderPair()],
          }
        : null,
    );
  };

  const saveDraft = async () => {
    if (!draft) return;

    const name = draft.name.trim();
    if (!name) {
      setError(
        t("settings.customHeadersNameRequired", {
          defaultValue: "Scheme name is required.",
        }),
      );
      setStatus("");
      return;
    }

    if (hasDuplicateHeaderKey(draft.headers)) {
      setError(
        t("settings.customHeadersDuplicateKey", {
          defaultValue: "Header names must be unique.",
        }),
      );
      setStatus("");
      return;
    }

    setIsSaving(true);
    setError("");
    setStatus("");

    try {
      const isExisting = schemes.some(
        (scheme) => scheme.schemeId === draft.schemeId,
      );
      const existing = schemes.find(
        (scheme) => scheme.schemeId === draft.schemeId,
      );
      const maxSortOrder = schemes.reduce(
        (max, scheme) => Math.max(max, scheme.sortOrder),
        -1,
      );

      const items = await window.snow.upsertCustomHeaderScheme({
        schemeId: draft.schemeId || String(Date.now()),
        name,
        headersJson: toHeadersJson(draft.headers),
        isActive: isExisting
          ? (existing?.isActive ?? false)
          : schemes.length === 0,
        sortOrder: isExisting
          ? (existing?.sortOrder ?? maxSortOrder + 1)
          : maxSortOrder + 1,
      });

      setSchemes(items);
      setDraft(null);
      setStatus(
        isExisting
          ? t("settings.customHeadersSaveSuccess", {
              defaultValue: "Saved custom header scheme.",
            })
          : t("settings.customHeadersAddSuccess", {
              defaultValue: "Added custom header scheme.",
            }),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersSaveError", {
              defaultValue: "Failed to save custom headers",
            }),
      );
    } finally {
      setIsSaving(false);
    }
  };

  const toggleActive = async (scheme: CustomHeaderScheme) => {
    setError("");
    setStatus("");

    try {
      const items = await window.snow.upsertCustomHeaderScheme({
        schemeId: scheme.schemeId,
        name: scheme.name,
        headersJson: scheme.headersJson,
        isActive: !scheme.isActive,
        sortOrder: scheme.sortOrder,
      });
      setSchemes(items);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersSaveError", {
              defaultValue: "Failed to update custom headers",
            }),
      );
    }
  };

  const handleDelete = async (scheme: CustomHeaderScheme) => {
    setError("");
    setStatus("");

    try {
      const items = await window.snow.deleteCustomHeaderScheme(scheme.schemeId);
      setSchemes(items);
      setStatus(
        t("settings.customHeadersDeleteSuccess", {
          defaultValue: "Deleted custom header scheme.",
        }),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.customHeadersDeleteError", {
              defaultValue: "Failed to delete custom headers",
            }),
      );
    }
  };

  return (
    <div className="api-settings-page" role="region">
      <CustomHeadersSummary schemes={schemes} />

      <div className="api-settings-actions api-settings-actions-quad">
        <button
          className="api-settings-action-btn primary"
          onClick={() => void handleImport()}
          type="button"
          disabled={isBusy}
        >
          {isLoading ? (
            <Loader2 size={15} className="spin" />
          ) : (
            <Download size={15} />
          )}
          <span>
            {t("settings.syncSnowCliCustomHeaders", {
              defaultValue: "Sync Snow CLI custom headers config",
            })}
          </span>
        </button>
        <button
          className="api-settings-action-btn secondary"
          onClick={startAdd}
          type="button"
          disabled={isBusy}
        >
          <Plus size={15} />
          <span>
            {t("settings.customHeadersAddNew", {
              defaultValue: "Add scheme",
            })}
          </span>
        </button>
        <button
          className="api-settings-action-btn secondary"
          onClick={() => setTransferChoice("import")}
          type="button"
          disabled={isBusy}
        >
          {isTransferring ? (
            <Loader2 size={15} className="spin" />
          ) : (
            <Download size={15} />
          )}
          <span>
            {t("settings.customHeadersImportFile", {
              defaultValue: "Import schemes",
            })}
          </span>
        </button>
        <button
          className="api-settings-action-btn secondary"
          onClick={handleExport}
          type="button"
          disabled={isBusy}
        >
          {isExporting ? (
            <Loader2 size={15} className="spin" />
          ) : (
            <Upload size={15} />
          )}
          <span>
            {t("settings.customHeadersExport", {
              defaultValue: "Export schemes",
            })}
          </span>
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

      <div className="api-settings-manual-form">
        <div className="api-settings-manual-header">
          <strong>
            {t("settings.customHeadersManualTitle", {
              defaultValue: "Manage request header schemes",
            })}
          </strong>
          <span>
            {t("settings.customHeadersManualInfo", {
              defaultValue:
                "These schemes are saved in the local app database and can be synced from ~/.snow/custom-headers.json.",
            })}
          </span>
        </div>

        <div className="api-settings-form-body">
          <CustomHeadersSchemeList
            schemes={schemes}
            isBusy={isBusy}
            onToggleActive={(scheme) => void toggleActive(scheme)}
            onEdit={startEdit}
            onDelete={(scheme) => void handleDelete(scheme)}
          />
        </div>
      </div>

      <Modal
        open={Boolean(draft)}
        title={t("settings.customHeadersEditorTitle", {
          defaultValue: "Scheme editor",
        })}
        description={
          draft?.name ||
          t("settings.customHeadersAddNew", { defaultValue: "Add scheme" })
        }
        closeLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onClose={cancelDraft}
        closeDisabled={isBusy}
        size="large"
        className="custom-headers-editor-modal"
        footer={
          draft && (
            <CustomHeadersEditorActions
              isBusy={isBusy}
              isSaving={isSaving}
              onAddHeaderPair={addHeaderPair}
              onCancel={cancelDraft}
              onSave={() => void saveDraft()}
            />
          )
        }
      >
        {draft && (
          <CustomHeadersEditor
            draft={draft}
            isBusy={isBusy}
            isSaving={isSaving}
            onNameChange={(name) =>
              setDraft((previous) => (previous ? { ...previous, name } : null))
            }
            onUpdateHeaderPair={updateHeaderPair}
            onAddHeaderPair={addHeaderPair}
            onRemoveHeaderPair={removeHeaderPair}
            onCancel={cancelDraft}
            onSave={() => void saveDraft()}
          />
        )}
      </Modal>

      <ImportConflictModal
        open={pendingImport !== null}
        title={t("settings.customHeadersImportPreviewTitle", {
          defaultValue: "Import custom header schemes",
        })}
        description={t("settings.customHeadersImportPreviewInfo", {
          defaultValue:
            "{count} scheme(s) in the file, {conflict} share a name with an existing scheme.",
        })}
        totalCount={pendingImport?.totalCount ?? 0}
        conflictNames={pendingImport?.conflictNames ?? []}
        isBusy={isTransferring}
        onCancel={() => setPendingImport(null)}
        onDuplicate={() =>
          pendingImport && void applyImport(pendingImport.source, "duplicate")
        }
        onOverwrite={() =>
          pendingImport && void applyImport(pendingImport.source, "overwrite")
        }
      />

      <ConfigTransferChoiceModal
        open={transferChoice !== null}
        mode={transferChoice === "export" ? "export" : "import"}
        title={
          transferChoice === "export"
            ? t("settings.customHeadersExportChoiceTitle", {
                defaultValue: "Export custom header schemes",
              })
            : t("settings.customHeadersImportChoiceTitle", {
                defaultValue: "Import custom header schemes",
              })
        }
        isBusy={isBusy}
        onCancel={() => setTransferChoice(null)}
        onFile={() =>
          void (transferChoice === "export"
            ? exportToFile()
            : handleImportFile())
        }
        onClipboard={() =>
          void (transferChoice === "export"
            ? exportToClipboard()
            : handleImportClipboard())
        }
      />
    </div>
  );
}
