import {
  ArrowUp,
  CheckCircle2,
  CircleDot,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileClock,
  FileText,
  FolderGit2,
  GitBranch,
  GitCompare,
  GitCommitHorizontal,
  GitPullRequest,
  Hash,
  History,
  Loader2,
  MessageSquareText,
  NotebookPen,
  Pencil,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  Sparkles,
  Tag,
  Undo2,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  GitBranch as GitBranchType,
  GitCiStatus,
  GitCommitFile,
  GitCommitStat,
  GitLogEntry,
  GitLogFilter,
  GitStageResult,
  GitWorktreeInfo,
} from "../../../../preload";
import { useI18n } from "../../../i18n";
import { ContextMenu, type ContextMenuItem } from "../../common/ContextMenu";
import { Tooltip } from "../../common/Tooltip";
import type { OpenDiffTabCallback } from "../types";
import { AiAssistDialog } from "./AiAssistDialog";
import { BlameDialog } from "./BlameDialog";
import { CommitRow } from "./CommitRow";
import { CommitTooltip } from "./CommitTooltip";
import { CompareDialog } from "./CompareDialog";
import { FileHistoryDialog } from "./FileHistoryDialog";
import { PrPanelDialog } from "./PrPanelDialog";
import { ResetDialog } from "./ResetDialog";
import { SquashDialog } from "./SquashDialog";
import { TagManagerDialog } from "./TagManagerDialog";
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
import { notifyGitRepoUpdated, subscribeGitRepoUpdated } from "./gitRepoEvents";
import { BRANCHES_CHANGED, useBranchManagement } from "./useBranchManagement";
import { useCommitHistory } from "./useCommitHistory";
import { useCommitTooltip } from "./useCommitTooltip";
import "./GitGraphExtra.css";

/** 统计查询失败后的重试冷却：失败结果不能写缓存，但也不能每次悬停都重发。 */
const COMMIT_STAT_RETRY_COOLDOWN_MS = 30_000;

/** 提交过滤输入（应用前先 trim，空串不参与过滤）。 */
type CommitFilterInputs = {
  grep: string;
  author: string;
  path: string;
  since: string;
  until: string;
};

const createEmptyFilterInputs = (): CommitFilterInputs => ({
  grep: "",
  author: "",
  path: "",
  since: "",
  until: "",
});

const toGitLogFilter = (inputs: CommitFilterInputs): GitLogFilter => {
  const filter: GitLogFilter = {};
  const grep = inputs.grep.trim();
  if (grep) filter.grep = grep;
  const author = inputs.author.trim();
  if (author) filter.author = author;
  const path = inputs.path.trim();
  if (path) filter.path = path;
  const since = inputs.since.trim();
  if (since) filter.since = since;
  const until = inputs.until.trim();
  if (until) filter.until = until;
  return filter;
};

const FILTER_RESULT_LIMIT = 100;
const CI_STATUS_MAX_HASHES = 5;

/** CI 状态 → 文案词条（与 PrPanelDialog 共用 key）。 */
const CI_STATUS_LABELS: Record<
  GitCiStatus["state"],
  { key: string; defaultValue: string }
