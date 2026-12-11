import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, MoveVertical } from "lucide-react";

import { useI18n } from "../../i18n";
import { getSshConnectionStatusLabel } from "../../ssh/sshConnectionStatus";
import { useSshWorkspaceGate } from "../../ssh/sshConnectionStore";
import type { GitFileStatus } from "./git";
import type { GitStatusSummary } from "./git/GitControl";
import { GitControl, GitGraph, useGitRepos } from "./git";
import { useConversationGitWorkspace } from "./git/useConversationGitWorkspace";
import { openGitFileDiff } from "./git/openGitFileDiff";
import type { OpenDiffTabCallback } from "./types";
import type { RightPanelContentProps } from "./types";

const SPLIT_MIN = 0.15;
const SPLIT_MAX = 0.85;
const SPLIT_DEFAULT = 0.5;
/** 拖拽位移小于该值（px）时视为点击，用于切换提交图收起状态。 */
const DRAG_THRESHOLD = 4;
/** 提交图高度比例在浏览器端的持久化键名，重启后据此复原。 */
const SPLIT_STORAGE_KEY = "git-panel-split-ratio";

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/** 读取上次拖拽保存的提交图高度比例；不可用时回退默认值。 */
const readStoredSplitRatio = (): number => {
  try {
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY);
    const parsed = raw === null ? Number.NaN : Number.parseFloat(raw);
    return Number.isFinite(parsed)
      ? clamp(parsed, SPLIT_MIN, SPLIT_MAX)
      : SPLIT_DEFAULT;
  } catch {
    return SPLIT_DEFAULT;
  }
};

/** 保存提交图高度比例；存储不可用时忽略，当前会话内仍然生效。 */
const writeStoredSplitRatio = (ratio: number): void => {
  try {
    window.localStorage.setItem(SPLIT_STORAGE_KEY, String(ratio));
  } catch {
    // 忽略存储失败
  }
};

