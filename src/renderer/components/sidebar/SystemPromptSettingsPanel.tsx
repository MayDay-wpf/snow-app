import { Download, Loader2, Plus, Upload } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AutoDismissNotice } from "../AutoDismissNotice";
import { Modal } from "../common/Modal";
import { useI18n } from "../../i18n";
import type { ConfigTransferImportOutcome } from "../../../preload";
import { ConfigTransferChoiceModal } from "./apiSettings/ConfigTransferChoiceModal";
import { ImportConflictModal } from "./apiSettings/ImportConflictModal";
import {
  SystemPromptEditor,
  SystemPromptEditorActions,
} from "./systemPrompt/SystemPromptEditor";
import { SystemPromptList } from "./systemPrompt/SystemPromptList";
import { SystemPromptSummary } from "./systemPrompt/SystemPromptSummary";
import { EMPTY_SYSTEM_PROMPT_DRAFT } from "./systemPrompt/systemPromptConstants";
import type { PromptDraft, SystemPromptItem } from "./systemPrompt/types";

/** 导入来源：文件路径或剪贴板文本。 */
type PromptImportSource =
  { kind: "file"; filePath: string } | { kind: "clipboard"; content: string };

/** 导入内容中与现有提示词同名的待确认状态。 */
type PendingPromptImport = {
  source: PromptImportSource;
  totalCount: number;
  conflictNames: string[];
};

