import { useCallback, useState } from "react";
import { useI18n } from "../../../i18n";
import type {
  ModelConfigImportOutcome,
  ModelConfigTransferKind,
} from "../../../../preload";

/** 导入来源：文件路径或剪贴板文本。 */
type ModelConfigImportSource =
  { kind: "file"; filePath: string } | { kind: "clipboard"; content: string };

type PendingModelConfigImport = {
  source: ModelConfigImportSource;
  totalCount: number;
  conflictNames: string[];
};

type UseModelConfigTransferOptions = {
  kind: ModelConfigTransferKind;
  /** 导入写库后重新加载列表。 */
  onImported: () => Promise<void> | void;
  setStatus: (message: string) => void;
  setError: (message: string) => void;
};

const errorText = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

/** 图像渠道 / 决策 / 嵌入 / 重排表格共用的导出、导入（含同名冲突确认）流程。 */
export function useModelConfigTransfer({
  kind,
  onImported,
  setStatus,
  setError,
}: UseModelConfigTransferOptions) {
  const { t } = useI18n();
  const [isTransferring, setIsTransferring] = useState(false);
  const [pendingImport, setPendingImport] =
    useState<PendingModelConfigImport | null>(null);
  const [choiceMode, setChoiceMode] = useState<"import" | "export" | null>(
    null,
  );
  const [exportTargetIds, setExportTargetIds] = useState<string[]>([]);

  const buildImportStatus = useCallback(
    (outcome: ModelConfigImportOutcome): string => {
      let message = t("settings.modelTransferImportSuccess", {
        defaultValue: "Imported {count} item(s).",
      }).replace("{count}", String(outcome.importedCount));
      if (outcome.overwrittenCount > 0) {
        message += ` ${t("settings.apiImportOverwriteCount", {
          defaultValue: "Overwrote {count} same-name profile(s).",
        }).replace("{count}", String(outcome.overwrittenCount))}`;
      }
      if (outcome.renamedCount > 0) {
        message += ` ${t("settings.apiImportRenamedCount", {
          defaultValue: "Kept {count} as new copies.",
        }).replace("{count}", String(outcome.renamedCount))}`;
      }
      if (outcome.skippedCount > 0) {
        message += ` ${t("settings.apiImportSkippedCount", {
          defaultValue: "Skipped {count} unrecognized entries.",
        }).replace("{count}", String(outcome.skippedCount))}`;
      }
      return message;
    },
    [t],
  );

  const applyImport = useCallback(
    async (
      source: ModelConfigImportSource,
      conflictStrategy: "overwrite" | "duplicate",
    ): Promise<void> => {
      setIsTransferring(true);
      setError("");
      setStatus("");
      try {
        const outcome =
          source.kind === "file"
            ? await window.snow.importModelConfigsFile(
                kind,
                source.filePath,
                conflictStrategy,
              )
            : await window.snow.importModelConfigsContent(
                kind,
                source.content,
                conflictStrategy,
              );
        setPendingImport(null);
        await onImported();
        setStatus(buildImportStatus(outcome));
      } catch (error) {
        setError(
          errorText(
            error,
            t("settings.modelTransferImportError", {
              defaultValue: "Failed to import configs",
            }),
          ),
        );
      } finally {
        setIsTransferring(false);
      }
    },
    [buildImportStatus, kind, onImported, setError, setStatus, t],
  );

  /** 按预览结果决定直接导入或弹出同名冲突确认。 */
  const resolveImportPreview = useCallback(
    async (
      source: ModelConfigImportSource,
      totalCount: number,
      conflictNames: string[],
    ): Promise<void> => {
      if (conflictNames.length > 0) {
        setPendingImport({ source, totalCount, conflictNames });
        return;
      }
      await applyImport(source, "overwrite");
    },
    [applyImport],
  );

  const importFromFile = useCallback(async (): Promise<void> => {
    setChoiceMode(null);
    setIsTransferring(true);
    setError("");
    setStatus("");
    let picked: {
      source: ModelConfigImportSource;
      totalCount: number;
      conflictNames: string[];
    } | null = null;
    try {
      const result = await window.snow.pickModelConfigImportFile(kind);
      if (result.canceled || !result.preview) {
        return;
      }
      picked = {
        source: { kind: "file", filePath: result.filePath },
        totalCount: result.preview.items.length,
        conflictNames: result.preview.conflictNames,
      };
    } catch (error) {
      setError(
        errorText(
          error,
          t("settings.modelTransferImportError", {
            defaultValue: "Failed to import configs",
          }),
        ),
      );
      return;
    } finally {
      setIsTransferring(false);
    }

    if (!picked) {
      return;
    }
    await resolveImportPreview(
      picked.source,
      picked.totalCount,
      picked.conflictNames,
    );
  }, [kind, resolveImportPreview, setError, setStatus, t]);

  const importFromClipboard = useCallback(async (): Promise<void> => {
    setChoiceMode(null);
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
      const preview = await window.snow.inspectModelConfigImportContent(
        kind,
        content,
      );
      await resolveImportPreview(
        { kind: "clipboard", content },
        preview.items.length,
        preview.conflictNames,
      );
    } catch (error) {
      setError(
        errorText(
          error,
          t("settings.modelTransferImportError", {
            defaultValue: "Failed to import configs",
          }),
        ),
      );
    } finally {
      setIsTransferring(false);
    }
  }, [kind, resolveImportPreview, setError, setStatus, t]);

  const pickImport = useCallback((): void => {
    setError("");
    setStatus("");
    setChoiceMode("import");
  }, [setError, setStatus]);

  const exportSelected = useCallback(
    (ids: string[]): void => {
      setError("");
      setStatus("");
      setExportTargetIds(ids);
      setChoiceMode("export");
    },
    [setError, setStatus],
  );

  const exportToFile = useCallback(async (): Promise<void> => {
    setChoiceMode(null);
    setIsTransferring(true);
    setError("");
    setStatus("");
    try {
      const result = await window.snow.exportModelConfigsFile(
        kind,
        exportTargetIds,
      );
      if (result.canceled) {
        return;
      }
      setStatus(
        `${t("settings.modelTransferExportSuccess", {
          defaultValue: "Exported {count} item(s) to {path}.",
        })
          .replace("{count}", String(result.exportedCount))
          .replace("{path}", result.filePath)} ${t(
          "settings.apiExportKeysWarning",
          {
            defaultValue:
              "The exported file contains API keys in plain text. Keep it safe.",
          },
        )}`,
      );
    } catch (error) {
      setError(
        errorText(
          error,
          t("settings.modelTransferExportError", {
            defaultValue: "Failed to export configs",
          }),
        ),
      );
    } finally {
      setIsTransferring(false);
    }
  }, [exportTargetIds, kind, setError, setStatus, t]);

  const exportToClipboard = useCallback(async (): Promise<void> => {
    setChoiceMode(null);
    setIsTransferring(true);
    setError("");
    setStatus("");
    try {
      const result = await window.snow.exportModelConfigsClipboard(
        kind,
        exportTargetIds,
      );
      setStatus(
        `${t("settings.modelTransferExportClipboardSuccess", {
          defaultValue: "Copied {count} item(s) to the clipboard.",
        }).replace("{count}", String(result.exportedCount))} ${t(
          "settings.apiExportKeysWarning",
          {
            defaultValue:
              "The exported file contains API keys in plain text. Keep it safe.",
          },
        )}`,
      );
    } catch (error) {
      setError(
        errorText(
          error,
          t("settings.modelTransferExportError", {
            defaultValue: "Failed to export configs",
          }),
        ),
      );
    } finally {
      setIsTransferring(false);
    }
  }, [exportTargetIds, kind, setError, setStatus, t]);

  const choiceModalProps = {
    open: choiceMode !== null,
    mode: (choiceMode === "export" ? "export" : "import") as
      "export" | "import",
    title:
      choiceMode === "export"
        ? t("settings.configTransferExportTitle", {
            defaultValue: "Export config",
          })
        : t("settings.configTransferImportTitle", {
            defaultValue: "Import config",
          }),
    isBusy: isTransferring,
    onCancel: () => setChoiceMode(null),
    onFile: () => {
      void (choiceMode === "export" ? exportToFile() : importFromFile());
    },
    onClipboard: () => {
      void (choiceMode === "export"
        ? exportToClipboard()
        : importFromClipboard());
    },
  };

  return {
    isTransferring,
    pendingImport,
    exportSelected,
    pickImport,
    choiceModalProps,
    resolveImport: (strategy: "overwrite" | "duplicate") =>
      pendingImport ? applyImport(pendingImport.source, strategy) : undefined,
    cancelImport: () => setPendingImport(null),
  };
}