export function GitPanelContent({
  activeDirectory,
  isActive,
  onOpenInTab,
  onOpenFile,
  onOpenTerminal,
}: RightPanelContentProps & {
  /** Git tab 当前是否可见（所在分组的激活 tab 且右面板未收起）。 */
  isActive: boolean;
  onOpenInTab?: OpenDiffTabCallback;
  onOpenFile?: (filePath: string, fileName: string) => void;
  onOpenTerminal?: (cwd: string) => void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [splitRatio, setSplitRatio] = useState(readStoredSplitRatio);
  // 拖拽过程中的最新比例：松手时据此写入 localStorage。
  const splitRatioRef = useRef(splitRatio);
  // 提交图区域是否收起：点击分隔条切换，收起时上方变更区占满，分隔条保留
  // 在原位供再次点击展开（展开后恢复收起前的高度比例）。
  const [graphCollapsed, setGraphCollapsed] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const changesRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<HTMLDivElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const resumeFrameRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      resizeCleanupRef.current?.();
      if (resumeFrameRef.current !== null) {
        cancelAnimationFrame(resumeFrameRef.current);
      }
      document.body.classList.remove("is-git-pane-resizing");
      changesRef.current?.style.removeProperty("transition");
      graphRef.current?.style.removeProperty("transition");
    },
    [],
  );

  const workspacePath = useConversationGitWorkspace(
    activeDirectory?.path ?? null,
    activeDirectory?.directoryId ?? null,
  ).workspacePath;

  const {
    repos,
    selectedRepoPath,
    setSelectedRepoPath,
    phase,
    error: repoError,
    canOperate,
    identity,
    refresh: refreshRepos,
  } = useGitRepos(workspacePath);

  // 显式重连入口：连接被拦下（离线 / 认证失败等）时由状态卡片触发。
  const sshGate = useSshWorkspaceGate(activeDirectory);
  const sshGateLabel = sshGate.status
    ? getSshConnectionStatusLabel(t, sshGate.status)
    : "";

  const repoPath = selectedRepoPath;

  // 空仓库时的本地初始化入口：远程工作区没有本地 git，不展示该操作。
  const [initRepoPending, setInitRepoPending] = useState(false);
  const [initRepoError, setInitRepoError] = useState<string | null>(null);
  const canInitRepo = !!workspacePath && !workspacePath.startsWith("ssh://");

  const handleInitRepository = async (): Promise<void> => {
    if (!workspacePath || initRepoPending) return;
    setInitRepoPending(true);
    setInitRepoError(null);
    try {
      await window.snow.initWorkspaceGitRepository(workspacePath);
    } catch (error) {
      setInitRepoError(
        error instanceof Error ? error.message : t("git.initRepositoryFailed"),
      );
      setInitRepoPending(false);
      return;
    }
    // 初始化成功后重新扫描，仓库被找到即自动切到正常面板。
    await refreshRepos();
    setInitRepoPending(false);
  };

  // Git 状态摘要按身份记录：仓库切换后保留旧摘要直到新仓库回报，期间面板
  // 靠 onStatusLoadStateChange 的 pending 加切换遮罩，而不是清空成加载提示。
  const dataIdentity = `${identity}|${repoPath ?? ""}`;
  const [gitStatusRecord, setGitStatusRecord] = useState<{
    identity: string;
    summary: GitStatusSummary | null;
  }>({ identity: dataIdentity, summary: null });
  const gitStatusStale = gitStatusRecord.identity !== dataIdentity;
  const gitStatus = gitStatusStale ? null : gitStatusRecord.summary;
  const handleStatusSummaryChange = useCallback(
    (summary: GitStatusSummary | null): void => {
      setGitStatusRecord({ identity: dataIdentity, summary });
    },
    [dataIdentity],
  );
  // 仓库切换中（重新扫描仓库或旧状态占位）：整块内容变淡并禁用交互。
  const [statusPending, setStatusPending] = useState(false);
  const isProjectSwitching =
    repoPath != null && (statusPending || phase === "scanning");

  // 变更/暂存区的状态查询是否收尾：按身份记录，切换仓库后立即回到未收尾。
  // 提交图据此延后首屏 git log，让上方的变更区先独占磁盘、先出结果。
  const [statusSettledRecord, setStatusSettledRecord] = useState<{
    identity: string;
    settled: boolean;
  }>({ identity: dataIdentity, settled: false });
  const handleStatusSettledChange = useCallback(
    (settled: boolean): void => {
      // 只认「已收尾」，且同一仓库一旦放行就不再撤销：status 会被文件 watcher
      // 与远程轮询反复刷新（每次 isLoading 短暂为 true），若跟着抖动，提交图
      // 会被反复清空重载，滚动位置、分页与选中提交都会丢。
      if (!settled) return;
      setStatusSettledRecord((prev) =>
        prev.identity === dataIdentity && prev.settled
          ? prev
          : { identity: dataIdentity, settled: true },
      );
    },
    [dataIdentity],
  );
  const graphEnabled =
    statusSettledRecord.identity === dataIdentity &&
    statusSettledRecord.settled;

  // 变更明细与提交图只在 Git tab 首次可见后挂载：工作区切换时若面板不可见，
  // 新仓库的明细推迟到用户打开面板再加载；已挂载后隐藏只暂停刷新，保留状态。
  const [mountedIdentity, setMountedIdentity] = useState<string | null>(
    isActive ? dataIdentity : null,
  );
  if (isActive && mountedIdentity !== dataIdentity) {
    setMountedIdentity(dataIdentity);
  }
  const detailsMounted = mountedIdentity === dataIdentity;

  /** 变更区/暂存区单击文件：在新的差异 tab 中打开（先加载态，再填充结果）。 */
  const handleFileSelect = useCallback(
    (file: GitFileStatus | null, section?: "staged" | "unstaged") => {
      if (!repoPath || !file || !onOpenInTab) {
        return;
      }
      // 单击来源优先：变更区 -> 工作区 diff；暂存区 -> `--cached` diff。
      // 同一文件同时存在于两个区域时，indexStatus 无法区分点击位置，
      // 必须以 section 为准。
      openGitFileDiff(repoPath, file, section === "staged", onOpenInTab);
    },
    [repoPath, onOpenInTab],
  );

  // 点击切换折叠；拖动以当前容器坐标计算位置，窗口尺寸变化时仍跟随指针。
  const startSplitResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0 || resizeCleanupRef.current) {
        return;
      }
      const container = containerRef.current;
      if (!container) {
        return;
      }
      event.preventDefault();
      if (resumeFrameRef.current !== null) {
        cancelAnimationFrame(resumeFrameRef.current);
        resumeFrameRef.current = null;
      }

      const resizer = event.currentTarget;
      const pointerId = event.pointerId;
      const startY = event.clientY;
      const wasCollapsed = graphCollapsed;
      const grabOffset = startY - resizer.getBoundingClientRect().top;
      let moved = false;

      const handlePointerMove = (pointerEvent: PointerEvent): void => {
        if (pointerEvent.pointerId !== pointerId) return;
        const deltaY = pointerEvent.clientY - startY;
        if (!moved) {
          if (
            Math.abs(deltaY) < DRAG_THRESHOLD ||
            (wasCollapsed && deltaY > 0)
          ) {
            return;
          }
          moved = true;
          // 禁止 flex-grow 过渡追赶指针，否则每帧都会出现视觉滞后和回弹。
          changesRef.current?.style.setProperty("transition", "none");
          graphRef.current?.style.setProperty("transition", "none");
          document.body.classList.add("is-git-pane-resizing");
          if (wasCollapsed) setGraphCollapsed(false);
        }
        const rect = container.getBoundingClientRect();
        const height = Math.max(
          1,
          container.clientHeight - resizer.offsetHeight,
        );
        const ratio = (pointerEvent.clientY - rect.top - grabOffset) / height;
        const nextRatio = clamp(
          ratio,
          SPLIT_MIN,
          wasCollapsed ? 1 : Math.max(SPLIT_MAX, splitRatio),
        );
        splitRatioRef.current = nextRatio;
        setSplitRatio(nextRatio);
      };

      const cleanup = (): void => {
        document.removeEventListener("pointermove", handlePointerMove);
        document.removeEventListener("pointerup", handlePointerUp);
        document.removeEventListener("pointercancel", handlePointerCancel);
        window.removeEventListener("blur", cleanup);
        resizeCleanupRef.current = null;
        // 仅在真正拖拽过时持久化，点击折叠不改变记住的高度。
        if (moved) writeStoredSplitRatio(splitRatioRef.current);
        // 在最终一帧布局完成后再恢复过渡，避免松手时分割线反弹。
        resumeFrameRef.current = requestAnimationFrame(() => {
          document.body.classList.remove("is-git-pane-resizing");
          changesRef.current?.style.removeProperty("transition");
          graphRef.current?.style.removeProperty("transition");
          resumeFrameRef.current = null;
        });
      };
      const handlePointerUp = (pointerEvent: PointerEvent): void => {
        if (pointerEvent.pointerId !== pointerId) return;
        cleanup();
        if (!moved) setGraphCollapsed((prev) => !prev);
      };
      const handlePointerCancel = (pointerEvent: PointerEvent): void => {
        if (pointerEvent.pointerId === pointerId) cleanup();
      };

      resizeCleanupRef.current = cleanup;
      document.addEventListener("pointermove", handlePointerMove);
      document.addEventListener("pointerup", handlePointerUp);
      document.addEventListener("pointercancel", handlePointerCancel);
      window.addEventListener("blur", cleanup);
    },
    [splitRatio, graphCollapsed],
  );

  if (!detailsMounted) {
    return <div className="git-panel-container" ref={containerRef} />;
  }

  return (
    <div
      className={`git-panel-container${
        isProjectSwitching ? " is-switching" : ""
      }`}
      ref={containerRef}
      inert={isProjectSwitching ? true : undefined}
    >
      <div
        ref={changesRef}
        className="git-panel-changes"
        style={{
          flexGrow: graphCollapsed ? 1 : splitRatio,
          flexBasis: 0,
          flexShrink: 0,
        }}
      >
        {gitStatus?.statusLimitHit ? (
          <div className="git-status-limit-hint">
            <AlertTriangle size={13} strokeWidth={1.9} />
            <span>
              {t("git.statusLimitHit", {
                defaultValue:
                  "Too many changes to display, only part of them are shown.",
              })}
            </span>
          </div>
        ) : null}
        {/* 扫描失败但保留了上次成功结果：明确提示数据可能过期，仍可继续操作。 */}
        {phase === "error" && repoPath ? (
          <div className="git-status-limit-hint" title={repoError ?? undefined}>
            <AlertTriangle size={13} strokeWidth={1.9} />
            <span>{t("git.repoScanFailed")}</span>
          </div>
        ) : null}
        {workspacePath === null ? (
          <div className="git-control">
            <div className="git-control-empty">
              {t("git.noWorkspaceDirectory")}
            </div>
          </div>
        ) : !canOperate ? (
          // 远程连接不可用：数据子树整体卸载，避免状态轮询与操作继续发请求。
          <div className="git-control">
            <div className="git-control-state">
              <span>
                {phase === "waiting"
                  ? t("git.waitingConnection", {
                      defaultValue: "Waiting for the SSH connection...",
                    })
                  : t("git.connectionUnavailable", {
                      values: { status: sshGateLabel },
                      defaultValue: "SSH connection unavailable",
                    })}
              </span>
              <button
                type="button"
                className="git-control-state-btn"
                onClick={sshGate.requestConnection}
              >
                {t("git.reconnect", { defaultValue: "Reconnect" })}
              </button>
            </div>
          </div>
        ) : !repoPath && phase === "scanning" ? (
          <div className="git-control">
            <div className="git-control-loading">
              {t("git.scanningRepos", {
                defaultValue: "Scanning for git repositories...",
              })}
            </div>
          </div>
        ) : !repoPath && phase === "error" ? (
          <div className="git-control">
            <div className="git-control-state is-error">
              <span title={repoError ?? undefined}>
                {t("git.repoScanFailed")}
              </span>
              <button
                type="button"
                className="git-control-state-btn"
                onClick={() => void refreshRepos()}
              >
                {t("git.retry", { defaultValue: "Retry" })}
              </button>
            </div>
          </div>
        ) : !repoPath ? (
          <div className="git-control">
            <div className="git-control-state">
              <span>{t("git.noReposFound")}</span>
              {initRepoError ? (
                <span className="git-control-state-error" title={initRepoError}>
                  {initRepoError}
                </span>
              ) : null}
              <div className="git-control-state-actions">
                {canInitRepo ? (
                  <button
                    type="button"
                    className="git-control-state-btn is-primary"
                    disabled={initRepoPending}
                    onClick={() => void handleInitRepository()}
                  >
                    {initRepoPending
                      ? t("git.initializingRepository")
                      : t("git.initRepository")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="git-control-state-btn"
                  disabled={initRepoPending}
                  onClick={() => void refreshRepos()}
                >
                  {t("git.retry", { defaultValue: "Retry" })}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <GitControl
            repoPath={repoPath}
            directoryId={activeDirectory?.directoryId}
            active={isActive}
            repos={repos}
            onRepoSelect={setSelectedRepoPath}
            onFileSelect={handleFileSelect}
            onStatusSummaryChange={handleStatusSummaryChange}
            onStatusLoadStateChange={setStatusPending}
            onStatusSettledChange={handleStatusSettledChange}
            onOpenFile={onOpenFile}
            onOpenTerminal={onOpenTerminal}
            onRediscoverRepos={refreshRepos}
          />
        )}
      </div>

      <div
        className="h-resizer"
        role="separator"
        aria-label={t("rightPanel.resizeChangesAndGraph")}
        aria-orientation="horizontal"
        aria-expanded={!graphCollapsed}
        aria-controls="git-panel-commit-graph"
        aria-valuemin={15}
        aria-valuemax={100}
        aria-valuenow={Math.round((graphCollapsed ? 1 : splitRatio) * 100)}
        aria-valuetext={
          graphCollapsed
            ? t("rightPanel.expandCommitGraph")
            : `${Math.round(splitRatio * 100)}%`
        }
        tabIndex={0}
        title={
          graphCollapsed
            ? t("rightPanel.expandCommitGraph")
            : t("rightPanel.collapseCommitGraph")
        }
        onPointerDown={startSplitResize}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setGraphCollapsed((prev) => !prev);
          }
        }}
      >
        <MoveVertical className="h-resizer-icon" size={12} />
      </div>

      <div
        className="git-panel-graph"
        style={{
          flexGrow: graphCollapsed ? 0 : 1 - splitRatio,
          flexBasis: 0,
          flexShrink: 0,
        }}
      >
        {repoPath && canOperate ? (
          <GitGraph
            key={dataIdentity}
            repoPath={repoPath}
            directoryId={activeDirectory?.directoryId}
            branch={gitStatus?.currentBranch ?? null}
            enabled={graphEnabled}
            onOpenInTab={onOpenInTab}
          />
        ) : (
          <div className="git-graph-empty">
            {t("rightPanel.noRepositorySelected")}
          </div>
        )}
      </div>
    </div>
  );
}
