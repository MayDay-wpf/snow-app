import {
  ClipboardCopy,
  ClipboardPaste,
  FileDown,
  FileUp,
  X,
} from "lucide-react";
import { useI18n } from "../../../i18n";
import { Modal } from "../../common/Modal";

export type ConfigTransferChoiceMode = "export" | "import";

type ConfigTransferChoiceModalProps = {
  open: boolean;
  mode: ConfigTransferChoiceMode;
  /** 配置类别标题（如「导出 API 配置」）；缺省使用通用文案。 */
  title?: string;
  description?: string;
  isBusy: boolean;
  onCancel: () => void;
  /** 文件方式：导出=保存到文件，导入=从文件导入。 */
  onFile: () => void;
  /** 剪贴板方式：导出=复制到剪贴板，导入=从剪贴板导入。 */
  onClipboard: () => void;
};

/** 配置导入导出的方式选择框：文件或剪贴板。 */
export function ConfigTransferChoiceModal({
  open,
  mode,
  title,
  description,
  isBusy,
  onCancel,
  onFile,
  onClipboard,
}: ConfigTransferChoiceModalProps): React.JSX.Element {
  const { t } = useI18n();
  const isExport = mode === "export";

  return (
    <Modal
      open={open}
      title={
        title ??
        (isExport
          ? t("settings.configTransferExportTitle", {
              defaultValue: "Export config",
            })
          : t("settings.configTransferImportTitle", {
              defaultValue: "Import config",
            }))
      }
      description={
        description ??
        (isExport
          ? t("settings.configTransferExportInfo", {
              defaultValue: "Choose how to export the selected configs.",
            })
          : t("settings.configTransferImportInfo", {
              defaultValue: "Choose where to import the configs from.",
            }))
      }
      closeLabel={t("settings.cancel", { defaultValue: "Cancel" })}
      onClose={onCancel}
      closeDisabled={isBusy}
      footer={
        <button
          className="api-settings-form-btn secondary"
          onClick={onCancel}
          type="button"
          disabled={isBusy}
        >
          <X size={15} strokeWidth={1.9} />
          <span>{t("settings.cancel", { defaultValue: "Cancel" })}</span>
        </button>
      }
    >
      <div className="config-transfer-choice">
        <button
          type="button"
          className="config-transfer-choice-option"
          onClick={onFile}
          disabled={isBusy}
        >
          <span className="config-transfer-choice-label">
            {isExport ? (
              <FileDown size={16} strokeWidth={1.8} />
            ) : (
              <FileUp size={16} strokeWidth={1.8} />
            )}
            {isExport
              ? t("settings.configTransferExportFile", {
                  defaultValue: "Save to file",
                })
              : t("settings.configTransferImportFile", {
                  defaultValue: "Import from file",
                })}
          </span>
          <span className="config-transfer-choice-hint">
            {isExport
              ? t("settings.configTransferExportFileHint", {
                  defaultValue: "Choose a location and write a JSON file.",
                })
              : t("settings.configTransferImportFileHint", {
                  defaultValue: "Pick a local JSON file.",
                })}
          </span>
        </button>
        <button
          type="button"
          className="config-transfer-choice-option"
          onClick={onClipboard}
          disabled={isBusy}
        >
          <span className="config-transfer-choice-label">
            {isExport ? (
              <ClipboardCopy size={16} strokeWidth={1.8} />
            ) : (
              <ClipboardPaste size={16} strokeWidth={1.8} />
            )}
            {isExport
              ? t("settings.configTransferExportClipboard", {
                  defaultValue: "Copy to clipboard",
                })
              : t("settings.configTransferImportClipboard", {
                  defaultValue: "Import from clipboard",
                })}
          </span>
          <span className="config-transfer-choice-hint">
            {isExport
              ? t("settings.configTransferExportClipboardHint", {
                  defaultValue: "Copy the JSON text to the clipboard.",
                })
              : t("settings.configTransferImportClipboardHint", {
                  defaultValue: "Read the JSON text from the clipboard.",
                })}
          </span>
        </button>
      </div>
    </Modal>
  );
}
