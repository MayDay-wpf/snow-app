import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, X } from "lucide-react";
import type { GitBlameLine } from "../../../../preload";
import { useI18n } from "../../../i18n";
import "./BlameDialog.css";

type BlameDialogProps = {
  open: boolean;
  repoPath: string;
  path: string;
  onClose: () => void;
};

const formatBlameDate = (value: string | null): string => {
  if (!value) return "";
  const parts = value.split(" ");
  return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : value;
};

/** Blame 对话框：按行展示提交、作者、日期与内容。 */
export function BlameDialog({
  open,
  repoPath,
  path,
  onClose,
}: BlameDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [lines, setLines] = useState<GitBlameLine[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLines([]);
    setLoading(true);
    setError(null);
    window.snow
      .gitBlame(repoPath, path)
      .then((result) => {
        if (cancelled) return;
        setLines(result);
      })
      .catch((cause) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, repoPath, path]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="git-blame-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="git-blame-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("git.blameTitle", { defaultValue: "Blame" })}
      >
        <div className="git-blame-header">
          <div className="git-blame-title">
            <span className="git-blame-title-text">
              {t("git.blameTitle", { defaultValue: "Blame" })}
            </span>
            <span className="git-blame-path" title={path}>
              {path}
            </span>
          </div>
          <button
            type="button"
            className="git-blame-close"
            aria-label={t("git.blameClose", { defaultValue: "关闭" })}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="git-blame-body">
          {loading ? (
            <div className="git-blame-state">
              <Loader2 size={15} className="spin" />
              <span>
                {t("git.blameLoading", { defaultValue: "正在加载 Blame…" })}
              </span>
            </div>
          ) : error ? (
            <div className="git-blame-error" role="alert">
              {error}
            </div>
          ) : lines.length === 0 ? (
            <div className="git-blame-state">
              {t("git.blameEmpty", { defaultValue: "没有 Blame 数据" })}
            </div>
          ) : (
            <div className="git-blame-scroll">
              <table className="git-blame-table">
                <thead>
                  <tr>
                    <th className="git-blame-col-line">
                      {t("git.blameLine", { defaultValue: "行" })}
                    </th>
                    <th className="git-blame-col-hash">
                      {t("git.blameHash", { defaultValue: "提交" })}
                    </th>
                    <th className="git-blame-col-author">
                      {t("git.blameAuthor", { defaultValue: "作者" })}
                    </th>
                    <th className="git-blame-col-date">
                      {t("git.blameDate", { defaultValue: "日期" })}
                    </th>
                    <th className="git-blame-col-content">
                      {t("git.blameContent", { defaultValue: "内容" })}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((line) => (
                    <tr key={line.lineNumber}>
                      <td className="git-blame-line-no">{line.lineNumber}</td>
                      <td
                        className="git-blame-hash"
                        title={line.summary ?? line.commitHash}
                      >
                        {line.shortHash}
                      </td>
                      <td className="git-blame-author">{line.author}</td>
                      <td className="git-blame-date" title={line.date ?? ""}>
                        {formatBlameDate(line.date)}
                      </td>
                      <td className="git-blame-content">{line.content}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
