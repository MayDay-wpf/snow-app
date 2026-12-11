import {
  ArrowUp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  FolderGit2,
  GitBranch,
  Hash,
  Loader2,
  MessageSquareText,
  NotebookPen,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  GitBranch as GitBranchType,
  GitCommitFile,
  GitCommitStat,
  GitLogEntry,
  GitWorktreeInfo,
} from "../../../../preload";
import { useI18n } from "../../../i18n";
import { ContextMenu, type ContextMenuItem } from "../../common/ContextMenu";
import { Tooltip } from "../../common/Tooltip";
import type { OpenDiffTabCallback } from "../types";
import { CommitRow } from "./CommitRow";
import { CommitTooltip } from "./CommitTooltip";
import { WorktreeLegend } from "./WorktreeLegend";
import { LANE_WIDTH, computeGraph } from "./gitGraphLayout";
import {
  getCommitWorktrees,
  getWorktreeEdgeColors,
  parseRefs,
  type ParsedRef,
} from "./gitGraphRefs";
import {
  buildCommitMemoContent,
  getCommitWebLink,
  getWorktreeFolderName,
  isImageFile,
  isOtherWorktreePath,
  REMOTE_LINK_LABEL_KEY,
  toGitFileStatus,
} from "./gitGraphUtils";
import { BRANCHES_CHANGED, useBranchManagement } from "./useBranchManagement";
import { useCommitHistory } from "./useCommitHistory";
import { useCommitTooltip } from "./useCommitTooltip";

/** 统计查询失败后的重试冷却：失败结果不能写缓存，但也不能每次悬停都重发。 */
const COMMIT_STAT_RETRY_COOLDOWN_MS = 30_000;

type GitGraphProps = {
  repoPath: string;
  /** 当前项目目录 id：提交右键菜单「记录到备忘录」据此确定归属项目。 */
  directoryId?: string | null;
  /** 当前分支名（来自 git status）：切换分支时提交图整体重载，因为图谱只
   *  包含当前分支可达的提交，增量合并无法移除旧分支独有的提交。 */
  branch?: string | null;
  /** 首屏数据门槛：变更/暂存区就绪前不查询提交历史，避免两个 git 进程抢磁盘。 */
  enabled?: boolean;
  /** Worktrees whose branches/HEADs should be identified in the graph. */
  worktrees?: GitWorktreeInfo[];
  /** Opens a commit file's diff in a new right-panel tab. */
  onOpenInTab?: OpenDiffTabCallback;
};

