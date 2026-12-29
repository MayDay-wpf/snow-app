import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  CloudDownload,
  CloudUpload,
  Copy,
  FolderTree,
  FolderOpen,
  GitCommitHorizontal,
  GitMerge,
  History,
  List,
  Loader2,
  Network,
  RefreshCw,
  ScanSearch,
  Sparkles,
  Square,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import { ContextMenu, type ContextMenuItem } from "../../common/ContextMenu";
import { Tooltip } from "../../common/Tooltip";
import type {
  GitFileStatus,
  GitOperationState,
  GitRemoteInfo,
  GitRepoInfo,
  GitStageResult,
  GitStatusResult,
} from "../../../../preload";
import { useI18n } from "../../../i18n";
import { GIT_SETTINGS_CHANGED_EVENT } from "../../../constants/gitEvents";
import { useGitStatus } from "./useGitStatus";
import { notifyGitRepoUpdated } from "./gitRepoEvents";
import { useRemotePolling } from "./useRemotePolling";
import { requestOpenReviewPanel } from "../../mainContent/chatInput/reviewPanelNavigation";
import { ConflictBanner } from "./ConflictBanner";
import { ConflictResolverDialog } from "./ConflictResolverDialog";
import { getConflictedFiles } from "./conflictUtils";
import { commitConventionHint } from "./commitConvention";
import { GitConfirmBubble, type GitConfirmAnchor } from "./GitConfirmBubble";
import { GitFileList, type GitFileDiffStatMap } from "./GitFileList";
import { RemoteManagerDialog } from "./RemoteManagerDialog";
import { ReflogDialog } from "./ReflogDialog";
import { RepoSelector } from "./RepoSelector";
import { StashPanel } from "./StashPanel";
import "./GitControlExtra.css";

/** 上层只关心的状态字段：避免为全量变更列表做序列化比较。 */
export type GitStatusSummary = Pick<
  GitStatusResult,
  "currentBranch" | "statusLimitHit"
>;

type GitControlProps = {
  repoPath: string | undefined | null;
  /** 所在面板是否可见；不可见时暂停状态加载与刷新，默认 true。 */
  active?: boolean;
  repos?: GitRepoInfo[];
  onRepoSelect?: (path: string) => void;
  /** 双击变更区/暂存区文件：回调携带来源，供上层打开对应差异 tab。 */
  onFileSelect: (
    file: GitFileStatus | null,
    section?: "staged" | "unstaged",
  ) => void;
  onStatusSummaryChange?: (summary: GitStatusSummary | null) => void;
  /** 当前仓库的状态数据是否仍待取回（切换仓库 / 首次加载）：用于上层切换遮罩。 */
  onStatusLoadStateChange?: (pending: boolean) => void;
  /**
   * 当前仓库的状态查询是否已收尾（成功或失败）。上层据此放行提交图首屏，
   * 让变更/暂存区先独占磁盘。
   */
  onStatusSettledChange?: (settled: boolean) => void;
  onOpenFile?: (filePath: string, fileName: string) => void;
  /** 在文件所在目录打开终端。 */
  onOpenTerminal?: (cwd: string) => void;
  /**
   * 手动刷新前重新发现仓库（由面板提供）。返回 false 表示扫描失败或连接
   * 不可用，此时不应继续刷新（可能已失效的）仓库状态。
   */
  onRediscoverRepos?: () => Promise<boolean>;
};

const isSelectedKey = (section: "staged" | "unstaged", path: string) =>
  `${section}:${path}`;

type PullStrategy = "merge" | "rebase" | "ff-only";
const PULL_STRATEGY_KEY_PREFIX = "git-pull-strategy:";

// 拉取策略按仓库持久化（localStorage），缺省 merge。
const readPullStrategy = (repo: string | null | undefined): PullStrategy => {
  if (!repo) return "merge";
  try {
    const stored = localStorage.getItem(`${PULL_STRATEGY_KEY_PREFIX}${repo}`);
    if (stored === "rebase" || stored === "ff-only") return stored;
  } catch {
    // localStorage 不可用时回退默认策略
  }
  return "merge";
};

// 菜单勾选图标：未选中保持占位，避免文本错位。
const renderCheckIcon = (selected: boolean): React.ReactNode => (
  <Check
    size={13}
    strokeWidth={1.8}
    style={selected ? undefined : { visibility: "hidden" }}
  />
);

// ===== 提交信息草稿缓存（模块级，按仓库路径隔离） =====
// 提交信息跟随项目：切换项目或折叠右面板时 GitControl 可能重新挂载，
// 草稿统一存放在模块级 Map 中，切换项目后只显示目标仓库自己的草稿，
// 切回时从缓存回显；空草稿直接从缓存移除，避免 Map 无限增长。
const commitMessageDrafts = new Map<string, string>();

// 草稿变更广播：右面板与分支下拉“变更”页可能各自挂载一个 GitControl，
// 发起生成的实例被卸载（如收起右面板）后，流式分片仍需送达其他实例。
type CommitMessageDraftListener = (repo: string, value: string) => void;
const commitMessageDraftListeners = new Set<CommitMessageDraftListener>();

// 统一写入草稿：先写模块级缓存（按仓库路径隔离），再广播给所有挂载中的
// 实例，由各实例只同步自己当前显示的仓库。切换项目后，旧项目迟到的 AI
// 流式分片只会进入旧项目的缓存，不会污染新项目的输入框。
const applyCommitMessage = (repo: string, value: string): void => {
  if (value) {
    commitMessageDrafts.set(repo, value);
  } else {
    commitMessageDrafts.delete(repo);
  }
  for (const listener of commitMessageDraftListeners) {
    listener(repo, value);
  }
};

// 正在生成提交消息的仓库 → 流 ID。生成状态同样放在模块级：用户切换
// 项目后旧仓库的 AI 生成在后台继续，迟到的流式分片写入旧仓库缓存，
// 切回时能看到完整结果；并发流（切走后新仓库再生成）互不干扰。
const commitMsgGenerations = new Map<string, string>();

type CommitMsgGenerationListener = () => void;
const commitMsgGenerationListeners = new Set<CommitMsgGenerationListener>();

const startCommitMsgGeneration = (repo: string): void => {
  commitMsgGenerations.set(repo, "");
  for (const listener of commitMsgGenerationListeners) {
    listener();
  }
};

const endCommitMsgGeneration = (repo: string): void => {
  commitMsgGenerations.delete(repo);
  for (const listener of commitMsgGenerationListeners) {
    listener();
  }
};

