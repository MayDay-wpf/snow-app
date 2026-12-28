import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Loader2, RotateCcw, X } from "lucide-react";
import { useI18n } from "../../../i18n";
import "./ResetDialog.css";

type ResetMode = "soft" | "mixed" | "hard";

type ResetDialogProps = {
  open: boolean;
  repoPath: string;
  hash: string;
  shortHash: string;
  onClose: () => void;
  onDone: () => void;
};

/** 重置提交对话框：soft / mixed / hard。 */
export function ResetDialog({
  open,
  repoPath,
  hash,
  shortHash,
  onClose,
  onDone,
}: ResetDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [mode, setMode] = useState<ResetMode>("mixed");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode("mixed");
    setError(null);
    setBusy(false);
  }, [open, repoPath, hash]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, busy, onClose]);

  if (!open) return null;

  const displayHash = shortHash || hash.slice(0, 7);
  const options: Array<{ value: ResetMode; label: string; desc: string }> = [
    {
      value: "soft",
      label: t("git.resetSoft", { defaultValue: "Soft（软重置）" }),
      desc: t("git.resetSoftDesc", {
        defaultValue: "仅移动 HEAD，保留暂存区与工作区修改",
      }),
    },
    {
      value: "mixed",
      label: t("git.resetMixed", { defaultValue: "Mixed（混合重置）" }),
      desc: t("git.resetMixedDesc", {
        defaultValue: "移动 HEAD 并重置索引，保留工作区修改",
      }),
    },
    {
      value: "hard",
      label: t("git.resetHard", { defaultValue: "Hard（硬重置）" }),
      desc: t("git.resetHardDesc", {
        defaultValue: "移动 HEAD、重置索引并丢弃工作区修改",
      }),
    },
  ];

  const handleConfirm = async (): Promise<void> => {
    if (busy || !hash) return;
    setBusy(true);
    setError(null);
    try {
      const result = await window.snow.gitReset(repoPath, hash, mode);
      if (!result.success) {
        setError(
          result.message || t("git.resetFailed", { defaultValue: "重置失败" }),
        );
        return;
      }
      onDone();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="git-reset-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="git-reset-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("git.resetTitle", { defaultValue: "重置提交" })}
      >
        <div className="git-reset-header">
          <div className="git-reset-title">
            <RotateCcw size={15} />
            <span>{t("git.resetTitle", { defaultValue: "重置提交" })}</span>
            <span className="git-reset-hash">{displayHash}</span>
          </div>
          <button
            type="button"
            className="git-reset-close"
            aria-label={t("git.resetClose", { defaultValue: "关闭" })}
            onClick={onClose}
            disabled={busy}
          >
            <X size={16} />
          </button>
        </div>
        <div className="git-reset-body">
          <p className="git-reset-intro">
            {t("git.resetIntro", {
              defaultValue: "将当前分支重置到提交 {{hash}}，请选择重置方式：",
              values: { hash: displayHash },
            })}
          </p>
          <div className="git-reset-options">
            {options.map((option) => (
              <label
                key={option.value}
                className={`git-reset-option${
                  mode === option.value ? " is-active" : ""
                }${option.value === "hard" ? " is-danger" : ""}`}
              >
                <input
                  type="radio"
                  name="git-reset-mode"
                  value={option.value}
                  checked={mode === option.value}
                  disabled={busy}
                  onChange={() => setMode(option.value)}
                />
                <span className="git-reset-option-text">
                  <span className="git-reset-option-label">{option.label}</span>
                  <span className="git-reset-option-desc">{option.desc}</span>
                </span>
              </label>
            ))}
          </div>
          {mode === "hard" ? (
            <div className="git-reset-warning" role="alert">
              <AlertTriangle size={14} />
              <span>
                {t("git.resetHardWarning", {
                  defaultValue:
                    "硬重置会丢弃工作区与暂存区的全部未提交修改，且无法恢复。",
                })}
              </span>
            </div>
          ) : null}
          {error ? (
            <div className="git-reset-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>
        <div className="git-reset-footer">
          <button
            type="button"
            className="git-reset-btn"
            onClick={onClose}
            disabled={busy}
          >
            {t("git.resetCancel", { defaultValue: "取消" })}
          </button>
          <button
            type="button"
            className={`git-reset-btn ${
              mode === "hard" ? "danger" : "primary"
            }`}
            onClick={() => void handleConfirm()}
            disabled={busy || !hash}
          >
            {busy ? <Loader2 size={14} className="spin" /> : null}
            {t("git.resetConfirm", { defaultValue: "确认重置" })}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