export const GitGraph = ({
  repoPath,
  directoryId,
  branch,
  enabled = true,
  worktrees = [],
  onOpenInTab,
}: GitGraphProps): React.JSX.Element => {
  const { t } = useI18n();
  const management = useBranchManagement(repoPath, () => {});
  const history = useCommitHistory(repoPath, branch, enabled);
  const {
    commits,
    isLoading,
    isRefreshing,
    pendingNewCommits,
    hasMore,
    error,
    selectedHash,
    commitFiles,
    isLoadingFiles,
    viewedCommitFile,
    selectCommitFile,
    containerRef,
    sentinelRef,
    handleRowClick,
    refresh,
    scrollToLatest,
  } = history;
  const {
    hoveredCommit,
    tooltipRef,
    cancelHideTooltip,
    cancelShowTooltip,
    showTooltip,
    hideTooltip,
    scheduleHideTooltip,
  } = useCommitTooltip();

  // 分支与工作树映射表（branchName -> GitBranchType）
  const [branchMap, setBranchMap] = useState<Map<string, GitBranchType>>(
    new Map(),
  );

  // 仓库远端地址（优先 origin）：悬停卡片据此提供「在 GitHub 上打开」。
  const [remoteUrl, setRemoteUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!repoPath) {
      setRemoteUrl(null);
      return;
    }

    let cancelled = false;
    window.snow
      .gitRemotes(repoPath)
      .then((remotes) => {
        if (cancelled) return;
        const selected =
          remotes.find((remote) => remote.name === "origin") ?? remotes[0];
        setRemoteUrl(selected?.fetchUrl ?? selected?.pushUrl ?? null);
      })
      .catch(() => {
        if (!cancelled) setRemoteUrl(null);
      });

    return () => {
      cancelled = true;
    };
  }, [repoPath]);

  // 提交里出现过的作者邮箱（去重排序后拼成稳定键，避免每次加载更多都重复请求）。
  const authorEmailKey = useMemo(
    () =>
      [...new Set(commits.map((commit) => commit.email?.trim().toLowerCase()))]
        .filter(Boolean)
        .sort()
        .join("\n"),
    [commits],
  );

  // 作者头像映射（邮箱 → GitHub 头像地址）：由主进程按仓库远端反查，补齐静态
  // 推导（noreply / QQ / Gravatar）覆盖不到的邮箱；失败时保持为空，卡片继续回退。
  const [authorAvatars, setAuthorAvatars] = useState<Record<string, string>>(
    {},
  );
  useEffect(() => {
    const emails = authorEmailKey ? authorEmailKey.split("\n") : [];
    if (!remoteUrl || emails.length === 0) {
      setAuthorAvatars({});
      return;
    }

    let cancelled = false;
    window.snow
      .gitAuthorAvatars(remoteUrl, emails)
      .then((map) => {
        if (!cancelled) setAuthorAvatars(map);
      })
      .catch(() => {
        if (!cancelled) setAuthorAvatars({});
      });

    return () => {
      cancelled = true;
    };
  }, [remoteUrl, authorEmailKey]);

  // 提交改动统计按需加载：首屏 git log 不再带 --shortstat（那会让 git 对每条
  // 提交各算一次 diff）。悬停卡片出现后才查询一次并缓存；查询失败（hash 失效、
  // 索引被锁、原生模块未重编译等）不写缓存，冷却后允许重试，避免把「未知」
  // 当成真实的 0 永久缓存。
  const [commitStats, setCommitStats] = useState<Record<string, GitCommitStat>>(
    {},
  );
  const commitStatsRef = useRef<Record<string, GitCommitStat>>({});
  const pendingStatsRef = useRef<Set<string>>(new Set());
  const failedStatsAtRef = useRef<Map<string, number>>(new Map());
  const hoveredCommitHash = hoveredCommit?.hash ?? null;
  useEffect(() => {
    const hash = hoveredCommitHash;
    if (!hash) return;
    if (commitStatsRef.current[hash]) return;
    if (pendingStatsRef.current.has(hash)) return;
    const failedAt = failedStatsAtRef.current.get(hash);
    if (
      failedAt !== undefined &&
      Date.now() - failedAt < COMMIT_STAT_RETRY_COOLDOWN_MS
    ) {
      return;
    }
    pendingStatsRef.current.add(hash);
    // 故意不按 hash 变化取消：短暂划过再回来时请求仍在途，结果照样写入缓存，
    // 否则同一行会一直缺统计（pending 已清理但 effect 不会重跑）。
    window.snow
      .gitCommitStat(repoPath, hash)
      .then((stat) => {
        failedStatsAtRef.current.delete(hash);
        commitStatsRef.current[hash] = stat;
        setCommitStats({ ...commitStatsRef.current });
      })
      .catch(() => {
        // 失败不写 commitStats：0 值会被当成真实统计并永久跳过后续查询。
        failedStatsAtRef.current.set(hash, Date.now());
      })
      .finally(() => {
        pendingStatsRef.current.delete(hash);
      });
  }, [hoveredCommitHash, repoPath]);

  // 分支徽章专属菜单
  const [branchContextMenu, setBranchContextMenu] = useState<{
    x: number;
    y: number;
    ref: ParsedRef;
  } | null>(null);

  // 提交行右键菜单：复制哈希 / 提交信息，以及展开收起提交详情。
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    commit: GitLogEntry;
  } | null>(null);
  // 提交内文件右键菜单：复制文件路径（双击文件在新标签页打开 Diff）。
  const [fileContextMenu, setFileContextMenu] = useState<{
    x: number;
    y: number;
    file: GitCommitFile;
  } | null>(null);

  // 轻量操作反馈（checkout 失败、备忘录已保存等），自动淡出
  const [actionNotice, setActionNotice] = useState<{
    text: string;
    kind: "error" | "success";
  } | null>(null);
  const actionNoticeTimerRef = useRef<number | null>(null);

  const showActionNotice = useCallback(
    (text: string, kind: "error" | "success" = "error") => {
      setActionNotice({ text, kind });
      if (actionNoticeTimerRef.current) {
        window.clearTimeout(actionNoticeTimerRef.current);
      }
      actionNoticeTimerRef.current = window.setTimeout(() => {
        setActionNotice(null);
      }, 4000);
    },
    [],
  );

  const showActionError = useCallback(
    (msg: string) => showActionNotice(msg, "error"),
    [showActionNotice],
  );

  // 分支操作成功后只刷新分支映射表（徽章/右键菜单数据）；提交历史由
  // status 刷新统一广播的仓库更新事件驱动。
  useEffect(() => {
    setBranchContextMenu(null);
    const changed = (event: Event): void => {
      if ((event as CustomEvent<string>).detail === repoPath) {
        window.snow
          .gitBranches(repoPath)
          .then((items) => {
            if (!cancelled)
              setBranchMap(new Map(items.map((item) => [item.name, item])));
          })
          .catch((cause) => {
            if (!cancelled) showActionError(String(cause));
          });
      }
    };
    let cancelled = false;
    window.addEventListener(BRANCHES_CHANGED, changed);
    return () => {
      cancelled = true;
      window.removeEventListener(BRANCHES_CHANGED, changed);
    };
  }, [repoPath, showActionError]);

  useEffect(() => {
    let cancelled = false;
    window.snow
      .gitBranches(repoPath)
      .then((branches) => {
        if (cancelled) return;
        const map = new Map<string, GitBranchType>();
        for (const b of branches) {
          map.set(b.name, b);
        }
        setBranchMap(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [repoPath, branch]);

  const worktreeEdgeColors = useMemo(
    () => getWorktreeEdgeColors(commits, worktrees),
    [commits, worktrees],
  );
  const { rows, maxLanes } = useMemo(
    () => computeGraph(commits, worktreeEdgeColors),
    [commits, worktreeEdgeColors],
  );
  const graphWidth = Math.max(maxLanes * LANE_WIDTH, LANE_WIDTH);
  const matchedWorktreeIds = useMemo(() => {
    const matched = new Set<string>();
    for (const row of rows) {
      for (const worktree of getCommitWorktrees(
        row.commit,
        parseRefs(row.commit.refs),
        worktrees,
      )) {
        matched.add(worktree.worktreeId);
      }
    }
    return matched;
  }, [rows, worktrees]);

  const handleRowDragStart = useCallback(
    (event: React.DragEvent<HTMLDivElement>, commit: GitLogEntry) => {
      const tag = {
        hash: commit.hash,
        shortHash: commit.shortHash,
        author: commit.author,
        date: commit.date,
        message: commit.message,
        repoPath,
      };
      event.dataTransfer.setData("application/json", JSON.stringify(tag));
      event.dataTransfer.effectAllowed = "copy";
    },
    [repoPath],
  );

  const handleRowDragStartWithHide = (
    event: React.DragEvent<HTMLDivElement>,
    commit: GitLogEntry,
  ): void => {
    hideTooltip();
    handleRowDragStart(event, commit);
  };

  const handleRowActivate = (hash: string): void => {
    cancelShowTooltip();
    handleRowClick(hash);
  };

  const handleRowMenu = (
    event: React.MouseEvent,
    commit: GitLogEntry,
  ): void => {
    hideTooltip();
    setBranchContextMenu(null);
    setContextMenu({ x: event.clientX, y: event.clientY, commit });
  };

  const handleFileMenu = (
    event: React.MouseEvent,
    file: GitCommitFile,
  ): void => {
    hideTooltip();
    setFileContextMenu({ x: event.clientX, y: event.clientY, file });
  };

  const openBranchMenu = (ref: ParsedRef, x: number, y: number): void => {
    hideTooltip();
    setContextMenu(null);
    setFileContextMenu(null);
    setBranchContextMenu({ x, y, ref });
  };

  /** 分支徽章专属菜单：复制分支名 / 复制工作树路径 / 切换分支。 */
  const buildBranchMenuItems = (ref: ParsedRef): ContextMenuItem[] => {
    const branchInfo = branchMap.get(ref.name);
    const isCurrent = ref.isHead || branchInfo?.isCurrent;
    const worktreePath = branchInfo?.worktreePath;
    const isOtherWorktree = isOtherWorktreePath(worktreePath, repoPath);
    const worktreeFolder = worktreePath
      ? getWorktreeFolderName(worktreePath)
      : null;

    const items: ContextMenuItem[] = [
      {
        id: "copy-branch-name",
        label: t("git.copyBranchName", { defaultValue: "Copy Branch Name" }),
        icon: <Copy size={13} strokeWidth={1.8} />,
        onClick: () => {
          setBranchContextMenu(null);
          void window.snow.writeClipboardText(ref.name).catch(() => {});
        },
      },
    ];

    if (worktreePath) {
      items.push({
        id: "copy-worktree-path",
        label: t("git.copyWorktreePath", {
          defaultValue: "Copy Worktree Path",
        }),
        icon: <FolderGit2 size={13} strokeWidth={1.8} />,
        onClick: () => {
          setBranchContextMenu(null);
          void window.snow.writeClipboardText(worktreePath).catch(() => {});
        },
      });
      if (worktreeFolder) {
        items.push({
          id: "copy-worktree-name",
          label: t("git.copyWorktreeName", {
            defaultValue: "Copy Worktree Name",
          }),
          icon: <FileText size={13} strokeWidth={1.8} />,
          onClick: () => {
            setBranchContextMenu(null);
            void window.snow.writeClipboardText(worktreeFolder).catch(() => {});
          },
        });
      }
    }

    if (ref.kind === "local" && ref.name !== "HEAD") {
      items.push({
        id: "checkout-branch",
        separator: true,
        label: isCurrent
          ? t("git.currentBranch", { defaultValue: "Current Branch" })
          : isOtherWorktree
            ? `${t("git.worktreeCheckedOut", { defaultValue: "Checked out in Worktree" })}: ${worktreeFolder}`
            : t("git.checkoutBranch", { defaultValue: "Checkout Branch" }),
        icon: isOtherWorktree ? (
          <FolderGit2 size={13} strokeWidth={1.8} />
        ) : (
          <GitBranch size={13} strokeWidth={1.8} />
        ),
        disabled:
          isCurrent ||
          isOtherWorktree ||
          management.busy ||
          management.sessionRunning,
        onClick: () => {
          setBranchContextMenu(null);
          if (isCurrent || isOtherWorktree) return;
          management.checkout({
            name: ref.name,
            isCurrent: Boolean(isCurrent),
            isRemote: false,
            remoteName: null,
            worktreePath,
          });
        },
      });
    }

    if (
      (ref.kind === "local" || ref.kind === "remote") &&
      ref.name !== "HEAD"
    ) {
      items.push(
        ...management.menuItems(
          {
            name: ref.name,
            isCurrent: Boolean(isCurrent),
            isRemote: ref.kind === "remote",
            remoteName: branchInfo?.remoteName ?? null,
            worktreePath,
          },
          () => setBranchContextMenu(null),
        ),
      );
    }
    return items;
  };

  /** 提交行右键菜单：复制哈希 / 提交信息，以及展开收起提交详情。 */
  const buildCommitMenuItems = (commit: GitLogEntry): ContextMenuItem[] => {
    const isExpanded = selectedHash === commit.hash;
    const commitRefs = parseRefs(commit.refs);
    const localBranchRefs = commitRefs.filter(
      (r) => r.kind === "local" && r.name !== "HEAD",
    );

    const items: ContextMenuItem[] = [];

    // Open the same branch menu instead of expanding several long menus at once.
    for (const bRef of localBranchRefs.slice(0, 3)) {
      items.push({
        id: `manage-branch:${bRef.name}`,
        label: `${t("git.manageActions")}: ${bRef.name}`,
        icon: <GitBranch size={13} />,
        onClick: () => {
          const position = contextMenu;
          setContextMenu(null);
          if (position)
            setBranchContextMenu({ x: position.x, y: position.y, ref: bRef });
        },
      });
    }

    if (items.length > 0) {
      items[items.length - 1].separator = true;
    }

    items.push(
      {
        id: "copy-full-hash",
        label: t("git.copyFullHash", { defaultValue: "Copy Full Hash" }),
        icon: <Hash size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          void window.snow.writeClipboardText(commit.hash).catch(() => {
            // 剪贴板写入失败时静默忽略。
          });
        },
      },
      {
        id: "copy-short-hash",
        label: t("git.copyShortHash", { defaultValue: "Copy Short Hash" }),
        icon: <Copy size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          void window.snow.writeClipboardText(commit.shortHash).catch(() => {
            // 剪贴板写入失败时静默忽略。
          });
        },
      },
      {
        id: "copy-message",
        separator: true,
        label: t("git.copyCommitMessage", {
          defaultValue: "Copy Commit Message",
        }),
        icon: <MessageSquareText size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          const fullMessage = commit.body
            ? `${commit.message}\n\n${commit.body}`
            : commit.message;
          void window.snow.writeClipboardText(fullMessage).catch(() => {
            // 剪贴板写入失败时静默忽略。
          });
        },
      },
      {
        id: "toggle-detail",
        separator: true,
        label: isExpanded
          ? t("git.hideCommitDetails", {
              defaultValue: "Hide Commit Details",
            })
          : t("git.viewCommitDetails", {
              defaultValue: "View Commit Details",
            }),
        icon: isExpanded ? (
          <EyeOff size={13} strokeWidth={1.8} />
        ) : (
          <Eye size={13} strokeWidth={1.8} />
        ),
        onClick: () => {
          setContextMenu(null);
          handleRowClick(commit.hash);
        },
      },
    );

    // 在远端打开：仅当远端地址能推导出提交页时提供（文案随平台变化）。
    const commitLink = getCommitWebLink(remoteUrl, commit.hash);
    if (commitLink) {
      const commitUrl = commitLink.url;
      items.push({
        id: "open-in-remote",
        label: t(REMOTE_LINK_LABEL_KEY[commitLink.provider]),
        icon: <ExternalLink size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          window.open(commitUrl, "_blank");
        },
      });
    }

    // 记录到备忘录：写入当前项目，可在 App 的备忘录页面检索。
    if (directoryId) {
      items.push({
        id: "save-to-memo",
        separator: true,
        label: t("git.saveToMemo", { defaultValue: "Save to Memo" }),
        icon: <NotebookPen size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          void (async () => {
            // 备忘录里的统计需要真实数据：首屏 log 已不带 --shortstat，这里
            // 先复用悬停缓存，没有则按需查询一次。
            let stat: GitCommitStat | null =
              commitStatsRef.current[commit.hash] ?? null;
            if (!stat) {
              stat = await window.snow
                .gitCommitStat(repoPath, commit.hash)
                .catch(() => null);
              if (stat) {
                failedStatsAtRef.current.delete(commit.hash);
                commitStatsRef.current[commit.hash] = stat;
                setCommitStats({ ...commitStatsRef.current });
              }
            }
            const content = buildCommitMemoContent(
              stat ? { ...commit, ...stat } : commit,
              t,
            );
            await window.snow.createMemo(directoryId, content);
          })()
            .then(() => showActionNotice(t("git.memoSaved"), "success"))
            .catch(() => showActionNotice(t("git.memoSaveFailed"), "error"));
        },
      });
    }

    return items;
  };

  /** 提交内文件右键菜单：复制文件路径。 */
  const buildCommitFileMenuItems = (file: GitCommitFile) => [
    {
      id: "copy-path",
      label: t("git.copyPath", { defaultValue: "Copy Path" }),
      icon: <FileText size={13} strokeWidth={1.8} />,
      onClick: () => {
        setFileContextMenu(null);
        void window.snow.writeClipboardText(file.path).catch(() => {
          // 剪贴板写入失败时静默忽略。
        });
      },
    },
  ];

  /** 在新标签页打开提交内文件 Diff：先以加载态打开标签，再异步填充结果。 */
  const openCommitFileDiffInTab = async (
    file: GitCommitFile,
    hash: string,
    parentHash: string | null,
  ): Promise<void> => {
    if (!repoPath || !onOpenInTab) {
      return;
    }
    const fileStatus = toGitFileStatus(file);
    onOpenInTab(fileStatus, null, true);
    try {
      if (isImageFile(file.path)) {
        // 图片文件：加载该提交版本与父提交版本直接渲染图片，
        // 请求文本 diff 会因二进制 --text 重试产生巨大乱码而卡死。
        const [newContent, oldContent] = await Promise.all([
          window.snow.gitFileContent(repoPath, file.path, hash),
          parentHash
            ? window.snow.gitFileContent(repoPath, file.path, parentHash)
            : Promise.resolve(null),
        ]);
        onOpenInTab(fileStatus, null, false, {
          old: oldContent,
          new: newContent,
        });
        return;
      }
      const result = await window.snow.gitCommitFileDiff(
        repoPath,
        hash,
        file.path,
      );
      onOpenInTab(fileStatus, result, false);
    } catch {
      onOpenInTab(fileStatus, null, false);
    }
  };

  const handleOpenFileDiff = (
    file: GitCommitFile,
    hash: string,
    parentHash: string | null,
  ): void => {
    void openCommitFileDiffInTab(file, hash, parentHash);
  };

  const refreshCommitsLabel = t("git.refreshCommits", {
    defaultValue: "Refresh Commits",
  });
  const graphToolbar = (
    <div className="git-graph-toolbar">
      <span className="git-graph-toolbar-title">
        {t("git.commitHistory", { defaultValue: "Commits" })}
      </span>
      <span
        className="git-graph-toolbar-plugin-actions"
        data-snow-slot="git.graph.actions"
        style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
      />
      <Tooltip content={refreshCommitsLabel}>
        <button
          type="button"
          className="icon-btn git-action-btn"
          onClick={() => void refresh()}
          disabled={isLoading || isRefreshing}
          aria-label={refreshCommitsLabel}
        >
          {isRefreshing ? (
            <Loader2 size={14} strokeWidth={1.8} className="spin" />
          ) : (
            <RefreshCw size={14} strokeWidth={1.8} />
          )}
        </button>
      </Tooltip>
    </div>
  );

  return (
    <div className="git-graph" ref={containerRef} data-snow-git-graph="true">
      {graphToolbar}
      {pendingNewCommits > 0 && !isLoading && !error && (
        <button
          type="button"
          className="git-graph-new-commits"
          onClick={scrollToLatest}
          title={t("git.newCommitsHint", {
            defaultValue: "Jump to the newest commits",
          })}
        >
          <ArrowUp size={12} strokeWidth={2.2} />
          <span>
            {t("git.newCommits", {
              values: { count: pendingNewCommits },
              defaultValue: "{{count}} new commits",
            })}
          </span>
        </button>
      )}
      {actionNotice && (
        <div
          className={`git-graph-action-error${
            actionNotice.kind === "success" ? " success" : ""
          }`}
          onClick={() => setActionNotice(null)}
          title={actionNotice.text}
        >
          <span>{actionNotice.text}</span>
        </div>
      )}
      {isLoading ? (
        <div className="git-graph-loading">{t("git.graphLoading")}</div>
      ) : error ? (
        <div className="git-graph-error">{t("git.graphError")}</div>
      ) : commits.length === 0 ? (
        <div className="git-graph-empty">{t("git.graphNoCommits")}</div>
      ) : (
        <>
          <WorktreeLegend
            worktrees={worktrees}
            matchedWorktreeIds={matchedWorktreeIds}
          />
          {rows.map((row) => {
            return (
              <CommitRow
                key={row.commit.hash}
                row={row}
                graphWidth={graphWidth}
                isSelected={selectedHash === row.commit.hash}
                worktrees={worktrees}
                branchMap={branchMap}
                repoPath={repoPath}
                commitFiles={commitFiles}
                isLoadingFiles={isLoadingFiles}
                viewedCommitFile={viewedCommitFile}
                onActivate={handleRowActivate}
                onHoverStart={showTooltip}
                onHoverEnd={scheduleHideTooltip}
                onDragStart={handleRowDragStartWithHide}
                onRowMenu={handleRowMenu}
                onRefMenu={openBranchMenu}
                onFileMenu={handleFileMenu}
                onSelectFile={selectCommitFile}
                onOpenFileDiff={handleOpenFileDiff}
              />
            );
          })}
          {/* Sentinel is always rendered so the ref can bind; visibility is
              controlled by hasMore to avoid an invisible 1px div at the end. */}
          <div
            ref={sentinelRef}
            className="git-graph-sentinel"
            style={{ display: hasMore ? "block" : "none" }}
          />
        </>
      )}
      {hoveredCommit && !isLoading && !error && (
        <CommitTooltip
          commit={hoveredCommit}
          stats={commitStats[hoveredCommit.hash] ?? null}
          worktrees={worktrees}
          remoteUrl={remoteUrl}
          authorAvatars={authorAvatars}
          tooltipRef={tooltipRef}
          onMouseEnter={cancelHideTooltip}
          onMouseLeave={scheduleHideTooltip}
        />
      )}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildCommitMenuItems(contextMenu.commit)}
          onClose={() => setContextMenu(null)}
        />
      )}
      {fileContextMenu && (
        <ContextMenu
          x={fileContextMenu.x}
          y={fileContextMenu.y}
          items={buildCommitFileMenuItems(fileContextMenu.file)}
          onClose={() => setFileContextMenu(null)}
        />
      )}
      {management.dialog}
      {branchContextMenu && (
        <ContextMenu
          x={branchContextMenu.x}
          y={branchContextMenu.y}
          items={buildBranchMenuItems(branchContextMenu.ref)}
          onClose={() => setBranchContextMenu(null)}
        />
      )}
    </div>
  );
};