export function SystemPromptSettingsPanel(): React.JSX.Element {
  const { t } = useI18n();
  const [prompts, setPrompts] = useState<SystemPromptItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isTransferring, setIsTransferring] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [draft, setDraft] = useState<PromptDraft | null>(null);
  const [pendingImport, setPendingImport] =
    useState<PendingPromptImport | null>(null);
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
      const items = await window.snow.listSystemPrompts();
      setPrompts(items);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptLoadError", {
              defaultValue: "Failed to load system prompts",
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
      const items = await window.snow.importSnowCliSystemPromptConfig();
      setPrompts(items);
      setStatus(
        t("settings.systemPromptImportSuccess", {
          defaultValue: "Synced system prompts from Snow CLI.",
        }),
      );
      setDraft(null);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptImportError", {
              defaultValue: "Failed to sync Snow CLI system prompts",
            }),
      );
    } finally {
      setIsLoading(false);
    }
  };

  /** 把导入结果拼成一条状态提示（覆盖/副本/忽略条目数按需追加）。 */
  const buildImportStatus = (outcome: ConfigTransferImportOutcome): string => {
    let message = t("settings.systemPromptImportFileSuccess", {
      defaultValue: "Imported {count} prompt(s).",
    }).replace("{count}", String(outcome.importedCount));

    if (outcome.overwrittenCount > 0) {
      message += ` ${t("settings.systemPromptImportOverwriteCount", {
        defaultValue: "Overwrote {count} same-name prompt(s).",
      }).replace("{count}", String(outcome.overwrittenCount))}`;
    }
    if (outcome.renamedCount > 0) {
      message += ` ${t("settings.systemPromptImportRenamedCount", {
        defaultValue: "Kept {count} as new copies.",
      }).replace("{count}", String(outcome.renamedCount))}`;
    }
    if (outcome.skippedCount > 0) {
      message += ` ${t("settings.systemPromptImportSkippedCount", {
        defaultValue: "Skipped {count} unrecognized entries.",
      }).replace("{count}", String(outcome.skippedCount))}`;
    }

    return message;
  };

  const applyImport = async (
    source: PromptImportSource,
    conflictStrategy: "overwrite" | "duplicate",
  ) => {
    setIsTransferring(true);
    setError("");
    setStatus("");

    try {
      const result =
        source.kind === "file"
          ? await window.snow.importSystemPromptsFile(
              source.filePath,
              conflictStrategy,
            )
          : await window.snow.importSystemPromptsContent(
              source.content,
              conflictStrategy,
            );
      setPrompts(result.items);
      setDraft(null);
      setPendingImport(null);
      setStatus(buildImportStatus(result.outcome));
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptImportFileError", {
              defaultValue: "Failed to import system prompts",
            }),
      );
    } finally {
      setIsTransferring(false);
    }
  };

  /** 按预览结果决定直接导入或弹出同名冲突确认。 */
  const resolveImportPreview = async (
    source: PromptImportSource,
    names: string[],
  ) => {
    const existingNames = new Set(prompts.map((prompt) => prompt.name));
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
      const result = await window.snow.pickSystemPromptImportFile();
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
          : t("settings.systemPromptImportFileError", {
              defaultValue: "Failed to import system prompts",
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
        await window.snow.inspectSystemPromptImportContent(content);
      await resolveImportPreview({ kind: "clipboard", content }, preview.names);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptImportFileError", {
              defaultValue: "Failed to import system prompts",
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
      const result = await window.snow.exportSystemPromptsFile();
      if (result.canceled) {
        return;
      }

      setStatus(
        t("settings.systemPromptExportSuccess", {
          defaultValue: "Exported {count} system prompt(s) to {path}.",
        })
          .replace("{count}", String(result.exportedCount))
          .replace("{path}", result.filePath),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptExportError", {
              defaultValue: "Failed to export system prompts",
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
      const result = await window.snow.exportSystemPromptsClipboard();
      setStatus(
        t("settings.systemPromptExportClipboardSuccess", {
          defaultValue: "Copied {count} system prompt(s) to the clipboard.",
        }).replace("{count}", String(result.exportedCount)),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptExportError", {
              defaultValue: "Failed to export system prompts",
            }),
      );
    } finally {
      setIsExporting(false);
    }
  };

  const startAdd = () => {
    setDraft({ ...EMPTY_SYSTEM_PROMPT_DRAFT });
    setError("");
    setStatus("");
  };

  const startEdit = (prompt: SystemPromptItem) => {
    setDraft({
      promptId: prompt.promptId,
      name: prompt.name,
      content: prompt.content,
    });
    setError("");
    setStatus("");
  };

  const cancelDraft = () => {
    setDraft(null);
    setError("");
  };

  const saveDraft = async () => {
    if (!draft) return;

    const name = draft.name.trim();
    if (!name) {
      setError(
        t("settings.systemPromptNameRequired", {
          defaultValue: "Prompt name is required.",
        }),
      );
      setStatus("");
      return;
    }

    setIsSaving(true);
    setError("");
    setStatus("");

    try {
      const isExisting = prompts.some(
        (prompt) => prompt.promptId === draft.promptId,
      );
      const maxSortOrder = prompts.reduce(
        (max, prompt) => Math.max(max, prompt.sortOrder),
        -1,
      );
      const existing = prompts.find(
        (prompt) => prompt.promptId === draft.promptId,
      );
      await window.snow.upsertSystemPrompt({
        promptId: draft.promptId || String(Date.now()),
        name,
        content: draft.content,
        isActive: isExisting
          ? (existing?.isActive ?? false)
          : prompts.length === 0,
        sortOrder: isExisting
          ? (existing?.sortOrder ?? maxSortOrder + 1)
          : maxSortOrder + 1,
        scope: existing?.scope ?? "global",
        ...(existing?.scope === "project" && existing.projectId
          ? { projectId: existing.projectId }
          : {}),
      });

      await load();
      setDraft(null);
      setStatus(
        isExisting
          ? t("settings.systemPromptSaveSuccess", {
              defaultValue: "Saved system prompt.",
            })
          : t("settings.systemPromptAddSuccess", {
              defaultValue: "Added system prompt.",
            }),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptSaveError", {
              defaultValue: "Failed to save system prompt",
            }),
      );
    } finally {
      setIsSaving(false);
    }
  };

  const toggleActive = async (prompt: SystemPromptItem) => {
    setError("");
    setStatus("");

    try {
      await window.snow.upsertSystemPrompt({
        promptId: prompt.promptId,
        name: prompt.name,
        content: prompt.content,
        isActive: !prompt.isActive,
        sortOrder: prompt.sortOrder,
        scope: prompt.scope,
        ...(prompt.scope === "project" && prompt.projectId
          ? { projectId: prompt.projectId }
          : {}),
      });
      await load();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptSaveError", {
              defaultValue: "Failed to update system prompt",
            }),
      );
    }
  };

  const handleDelete = async (prompt: SystemPromptItem) => {
    setError("");
    setStatus("");

    try {
      await window.snow.deleteSystemPrompt(prompt.promptId);
      await load();
      setStatus(
        t("settings.systemPromptDeleteSuccess", {
          defaultValue: "Deleted system prompt.",
        }),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.systemPromptDeleteError", {
              defaultValue: "Failed to delete system prompt",
            }),
      );
    }
  };

  return (
    <div className="api-settings-page" role="region">
      <SystemPromptSummary prompts={prompts} />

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
            {t("settings.syncSnowCliSystemPrompt", {
              defaultValue: "Sync Snow CLI system prompt config",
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
            {t("settings.systemPromptAddNew", {
              defaultValue: "Add prompt",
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
            {t("settings.systemPromptImportFile", {
              defaultValue: "Import prompts",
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
            {t("settings.systemPromptExport", {
              defaultValue: "Export prompts",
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
            {t("settings.systemPromptManualTitle", {
              defaultValue: "Manage prompts",
            })}
          </strong>
          <span>
            {t("settings.systemPromptManualInfo", {
              defaultValue:
                "These prompts are saved in the local app database and can be synced from ~/.snow/system-prompt.json.",
            })}
          </span>
        </div>

        <div className="api-settings-form-body">
          <SystemPromptList
            prompts={prompts}
            isBusy={isBusy}
            onToggleActive={(prompt) => void toggleActive(prompt)}
            onEdit={startEdit}
            onDelete={(prompt) => void handleDelete(prompt)}
          />
        </div>
      </div>

      <Modal
        open={Boolean(draft)}
        title={t("settings.systemPromptEditorTitle", {
          defaultValue: "Prompt editor",
        })}
        description={
          draft?.name ||
          t("settings.systemPromptAddNew", { defaultValue: "Add prompt" })
        }
        closeLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onClose={cancelDraft}
        closeDisabled={isBusy}
        size="large"
        className="system-prompt-editor-modal"
        footer={
          draft && (
            <SystemPromptEditorActions
              isBusy={isBusy}
              isSaving={isSaving}
              onCancel={cancelDraft}
              onSave={() => void saveDraft()}
            />
          )
        }
      >
        {draft && (
          <SystemPromptEditor
            draft={draft}
            isBusy={isBusy}
            isSaving={isSaving}
            onNameChange={(name) =>
              setDraft((previous) => (previous ? { ...previous, name } : null))
            }
            onContentChange={(content) =>
              setDraft((previous) =>
                previous ? { ...previous, content } : null,
              )
            }
            onCancel={cancelDraft}
            onSave={() => void saveDraft()}
          />
        )}
      </Modal>

      <ImportConflictModal
        open={pendingImport !== null}
        title={t("settings.systemPromptImportPreviewTitle", {
          defaultValue: "Import system prompts",
        })}
        description={t("settings.systemPromptImportPreviewInfo", {
          defaultValue:
            "{count} prompt(s) in the file, {conflict} share a name with an existing prompt.",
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
            ? t("settings.systemPromptExportChoiceTitle", {
                defaultValue: "Export system prompts",
              })
            : t("settings.systemPromptImportChoiceTitle", {
                defaultValue: "Import system prompts",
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
