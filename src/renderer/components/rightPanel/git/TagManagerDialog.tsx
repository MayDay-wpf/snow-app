import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Loader2,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  GitRemoteInfo,
  GitStageResult,
  GitTagInfo,
} from "../../../../preload";
import { useI18n } from "../../../i18n";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import { CustomSelect } from "../../common/CustomSelect";
import { parseGitDate } from "./gitGraphUtils";
import "./TagManagerDialog.css";

type TagManagerDialogProps = {
  open: boolean;
  repoPath: string;
  onClose: () => void;
  onChanged?: () => void;
  defaultTarget?: string | null;
};

type TagDeleteTarget =
  | { kind: "local"; name: string }
  | { kind: "remote"; name: string; remote: string };

const toErrorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const formatShortDate = (value: string | null): string => {
  if (!value) return "";
  const date = parseGitDate(value);
  if (!date) return value;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const pickDefaultRemote = (remotes: GitRemoteInfo[]): string => {
  if (remotes.some((remote) => remote.name === "origin")) return "origin";
  return remotes[0]?.name ?? "";
};

/** 标签管理对话框：列表、创建、推送、删除本地/远端。 */
export function TagManagerDialog({
  open,
  repoPath,
  onClose,
  onChanged,
  defaultTarget,
}: TagManagerDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const loadGeneration = useRef(0);
  const repoRef = useRef(repoPath);
  const onCloseRef = useRef(onClose);
  repoRef.current = repoPath;
  onCloseRef.current = onClose;
  const [tags, setTags] = useState<GitTagInfo[]>([]);
  const [remotes, setRemotes] = useState<GitRemoteInfo[]>([]);
  const [selectedRemote, setSelectedRemote] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<TagDeleteTarget | null>(
    null,
  );
  const [sortDesc, setSortDesc] = useState(false);

  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const load = useCallback(async (): Promise<void> => {
    const token = ++loadGeneration.current;
    setLoading(true);
    try {
      const [tagList, remoteList] = await Promise.all([
        window.snow.gitTags(repoPath),
        window.snow.gitRemotes(repoPath),
      ]);
      if (token !== loadGeneration.current) return;
      setTags(tagList);
      setRemotes(remoteList);
      setSelectedRemote((prev) => {
        if (prev && remoteList.some((remote) => remote.name === prev)) {
          return prev;
        }
        return pickDefaultRemote(remoteList);
      });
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

  const reloadTags = useCallback(async (): Promise<void> => {
    const token = ++loadGeneration.current;
    try {
      const list = await window.snow.gitTags(repoPath);
      if (token === loadGeneration.current) {
        setTags(list);
      }
    } catch (cause) {
      if (token === loadGeneration.current) {
        setError(toErrorMessage(cause));
      }
    }
  }, [repoPath]);

  // 打开或仓库/默认目标变化时重置并加载
  useEffect(() => {
    if (!open) return undefined;
    setTags([]);
    setRemotes([]);
    setSelectedRemote("");
    setLoadError(null);
    setError(null);
    setName("");
    setTarget(defaultTarget ?? "");
    setMessage("");
    setPending(null);
    setConfirmTarget(null);
    setSortDesc(false);
    dialogRef.current?.focus();
    void load();
    return () => {
      loadGeneration.current++;
    };
  }, [open, repoPath, defaultTarget, load]);

  // 打开期间锁定页面滚动并监听 ESC
  useEffect(() => {
    if (!open) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (pendingRef.current) return;
      event.preventDefault();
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
      await reloadTags();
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

  const handleCreate = (): void => {
    if (pending) return;
    const tagName = name.trim();
    if (!tagName) {
      setError(t("git.tagNameRequired", { defaultValue: "请输入标签名" }));
      return;
    }
    const targetRef = target.trim();
    const tagMessage = message.trim();
    void runAction(
      "create",
      () =>
        window.snow.gitCreateTag(
          repoPath,
          tagName,
          targetRef || undefined,
          tagMessage || undefined,
        ),
      () => {
        setName("");
        setMessage("");
      },
    );
  };

  const handlePush = (tag: GitTagInfo): void => {
    if (!selectedRemote) return;
    void runAction(`push:${tag.name}`, () =>
      window.snow.gitPushTag(repoPath, selectedRemote, tag.name),
    );
  };

  const handleDeleteRemote = (tag: GitTagInfo): void => {
    if (!selectedRemote) return;
    setConfirmTarget({
      kind: "remote",
      name: tag.name,
      remote: selectedRemote,
    });
  };

  const handleConfirmDelete = (): void => {
    if (!confirmTarget || pending) return;
    const targetTag = confirmTarget;
    setConfirmTarget(null);
    if (targetTag.kind === "local") {
      void runAction(`delete:${targetTag.name}`, () =>
        window.snow.gitDeleteTag(repoPath, targetTag.name),
      );
    } else {
      void runAction(`deleteRemote:${targetTag.name}`, () =>
        window.snow.gitDeleteRemoteTag(
          repoPath,
          targetTag.remote,
          targetTag.name,
        ),
      );
    }
  };

  if (!open) {
    return null;
  }

  const busy = pending !== null;
  const remoteOptions = remotes.map((remote) => ({
    value: remote.name,
    label: remote.name,
  }));
  const shownError = error ?? loadError;
  const orderedTags = sortDesc ? [...tags].reverse() : tags;
  const closeLabel = t("common.close", { defaultValue: "关闭" });
  const remoteLabel = t("git.tagRemoteLabel", { defaultValue: "远端" });
  const noRemoteLabel = t("git.tagNoRemotes", { defaultValue: "未配置远端" });

  return createPortal(
    <div
      className="git-tag-overlay"
      data-esc-panel
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) {
          onClose();
        }
      }}
    >
      <div
        className="git-tag-dialog"
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("git.tagManagerTitle", { defaultValue: "标签管理" })}
      >
        <div className="git-tag-header">
          <div className="git-tag-title">
            <Tag size={15} strokeWidth={1.8} aria-hidden="true" />
            <span>
              {t("git.tagManagerTitle", { defaultValue: "标签管理" })}
            </span>
            {tags.length > 0 ? (
              <span className="git-tag-count">{tags.length}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="git-tag-close"
            disabled={busy}
            aria-label={closeLabel}
            title={closeLabel}
            onClick={handleClose}
          >
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <div className="git-tag-body">
          <form
            className="git-tag-create"
            onSubmit={(event) => {
              event.preventDefault();
              handleCreate();
            }}
          >
            <div className="git-tag-create-row">
              <input
                className="git-tag-input"
                type="text"
                value={name}
                placeholder={t("git.tagNamePlaceholder", {
                  defaultValue: "标签名",
                })}
                aria-label={t("git.tagNamePlaceholder", {
                  defaultValue: "标签名",
                })}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
              <input
                className="git-tag-input"
                type="text"
                value={target}
                placeholder={t("git.tagTargetPlaceholder", {
                  defaultValue: "目标提交（默认 HEAD）",
                })}
                aria-label={t("git.tagTargetPlaceholder", {
                  defaultValue: "目标提交（默认 HEAD）",
                })}
                disabled={busy}
                onChange={(event) => setTarget(event.target.value)}
              />
            </div>
            <input
              className="git-tag-input"
              type="text"
              value={message}
              placeholder={t("git.tagMessagePlaceholder", {
                defaultValue: "标签说明（留空创建轻量标签）",
              })}
              aria-label={t("git.tagMessagePlaceholder", {
                defaultValue: "标签说明（留空创建轻量标签）",
              })}
              disabled={busy}
              onChange={(event) => setMessage(event.target.value)}
            />
            <div className="git-tag-create-actions">
              <button
                type="submit"
                className="git-tag-btn is-primary"
                disabled={busy}
              >
                {pending === "create" ? (
                  <Loader2 size={12} className="spin" aria-hidden="true" />
                ) : null}
                {t("git.tagCreate", { defaultValue: "创建标签" })}
              </button>
            </div>
          </form>

          {shownError ? (
            <div className="git-tag-error" role="alert">
              {shownError}
            </div>
          ) : null}

          <div className="git-tag-toolbar">
            <div className="git-tag-list-head">
              <span className="git-tag-list-title">
                {t("git.tagListTitle", { defaultValue: "标签列表" })}
              </span>
              <button
                type="button"
                className="git-tag-sort-btn"
                aria-label={t("git.tagSortToggle", {
                  defaultValue: "切换排序",
                })}
                title={
                  sortDesc
                    ? t("git.tagSortDesc", { defaultValue: "倒序" })
                    : t("git.tagSortAsc", { defaultValue: "顺序" })
                }
                onClick={() => setSortDesc((prev) => !prev)}
              >
                {sortDesc ? (
                  <ArrowDownWideNarrow
                    size={14}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                ) : (
                  <ArrowUpNarrowWide
                    size={14}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                )}
              </button>
            </div>
            <div className="git-tag-remote">
              <span className="git-tag-remote-label">{remoteLabel}</span>
              {remotes.length > 0 ? (
                <div className="git-tag-remote-select">
                  <CustomSelect
                    value={selectedRemote}
                    options={remoteOptions}
                    onChange={setSelectedRemote}
                    disabled={busy}
                    ariaLabel={remoteLabel}
                    title={remoteLabel}
                  />
                </div>
              ) : (
                <span className="git-tag-no-remote">{noRemoteLabel}</span>
              )}
            </div>
          </div>

          {loading ? (
            <div className="git-tag-state">
              <Loader2 size={14} className="spin" aria-hidden="true" />
              <span>{t("git.tagLoading", { defaultValue: "加载中..." })}</span>
            </div>
          ) : tags.length === 0 ? (
            <div className="git-tag-state">
              {t("git.tagEmpty", { defaultValue: "暂无标签" })}
            </div>
          ) : (
            <ul className="git-tag-list">
              {orderedTags.map((tag) => {
                const date = formatShortDate(tag.date);
                const remoteDisabled = busy || !selectedRemote;
                return (
                  <li className="git-tag-item" key={tag.name}>
                    <div className="git-tag-item-main">
                      <div className="git-tag-item-head">
                        <span className="git-tag-item-name" title={tag.name}>
                          {tag.name}
                        </span>
                        {tag.isAnnotated ? (
                          <span className="git-tag-item-badge">
                            {t("git.tagAnnotated", { defaultValue: "附注" })}
                          </span>
                        ) : null}
                        {date ? (
                          <span
                            className="git-tag-item-date"
                            title={tag.date ?? undefined}
                          >
                            {date}
                          </span>
                        ) : null}
                      </div>
                      {tag.message ? (
                        <div
                          className="git-tag-item-message"
                          title={tag.message}
                        >
                          {tag.message}
                        </div>
                      ) : null}
                      <div className="git-tag-item-meta">
                        {tag.author ? (
                          <span
                            className="git-tag-item-author"
                            title={tag.author}
                          >
                            {tag.author}
                          </span>
                        ) : null}
                        <span className="git-tag-item-hash" title={tag.hash}>
                          {tag.hash.slice(0, 8)}
                        </span>
                      </div>
                    </div>
                    <div className="git-tag-item-actions">
                      <button
                        type="button"
                        className="git-tag-item-btn"
                        disabled={remoteDisabled}
                        title={!selectedRemote ? noRemoteLabel : undefined}
                        onClick={() => handlePush(tag)}
                      >
                        {pending === `push:${tag.name}` ? (
                          <Loader2
                            size={11}
                            className="spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        {t("git.tagPush", { defaultValue: "推送" })}
                      </button>
                      <button
                        type="button"
                        className="git-tag-item-btn"
                        disabled={remoteDisabled}
                        title={!selectedRemote ? noRemoteLabel : undefined}
                        onClick={() => handleDeleteRemote(tag)}
                      >
                        {pending === `deleteRemote:${tag.name}` ? (
                          <Loader2
                            size={11}
                            className="spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        {t("git.tagDeleteRemote", { defaultValue: "删除远端" })}
                      </button>
                      <button
                        type="button"
                        className="git-tag-item-btn is-danger"
                        disabled={busy}
                        onClick={() =>
                          setConfirmTarget({ kind: "local", name: tag.name })
                        }
                      >
                        {pending === `delete:${tag.name}` ? (
                          <Loader2
                            size={11}
                            className="spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <Trash2
                            size={11}
                            strokeWidth={1.8}
                            aria-hidden="true"
                          />
                        )}
                        {t("git.tagDeleteLocal", { defaultValue: "删除本地" })}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmTarget !== null}
        title={t("git.tagDeleteConfirmTitle", { defaultValue: "删除标签" })}
        message={
          confirmTarget
            ? confirmTarget.kind === "local"
              ? t("git.tagDeleteLocalConfirm", {
                  defaultValue: "确定删除本地标签 {{name}} 吗？",
                  values: { name: confirmTarget.name },
                })
              : t("git.tagDeleteRemoteConfirm", {
                  defaultValue:
                    "确定删除远端 {{remote}} 上的标签 {{name}} 吗？",
                  values: {
                    remote: confirmTarget.remote,
                    name: confirmTarget.name,
                  },
                })
            : ""
        }
        confirmLabel={t("common.delete", { defaultValue: "删除" })}
        cancelLabel={t("common.cancel", { defaultValue: "取消" })}
        variant="danger"
        onConfirm={handleConfirmDelete}
        onCancel={() => setConfirmTarget(null)}
      />
    </div>,
    document.body,
  );
}
