import { useEffect, useState } from "react";

import type { WorkspaceDirectoryDeleteOptions } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { ConfirmDialog } from "../../common/ConfirmDialog";

type DirectoryDeleteConfirmDialogProps = {
  open: boolean;
  /** 目录磁盘路径：勾选「同时删除本地目录」时展示 */
  directoryPath?: string;
  /** 只有本地目录才有可清理的磁盘目录（SSH 目录不可删除本地文件） */
  canDeleteLocalFiles?: boolean;
  onCancel: () => void;
  onConfirm: (options?: WorkspaceDirectoryDeleteOptions) => void;
};

/**
 * 删除目录确认框：默认只移除项目记录；勾选「同时删除本地目录」后
 * 必须输入确认词才允许提交，避免误删磁盘文件。
 */
export function DirectoryDeleteConfirmDialog({
  open,
  directoryPath,
  canDeleteLocalFiles = false,
  onCancel,
  onConfirm,
}: DirectoryDeleteConfirmDialogProps): React.JSX.Element {
  const { t } = useI18n();
  const [deleteLocalFiles, setDeleteLocalFiles] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const keyword = t("sidebar.deleteDirectoryLocalFilesKeyword", {
    defaultValue: "delete permanently",
  });

  useEffect(() => {
    if (!open) {
      return;
    }
    setDeleteLocalFiles(false);
    setConfirmText("");
  }, [open]);

  const confirmMatched =
    !deleteLocalFiles ||
    confirmText.trim().toLocaleLowerCase() ===
      keyword.trim().toLocaleLowerCase();
  const deletingLocalFiles = deleteLocalFiles && canDeleteLocalFiles;

  const handleConfirm = (): void => {
    if (deletingLocalFiles) {
      if (!confirmMatched) {
        return;
      }
      onConfirm({ deleteLocalFiles: true });
      return;
    }
    onConfirm();
  };

  const handleInputKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ): void => {
    // 中文输入法回车用于选词，不能当作提交。
    if (event.nativeEvent.isComposing || event.key !== "Enter") {
      return;
    }
    event.preventDefault();
    handleConfirm();
  };

  return (
    <ConfirmDialog
      cancelLabel={t("common.cancel", { defaultValue: "Cancel" })}
      confirmDisabled={deletingLocalFiles && !confirmMatched}
      confirmLabel={
        deletingLocalFiles
          ? t("sidebar.deleteDirectoryLocalFilesConfirm", {
              defaultValue: "Delete permanently",
            })
          : t("sidebar.deleteDirectory", { defaultValue: "Delete" })
      }
      message={t("sidebar.directoryDeleteConfirm", {
        defaultValue: "Are you sure you want to delete this directory?",
      })}
      onCancel={onCancel}
      onConfirm={handleConfirm}
      open={open}
      title={t("sidebar.deleteDirectoryTitle", {
        defaultValue: "Delete directory",
      })}
      variant="danger"
    >
      {canDeleteLocalFiles ? (
        <>
          <label className="confirm-dialog-check danger">
            <input
              checked={deleteLocalFiles}
              onChange={(event) => {
                const checked = event.target.checked;
                setDeleteLocalFiles(checked);
                if (!checked) {
                  setConfirmText("");
                }
              }}
              type="checkbox"
            />
            <span>
              {t("sidebar.deleteDirectoryLocalFiles", {
                defaultValue: "Also delete the local folder",
              })}
              <span className="confirm-dialog-check-hint">
                {t("sidebar.deleteDirectoryLocalFilesHint", {
                  defaultValue:
                    "Deletes the project files on disk. This cannot be undone.",
                })}
              </span>
            </span>
          </label>
          {deleteLocalFiles ? (
            <div className="confirm-dialog-confirm-input">
              <p>
                {t("sidebar.deleteDirectoryLocalFilesMessage", {
                  defaultValue:
                    "This permanently deletes {{path}} and everything inside it, and cannot be undone.",
                  values: { path: directoryPath ?? "" },
                })}
              </p>
              <input
                autoFocus
                onChange={(event) => setConfirmText(event.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder={keyword}
                spellCheck={false}
                type="text"
                value={confirmText}
              />
              <span className="confirm-dialog-check-hint">
                {t("sidebar.deleteDirectoryLocalFilesInputHint", {
                  defaultValue:
                    'Type "{{keyword}}" to confirm permanent deletion',
                  values: { keyword },
                })}
              </span>
            </div>
          ) : null}
        </>
      ) : null}
    </ConfirmDialog>
  );
}
