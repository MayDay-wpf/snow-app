import { Cloud, Link, Loader2, Pencil, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GitRemoteInfo, GitStageResult } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import "./RemoteManagerDialog.css";

type RemoteManagerDialogProps = {
  open: boolean;
  repoPath: string;
  onClose: () => void;
  onChanged?: () => void;
};

const toErrorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** 远端管理对话框：增删改 URL 与重命名。 */
export function RemoteManagerDialog({
  open,
  repoPath,
  onClose,
  onChanged,
}: RemoteManagerDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const loadGeneration = useRef(0);
  const repoRef = useRef(repoPath);
  const onCloseRef = useRef(onClose);
  repoRef.current = repoPath;
  onCloseRef.current = onClose;
  const [remotes, setRemotes] = useState<GitRemoteInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [editingUrl, setEditingUrl] = useState<{
    name: string;
    value: string;
  } | null>(null);
  const [renaming, setRenaming] = useState<{
    name: string;
    value: string;
  } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<GitRemoteInfo | null>(
    null,
  );

  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const editingRef = useRef(false);
  editingRef.current = editingUrl !== null || renaming !== null;

  const load = useCallback(async (): Promise<void> => {
    const token = ++loadGeneration.current;
    setLoading(true);
    try {
      const list = await window.snow.gitRemotes(repoPath);
      if (token === loadGeneration.current) {
        setRemotes(list);
      }
    } catch (cause) {
      if (token === loadGeneration.current) {
        setLoadError(toErrorMessage(cause));
      }
    } finally {
      if (token === loadGeneration.current) {
        setLoading(false);
      }
    }
  }, [repoPath]);

  const reloadRemotes = useCallback(async (): Promise<void> => {
    const token = ++loadGeneration.current;
    try {
      const list = await window.snow.gitRemotes(repoPath);
      if (token === loadGeneration.current) {
        setRemotes(list);
      }
    } catch (cause) {
      if (token === loadGeneration.current) {
        setError(toErrorMessage(cause));
      }
    }
  }, [repoPath]);

  // 打开或仓库变化时重置并加载
  useEffect(() => {
    if (!open) return undefined;
    setRemotes([]);
    setLoadError(null);
    setError(null);
    setPending(null);
    setNewName("");
    setNewUrl("");
    setEditingUrl(null);
    setRenaming(null);
    setConfirmDelete(null);
    dialogRef.current?.focus();
    void load();
    return () => {
      loadGeneration.current++;
    };
  }, [open, repoPath, load]);

  // 打开期间锁定页面滚动并监听 ESC
  useEffect(() => {
    if (!open) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (pendingRef.current) return;
      event.preventDefault();
      if (editingRef.current) {
        editingRef.current = false;
        setEditingUrl(null);
        setRenaming(null);
        return;
      }
      onCloseRef.current();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const runAction = async (
    key: string,
    operation: () => Promise<GitStageResult>,
    onSuccess?: () => void,
  ): Promise<void> => {
    if (pending) return;
    const activeRepo = repoPath;
    setPending(key);
    setError(null);
    try {
      const result = await operation();
      if (repoRef.current !== activeRepo) return;
      if (!result.success) {
        setError(
          result.message ||
            t("git.operationFailedGeneric", { defaultValue: "操作失败" }),
        );
        return;
      }
      onSuccess?.();
      onChanged?.();
      await reloadRemotes();
    } catch (cause) {
      if (repoRef.current === activeRepo) {
        setError(toErrorMessage(cause));
      }
    } finally {
      if (repoRef.current === activeRepo) {
        setPending(null);
      }
    }
  };

  const handleClose = (): void => {
    if (pending) return;
    onClose();
  };

  const handleAdd = (): void => {
    if (pending) return;
    const remoteName = newName.trim();
    const remoteUrl = newUrl.trim();
    if (!remoteName) {
      setError(t("git.remoteNameRequired", { defaultValue: "请输入远端名称" }));
      return;
    }
    if (!remoteUrl) {
      setError(t("git.remoteUrlRequired", { defaultValue: "请输入远端地址" }));
      return;
    }
    void runAction(
      "add",
      () => window.snow.gitRemoteAdd(repoPath, remoteName, remoteUrl),
      () => {
        setNewName("");
        setNewUrl("");
      },
    );
  };

  const startEditUrl = (remote: GitRemoteInfo): void => {
    setRenaming(null);
    setEditingUrl({
      name: remote.name,
      value: remote.fetchUrl ?? remote.pushUrl ?? "",
    });
  };

  const saveEditUrl = (remote: GitRemoteInfo): void => {
    if (!editingUrl || editingUrl.name !== remote.name || pending) return;
    const nextUrl = editingUrl.value.trim();
    if (!nextUrl) {
      setError(t("git.remoteUrlRequired", { defaultValue: "请输入远端地址" }));
      return;
    }
    void runAction(
      `url:${remote.name}`,
      () => window.snow.gitRemoteSetUrl(repoPath, remote.name, nextUrl),
      () => setEditingUrl(null),
    );
  };

  const startRename = (remote: GitRemoteInfo): void => {
    setEditingUrl(null);
    setRenaming({ name: remote.name, value: remote.name });
  };

  const saveRename = (remote: GitRemoteInfo): void => {
    if (!renaming || renaming.name !== remote.name || pending) return;
    const nextName = renaming.value.trim();
    if (!nextName) {
      setError(t("git.remoteNameRequired", { defaultValue: "请输入远端名称" }));
      return;
    }
    if (nextName === remote.name) {
      setRenaming(null);
      return;
    }
    void runAction(
      `rename:${remote.name}`,
      () => window.snow.gitRemoteRename(repoPath, remote.name, nextName),
      () => setRenaming(null),
    );
  };

  const handleConfirmDelete = (): void => {
    if (!confirmDelete || pending) return;
    const target = confirmDelete;
    setConfirmDelete(null);
    void runAction(`remove:${target.name}`, () =>
      window.snow.gitRemoteRemove(repoPath, target.name),
    );
  };

  if (!open) {
    return null;
  }

  const busy = pending !== null;
  const shownError = error ?? loadError;
  const closeLabel = t("common.close", { defaultValue: "关闭" });
  const saveLabel = t("common.save", { defaultValue: "保存" });
  const cancelLabel = t("common.cancel", { defaultValue: "取消" });
  const noUrlLabel = t("git.remoteNoUrl", { defaultValue: "（无地址）" });

  return createPortal(
    <div
      className="git-remote-overlay"
      data-esc-panel
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) {
          onClose();
        }
      }}
    >
      <div
        className="git-remote-dialog"
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("git.remoteManagerTitle", { defaultValue: "远端管理" })}
      >
        <div className="git-remote-header">
          <div className="git-remote-title">
            <Cloud size={15} strokeWidth={1.8} aria-hidden="true" />
            <span>
              {t("git.remoteManagerTitle", { defaultValue: "远端管理" })}
            </span>
          </div>
          <button
            type="button"
            className="git-remote-close"
            disabled={busy}
            aria-label={closeLabel}
            title={closeLabel}
            onClick={handleClose}
          >
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <div className="git-remote-body">
          <form
            className="git-remote-add"
            onSubmit={(event) => {
              event.preventDefault();
              handleAdd();
            }}
          >
            <input
              className="git-remote-input git-remote-add-name"
              type="text"
              value={newName}
              placeholder={t("git.remoteNamePlaceholder", {
                defaultValue: "远端名称",
              })}
              aria-label={t("git.remoteNamePlaceholder", {
                defaultValue: "远端名称",
              })}
              disabled={busy}
              onChange={(event) => setNewName(event.target.value)}
            />
            <input
              className="git-remote-input git-remote-add-url"
              type="text"
              value={newUrl}
              placeholder={t("git.remoteUrlPlaceholder", {
                defaultValue: "远端地址（URL）",
              })}
              aria-label={t("git.remoteUrlPlaceholder", {
                defaultValue: "远端地址（URL）",
              })}
              disabled={busy}
              onChange={(event) => setNewUrl(event.target.value)}
            />
            <button
              type="submit"
              className="git-remote-btn is-primary"
              disabled={busy}
            >
              {pending === "add" ? (
                <Loader2 size={12} className="spin" aria-hidden="true" />
              ) : null}
              {t("git.remoteAdd", { defaultValue: "添加远端" })}
            </button>
          </form>

          {shownError ? (
            <div className="git-remote-error" role="alert">
              {shownError}
            </div>
          ) : null}

          <div className="git-remote-list-head">
            <span className="git-remote-list-title">
              {t("git.remoteListTitle", { defaultValue: "远端列表" })}
            </span>
            {remotes.length > 0 ? (
              <span className="git-remote-count">{remotes.length}</span>
            ) : null}
          </div>

          {loading ? (
            <div className="git-remote-state">
              <Loader2 size={14} className="spin" aria-hidden="true" />
              <span>
                {t("git.remoteLoading", { defaultValue: "加载中..." })}
              </span>
            </div>
          ) : remotes.length === 0 ? (
            <div className="git-remote-state">
              {t("git.remoteEmpty", { defaultValue: "暂无远端" })}
            </div>
          ) : (
            <ul className="git-remote-list">
              {remotes.map((remote) => {
                const isRenaming = renaming?.name === remote.name;
                const isEditing = editingUrl?.name === remote.name;
                const fetchUrl = remote.fetchUrl ?? "";
                const pushUrl = remote.pushUrl ?? "";
                return (
                  <li className="git-remote-item" key={remote.name}>
                    <div className="git-remote-item-head">
                      {isRenaming && renaming ? (
                        <div className="git-remote-inline">
                          <input
                            className="git-remote-input"
                            type="text"
                            value={renaming.value}
                            aria-label={t("git.remoteRename", {
                              defaultValue: "重命名",
                            })}
                            disabled={busy}
                            autoFocus
                            onChange={(event) =>
                              setRenaming({
                                name: remote.name,
                                value: event.target.value,
                              })
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                saveRename(remote);
                              } else if (event.key === "Escape") {
                                event.preventDefault();
                                event.stopPropagation();
                                setRenaming(null);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="git-remote-btn is-primary"
                            disabled={busy}
                            onClick={() => saveRename(remote)}
                          >
                            {pending === `rename:${remote.name}` ? (
                              <Loader2
                                size={12}
                                className="spin"
                                aria-hidden="true"
                              />
                            ) : null}
                            {saveLabel}
                          </button>
                          <button
                            type="button"
                            className="git-remote-btn"
                            disabled={busy}
                            onClick={() => setRenaming(null)}
                          >
                            {cancelLabel}
                          </button>
                        </div>
                      ) : (
                        <>
                          <span className="git-remote-name" title={remote.name}>
                            {remote.name}
                          </span>
                          <div className="git-remote-actions">
                            <button
                              type="button"
                              className="git-remote-item-btn"
                              disabled={busy}
                              onClick={() => startEditUrl(remote)}
                            >
                              <Link
                                size={11}
                                strokeWidth={1.8}
                                aria-hidden="true"
                              />
                              {t("git.remoteEditUrl", {
                                defaultValue: "编辑地址",
                              })}
                            </button>
                            <button
                              type="button"
                              className="git-remote-item-btn"
                              disabled={busy}
                              onClick={() => startRename(remote)}
                            >
                              <Pencil
                                size={11}
                                strokeWidth={1.8}
                                aria-hidden="true"
                              />
                              {t("git.remoteRename", {
                                defaultValue: "重命名",
                              })}
                            </button>
                            <button
                              type="button"
                              className="git-remote-item-btn is-danger"
                              disabled={busy}
                              onClick={() => setConfirmDelete(remote)}
                            >
                              <Trash2
                                size={11}
                                strokeWidth={1.8}
                                aria-hidden="true"
                              />
                              {t("git.remoteDelete", { defaultValue: "删除" })}
                            </button>
                          </div>
                        </>
                      )}
                    </div>

                    {isEditing && editingUrl ? (
                      <div className="git-remote-inline">
                        <input
                          className="git-remote-input"
                          type="text"
                          value={editingUrl.value}
                          aria-label={t("git.remoteUrlPlaceholder", {
                            defaultValue: "远端地址（URL）",
                          })}
                          disabled={busy}
                          autoFocus
                          onChange={(event) =>
                            setEditingUrl({
                              name: remote.name,
                              value: event.target.value,
                            })
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              saveEditUrl(remote);
                            } else if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              setEditingUrl(null);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="git-remote-btn is-primary"
                          disabled={busy}
                          onClick={() => saveEditUrl(remote)}
                        >
                          {pending === `url:${remote.name}` ? (
                            <Loader2
                              size={12}
                              className="spin"
                              aria-hidden="true"
                            />
                          ) : null}
                          {saveLabel}
                        </button>
                        <button
                          type="button"
                          className="git-remote-btn"
                          disabled={busy}
                          onClick={() => setEditingUrl(null)}
                        >
                          {cancelLabel}
                        </button>
                      </div>
                    ) : (
                      <div className="git-remote-urls">
                        <div className="git-remote-url-row">
                          <span className="git-remote-url-label">fetch</span>
                          <span
                            className="git-remote-url-value"
                            title={remote.fetchUrl ?? undefined}
                          >
                            {fetchUrl || noUrlLabel}
                          </span>
                        </div>
                        {pushUrl && pushUrl !== fetchUrl ? (
                          <div className="git-remote-url-row">
                            <span className="git-remote-url-label">push</span>
                            <span
                              className="git-remote-url-value"
                              title={remote.pushUrl ?? undefined}
                            >
                              {pushUrl}
                            </span>
                          </div>
                        ) : null}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDelete !== null}
        title={t("git.remoteDeleteConfirmTitle", { defaultValue: "删除远端" })}
        message={
          confirmDelete
            ? t("git.remoteDeleteConfirm", {
                defaultValue: "确定要删除远端 {{name}} 吗？",
                values: { name: confirmDelete.name },
              })
            : ""
        }
        confirmLabel={t("common.delete", { defaultValue: "删除" })}
        cancelLabel={cancelLabel}
        variant="danger"
        onConfirm={handleConfirmDelete}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>,
    document.body,
  );
}
