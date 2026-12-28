import {
  AlertTriangle,
  GitMerge,
  Loader2,
  Play,
  SkipForward,
  Square,
  Wrench,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { GitOperationState } from "../../../../preload";
import { useI18n } from "../../../i18n";
import "./ConflictBanner.css";

type ConflictBannerProps = {
  repoPath: string;
  state: GitOperationState;
  onRefresh: () => void;
  onOpenResolver: () => void;
};

type OperationAction = "continue" | "skip" | "abort";

const OPERATION_LABELS: Record<string, { key: string; fallback: string }> = {
  merge: { key: "git.conflictOpMerge", fallback: "正在合并" },
  rebase: { key: "git.conflictOpRebase", fallback: "正在变基" },
  "cherry-pick": { key: "git.conflictOpCherryPick", fallback: "正在挑拣提交" },
  revert: { key: "git.conflictOpRevert", fallback: "正在还原提交" },
  bisect: { key: "git.conflictOpBisect", fallback: "正在二分查找" },
};

const toErrorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** 进行中操作（merge/rebase/cherry-pick/revert/bisect）状态条与冲突提示。 */
export function ConflictBanner({
  repoPath,
  state,
  onRefresh,
  onOpenResolver,
}: ConflictBannerProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [pending, setPending] = useState<OperationAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 仓库或操作切换后清除上一次的残留状态
  useEffect(() => {
    setPending(null);
    setError(null);
  }, [repoPath, state.operation]);

  const inProgress = state.operation !== "none";
  const conflictedCount = Math.max(0, state.conflictedCount ?? 0);

  if (!inProgress && conflictedCount === 0) {
    return null;
  }

  const operationMeta = OPERATION_LABELS[state.operation];
  const label = inProgress
    ? operationMeta
      ? t(operationMeta.key, { defaultValue: operationMeta.fallback })
      : state.operation
    : t("git.conflictTitle", { defaultValue: "存在冲突" });
  const detail = state.detail?.trim() ?? "";

  const runAction = async (action: OperationAction): Promise<void> => {
    if (pending) {
      return;
    }
    setPending(action);
    setError(null);
    try {
      const result =
        action === "continue"
          ? await window.snow.gitOperationContinue(repoPath)
          : action === "skip"
            ? await window.snow.gitOperationSkip(repoPath)
            : await window.snow.gitOperationAbort(repoPath);
      if (!mountedRef.current) {
        return;
      }
      if (!result.success) {
        setError(
          result.message ||
            t("git.operationFailedGeneric", { defaultValue: "操作失败" }),
        );
      }
    } catch (cause) {
      if (!mountedRef.current) {
        return;
      }
      setError(toErrorMessage(cause));
    } finally {
      if (mountedRef.current) {
        setPending(null);
      }
      onRefresh();
    }
  };

  const actionButton = (
    action: OperationAction,
    icon: React.ReactNode,
    text: string,
    tone?: "danger",
  ): React.JSX.Element => (
    <button
      type="button"
      className={`conflict-banner-btn${tone ? ` ${tone}` : ""}`}
      onClick={() => void runAction(action)}
      disabled={pending !== null}
    >
      {pending === action ? (
        <Loader2 size={12} className="spin" aria-hidden="true" />
      ) : (
        icon
      )}
      {text}
    </button>
  );

  return (
    <div className="conflict-banner" role="status" aria-live="polite">
      <div className="conflict-banner-row">
        <div className="conflict-banner-main">
          <span className="conflict-banner-icon" aria-hidden="true">
            {inProgress ? (
              <GitMerge size={14} strokeWidth={1.8} />
            ) : (
              <AlertTriangle size={14} strokeWidth={1.8} />
            )}
          </span>
          <span className="conflict-banner-label">{label}</span>
          {detail ? (
            <span className="conflict-banner-detail" title={detail}>
              ({detail})
            </span>
          ) : null}
          {conflictedCount > 0 ? (
            <span className="conflict-banner-count">
              <AlertTriangle size={11} strokeWidth={1.8} aria-hidden="true" />
              {t("git.conflictCount", {
                defaultValue: "冲突 {{count}} 个",
                values: { count: conflictedCount },
              })}
            </span>
          ) : null}
        </div>
        <div className="conflict-banner-actions">
          {conflictedCount > 0 ? (
            <button
              type="button"
              className="conflict-banner-btn primary"
              onClick={onOpenResolver}
              disabled={pending !== null}
            >
              <Wrench size={12} strokeWidth={1.8} aria-hidden="true" />
              {t("git.conflictResolve", { defaultValue: "解决冲突" })}
            </button>
          ) : null}
          {inProgress
            ? [
                actionButton(
                  "continue",
                  <Play size={12} strokeWidth={1.8} aria-hidden="true" />,
                  t("git.conflictContinue", { defaultValue: "继续" }),
                ),
                actionButton(
                  "skip",
                  <SkipForward
                    size={12}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />,
                  t("git.conflictSkip", { defaultValue: "跳过" }),
                ),
                actionButton(
                  "abort",
                  <Square size={12} strokeWidth={1.8} aria-hidden="true" />,
                  t("git.conflictAbort", { defaultValue: "中止" }),
                  "danger",
                ),
              ]
            : null}
        </div>
      </div>
      {error ? (
        <div className="conflict-banner-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