export const GitControl = ({
  repoPath,
  active = true,
  repos,
  onRepoSelect,
  onFileSelect,
  onStatusSummaryChange,
  onStatusLoadStateChange,
  onStatusSettledChange,
  onOpenFile,
  onOpenTerminal,
  onRediscoverRepos,
}: GitControlProps): React.JSX.Element => {
  const { t } = useI18n();
  const { status, isLoading, error, errorPath, refresh, isStale } =
    useGitStatus(repoPath, active);
  // Keep ahead/behind counts fresh by periodically fetching from the
  // remote; a successful fetch refreshes the status so the pull button
  // badge reflects the latest remote state.
  useRemotePolling(repoPath, refresh);
  // 变更统计：状态变化后防抖拉取，失败静默；两个分区共用同一份结果。
  // 同一时刻只保留一个在途请求，期间状态再次变化就排队补拉一次（尾随刷新）。
  // 在途响应不因新的状态刷新而作废：AI 连续写文件时状态刷新很频繁，若每次刷新
  // 都丢弃在途结果，统计请求会一直等不到落地机会，+- 行数长时间不显示。
  const [diffStats, setDiffStats] = useState<GitFileDiffStatMap>(() => new Map());
  const prevStatsRepoRef = useRef(repoPath);
  const statsRequestRef = useRef<{
    targetRepo: string | null | undefined;
    timer: number | null;
    inFlight: boolean;
    pending: boolean;
  }>({ targetRepo: null, timer: null, inFlight: false, pending: false });

  const requestDiffStats = useCallback(
    function request(targetRepo: string): void {
      const state = statsRequestRef.current;
      if (state.inFlight) {
        state.pending = true;
        return;
      }
      if (state.timer !== null) {
        window.clearTimeout(state.timer);
        state.timer = null;
      }
      state.inFlight = true;
      state.pending = false;
      void window.snow
        .gitDiffStats(targetRepo)
        .then((stats) => {
          // 仓库已切换或面板已失效：丢弃过期结果。
          if (statsRequestRef.current.targetRepo !== targetRepo) {
            return;
          }
          const next: GitFileDiffStatMap = new Map();
          for (const stat of stats ?? []) {
            next.set(`${Boolean(stat.staged)}:${stat.path}`, {
              additions: stat.additions ?? 0,
              deletions: stat.deletions ?? 0,
            });
          }
          setDiffStats(next);
        })
        .catch(() => {
          // 统计失败不影响列表
        })
        .finally(() => {
          const current = statsRequestRef.current;
          current.inFlight = false;
          const nextRepo = current.targetRepo;
          if (current.pending && nextRepo) {
            current.pending = false;
            request(nextRepo);
          }
        });
    },
    [],
  );

  useEffect(() => {
    const state = statsRequestRef.current;
    if (prevStatsRepoRef.current !== repoPath) {
      prevStatsRepoRef.current = repoPath;
      // 切换仓库：丢弃旧仓库的在途结果、排队刷新与待触发的定时器。
      state.targetRepo = repoPath;
      state.pending = false;
      if (state.timer !== null) {
        window.clearTimeout(state.timer);
        state.timer = null;
      }
      setDiffStats(new Map());
    }
    if (!active || !repoPath || !status || isStale || !status.isRepo) {
      state.targetRepo = null;
      state.pending = false;
      if (state.timer !== null) {
        window.clearTimeout(state.timer);
        state.timer = null;
      }
      return;
    }
    state.targetRepo = repoPath;
    // 已有排队的拉取就沿用它，不因又一轮状态刷新往后顺延（避免请求被饿死）。
    if (state.timer !== null) {
      return;
    }
    state.timer = window.setTimeout(() => {
      state.timer = null;
      requestDiffStats(repoPath);
    }, 200);
  }, [active, isStale, repoPath, status, requestDiffStats]);

  // 卸载时停止后续刷新；在途响应因 targetRepo 已置空而丢弃。
  useEffect(
    () => () => {
      const state = statsRequestRef.current;
      state.targetRepo = null;
      state.pending = false;
      if (state.timer !== null) {
        window.clearTimeout(state.timer);
        state.timer = null;
      }
    },
    [],
  );
  // 提交信息草稿：state 只表达“当前显示值”，权威存储是模块级
  // commitMessageDrafts 缓存（按仓库路径隔离）。挂载时回显缓存，
  // 折叠右面板后重新展开草稿也不丢失。
  const [commitMessage, setCommitMessage] = useState<string>(() => {
    const initialRepo = repoPath ?? null;
    return initialRepo ? (commitMessageDrafts.get(initialRepo) ?? "") : "";
  });
  // 提交按钮模式：仅提交，或提交并推送。选择持久化在 localStorage，
  // 下次启动应用时自动复原。
  const [commitMode, setCommitMode] = useState<"commit" | "commitAndPush">(
    () =>
      localStorage.getItem("git-commit-mode") === "commitAndPush"
        ? "commitAndPush"
        : "commit",
  );
  const handleSelectCommitMode = useCallback(
    (mode: "commit" | "commitAndPush") => {
      setCommitModeMenu(null);
      setCommitMode(mode);
      try {
        localStorage.setItem("git-commit-mode", mode);
      } catch {
        // localStorage 不可用时静默忽略，模式仅本次会话生效。
      }
    },
    [],
  );
  // 提交按钮右侧下拉菜单的弹出位置（viewport 坐标）。
  const [commitModeMenu, setCommitModeMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [actionInProgress, setActionInProgress] = useState<
    | "commit"
    | "push"
    | "pull"
    | "stage"
    | "unstage"
    | "stageAll"
    | "unstageAll"
    | "discard"
    | null
  >(null);
  // “当前仓库是否正在生成提交消息”。权威状态在模块级
  // commitMsgGenerations，本 state 通过下方的订阅 effect 同步，
  // 后台生成（切走后仍在跑的流）结束或开始时 UI 都能正确恢复。
  const [isGeneratingCommitMsg, setIsGeneratingCommitMsg] = useState(
    () => repoPath != null && commitMsgGenerations.has(repoPath),
  );
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [discardTarget, setDiscardTarget] = useState<GitFileStatus[]>([]);
  // 变更区“全部放弃修改”的二次确认浮层锚点，非空即显示。
  const [discardAllAnchor, setDiscardAllAnchor] =
    useState<GitConfirmAnchor | null>(null);
  // 变更区未暂存文件数：用于确认浮层文案。
  const discardableCount = useMemo(
    () =>
      status
        ? status.files.filter(
            (f) =>
              f.workdirStatus === "?" ||
              (f.workdirStatus !== " " && f.workdirStatus !== ""),
          ).length
        : 0,
    [status],
  );
  // 拉取/推送二次确认：开关值来自 Git 设置面板，保存后通过自定义事件同步。
  const [confirmPullPush, setConfirmPullPush] = useState(true);
  const [remotes, setRemotes] = useState<GitRemoteInfo[]>([]);
  const remotesRequestIdRef = useRef(0);
  const [remotesLoaded, setRemotesLoaded] = useState(false);
  const [manualRemoteOverrides, setManualRemoteOverrides] = useState<
    Map<string, string>
  >(() => new Map());
  const selectedRemote = useMemo(() => {
    const manualRemote = repoPath
      ? manualRemoteOverrides.get(repoPath)
      : undefined;
    if (
      manualRemote &&
      remotes.some((remote) => remote.name === manualRemote)
    ) {
      return manualRemote;
    }
    const upstream = status?.upstream;
    const trackingRemote = upstream
      ? remotes
          .filter((remote) => upstream.startsWith(`${remote.name}/`))
          .sort((left, right) => right.name.length - left.name.length)[0]
      : undefined;
    return (
      trackingRemote?.name ??
      remotes.find((remote) => remote.name === "origin")?.name ??
      remotes[0]?.name ??
      ""
    );
  }, [manualRemoteOverrides, remotes, repoPath, status?.upstream]);
  const [setUpstream, setSetUpstream] = useState<boolean>(false);
  const [pushBranchDraft, setPushBranchDraft] = useState<string>("");
  const [gitActionConfirm, setGitActionConfirm] = useState<{
    action: "pull" | "push" | "commitAndPush";
    anchor: GitConfirmAnchor;
    branch?: string;
    commitMessage?: string;
    remote?: string;
  } | null>(null);
  const [operationError, setOperationError] = useState<{
    title: string;
    message: string;
  } | null>(null);
  // 顶部操作区（刷新/拉取/推送等图标按钮）右键菜单：提供与按钮一致的
  // Git 操作入口，外加仓库路径复制/文件管理器/终端快捷项。
  const [actionsContextMenu, setActionsContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const lastClickedPathRef = useRef<string | null>(null);
  const lastClickedSectionRef = useRef<"staged" | "unstaged" | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 提交信息输入框引用：生成提交信息时把最新流式分片滚入视野
  // （高度由 CSS field-sizing 随内容自适应，无需 JS 写尺寸）。
  const commitInputRef = useRef<HTMLTextAreaElement>(null);
  // Set to true after a commit succeeds; the effect below resets scroll
  // to top once the refreshed status has been applied to the DOM.
  const commitPendingRef = useRef(false);
  // 变更/暂存区文件展示方式：平铺列表或按目录分组的树，偏好存 localStorage。
  const [fileViewMode, setFileViewMode] = useState<"list" | "tree">(() => {
    try {
      return localStorage.getItem("git-file-view") === "tree" ? "tree" : "list";
    } catch {
      return "list";
    }
  });
  const handleToggleFileViewMode = useCallback(() => {
    setFileViewMode((prev) => {
      const next = prev === "list" ? "tree" : "list";
      try {
        localStorage.setItem("git-file-view", next);
      } catch {
        // localStorage 不可用时静默忽略，仅本次会话生效。
      }
      return next;
    });
  }, []);
  // 工具栏刷新按钮的旋转态：状态刷新结束时停止（提交图由上层另行重载）。
  const [isRefreshing, setIsRefreshing] = useState(false);
  // 进行中操作（merge/rebase/cherry-pick/revert）状态与冲突解决对话框
  const [opState, setOpState] = useState<GitOperationState | null>(null);
  const [resolverOpen, setResolverOpen] = useState(false);
  // 远端管理 / Reflog 对话框
  const [remoteDialogOpen, setRemoteDialogOpen] = useState(false);
  const [reflogOpen, setReflogOpen] = useState(false);
  // 拉取策略：按仓库记忆
  const [pullStrategy, setPullStrategy] = useState<PullStrategy>(() =>
    readPullStrategy(repoPath),
  );
  // 强制推送二次确认
  const [forcePushOpen, setForcePushOpen] = useState(false);
  // 提交规范校验开关（来自 Git 设置）
  const [conventionCheck, setConventionCheck] = useState(false);
  // 独立 Fetch：进行中状态与结果提示
  const [isFetching, setIsFetching] = useState(false);
  const [fetchNotice, setFetchNotice] = useState<{
    message: string;
    tone: "info" | "error";
  } | null>(null);
  const fetchNoticeTimerRef = useRef<number | null>(null);
  // 提交按钮引用：快捷键 commit 触发主提交按钮
  const commitBtnRef = useRef<HTMLButtonElement>(null);

  // 渲染期间同步“当前显示的仓库”。repoPath 变化的那一次渲染里
  // currentRepoRef 先指向旧仓库、随即更新为新仓库；配合
  // displayedCommitMessage 派生值，切换瞬间直接显示目标仓库的缓存
  // 草稿，避免旧项目消息在新项目输入框闪现一帧。
  const currentRepoRef = useRef<string | null>(repoPath ?? null);
  const repoSwitched = currentRepoRef.current !== (repoPath ?? null);
  currentRepoRef.current = repoPath ?? null;
  const displayedCommitMessage =
    repoSwitched && repoPath
      ? (commitMessageDrafts.get(repoPath) ?? "")
      : commitMessage;

  // 跟随项目切换：把显示值同步为当前仓库的缓存草稿（无缓存则清空），
  // 并同步该仓库的 AI 生成状态（切回时可能仍在后台生成）。
  useEffect(() => {
    setCommitMessage(repoPath ? (commitMessageDrafts.get(repoPath) ?? "") : "");
    setIsGeneratingCommitMsg(
      repoPath != null && commitMsgGenerations.has(repoPath),
    );
  }, [repoPath]);

  // 切换仓库时收起浮层/对话框并清空确认目标，避免确认后误伤新仓库。
  useEffect(() => {
    setDiscardAllAnchor(null);
    setGitActionConfirm(null);
    setDiscardTarget([]);
    setOpState(null);
    setResolverOpen(false);
    setRemoteDialogOpen(false);
    setReflogOpen(false);
    setForcePushOpen(false);
    setFetchNotice(null);
  }, [repoPath]);

  // 切换仓库时重读该仓库的拉取策略。
  useEffect(() => {
    setPullStrategy(readPullStrategy(repoPath));
  }, [repoPath]);

  // 进行中操作状态：随仓库与状态刷新更新；查询失败静默。
  useEffect(() => {
    if (!repoPath) {
      setOpState(null);
      return;
    }
    let cancelled = false;
    void window.snow
      .gitOperationState(repoPath)
      .then((state) => {
        if (!cancelled) {
          setOpState(state);
        }
      })
      .catch(() => {
        // 查询失败静默，不影响基础功能
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath, status]);

  // 读取“拉取/推送二次确认”与“提交规范校验”开关；设置面板保存后经自定义事件
  // 通知刷新，无需重挂载 Git 面板即可生效。
  useEffect(() => {
    let cancelled = false;
    const loadConfirmSetting = (): void => {
      void window.snow
        .getGitScanSettings()
        .then((settings) => {
          if (!cancelled) {
            setConfirmPullPush(settings.confirmPullPush);
            setConventionCheck(settings.commitConventionCheck === true);
          }
        })
        .catch(() => {
          // 读取失败时保持默认值（开启二次确认、关闭提交规范校验）。
        });
    };
    loadConfirmSetting();
    window.addEventListener(GIT_SETTINGS_CHANGED_EVENT, loadConfirmSetting);
    return () => {
      cancelled = true;
      window.removeEventListener(
        GIT_SETTINGS_CHANGED_EVENT,
        loadConfirmSetting,
      );
    };
  }, []);

  // 订阅模块级生成状态广播：任意仓库的生成开始/结束都会通知，
  // isGeneratingCommitMsg 始终反映“当前仓库”的实时状态（包括切走后
  // 在后台继续的流）。
  useEffect(() => {
    const listener = (): void => {
      const repo = currentRepoRef.current;
      setIsGeneratingCommitMsg(repo != null && commitMsgGenerations.has(repo));
    };
    commitMsgGenerationListeners.add(listener);
    return () => {
      commitMsgGenerationListeners.delete(listener);
    };
  }, []);

  // 生成期间输入框只读，内容随流式分片持续变长；未聚焦的 textarea 不会
  // 自动跟随光标，这里把最新内容滚入视野（高度未达上限时
  // scrollHeight === clientHeight，赋值无副作用）。
  useEffect(() => {
    if (!isGeneratingCommitMsg) {
      return;
    }
    const input = commitInputRef.current;
    if (input) {
      input.scrollTop = input.scrollHeight;
    }
  }, [isGeneratingCommitMsg, displayedCommitMessage]);

  // 订阅模块级草稿广播：任意实例（含已卸载实例发起的后台生成）写入
  // 草稿时，仅当目标仓库是本实例当前显示的仓库才同步 UI。
  useEffect(() => {
    const listener = (repo: string, value: string): void => {
      if (repo === currentRepoRef.current) {
        setCommitMessage(value);
      }
    };
    commitMessageDraftListeners.add(listener);
    return () => {
      commitMessageDraftListeners.delete(listener);
    };
  }, []);

  // 只上报摘要字段：变更列表可能上万条，逐次序列化比较会拖慢每次刷新。
  // 旧仓库数据（isStale）不上报，避免上层把旧分支名当成新仓库的摘要。
  const hasStatus = status !== null;
  const summaryBranch = status?.currentBranch ?? "";
  const summaryLimitHit = status?.statusLimitHit ?? false;
  useEffect(() => {
    if (isStale) {
      return;
    }
    onStatusSummaryChange?.(
      hasStatus
        ? { currentBranch: summaryBranch, statusLimitHit: summaryLimitHit }
        : null,
    );
  }, [
    hasStatus,
    summaryBranch,
    summaryLimitHit,
    isStale,
    onStatusSummaryChange,
  ]);

  // 切换仓库后旧数据仍在展示（isStale）或新数据尚未返回：上层据此加切换遮罩。
  const statusPending =
    repoPath != null && !error && (isStale || status === null);
  useEffect(() => {
    onStatusLoadStateChange?.(statusPending);
  }, [statusPending, onStatusLoadStateChange]);

  // 状态查询收尾（成功取回当前仓库的数据，或本次查询明确报错）后才放行提交图
  // 首屏：让变更/暂存区先拿到磁盘。切换仓库后的第一帧仍可能带着上一个仓库的
  // error / 数据，用 errorPath 与 isStale 把它们排除。
  //
  // 这里刻意不依赖「是否观测到 isLoading 为 true」：fetchData 是
  // setIsLoading(true) → await，若查询在同一个批处理内结束（同步失败），
  // isLoading 的 true 可能从未被渲染，状态机会永远等不到放行，提交图卡在
  // 加载中。归属判定必须来自数据本身。
  const statusSettled =
    repoPath != null &&
    ((error !== null && errorPath === repoPath) ||
      (!isStale && !isLoading && status !== null));
  useEffect(() => {
    onStatusSettledChange?.(statusSettled);
  }, [statusSettled, onStatusSettledChange]);

  // After a commit, the staged file list shrinks which can leave a large
  // empty gap if the user had scrolled down. When commitPendingRef is set,
  // reset scroll to top once the refreshed status has rendered.
  useEffect(() => {
    if (!commitPendingRef.current) {
      return;
    }
    commitPendingRef.current = false;
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: 0 });
    }
  }, [status]);

  // Prune selectedPaths that are no longer present in the current status.
  // Keys are stored as "section:path" composite keys.
  useEffect(() => {
    if (!status) {
      return;
    }
    const stagedPaths = new Set(
      status.files
        .filter(
          (f) =>
            f.indexStatus !== " " &&
            f.indexStatus !== "?" &&
            f.indexStatus !== "",
        )
        .map((f) => f.path),
    );
    const unstagedPaths = new Set(
      status.files
        .filter(
          (f) =>
            f.workdirStatus === "?" ||
            (f.workdirStatus !== " " && f.workdirStatus !== ""),
        )
        .map((f) => f.path),
    );
    setSelectedPaths((prev) => {
      if (prev.size === 0) {
        return prev;
      }
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        const colonIdx = key.indexOf(":");
        if (colonIdx === -1) {
          changed = true;
          continue;
        }
        const sec = key.slice(0, colonIdx);
        const path = key.slice(colonIdx + 1);
        const valid =
          (sec === "staged" && stagedPaths.has(path)) ||
          (sec === "unstaged" && unstagedPaths.has(path));
        if (valid) {
          next.add(key);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [status]);

  // Load remotes; the selected destination is derived from a manual per-repo
  // override or, otherwise, the current upstream and the configured fallback.
  const loadRemotes = useCallback(() => {
    const requestId = ++remotesRequestIdRef.current;
    setRemotes([]);
    setRemotesLoaded(false);
    if (!repoPath) {
      setRemotesLoaded(true);
      return;
    }
    window.snow
      .gitRemotes(repoPath)
      .then((list) => {
        if (requestId !== remotesRequestIdRef.current) return;
        setRemotes(list);
        setRemotesLoaded(true);
      })
      .catch(() => {
        if (requestId === remotesRequestIdRef.current) {
          setRemotesLoaded(true);
        }
        // Silent fail
      });
  }, [repoPath]);

  useEffect(() => {
    loadRemotes();
  }, [loadRemotes]);
  const handleRefresh = useCallback(() => {
    if (isRefreshing) {
      return;
    }
    setIsRefreshing(true);
    const targetRepo = currentRepoRef.current;
    void (async (): Promise<void> => {
      try {
        // 先重新发现仓库：连接或工作目录可能在点击前已变化，不能继续刷新
        // 已经失效的仓库。
        const discovered = onRediscoverRepos ? await onRediscoverRepos() : true;
        if (!discovered) {
          // 扫描失败或连接不可用：保留现有内容，等用户再次重试。
          return;
        }
        if (currentRepoRef.current !== targetRepo) {
          // 仓库已因重扫而切换：面板按新身份重新挂载并加载，无需刷新旧仓库。
          return;
        }
        await refresh();
      } finally {
        setIsRefreshing(false);
      }
    })();
  }, [isRefreshing, onRediscoverRepos, refresh]);

  // Fetch 结果提示：自动消失，新提示会重新计时。
  const showFetchNotice = useCallback(
    (message: string, tone: "info" | "error" = "info") => {
      setFetchNotice({ message, tone });
      if (fetchNoticeTimerRef.current !== null) {
        window.clearTimeout(fetchNoticeTimerRef.current);
      }
      fetchNoticeTimerRef.current = window.setTimeout(() => {
        fetchNoticeTimerRef.current = null;
        setFetchNotice(null);
      }, 6000);
    },
    [],
  );

  useEffect(
    () => () => {
      if (fetchNoticeTimerRef.current !== null) {
        window.clearTimeout(fetchNoticeTimerRef.current);
      }
    },
    [],
  );

  // 独立 Fetch：成功后展示引用更新摘要并刷新状态。
  const handleFetch = useCallback(() => {
    if (!repoPath || isFetching) return;
    const targetRepo = repoPath;
    setIsFetching(true);
    void window.snow
      .gitFetchSummary(targetRepo)
      .then((result) => {
        if (currentRepoRef.current !== targetRepo) return;
        if (!result.success) {
          showFetchNotice(
            result.message ||
              t("git.fetchFailed", { defaultValue: "获取失败" }),
            "error",
          );
          return;
        }
        if (result.updatedRefs.length > 0) {
          showFetchNotice(
            t("git.fetchUpdated", {
              defaultValue: "已从远端更新 {{count}} 个引用：{{refs}}",
              values: {
                count: result.updatedRefs.length,
                refs: result.updatedRefs.join(", "),
              },
            }),
          );
        } else {
          showFetchNotice(t("git.fetchUpToDate", { defaultValue: "已是最新" }));
        }
        refresh();
      })
      .catch((err: unknown) => {
        if (currentRepoRef.current !== targetRepo) return;
        showFetchNotice(
          err instanceof Error ? err.message : String(err),
          "error",
        );
      })
      .finally(() => setIsFetching(false));
  }, [repoPath, isFetching, refresh, showFetchNotice, t]);

  const handleFileSelect = useCallback(
    (
      file: GitFileStatus,
      e: React.MouseEvent,
      section: "staged" | "unstaged",
    ) => {
      const isMulti = e.metaKey || e.ctrlKey;
      const isRange = e.shiftKey;
      const fileLists = status?.files ?? [];
      const key = isSelectedKey(section, file.path);

      setSelectedPaths((prev) => {
        const next = new Set(prev);

        if (isRange && lastClickedPathRef.current !== null) {
          // Range select: select all files between last clicked and current.
          // Only operate within the same section to avoid cross-section leakage.
          const lastKey = lastClickedPathRef.current;
          const sameSection = lastClickedSectionRef.current === section;
          const lastKeyPath = lastKey.includes(":")
            ? lastKey.slice(lastKey.indexOf(":") + 1)
            : lastKey;
          const sectionFiles = fileLists.filter((f) =>
            section === "staged"
              ? f.indexStatus !== " " &&
                f.indexStatus !== "?" &&
                f.indexStatus !== ""
              : f.workdirStatus === "?" ||
                (f.workdirStatus !== " " && f.workdirStatus !== ""),
          );
          const lastIndex = sameSection
            ? sectionFiles.findIndex((f) => f.path === lastKeyPath)
            : -1;
          const currentIndex = sectionFiles.findIndex(
            (f) => f.path === file.path,
          );
          if (lastIndex !== -1 && currentIndex !== -1) {
            const start = Math.min(lastIndex, currentIndex);
            const end = Math.max(lastIndex, currentIndex);
            // If not multi-selecting, clear previous selection first
            if (!isMulti) {
              next.clear();
            }
            for (let i = start; i <= end; i++) {
              next.add(isSelectedKey(section, sectionFiles[i].path));
            }
          } else if (!isMulti) {
            next.clear();
            next.add(key);
          } else {
            next.add(key);
          }
          lastClickedPathRef.current = key;
          lastClickedSectionRef.current = section;
          return next;
        }

        if (isMulti) {
          if (next.has(key)) {
            next.delete(key);
          } else {
            next.add(key);
          }
        } else {
          next.clear();
          next.add(key);
        }

        lastClickedPathRef.current = key;
        lastClickedSectionRef.current = section;
        return next;
      });
    },
    [status],
  );

  // 差异面板只在双击时打开：单击留给选中，保证 Ctrl/Shift 多选可用。
  const handleFileDiffOpen = useCallback(
    (file: GitFileStatus, section: "staged" | "unstaged") => {
      onFileSelect(file, section);
    },
    [onFileSelect],
  );

  const handleOpenFile = useCallback(
    (file: GitFileStatus) => {
      if (!repoPath || !onOpenFile) {
        return;
      }
      const base = repoPath.replace(/[\\/]+$/, "");
      const absolutePath = `${base}/${file.path}`;
      const lastSep = Math.max(
        file.path.lastIndexOf("/"),
        file.path.lastIndexOf("\\"),
      );
      const fileName =
        lastSep === -1 ? file.path : file.path.slice(lastSep + 1);
      onOpenFile(absolutePath, fileName);
    },
    [repoPath, onOpenFile],
  );

  // Git 操作失败弹窗：后端会带回 git 的完整输出，空消息时兜底提示，
  // 保证用户始终能看到失败原因。
  const reportGitError = useCallback(
    (title: string, message: string) => {
      setOperationError({
        title,
        message: message || t("git.operationFailedGeneric"),
      });
    },
    [t],
  );

  // 文件级操作（暂存/取消暂存/放弃）统一处理：失败展示 git 原文，无论成败都刷新（可能部分生效）。
  const runFileAction = useCallback(
    (
      action: "stage" | "unstage" | "stageAll" | "unstageAll" | "discard",
      failedTitle: string,
      task: () => Promise<GitStageResult>,
    ) => {
      setActionInProgress(action);
      task()
        .then((result) => {
          if (result.success) {
            setSelectedPaths(new Set());
          } else {
            reportGitError(failedTitle, result.message);
          }
        })
        .catch((err: unknown) => {
          reportGitError(
            failedTitle,
            err instanceof Error ? err.message : String(err),
          );
        })
        .finally(() => {
          setActionInProgress(null);
          refresh();
        });
    },
    [refresh, reportGitError],
  );

  const handleStageToggle = useCallback(
    (files: GitFileStatus[], section: "staged" | "unstaged") => {
      if (!repoPath || files.length === 0) {
        return;
      }
      const paths = files.map((f) => f.path);
      if (section === "staged") {
        runFileAction("unstage", t("git.unstageFailed"), () =>
          window.snow.gitUnstage(repoPath, paths),
        );
      } else {
        runFileAction("stage", t("git.stageFailed"), () =>
          window.snow.gitStage(repoPath, paths),
        );
      }
    },
    [repoPath, runFileAction, t],
  );

  const handleStageAll = useCallback(() => {
    if (!repoPath) {
      return;
    }
    runFileAction("stageAll", t("git.stageFailed"), () =>
      window.snow.gitStageAll(repoPath),
    );
  }, [repoPath, runFileAction, t]);

  const handleUnstageAll = useCallback(() => {
    if (!repoPath) {
      return;
    }
    runFileAction("unstageAll", t("git.unstageFailed"), () =>
      window.snow.gitUnstageAll(repoPath),
    );
  }, [repoPath, runFileAction, t]);

  // 快捷键事件（由全局快捷键桥转发）：仅当前面板激活且仓库可用时响应。
  const shortcutHandlerRef = useRef<(event: Event) => void>(() => {});
  shortcutHandlerRef.current = (event: Event): void => {
    if (!active || !repoPath) return;
    const detail = (event as CustomEvent<unknown>).detail;
    if (detail === "stageAll") {
      handleStageAll();
    } else if (detail === "refresh") {
      handleRefresh();
    } else if (detail === "commit") {
      commitBtnRef.current?.click();
    }
  };
  useEffect(() => {
    const onShortcut = (event: Event): void =>
      shortcutHandlerRef.current(event);
    window.addEventListener("snow:git-shortcut", onShortcut);
    return () => window.removeEventListener("snow:git-shortcut", onShortcut);
  }, []);

  const runCommit = useCallback(
    (
      message: string,
      pushAfterCommit: boolean,
      targetRemote: string,
      targetBranch: string,
      targetSetUpstream: boolean,
    ): void => {
      if (!repoPath || !message.trim()) return;
      setActionInProgress("commit");
      let committed = false;
      void (async () => {
        try {
          const commitResult = await window.snow.gitCommit(repoPath, message);
          if (!commitResult.success) {
            reportGitError(t("git.commitFailed"), commitResult.message);
            return;
          }
          committed = true;
          applyCommitMessage(repoPath, "");
          commitPendingRef.current = true;
          // 主动提交：显式广播，不依赖 status 刷新是否成功；提交图回到顶部。
          notifyGitRepoUpdated(repoPath, { revealNewCommits: true });
          refresh();
          if (!pushAfterCommit) return;

          setActionInProgress("push");
          const pushResult = await window.snow.gitPush(
            repoPath,
            targetRemote || undefined,
            targetBranch || undefined,
            targetSetUpstream,
          );
          if (pushResult.success) {
            // 推送移动远端跟踪分支，refresh 即广播刷新提交图。
            notifyGitRepoUpdated(repoPath);
            refresh();
            loadRemotes();
          } else {
            reportGitError(t("git.pushFailed"), pushResult.message);
          }
        } catch (err: unknown) {
          reportGitError(
            committed ? t("git.pushFailed") : t("git.commitFailed"),
            err instanceof Error ? err.message : String(err),
          );
        } finally {
          setActionInProgress(null);
        }
      })();
    },
    [repoPath, refresh, loadRemotes, t, reportGitError],
  );

  const handleCommit = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      const message = displayedCommitMessage;
      if (!repoPath || !message.trim()) return;
      const branch = status?.currentBranch ?? "";
      if (commitMode === "commitAndPush") {
        if (remotesLoaded && remotes.length === 0) {
          reportGitError(t("git.pushFailed"), t("git.noRemote"));
          return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        const trackingRemote = status?.upstream?.split("/", 1)[0] ?? "";
        const shouldSetUpstream =
          !status?.upstream || trackingRemote !== selectedRemote;
        setSetUpstream(shouldSetUpstream);
        if (!confirmPullPush && remotesLoaded && remotes.length <= 1) {
          runCommit(message, true, selectedRemote, branch, shouldSetUpstream);
        } else {
          setPushBranchDraft(branch);
          setGitActionConfirm({
            action: "commitAndPush",
            anchor: { left: rect.left, right: rect.right, bottom: rect.bottom },
            commitMessage: message,
            branch,
            remote: selectedRemote,
          });
        }
        return;
      }
      runCommit(message, false, "", branch, false);
    },
    [
      repoPath,
      displayedCommitMessage,
      status?.currentBranch,
      commitMode,
      selectedRemote,
      status?.upstream,
      confirmPullPush,
      remotes.length,
      remotesLoaded,
      setUpstream,
      setSetUpstream,
      setPushBranchDraft,
      setGitActionConfirm,
      runCommit,
      reportGitError,
      t,
    ],
  );

  const handlePush = useCallback(
    (
      overrideRemote?: string,
      overrideSetUpstream?: boolean,
      branchOverride?: string,
    ) => {
      if (!repoPath) return;
      const targetRemote = overrideRemote ?? selectedRemote;
      const targetSetUpstream = overrideSetUpstream ?? setUpstream;
      const targetBranch = branchOverride ?? status?.currentBranch ?? "";
      setActionInProgress("push");
      void window.snow
        .gitPush(
          repoPath,
          targetRemote || undefined,
          targetBranch || undefined,
          targetSetUpstream,
        )
        .then((result) => {
          if (result.success) {
            // 推送移动远端跟踪分支，refresh 即广播刷新提交图。
            notifyGitRepoUpdated(repoPath);
            refresh();
            loadRemotes();
          } else {
            reportGitError(t("git.pushFailed"), result.message);
          }
        })
        .catch((err: unknown) => {
          reportGitError(
            t("git.pushFailed"),
            err instanceof Error ? err.message : String(err),
          );
        })
        .finally(() => setActionInProgress(null));
    },
    [
      repoPath,
      selectedRemote,
      setUpstream,
      status?.currentBranch,
      refresh,
      loadRemotes,
      t,
      reportGitError,
    ],
  );

  const handlePull = useCallback(
    (overrideRemote?: string) => {
      if (!repoPath) return;
      const targetRemote = overrideRemote ?? selectedRemote;
      const targetBranch = status?.currentBranch ?? "";
      setActionInProgress("pull");
      void window.snow
        .gitPullWithStrategy(
          repoPath,
          targetRemote || undefined,
          targetBranch || undefined,
          pullStrategy,
        )
        .then((result) => {
          if (result.success) {
            // 拉取可能带入新提交：显式广播并回到最新提交。
            notifyGitRepoUpdated(repoPath, { revealNewCommits: true });
            refresh();
            loadRemotes();
          } else {
            reportGitError(t("git.pullFailed"), result.message);
          }
        })
        .catch((err: unknown) => {
          reportGitError(
            t("git.pullFailed"),
            err instanceof Error ? err.message : String(err),
          );
        })
        .finally(() => setActionInProgress(null));
    },
    [
      repoPath,
      selectedRemote,
      status?.currentBranch,
      pullStrategy,
      refresh,
      loadRemotes,
      t,
      reportGitError,
    ],
  );

  // 选择拉取策略：写入 localStorage 与 state，不立即拉取。
  const handleSelectPullStrategy = useCallback(
    (strategy: PullStrategy): void => {
      setActionsContextMenu(null);
      setPullStrategy(strategy);
      if (!repoPath) return;
      try {
        localStorage.setItem(
          `${PULL_STRATEGY_KEY_PREFIX}${repoPath}`,
          strategy,
        );
      } catch {
        // localStorage 不可用时仅本次会话生效
      }
    },
    [repoPath],
  );

  // 强制推送：二次确认后执行 --force-with-lease。
  const handleForcePushConfirm = useCallback(() => {
    setForcePushOpen(false);
    if (!repoPath) return;
    if (remotesLoaded && remotes.length === 0) {
      reportGitError(t("git.pushFailed"), t("git.noRemote"));
      return;
    }
    const targetRemote = selectedRemote || "";
    const targetBranch = status?.currentBranch ?? "";
    setActionInProgress("push");
    void window.snow
      .gitForcePush(
        repoPath,
        targetRemote || undefined,
        targetBranch || undefined,
      )
      .then((result) => {
        if (result.success) {
          notifyGitRepoUpdated(repoPath);
          refresh();
          loadRemotes();
        } else {
          reportGitError(
            t("git.forcePushFailed", { defaultValue: "强制推送失败" }),
            result.message,
          );
        }
      })
      .catch((err: unknown) => {
        reportGitError(
          t("git.forcePushFailed", { defaultValue: "强制推送失败" }),
          err instanceof Error ? err.message : String(err),
        );
      })
      .finally(() => setActionInProgress(null));
  }, [
    repoPath,
    remotesLoaded,
    remotes.length,
    selectedRemote,
    status?.currentBranch,
    refresh,
    loadRemotes,
    t,
    reportGitError,
  ]);

  // Always confirm when multiple remotes exist; the selected destination is captured and reused.
  const requestGitAction = useCallback(
    (
      action: "pull" | "push" | "commitAndPush",
      anchor: GitConfirmAnchor,
      overrideRemote?: string,
      commitMessage?: string,
      branch?: string,
    ) => {
      const targetRemote = overrideRemote ?? selectedRemote;
      if (overrideRemote !== undefined && repoPath) {
        setManualRemoteOverrides((previous) =>
          new Map(previous).set(repoPath, overrideRemote),
        );
      }
      const trackingRemote = status?.upstream?.split("/", 1)[0] ?? "";
      const shouldSetUpstream =
        !status?.upstream || trackingRemote !== targetRemote;
      setSetUpstream(shouldSetUpstream);
      if (!confirmPullPush && remotesLoaded && remotes.length <= 1) {
        if (action === "pull") handlePull(targetRemote);
        else if (action === "push") handlePush(targetRemote, shouldSetUpstream);
        else
          runCommit(
            commitMessage ?? "",
            true,
            targetRemote,
            branch ?? status?.currentBranch ?? "",
            shouldSetUpstream,
          );
        return;
      }
      setPushBranchDraft(status?.currentBranch ?? branch ?? "");
      setGitActionConfirm({
        action,
        anchor,
        branch,
        commitMessage,
        remote: targetRemote,
      });
    },
    [
      confirmPullPush,
      remotes.length,
      remotesLoaded,
      selectedRemote,
      repoPath,
      status?.upstream,
      status?.currentBranch,
      handlePull,
      handlePush,
      runCommit,
    ],
  );

  const handleConfirmGitAction = useCallback(() => {
    const pending = gitActionConfirm;
    if (!pending) return;
    setGitActionConfirm(null);
    if (
      pending.action === "commitAndPush" &&
      remotesLoaded &&
      remotes.length === 0
    ) {
      reportGitError(t("git.pushFailed"), t("git.noRemote"));
      return;
    }
    const targetRemote = selectedRemote || pending.remote || "";
    if (pending.action === "pull") {
      handlePull(targetRemote);
    } else if (pending.action === "push") {
      handlePush(
        targetRemote,
        setUpstream,
        pushBranchDraft.trim() || undefined,
      );
    } else {
      runCommit(
        pending.commitMessage ?? "",
        true,
        targetRemote,
        pushBranchDraft.trim() || pending.branch || "",
        setUpstream,
      );
    }
  }, [
    gitActionConfirm,
    remotesLoaded,
    remotes.length,
    selectedRemote,
    setUpstream,
    pushBranchDraft,
    handlePull,
    handlePush,
    runCommit,
    reportGitError,
    t,
  ]);

  const handleSelectConfirmRemote = useCallback(
    (remote: string): void => {
      if (repoPath) {
        setManualRemoteOverrides((previous) =>
          new Map(previous).set(repoPath, remote),
        );
      }
      const trackingRemote = status?.upstream?.split("/", 1)[0] ?? "";
      setSetUpstream(!status?.upstream || trackingRemote !== remote);
    },
    [repoPath, status?.upstream],
  );

  const handleCancelGitAction = useCallback(() => {
    setGitActionConfirm(null);
  }, []);

  const handleDiscardRequest = useCallback((files: GitFileStatus[]) => {
    if (files.length === 0) {
      return;
    }
    setDiscardTarget(files);
  }, []);

  const handleDiscardConfirm = useCallback(() => {
    if (!repoPath || discardTarget.length === 0) {
      return;
    }
    const paths = discardTarget.map((f) => f.path);
    setDiscardTarget([]);
    runFileAction("discard", t("git.discardFailed"), () =>
      window.snow.gitDiscardChanges(repoPath, paths),
    );
  }, [repoPath, discardTarget, runFileAction, t]);

  const handleDiscardCancel = useCallback(() => {
    setDiscardTarget([]);
  }, []);

  const handleDiscardAllRequest = useCallback((anchor: GitConfirmAnchor) => {
    setDiscardAllAnchor(anchor);
  }, []);

  const handleDiscardAllCancel = useCallback(() => {
    setDiscardAllAnchor(null);
  }, []);

  // 放弃变更区全部修改：未跟踪文件由后端 git clean 删除，其余恢复到 HEAD。
  const handleDiscardAllConfirm = useCallback(() => {
    setDiscardAllAnchor(null);
    if (!repoPath || !status) {
      return;
    }
    const paths = status.files
      .filter(
        (f) =>
          f.workdirStatus === "?" ||
          (f.workdirStatus !== " " && f.workdirStatus !== ""),
      )
      .map((f) => f.path);
    if (paths.length === 0) {
      return;
    }
    runFileAction("discard", t("git.discardFailed"), () =>
      window.snow.gitDiscardChanges(repoPath, paths),
    );
  }, [repoPath, status, runFileAction, t]);

  const handleDismissError = useCallback(() => {
    setOperationError(null);
  }, []);

  /** 顶部操作区（刷新/拉取/推送等图标）右键菜单。 */
  const buildActionsMenuItems = (): ContextMenuItem[] => {
    const busy = actionInProgress !== null;
    const repoBase = repoPath ?? "";
    return [
      {
        id: "refresh",
        label: t("git.refresh"),
        icon: <RefreshCw size={13} strokeWidth={1.8} />,
        disabled: busy || isRefreshing,
        onClick: () => {
          setActionsContextMenu(null);
          handleRefresh();
        },
      },
      ...(remotes.length > 1
        ? remotes.map((r) => ({
            id: `pull-${r.name}`,
            label: `${t("git.pull")} (${r.name})`,
            icon: <ArrowDownToLine size={13} strokeWidth={1.8} />,
            disabled: busy,
            onClick: () => {
              const anchorX = actionsContextMenu?.x ?? 0;
              const anchorY = actionsContextMenu?.y ?? 0;
              setActionsContextMenu(null);
              requestGitAction(
                "pull",
                { left: anchorX, right: anchorX, bottom: anchorY },
                r.name,
              );
            },
          }))
        : [
            {
              id: "pull",
              label: t("git.pull"),
              icon: <ArrowDownToLine size={13} strokeWidth={1.8} />,
              disabled: busy,
              onClick: () => {
                const anchorX = actionsContextMenu?.x ?? 0;
                const anchorY = actionsContextMenu?.y ?? 0;
                setActionsContextMenu(null);
                requestGitAction("pull", {
                  left: anchorX,
                  right: anchorX,
                  bottom: anchorY,
                });
              },
            },
          ]),
      ...(remotes.length > 1
        ? remotes.map((r) => ({
            id: `push-${r.name}`,
            label: `${t("git.push")} → ${r.name}${
              selectedRemote === r.name
                ? ` (${t("git.currentRemote", { defaultValue: "current" })})`
                : ""
            }`,
            icon: <ArrowUpFromLine size={13} strokeWidth={1.8} />,
            disabled: busy,
            onClick: () => {
              const anchorX = actionsContextMenu?.x ?? 0;
              const anchorY = actionsContextMenu?.y ?? 0;
              setActionsContextMenu(null);
              requestGitAction(
                "push",
                { left: anchorX, right: anchorX, bottom: anchorY },
                r.name,
              );
            },
          }))
        : [
            {
              id: "push",
              label: t("git.push"),
              icon: <ArrowUpFromLine size={13} strokeWidth={1.8} />,
              disabled: busy,
              onClick: () => {
                const anchorX = actionsContextMenu?.x ?? 0;
                const anchorY = actionsContextMenu?.y ?? 0;
                setActionsContextMenu(null);
                requestGitAction("push", {
                  left: anchorX,
                  right: anchorX,
                  bottom: anchorY,
                });
              },
            },
          ]),
      {
        id: "force-push",
        separator: true,
        label: t("git.forcePushMenu", {
          defaultValue: "强制推送 (--force-with-lease)…",
        }),
        icon: <CloudUpload size={13} strokeWidth={1.8} />,
        danger: true,
        disabled: busy || !repoBase || (remotesLoaded && remotes.length === 0),
        onClick: () => {
          setActionsContextMenu(null);
          setForcePushOpen(true);
        },
      },
      {
        id: "pull-strategy",
        label: t("git.pullStrategy", { defaultValue: "拉取策略" }),
        icon: <GitMerge size={13} strokeWidth={1.8} />,
        children: [
          {
            id: "pull-strategy-merge",
            label: t("git.pullStrategyMerge", { defaultValue: "Merge" }),
            icon: renderCheckIcon(pullStrategy === "merge"),
            onClick: () => handleSelectPullStrategy("merge"),
          },
          {
            id: "pull-strategy-rebase",
            label: t("git.pullStrategyRebase", { defaultValue: "Rebase" }),
            icon: renderCheckIcon(pullStrategy === "rebase"),
            onClick: () => handleSelectPullStrategy("rebase"),
          },
          {
            id: "pull-strategy-ff-only",
            label: t("git.pullStrategyFfOnly", {
              defaultValue: "Fast-forward only",
            }),
            icon: renderCheckIcon(pullStrategy === "ff-only"),
            onClick: () => handleSelectPullStrategy("ff-only"),
          },
        ],
      },
      {
        id: "manage-remotes",
        separator: true,
        label: t("git.manageRemotes", { defaultValue: "管理远端…" }),
        icon: <Network size={13} strokeWidth={1.8} />,
        disabled: !repoBase,
        onClick: () => {
          setActionsContextMenu(null);
          setRemoteDialogOpen(true);
        },
      },
      {
        id: "reflog",
        label: t("git.reflog", { defaultValue: "操作历史 (Reflog)…" }),
        icon: <History size={13} strokeWidth={1.8} />,
        disabled: !repoBase,
        onClick: () => {
          setActionsContextMenu(null);
          setReflogOpen(true);
        },
      },
      {
        id: "ai-review-staged",
        label: t("git.aiReviewStaged", { defaultValue: "AI 审查暂存区" }),
        icon: <ScanSearch size={13} strokeWidth={1.8} />,
        disabled: busy || !repoBase || stagedFiles.length === 0,
        onClick: () => {
          setActionsContextMenu(null);
          requestOpenReviewPanel({ workDir: repoBase });
        },
      },
      {
        id: "copy-repo-path",
        separator: true,
        label: t("git.copyRepoPath", {
          defaultValue: "Copy Repository Path",
        }),
        icon: <Copy size={13} strokeWidth={1.8} />,
        disabled: !repoBase,
        onClick: () => {
          setActionsContextMenu(null);
          void window.snow.writeClipboardText(repoBase).catch(() => {
            // 剪贴板写入失败时静默忽略。
          });
        },
      },
      {
        id: "reveal-repo",
        label: t("git.revealInExplorer", {
          defaultValue: "Show in Explorer",
        }),
        icon: <FolderOpen size={13} strokeWidth={1.8} />,
        disabled: !repoBase,
        onClick: () => {
          setActionsContextMenu(null);
          void window.snow.showItemInFolder(repoBase).catch(() => {
            // 打开文件管理器失败时静默忽略。
          });
        },
      },
      ...(onOpenTerminal
        ? [
            {
              id: "open-terminal",
              label: t("git.openInTerminal", {
                defaultValue: "Open in Terminal",
              }),
              icon: <TerminalIcon size={13} strokeWidth={1.8} />,
              disabled: !repoBase,
              onClick: () => {
                setActionsContextMenu(null);
                onOpenTerminal(repoBase);
              },
            },
          ]
        : []),
    ];
  };

  const handleGenerateCommitMessage = useCallback(() => {
    // 生成绑定到发起时的仓库：同一仓库不重复生成；切换项目后旧仓库
    // 的生成在后台继续，结果只写入旧仓库的缓存。
    const targetRepo = repoPath;
    if (!targetRepo || commitMsgGenerations.has(targetRepo)) {
      return;
    }

    // 提交信息框里已填的内容作为生成偏好（如“用中文”）或草稿交给模型；
    // 读取后输入框立即清空，随后由流式结果填充。
    const hint = (commitMessageDrafts.get(targetRepo) ?? "").trim();

    startCommitMsgGeneration(targetRepo);
    applyCommitMessage(targetRepo, "");

    window.snow
      .generateCommitMessage(
        targetRepo,
        hint,
        (chunk) => {
          if (chunk.contentDelta) {
            const next =
              (commitMessageDrafts.get(targetRepo) ?? "") + chunk.contentDelta;
            applyCommitMessage(targetRepo, next);
          }
        },
        (streamId) => {
          commitMsgGenerations.set(targetRepo, streamId);
        },
      )
      .then((result) => {
        if (result.status === "error") {
          applyCommitMessage(targetRepo, "");
        } else if (result.content) {
          applyCommitMessage(targetRepo, result.content);
        }
      })
      .catch(() => {
        // 出错或取消：保留已流式生成的内容（已写入缓存），切回时可回显。
      })
      .finally(() => {
        endCommitMsgGeneration(targetRepo);
      });
  }, [repoPath]);

  const handleAbortCommitMessage = useCallback(() => {
    const repo = currentRepoRef.current;
    if (!repo) {
      return;
    }
    const streamId = commitMsgGenerations.get(repo);
    if (streamId) {
      void window.snow.abortCommitMessage(streamId);
    }
  }, []);

  // 分区列表按 status 记忆：输入提交信息等无关重渲染不重建上万条的数组，
  // 文件列表的树结构与虚拟行也因此保持稳定。
  const { stagedFiles, unstagedFiles } = useMemo(() => {
    const files = status?.files ?? [];
    return {
      stagedFiles: files.filter(
        (f) =>
          f.indexStatus !== " " &&
          f.indexStatus !== "?" &&
          f.indexStatus !== "",
      ),
      unstagedFiles: files.filter(
        (f) =>
          f.workdirStatus === "?" ||
          (f.workdirStatus !== " " && f.workdirStatus !== ""),
      ),
    };
  }, [status]);

  // 提交规范提示：开启设置且输入非空时给出非阻断提示。
  const conventionHint = useMemo(() => {
    if (!conventionCheck) return null;
    if (!displayedCommitMessage.trim()) return null;
    return commitConventionHint(displayedCommitMessage);
  }, [conventionCheck, displayedCommitMessage]);

  // 冲突文件路径：供冲突解决对话框使用。
  const conflictedPaths = useMemo(
    () => getConflictedFiles(status?.files ?? []).map((f) => f.path),
    [status],
  );

  if (!repoPath) {
    return (
      <div className="git-control">
        <div className="git-control-empty">{t("git.noWorkspaceDirectory")}</div>
      </div>
    );
  }

  if (isLoading && !status) {
    return (
      <div className="git-control">
        <div className="git-control-loading">{t("git.loadingStatus")}</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="git-control">
        <div className="git-control-error">{t(error)}</div>
      </div>
    );
  }

  if (!status || !status.isRepo) {
    return (
      <div className="git-control">
        <div className="git-control-empty">{t("git.notARepo")}</div>
      </div>
    );
  }

  const refreshLabel = t("git.refresh");
  const fetchLabel = t("git.fetch", { defaultValue: "获取" });
  const pullLabel =
    status.behind > 0
      ? t("git.pullBehind", { values: { count: status.behind } })
      : t("git.pull");
  const pushLabel = t("git.push");
  const fileViewModeLabel =
    fileViewMode === "tree"
      ? t("git.showAsList", { defaultValue: "Show as List" })
      : t("git.showAsTree", { defaultValue: "Show as Tree" });

  return (
    <div className="git-control">
      <div className="git-control-top">
        {opState &&
          (opState.operation !== "none" || opState.conflictedCount > 0) && (
            <ConflictBanner
              repoPath={repoPath}
              state={opState}
              onRefresh={refresh}
              onOpenResolver={() => setResolverOpen(true)}
            />
          )}
        {repos && repos.length > 1 && onRepoSelect && (
          <div className="git-repo-selector-bar">
            <RepoSelector
              repos={repos}
              selectedRepoPath={repoPath ?? null}
              onSelect={onRepoSelect}
              onOpenTerminal={onOpenTerminal}
            />
          </div>
        )}
        <div className="git-control-header">
          <div className="git-commit-input-wrapper">
            <textarea
              ref={commitInputRef}
              className={`git-commit-input${
                isGeneratingCommitMsg ? " is-generating" : ""
              }`}
              placeholder={t("git.commitMessagePlaceholder")}
              value={displayedCommitMessage}
              onChange={(e) => applyCommitMessage(repoPath, e.target.value)}
              readOnly={isGeneratingCommitMsg}
              rows={1}
            />
            <div className="git-commit-input-actions">
              <Tooltip
                content={
                  isGeneratingCommitMsg
                    ? t("chatInput.stopGeneration")
                    : t("git.aiCommitHint")
                }
              >
                <button
                  type="button"
                  className="git-commit-btn git-ai-commit-btn"
                  onClick={
                    isGeneratingCommitMsg
                      ? handleAbortCommitMessage
                      : handleGenerateCommitMessage
                  }
                  disabled={
                    !isGeneratingCommitMsg &&
                    (actionInProgress !== null || stagedFiles.length === 0)
                  }
                >
                  {isGeneratingCommitMsg ? (
                    <Square size={14} strokeWidth={1.8} />
                  ) : (
                    <Sparkles size={14} strokeWidth={1.8} />
                  )}
                </button>
              </Tooltip>
              <Tooltip
                content={t("git.aiReviewStaged", {
                  defaultValue: "AI 审查暂存区",
                })}
              >
                <button
                  type="button"
                  className="git-commit-btn git-ai-commit-btn"
                  onClick={() =>
                    requestOpenReviewPanel({ workDir: repoPath })
                  }
                  disabled={
                    actionInProgress !== null || stagedFiles.length === 0
                  }
                  aria-label={t("git.aiReviewStaged", {
                    defaultValue: "AI 审查暂存区",
                  })}
                >
                  <ScanSearch size={14} strokeWidth={1.8} />
                </button>
              </Tooltip>
            </div>
          </div>
          <div className="git-commit-split-btn">
            <button
              type="button"
              ref={commitBtnRef}
              className="git-commit-btn"
              onClick={handleCommit}
              disabled={
                actionInProgress !== null ||
                isGeneratingCommitMsg ||
                !displayedCommitMessage.trim() ||
                stagedFiles.length === 0
              }
            >
              {actionInProgress === "commit" ? (
                <Loader2 size={14} strokeWidth={1.8} className="spin" />
              ) : (
                <GitCommitHorizontal size={14} strokeWidth={1.8} />
              )}
              <span>
                {commitMode === "commitAndPush"
                  ? t("git.commitAndPush")
                  : t("git.commit")}
              </span>
            </button>
            <button
              type="button"
              className="git-commit-mode-toggle"
              onClick={(e) => {
                e.stopPropagation();
                setCommitModeMenu({ x: e.clientX, y: e.clientY });
              }}
              disabled={actionInProgress !== null || isGeneratingCommitMsg}
              title={t("git.commitMode")}
            >
              <ChevronDown size={14} strokeWidth={1.8} />
            </button>
          </div>
          <div
            className="git-control-actions"
            onContextMenu={(e) => {
              e.preventDefault();
              setActionsContextMenu({ x: e.clientX, y: e.clientY });
            }}
          >
            <Tooltip content={refreshLabel}>
              <button
                type="button"
                className="icon-btn git-action-btn"
                onClick={handleRefresh}
                disabled={actionInProgress !== null || isRefreshing}
                aria-label={refreshLabel}
              >
                {isRefreshing ? (
                  <Loader2 size={14} strokeWidth={1.8} className="spin" />
                ) : (
                  <RefreshCw size={14} strokeWidth={1.8} />
                )}
              </button>
            </Tooltip>
            <Tooltip content={fetchLabel}>
              <button
                type="button"
                className="icon-btn git-action-btn"
                onClick={handleFetch}
                disabled={actionInProgress !== null || isFetching}
                aria-label={fetchLabel}
              >
                {isFetching ? (
                  <Loader2 size={14} strokeWidth={1.8} className="spin" />
                ) : (
                  <CloudDownload size={14} strokeWidth={1.8} />
                )}
              </button>
            </Tooltip>
            <Tooltip content={pullLabel}>
              <button
                type="button"
                className="icon-btn git-action-btn"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  requestGitAction("pull", {
                    left: rect.left,
                    right: rect.right,
                    bottom: rect.bottom,
                  });
                }}
                disabled={actionInProgress !== null}
                aria-label={pullLabel}
              >
                {actionInProgress === "pull" ? (
                  <Loader2 size={14} strokeWidth={1.8} className="spin" />
                ) : (
                  <ArrowDownToLine size={14} strokeWidth={1.8} />
                )}
                {status.behind > 0 && (
                  <span className="git-pull-badge" aria-hidden="true" />
                )}
              </button>
            </Tooltip>
            <Tooltip content={pushLabel}>
              <button
                type="button"
                className="icon-btn git-action-btn"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  requestGitAction("push", {
                    left: rect.left,
                    right: rect.right,
                    bottom: rect.bottom,
                  });
                }}
                disabled={actionInProgress !== null}
                aria-label={pushLabel}
              >
                {actionInProgress === "push" ? (
                  <Loader2 size={14} strokeWidth={1.8} className="spin" />
                ) : (
                  <ArrowUpFromLine size={14} strokeWidth={1.8} />
                )}
              </button>
            </Tooltip>
            <Tooltip content={fileViewModeLabel}>
              <button
                type="button"
                className={`icon-btn git-action-btn${
                  fileViewMode === "tree" ? " active" : ""
                }`}
                onClick={handleToggleFileViewMode}
                aria-label={fileViewModeLabel}
              >
                {fileViewMode === "tree" ? (
                  <List size={14} strokeWidth={1.8} />
                ) : (
                  <FolderTree size={14} strokeWidth={1.8} />
                )}
              </button>
            </Tooltip>
          </div>
        </div>

        {conventionHint && (
          <div className="git-commit-convention-hint" role="note">
            {conventionHint}
          </div>
        )}

        {fetchNotice && (
          <div
            className={`git-fetch-notice${
              fetchNotice.tone === "error" ? " is-error" : ""
            }`}
            role="status"
            aria-live="polite"
          >
            <span className="git-fetch-notice-text">{fetchNotice.message}</span>
            <button
              type="button"
              className="git-fetch-notice-close"
              onClick={() => setFetchNotice(null)}
              aria-label={t("common.close", { defaultValue: "关闭" })}
            >
              <X size={12} strokeWidth={1.8} />
            </button>
          </div>
        )}

        {(status.ahead > 0 || status.behind > 0) && (
          <div className="git-sync-status">
            {status.ahead > 0 && (
              <span className="git-sync-ahead">
                {t("git.ahead", { values: { count: status.ahead } })}
              </span>
            )}
            {status.behind > 0 && (
              <span className="git-sync-behind">
                {t("git.behind", { values: { count: status.behind } })}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="git-control-scroll" ref={scrollRef}>
        <GitFileList
          repoPath={repoPath}
          files={stagedFiles}
          diffStats={diffStats}
          section="staged"
          scrollRef={scrollRef}
          selectedPaths={selectedPaths}
          actionInProgress={actionInProgress}
          viewMode={fileViewMode}
          onFileSelect={handleFileSelect}
          onFileOpenDiff={handleFileDiffOpen}
          onStageToggle={handleStageToggle}
          onUnstageAll={handleUnstageAll}
          onOpenFile={handleOpenFile}
          onOpenTerminal={onOpenTerminal}
        />

        <GitFileList
          repoPath={repoPath}
          files={unstagedFiles}
          diffStats={diffStats}
          section="unstaged"
          scrollRef={scrollRef}
          selectedPaths={selectedPaths}
          actionInProgress={actionInProgress}
          viewMode={fileViewMode}
          onFileSelect={handleFileSelect}
          onFileOpenDiff={handleFileDiffOpen}
          onStageToggle={handleStageToggle}
          onStageAll={handleStageAll}
          onDiscardAll={handleDiscardAllRequest}
          onDiscard={handleDiscardRequest}
          onOpenFile={handleOpenFile}
          onOpenTerminal={onOpenTerminal}
        />

        <StashPanel repoPath={repoPath} onRefresh={refresh} />
      </div>

      <ConfirmDialog
        open={discardTarget.length > 0}
        title={t("git.discardTitle")}
        message={t("git.discardConfirm", {
          values: { count: discardTarget.length },
        })}
        confirmLabel={t("git.discardConfirmBtn")}
        cancelLabel={t("git.discardCancelBtn")}
        onConfirm={handleDiscardConfirm}
        onCancel={handleDiscardCancel}
      />

      {discardAllAnchor && (
        <GitConfirmBubble
          anchor={discardAllAnchor}
          message={t("git.discardAllConfirm", {
            values: { count: discardableCount },
          })}
          confirmLabel={t("git.discardConfirmBtn")}
          cancelLabel={t("common.cancel")}
          onConfirm={handleDiscardAllConfirm}
          onCancel={handleDiscardAllCancel}
          width={200}
          danger
          confirmDisabled={actionInProgress !== null}
        />
      )}

      {actionsContextMenu && (
        <ContextMenu
          x={actionsContextMenu.x}
          y={actionsContextMenu.y}
          items={buildActionsMenuItems()}
          onClose={() => setActionsContextMenu(null)}
        />
      )}

      {commitModeMenu && (
        <ContextMenu
          x={commitModeMenu.x}
          y={commitModeMenu.y}
          items={[
            {
              id: "mode-commit",
              label: t("git.commit"),
              icon: (
                <Check
                  size={13}
                  strokeWidth={1.8}
                  style={
                    commitMode === "commit"
                      ? undefined
                      : { visibility: "hidden" }
                  }
                />
              ),
              onClick: () => handleSelectCommitMode("commit"),
            },
            {
              id: "mode-commit-and-push",
              label: t("git.commitAndPush"),
              icon: (
                <Check
                  size={13}
                  strokeWidth={1.8}
                  style={
                    commitMode === "commitAndPush"
                      ? undefined
                      : { visibility: "hidden" }
                  }
                />
              ),
              onClick: () => handleSelectCommitMode("commitAndPush"),
            },
          ]}
          onClose={() => setCommitModeMenu(null)}
        />
      )}

      {gitActionConfirm && (
        <GitConfirmBubble
          anchor={gitActionConfirm.anchor}
          message={
            gitActionConfirm.action === "commitAndPush"
              ? t("git.confirmCommitAndPush")
              : gitActionConfirm.action === "pull"
                ? remotes.length > 1
                  ? t("git.confirmPullFromRemote")
                  : t("git.confirmPull")
                : remotes.length > 1
                  ? t("git.confirmPushToRemote")
                  : t("git.confirmPush")
          }
          confirmLabel={
            gitActionConfirm.action === "pull"
              ? t("git.confirmPullBtn")
              : t("git.confirmPushBtn")
          }
          cancelLabel={t("common.cancel")}
          onConfirm={handleConfirmGitAction}
          onCancel={handleCancelGitAction}
          remotes={remotes}
          selectedRemote={selectedRemote}
          onSelectRemote={handleSelectConfirmRemote}
          remoteLabel={t("git.targetRemote")}
          showBranchInput={gitActionConfirm.action !== "pull"}
          branchValue={pushBranchDraft}
          onBranchChange={setPushBranchDraft}
          branchLabel={t("git.pushTargetBranch", {
            defaultValue: "推送目标分支",
          })}
          showSetUpstreamOption={gitActionConfirm.action !== "pull"}
          setUpstream={setUpstream}
          onToggleSetUpstream={setSetUpstream}
          setUpstreamLabel={t("git.setUpstreamLabel")}
          confirmDisabled={!remotesLoaded || actionInProgress !== null}
        />
      )}

      <ConfirmDialog
        open={operationError !== null}
        variant="danger"
        title={operationError?.title ?? ""}
        message={operationError?.message ?? ""}
        confirmLabel={t("git.errorDismiss")}
        onConfirm={handleDismissError}
        onCancel={handleDismissError}
      />

      <ConflictResolverDialog
        open={resolverOpen}
        repoPath={repoPath}
        filePaths={conflictedPaths}
        onClose={() => setResolverOpen(false)}
        onResolved={() => {
          refresh();
        }}
        onOpenFile={(abs) => onOpenFile?.(abs, abs.split("/").pop() ?? abs)}
      />

      <RemoteManagerDialog
        open={remoteDialogOpen}
        repoPath={repoPath}
        onClose={() => setRemoteDialogOpen(false)}
        onChanged={() => {
          loadRemotes();
          refresh();
        }}
      />

      <ReflogDialog
        open={reflogOpen}
        repoPath={repoPath}
        onClose={() => setReflogOpen(false)}
        onDone={() => {
          refresh();
        }}
      />

      <ConfirmDialog
        open={forcePushOpen}
        variant="danger"
        title={t("git.forcePushTitle", { defaultValue: "强制推送" })}
        message={t("git.forcePushConfirm", {
          defaultValue:
            "将使用 --force-with-lease 强制推送 {{branch}} 到 {{remote}}，可能覆盖远端提交历史。",
          values: {
            branch: status.currentBranch || "HEAD",
            remote: selectedRemote || "origin",
          },
        })}
        confirmLabel={t("git.forcePushConfirmBtn", {
          defaultValue: "强制推送",
        })}
        cancelLabel={t("common.cancel", { defaultValue: "取消" })}
        onConfirm={handleForcePushConfirm}
        onCancel={() => setForcePushOpen(false)}
        confirmDisabled={actionInProgress !== null}
      />
    </div>
  );
};