> = {
  success: { key: "git.ciStatusSuccess", defaultValue: "通过" },
  failure: { key: "git.ciStatusFailure", defaultValue: "失败" },
  pending: { key: "git.ciStatusPending", defaultValue: "进行中" },
  error: { key: "git.ciStatusError", defaultValue: "错误" },
  none: { key: "git.ciStatusNone", defaultValue: "无" },
};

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

  // 提交过滤：过滤激活时用过滤结果驱动图与行渲染，原始 commits 保持不变。
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterDraft, setFilterDraft] = useState<CommitFilterInputs>(
    createEmptyFilterInputs,
  );
  const [appliedFilter, setAppliedFilter] = useState<CommitFilterInputs | null>(
    null,
  );
  const [filteredCommits, setFilteredCommits] = useState<GitLogEntry[]>([]);
  const [isFilterLoading, setIsFilterLoading] = useState(false);
  const [filterError, setFilterError] = useState<string | null>(null);
  const filterRunIdRef = useRef(0);
  const filterActive = appliedFilter !== null;
  const displayCommits = filterActive ? filteredCommits : commits;

  // CI 状态（按提交哈希索引）：用于悬停卡片与工具栏 HEAD 徽标。
  const [ciStatuses, setCiStatuses] = useState<Record<string, GitCiStatus>>({});

  // 历史操作对话框
  const [resetTarget, setResetTarget] = useState<{
    hash: string;
    shortHash: string;
  } | null>(null);
  const [squashOpen, setSquashOpen] = useState(false);
  const [compareTarget, setCompareTarget] = useState<{
    base: string;
    head: string;
  } | null>(null);
  const [fileHistoryPath, setFileHistoryPath] = useState<string | null>(null);
  const [blamePath, setBlamePath] = useState<string | null>(null);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [tagDefaultTarget, setTagDefaultTarget] = useState<string | null>(null);
  const [aiTarget, setAiTarget] = useState<{ payload: string } | null>(null);
  const [prPanelOpen, setPrPanelOpen] = useState(false);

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

  // 运行提交过滤：按请求序号防止旧响应覆盖新结果。
  const runFilter = useCallback(
    async (inputs: CommitFilterInputs): Promise<void> => {
      const runId = ++filterRunIdRef.current;
      setIsFilterLoading(true);
      setFilterError(null);
      try {
        const result = await window.snow.gitLogFiltered(
          repoPath,
          0,
          FILTER_RESULT_LIMIT,
          toGitLogFilter(inputs),
        );
        if (filterRunIdRef.current !== runId) return;
        setFilteredCommits(result);
      } catch (cause) {
        if (filterRunIdRef.current !== runId) return;
        setFilteredCommits([]);
        setFilterError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (filterRunIdRef.current === runId) {
          setIsFilterLoading(false);
        }
      }
    },
    [repoPath],
  );

  // 切换仓库 / 分支时退出过滤视图，避免展示上一上下文的过滤结果。
  useEffect(() => {
    filterRunIdRef.current += 1;
    setFilterOpen(false);
    setFilterDraft(createEmptyFilterInputs());
    setAppliedFilter(null);
    setFilteredCommits([]);
    setFilterError(null);
    setIsFilterLoading(false);
  }, [repoPath, branch]);

  // 过滤激活期间，仓库数据更新（含本组件的写操作与外部刷新）后重跑过滤。
  useEffect(() => {
    if (!appliedFilter) return;
    let cancelled = false;
    const unsubscribe = subscribeGitRepoUpdated(repoPath, () => {
      if (!cancelled) void runFilter(appliedFilter);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [repoPath, appliedFilter, runFilter]);

  const handleClearFilter = (): void => {
    filterRunIdRef.current += 1;
    setAppliedFilter(null);
    setFilteredCommits([]);
    setFilterError(null);
    setIsFilterLoading(false);
    setFilterDraft(createEmptyFilterInputs());
  };

  const handleApplyFilter = (): void => {
    const normalized: CommitFilterInputs = {
      grep: filterDraft.grep.trim(),
      author: filterDraft.author.trim(),
      path: filterDraft.path.trim(),
      since: filterDraft.since.trim(),
      until: filterDraft.until.trim(),
    };
    if (
      !normalized.grep &&
      !normalized.author &&
      !normalized.path &&
      !normalized.since &&
      !normalized.until
    ) {
      handleClearFilter();
      return;
    }
    setFilteredCommits([]);
    setAppliedFilter(normalized);
    void runFilter(normalized);
  };

  const updateFilterDraft = (
    field: keyof CommitFilterInputs,
    value: string,
  ): void => {
    setFilterDraft((prev) => ({ ...prev, [field]: value }));
  };

  const handleFilterInputKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      handleApplyFilter();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setFilterOpen(false);
    }
  };

  const hasFilterDraft = Object.values(filterDraft).some(
    (value) => value.trim() !== "",
  );

  // CI 状态：固定取最近 5 条已推送提交（HEAD 即首条），不受过滤切换影响，避免重复请求。
  // 未推送的提交在远端不存在，查询只会得到 422；推送后 pushed 翻转，key 变化触发重新查询。
  const ciHashKey = useMemo(() => {
    const hashes: string[] = [];
    for (const commit of commits.slice(0, CI_STATUS_MAX_HASHES)) {
      if (commit.pushed && !hashes.includes(commit.hash)) {
        hashes.push(commit.hash);
      }
    }
    return hashes.join(",");
  }, [commits]);

  useEffect(() => {
    setCiStatuses({});
  }, [repoPath]);

  useEffect(() => {
    if (!repoPath) return;
    if (!ciHashKey) {
      setCiStatuses({});
      return;
    }
    let cancelled = false;
    const hashes = ciHashKey.split(",");
    window.snow
      .gitCiStatus(repoPath, hashes)
      .then((result) => {
        if (cancelled || !result) return;
        setCiStatuses((prev) => ({ ...prev, ...result }));
      })
      .catch(() => {
        // CI 状态查询失败静默忽略，不阻塞提交图。
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath, ciHashKey]);

  // 写操作成功后统一：广播仓库更新（提交图与过滤共同订阅）+ 显式刷新。
  const notifyRepoChanged = useCallback((): void => {
    notifyGitRepoUpdated(repoPath, { revealNewCommits: true });
    void refresh();
  }, [repoPath, refresh]);

  const handleOpResult = useCallback(
    (result: GitStageResult, successText: string): void => {
      if (result.success) {
        showActionNotice(successText, "success");
        notifyRepoChanged();
      } else {
        showActionError(
          result.message ||
            t("git.operationFailedGeneric", {
              defaultValue: "操作失败，请检查仓库状态",
            }),
        );
      }
    },
    [notifyRepoChanged, showActionError, showActionNotice, t],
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
    () => getWorktreeEdgeColors(displayCommits, worktrees),
    [displayCommits, worktrees],
  );
  const { rows, maxLanes } = useMemo(
    () => computeGraph(displayCommits, worktreeEdgeColors),
    [displayCommits, worktreeEdgeColors],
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

    // 历史操作：仅成功时刷新，失败直接展示 git 错误（如冲突）。
    const runAsync = (task: () => Promise<void>): void => {
      setContextMenu(null);
      void task().catch((cause) => {
        showActionError(cause instanceof Error ? cause.message : String(cause));
      });
    };

    const isHeadCommit = commits[0]?.hash === commit.hash;
    if (isHeadCommit) {
      items.push({
        id: "amend-commit",
        label: t("git.amendCommit", {
          defaultValue: "Amend（保持提交信息）",
        }),
        icon: <Pencil size={13} strokeWidth={1.8} />,
        onClick: () =>
          runAsync(async () => {
            const result = await window.snow.gitAmend(repoPath);
            handleOpResult(
              result,
              t("git.amendSuccess", { defaultValue: "已修改提交" }),
            );
          }),
      });
    }

    items.push(
      {
        id: "cherry-pick-commit",
        label: t("git.cherryPickCommit", {
          defaultValue: "Cherry-pick 到当前分支",
        }),
        icon: <GitCommitHorizontal size={13} strokeWidth={1.8} />,
        onClick: () =>
          runAsync(async () => {
            const result = await window.snow.gitCherryPick(
              repoPath,
              commit.hash,
            );
            handleOpResult(
              result,
              t("git.cherryPickSuccess", { defaultValue: "已挑拣提交" }),
            );
          }),
      },
      {
        id: "revert-commit",
        label: t("git.revertCommit", { defaultValue: "Revert 提交" }),
        icon: <Undo2 size={13} strokeWidth={1.8} />,
        onClick: () =>
          runAsync(async () => {
            const mainline = commit.parents.length > 1 ? 1 : undefined;
            const result = await window.snow.gitRevert(
              repoPath,
              commit.hash,
              mainline,
            );
            handleOpResult(
              result,
              t("git.revertSuccess", { defaultValue: "已回滚提交" }),
            );
          }),
      },
      {
        id: "reset-to-commit",
        label: t("git.resetToCommit", { defaultValue: "Reset 到此…" }),
        icon: <RotateCcw size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          setResetTarget({ hash: commit.hash, shortHash: commit.shortHash });
        },
      },
      {
        id: "squash-commits",
        label: t("git.squashCommits", { defaultValue: "整理提交…" }),
        icon: <Scissors size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          setSquashOpen(true);
        },
      },
      {
        id: "create-tag",
        label: t("git.createTagAtCommit", { defaultValue: "创建 Tag…" }),
        icon: <Tag size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          setTagDefaultTarget(commit.hash);
          setTagManagerOpen(true);
        },
      },
      {
        id: "compare-with-head",
        label: t("git.compareCommitWithHead", {
          defaultValue: "比较（对比 HEAD）…",
        }),
        icon: <GitCompare size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          setCompareTarget({ base: commit.hash, head: "HEAD" });
        },
      },
      {
        id: "ai-explain-commit",
        label: t("git.aiExplainTitle", { defaultValue: "AI 解释此提交" }),
        icon: <Sparkles size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          setAiTarget({ payload: commit.hash });
        },
      },
    );

    items.push(
      {
        id: "copy-full-hash",
        separator: true,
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

  /** 提交内文件右键菜单：复制路径 / 文件历史 / Blame。 */
  const buildCommitFileMenuItems = (file: GitCommitFile): ContextMenuItem[] => [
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
    {
      id: "view-file-history",
      separator: true,
      label: t("git.viewFileHistory", { defaultValue: "查看文件历史" }),
      icon: <History size={13} strokeWidth={1.8} />,
      onClick: () => {
        setFileContextMenu(null);
        setFileHistoryPath(file.path);
      },
    },
    {
      id: "view-file-blame",
      label: t("git.viewFileBlame", { defaultValue: "Blame" }),
      icon: <FileClock size={13} strokeWidth={1.8} />,
      onClick: () => {
        setFileContextMenu(null);
        setBlamePath(file.path);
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
  const ciStateLabel = (state: GitCiStatus["state"]): string => {
    const meta = CI_STATUS_LABELS[state];
    return t(meta.key, { defaultValue: meta.defaultValue });
  };
  const renderCiIcon = (
    state: GitCiStatus["state"],
    size: number,
  ): React.JSX.Element => {
    if (state === "success") {
      return <CheckCircle2 size={size} strokeWidth={1.8} />;
    }
    if (state === "failure" || state === "error") {
      return <XCircle size={size} strokeWidth={1.8} />;
    }
    return <CircleDot size={size} strokeWidth={1.8} />;
  };
  const headCiStatus = commits[0]
    ? (ciStatuses[commits[0].hash] ?? null)
    : null;
  const headCiLabel = headCiStatus
    ? headCiStatus.description
      ? `${ciStateLabel(headCiStatus.state)} · ${headCiStatus.description}`
      : ciStateLabel(headCiStatus.state)
    : "";
  const tagManagerLabel = t("git.tagManagerTitle", {
    defaultValue: "标签管理",
  });
  const prPanelLabel = t("git.prPanelTitle", { defaultValue: "PR 面板" });
  const filterToggleLabel = t("git.filterToggle", {
    defaultValue: "搜索 / 过滤提交",
  });
  const handleRefreshCommits = (): void => {
    void refresh();
    if (appliedFilter) void runFilter(appliedFilter);
  };
  const graphToolbar = (
    <div className="git-graph-toolbar">
      <span className="git-graph-toolbar-title">
        {t("git.commitHistory", { defaultValue: "Commits" })}
      </span>
      <div className="git-graph-toolbar-actions">
        {headCiStatus && headCiStatus.state !== "none" && (
          <Tooltip content={headCiLabel}>
            <button
              type="button"
              className={`icon-btn git-action-btn git-graph-ci-badge ci-${headCiStatus.state}`}
              onClick={() => {
                if (headCiStatus.url) window.open(headCiStatus.url, "_blank");
              }}
              aria-label={headCiLabel}
            >
              {renderCiIcon(headCiStatus.state, 14)}
            </button>
          </Tooltip>
        )}
        <Tooltip content={tagManagerLabel}>
          <button
            type="button"
            className="icon-btn git-action-btn"
            onClick={() => {
              setTagDefaultTarget(null);
              setTagManagerOpen(true);
            }}
            aria-label={tagManagerLabel}
          >
            <Tag size={14} strokeWidth={1.8} />
          </button>
        </Tooltip>
        <Tooltip content={prPanelLabel}>
          <button
            type="button"
            className="icon-btn git-action-btn"
            onClick={() => setPrPanelOpen(true)}
            aria-label={prPanelLabel}
          >
            <GitPullRequest size={14} strokeWidth={1.8} />
          </button>
        </Tooltip>
        <Tooltip content={filterToggleLabel}>
          <button
            type="button"
            className={`icon-btn git-action-btn${
              filterOpen || filterActive ? " active" : ""
            }`}
            onClick={() => setFilterOpen((prev) => !prev)}
            aria-pressed={filterOpen}
            aria-label={filterToggleLabel}
          >
            <Search size={14} strokeWidth={1.8} />
          </button>
        </Tooltip>
        <span
          className="git-graph-toolbar-plugin-actions"
          data-snow-slot="git.graph.actions"
          style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
        />
        <Tooltip content={refreshCommitsLabel}>
          <button
            type="button"
            className="icon-btn git-action-btn"
            onClick={handleRefreshCommits}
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
    </div>
  );

  return (
    <div className="git-graph" ref={containerRef} data-snow-git-graph="true">
      {graphToolbar}
      {filterOpen && (
        <div className="git-graph-filter-panel">
          <label className="git-graph-filter-field git-graph-filter-field-wide">
            <span>{t("git.filterGrep", { defaultValue: "提交消息" })}</span>
            <input
              type="text"
              value={filterDraft.grep}
              onChange={(event) =>
                updateFilterDraft("grep", event.target.value)
              }
              onKeyDown={handleFilterInputKeyDown}
              placeholder={t("git.filterGrepPlaceholder", {
                defaultValue: "包含关键词",
              })}
            />
          </label>
          <label className="git-graph-filter-field">
            <span>{t("git.filterAuthor", { defaultValue: "作者" })}</span>
            <input
              type="text"
              value={filterDraft.author}
              onChange={(event) =>
                updateFilterDraft("author", event.target.value)
              }
              onKeyDown={handleFilterInputKeyDown}
              placeholder={t("git.filterAuthorPlaceholder", {
                defaultValue: "作者名或邮箱",
              })}
            />
          </label>
          <label className="git-graph-filter-field git-graph-filter-field-wide">
            <span>{t("git.filterPath", { defaultValue: "文件路径" })}</span>
            <input
              type="text"
              value={filterDraft.path}
              onChange={(event) =>
                updateFilterDraft("path", event.target.value)
              }
              onKeyDown={handleFilterInputKeyDown}
              placeholder={t("git.filterPathPlaceholder", {
                defaultValue: "路径（相对仓库）",
              })}
            />
          </label>
          <label className="git-graph-filter-field">
            <span>{t("git.filterSince", { defaultValue: "起始日期" })}</span>
            <input
              type="date"
              value={filterDraft.since}
              onChange={(event) =>
                updateFilterDraft("since", event.target.value)
              }
              onKeyDown={handleFilterInputKeyDown}
            />
          </label>
          <label className="git-graph-filter-field">
            <span>{t("git.filterUntil", { defaultValue: "结束日期" })}</span>
            <input
              type="date"
              value={filterDraft.until}
              onChange={(event) =>
                updateFilterDraft("until", event.target.value)
              }
              onKeyDown={handleFilterInputKeyDown}
            />
          </label>
          <div className="git-graph-filter-actions">
            <button
              type="button"
              className="git-graph-filter-apply"
              onClick={handleApplyFilter}
              disabled={isFilterLoading}
            >
              {t("git.filterApply", { defaultValue: "应用" })}
            </button>
            <button
              type="button"
              className="git-graph-filter-clear"
              onClick={handleClearFilter}
              disabled={!filterActive && !hasFilterDraft}
            >
              {t("git.filterClear", { defaultValue: "清除过滤" })}
            </button>
          </div>
        </div>
      )}
      {filterActive && (
        <div className="git-graph-filter-result">
          <span className="git-graph-filter-count">
            {isFilterLoading
              ? t("git.filterLoading", { defaultValue: "正在过滤…" })
              : t("git.filterResultCount", {
                  values: { count: filteredCommits.length },
                  defaultValue: "过滤结果 {{count}} 条",
                })}
          </span>
          {filterError && (
            <span className="git-graph-filter-error" title={filterError}>
              {t("git.filterFailed", { defaultValue: "过滤提交失败" })}
            </span>
          )}
          <button
            type="button"
            className="git-graph-filter-clear"
            onClick={handleClearFilter}
          >
            {t("git.filterClear", { defaultValue: "清除过滤" })}
          </button>
        </div>
      )}
      {pendingNewCommits > 0 && !isLoading && !error && !filterActive && (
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
      {!filterActive && isLoading ? (
        <div className="git-graph-loading">{t("git.graphLoading")}</div>
      ) : !filterActive && error ? (
        <div className="git-graph-error">{t("git.graphError")}</div>
      ) : displayCommits.length === 0 ? (
        filterActive ? (
          isFilterLoading ? (
            <div className="git-graph-loading">{t("git.graphLoading")}</div>
          ) : filterError ? (
            <div className="git-graph-error">{filterError}</div>
          ) : (
            <div className="git-graph-empty">
              {t("git.filterNoResults", { defaultValue: "没有匹配的提交" })}
            </div>
          )
        ) : (
          <div className="git-graph-empty">{t("git.graphNoCommits")}</div>
        )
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
        </>
      )}
      {/* Sentinel is always rendered so the ref can bind; visibility is
          controlled by hasMore / 过滤态 to avoid infinite load while filtering. */}
      <div
        ref={sentinelRef}
        className="git-graph-sentinel"
        style={{
          display:
            !filterActive &&
            !isLoading &&
            !error &&
            hasMore &&
            commits.length > 0
              ? "block"
              : "none",
        }}
      />
      {hoveredCommit && !isLoading && !error && (
        <CommitTooltip
          commit={hoveredCommit}
          stats={commitStats[hoveredCommit.hash] ?? null}
          worktrees={worktrees}
          remoteUrl={remoteUrl}
          authorAvatars={authorAvatars}
          ciStatus={ciStatuses[hoveredCommit.hash] ?? null}
          repoPath={repoPath}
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
      <ResetDialog
        open={resetTarget !== null}
        repoPath={repoPath}
        hash={resetTarget?.hash ?? ""}
        shortHash={resetTarget?.shortHash ?? ""}
        onClose={() => setResetTarget(null)}
        onDone={notifyRepoChanged}
      />
      <SquashDialog
        open={squashOpen}
        repoPath={repoPath}
        onClose={() => setSquashOpen(false)}
        onDone={notifyRepoChanged}
      />
      <CompareDialog
        open={compareTarget !== null}
        repoPath={repoPath}
        base={compareTarget?.base}
        head={compareTarget?.head}
        onClose={() => setCompareTarget(null)}
      />
      <FileHistoryDialog
        open={fileHistoryPath !== null}
        repoPath={repoPath}
        path={fileHistoryPath ?? ""}
        onClose={() => setFileHistoryPath(null)}
      />
      <BlameDialog
        open={blamePath !== null}
        repoPath={repoPath}
        path={blamePath ?? ""}
        onClose={() => setBlamePath(null)}
      />
      <TagManagerDialog
        open={tagManagerOpen}
        repoPath={repoPath}
        defaultTarget={tagDefaultTarget}
        onClose={() => {
          setTagManagerOpen(false);
          setTagDefaultTarget(null);
        }}
        onChanged={notifyRepoChanged}
      />
      <AiAssistDialog
        open={aiTarget !== null}
        repoPath={repoPath}
        title={t("git.aiExplainTitle", { defaultValue: "AI 解释此提交" })}
        task="explain_commit"
        payload={aiTarget?.payload ?? ""}
        onClose={() => setAiTarget(null)}
        directoryId={directoryId ?? undefined}
      />
      <PrPanelDialog
        open={prPanelOpen}
        repoPath={repoPath}
        branch={branch ?? ""}
        headHash={commits[0]?.hash ?? null}
        onClose={() => setPrPanelOpen(false)}
      />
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
