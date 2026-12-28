import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, X } from "lucide-react";
import { useI18n } from "../../../i18n";
import {
  buildSelectedPatch,
  parseUnifiedPatch,
  selectionIssue,
  type ParsedPatch,
} from "./patchBuilder";
import "./HunkStageDialog.css";

export type HunkStageDialogProps = {
  open: boolean;
  repoPath: string;
  filePath: string;
  patch: string;
  mode: "unstaged" | "staged";
  onClose: () => void;
  onApplied: () => void;
};

type ApplyAction = "stage" | "unstage" | "discard-unstaged";

function createFullSelection(parsed: ParsedPatch): boolean[][] {
  return parsed.hunks.map((hunk) => hunk.lines.map(() => true));
}

function formatHunkRange(hunk: {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}): string {
  return `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`;
}

export function HunkStageDialog({
  open,
  repoPath,
  filePath,
  patch,
  mode,
  onClose,
  onApplied,
}: HunkStageDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const parsed = useMemo(() => parseUnifiedPatch(patch), [patch, open]);
  const [selection, setSelection] = useState<boolean[][]>(() =>
    createFullSelection(parsed),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discardConfirm, setDiscardConfirm] = useState(false);
  const busyRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  // 打开或补丁变化时重置选择与状态
  useEffect(() => {
    setSelection(createFullSelection(parsed));
    setError(null);
    setDiscardConfirm(false);
    setBusy(false);
    busyRef.current = false;
  }, [open, parsed]);

  useEffect(() => {
    if (!open) {
      return;
    }
    dialogRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (busyRef.current) {
        return;
      }
      if (discardConfirm) {
        setDiscardConfirm(false);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open, discardConfirm, onClose]);

  // stage 用正向补丁；unstage / discard-unstaged 走 git apply --reverse，用反向补丁
  const forwardPatch = useMemo(
    () => buildSelectedPatch(parsed, selection, false),
    [parsed, selection],
  );
  const reversePatch = useMemo(
    () => buildSelectedPatch(parsed, selection, true),
    [parsed, selection],
  );
  const forwardIssue = useMemo(
    () => selectionIssue(parsed, selection, false),
    [parsed, selection],
  );
  const reverseIssue = useMemo(
    () => selectionIssue(parsed, selection, true),
    [parsed, selection],
  );

  let totalChanges = 0;
  let selectedChangesTotal = 0;
  for (let h = 0; h < parsed.hunks.length; h++) {
    const lines = parsed.hunks[h].lines;
    const hunkSelection = selection[h] ?? [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.noNewline || line.type === " ") {
        continue;
      }
      totalChanges++;
      if (hunkSelection[i] === true) {
        selectedChangesTotal++;
      }
    }
  }

  if (!open) {
    return null;
  }

  const modeLabel =
    mode === "unstaged"
      ? t("git.hunkStageModeUnstaged", { defaultValue: "未暂存变更" })
      : t("git.hunkStageModeStaged", { defaultValue: "已暂存变更" });

  const hintIssue =
    mode === "staged" ? reverseIssue : (forwardIssue ?? reverseIssue);

  const handleClose = (): void => {
    if (busyRef.current) {
      return;
    }
    onClose();
  };

  const toggleLine = (
    hunkIndex: number,
    lineIndex: number,
    checked: boolean,
  ): void => {
    setSelection((prev) =>
      prev.map((hunkSel, h) =>
        h !== hunkIndex
          ? hunkSel
          : hunkSel.map((value, i) => (i === lineIndex ? checked : value)),
      ),
    );
    setDiscardConfirm(false);
    setError(null);
  };

  const toggleHunk = (hunkIndex: number, checked: boolean): void => {
    const hunk = parsed.hunks[hunkIndex];
    if (!hunk) {
      return;
    }
    setSelection((prev) =>
      prev.map((hunkSel, h) => {
        if (h !== hunkIndex) {
          return hunkSel;
        }
        return hunk.lines.map((line) =>
          line.noNewline || line.type === " " ? true : checked,
        );
      }),
    );
    setDiscardConfirm(false);
    setError(null);
  };

  const apply = async (action: ApplyAction): Promise<void> => {
    const patch = action === "stage" ? forwardPatch : reversePatch;
    if (busyRef.current || !patch) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await window.snow.gitApplyPatch(repoPath, patch, action);
      if (result.success) {
        onApplied();
        onClose();
      } else {
        setError(
          result.message ||
            t("git.hunkStageFailed", { defaultValue: "操作失败" }),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="hunk-stage-overlay"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget || busyRef.current) {
          return;
        }
        if (discardConfirm) {
          setDiscardConfirm(false);
          return;
        }
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="hunk-stage-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`${modeLabel} - ${filePath}`}
        tabIndex={-1}
      >
        <div className="hunk-stage-header">
          <div className="hunk-stage-heading">
            <span className="hunk-stage-mode">{modeLabel}</span>
            <span className="hunk-stage-file" title={filePath}>
              {filePath}
            </span>
          </div>
          <button
            type="button"
            className="hunk-stage-icon-btn"
            onClick={handleClose}
            disabled={busy}
            aria-label={t("git.hunkStageClose", { defaultValue: "关闭" })}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="hunk-stage-body">
          {parsed.hunks.length === 0 ? (
            <div className="hunk-stage-empty">
              {t("git.hunkStageNoHunks", {
                defaultValue: "没有可应用的变更块",
              })}
            </div>
          ) : (
            parsed.hunks.map((hunk, hunkIndex) => {
              const hunkSelection = selection[hunkIndex] ?? [];
              const selectableIndexes: number[] = [];
              for (let i = 0; i < hunk.lines.length; i++) {
                const line = hunk.lines[i];
                if (!line.noNewline && line.type !== " ") {
                  selectableIndexes.push(i);
                }
              }
              let selectedInHunk = 0;
              for (const index of selectableIndexes) {
                if (hunkSelection[index] === true) {
                  selectedInHunk++;
                }
              }
              const allSelected =
                selectableIndexes.length > 0 &&
                selectedInHunk === selectableIndexes.length;
              const partiallySelected = selectedInHunk > 0 && !allSelected;
              return (
                <section className="hunk-stage-hunk" key={hunkIndex}>
                  <div className="hunk-stage-hunk-header">
                    <label
                      className="hunk-stage-check"
                      title={t("git.hunkStageHunkSelect", {
                        defaultValue: "选择该块全部变更行",
                      })}
                    >
                      <input
                        type="checkbox"
                        checked={allSelected}
                        disabled={busy || selectableIndexes.length === 0}
                        ref={(el) => {
                          if (el) {
                            el.indeterminate = partiallySelected;
                          }
                        }}
                        onChange={(event) =>
                          toggleHunk(hunkIndex, event.target.checked)
                        }
                        aria-label={t("git.hunkStageHunkSelect", {
                          defaultValue: "选择该块全部变更行",
                        })}
                      />
                    </label>
                    <code className="hunk-stage-hunk-range">
                      {formatHunkRange(hunk)}
                    </code>
                  </div>
                  <div className="hunk-stage-lines">
                    {hunk.lines.map((line, lineIndex) => {
                      if (line.noNewline) {
                        return (
                          <div
                            className="hunk-stage-line hunk-stage-line-marker"
                            key={lineIndex}
                          >
                            <span
                              className="hunk-stage-check-spacer"
                              aria-hidden="true"
                            />
                            <span className="hunk-stage-line-text">
                              {line.content}
                            </span>
                          </div>
                        );
                      }
                      const isContext = line.type === " ";
                      const checked = isContext
                        ? true
                        : hunkSelection[lineIndex] === true;
                      const typeClass =
                        line.type === "+"
                          ? "hunk-stage-line-add"
                          : line.type === "-"
                            ? "hunk-stage-line-del"
                            : "hunk-stage-line-ctx";
                      return (
                        <div
                          className={`hunk-stage-line ${typeClass}`}
                          key={lineIndex}
                        >
                          <input
                            type="checkbox"
                            className="hunk-stage-line-check"
                            checked={checked}
                            disabled={busy || isContext}
                            onChange={(event) =>
                              toggleLine(
                                hunkIndex,
                                lineIndex,
                                event.target.checked,
                              )
                            }
                            aria-label={t("git.hunkStageSelectLine", {
                              defaultValue: "选择此变更行",
                            })}
                          />
                          <span
                            className="hunk-stage-line-sign"
                            aria-hidden="true"
                          >
                            {line.type}
                          </span>
                          <span className="hunk-stage-line-text">
                            {line.content}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
        </div>

        {hintIssue && (
          <div className="hunk-stage-error" role="alert">
            {t("git.hunkStageNoNewlineIssue", { defaultValue: hintIssue })}
          </div>
        )}

        {error && (
          <div className="hunk-stage-error" role="alert">
            {error}
          </div>
        )}

        <div className="hunk-stage-footer">
          {discardConfirm ? (
            <div className="hunk-stage-confirm">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                {t("git.hunkStageDiscardHint", {
                  defaultValue: "将丢弃所选变更，此操作无法撤销。",
                })}
              </span>
            </div>
          ) : (
            <div className="hunk-stage-status">
              {busy
                ? t("git.hunkStageBusy", { defaultValue: "正在应用…" })
                : t("git.hunkStageCounter", {
                    defaultValue: "已选 {{selected}} / {{total}} 行变更",
                    values: {
                      selected: selectedChangesTotal,
                      total: totalChanges,
                    },
                  })}
            </div>
          )}
          <div className="hunk-stage-actions">
            {discardConfirm ? (
              <>
                <button
                  type="button"
                  className="hunk-stage-btn hunk-stage-btn-secondary"
                  onClick={() => setDiscardConfirm(false)}
                  disabled={busy}
                >
                  {t("git.hunkStageCancel", { defaultValue: "取消" })}
                </button>
                <button
                  type="button"
                  className="hunk-stage-btn hunk-stage-btn-danger"
                  onClick={() => void apply("discard-unstaged")}
                  disabled={busy || !reversePatch}
                >
                  {t("git.hunkStageDiscardConfirm", {
                    defaultValue: "确认丢弃",
                  })}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="hunk-stage-btn hunk-stage-btn-secondary"
                  onClick={handleClose}
                  disabled={busy}
                >
                  {t("git.hunkStageCancel", { defaultValue: "取消" })}
                </button>
                {mode === "unstaged" ? (
                  <>
                    <button
                      type="button"
                      className="hunk-stage-btn hunk-stage-btn-secondary"
                      onClick={() => {
                        setError(null);
                        setDiscardConfirm(true);
                      }}
                      disabled={busy || !reversePatch}
                    >
                      {t("git.hunkStageDiscard", { defaultValue: "丢弃所选" })}
                    </button>
                    <button
                      type="button"
                      className="hunk-stage-btn hunk-stage-btn-primary"
                      onClick={() => void apply("stage")}
                      disabled={busy || !forwardPatch}
                    >
                      {t("git.hunkStageStage", { defaultValue: "暂存所选" })}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="hunk-stage-btn hunk-stage-btn-primary"
                    onClick={() => void apply("unstage")}
                    disabled={busy || !reversePatch}
                  >
                    {t("git.hunkStageUnstage", {
                      defaultValue: "取消暂存所选",
                    })}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
