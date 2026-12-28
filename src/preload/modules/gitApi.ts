import { ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  ConversationWorktreeInfo,
  GitWorktreeInfo,
  GitBlameLine,
  GitBranch,
  GitBranchDivergence,
  GitCheckoutResult,
  GitCiStatus,
  GitCommitFile,
  GitCommitSignature,
  GitCommitStat,
  GitCommitResult,
  GitDiffResult,
  GitFetchSummary,
  GitFileContentResult,
  GitFileDiffStat,
  GitHeadInfo,
  GitIdentity,
  GitLogEntry,
  GitLogFilter,
  GitOperationState,
  GitPrCreateInput,
  GitPrCreateResult,
  GitPrForBranchResult,
  GitPrListResult,
  GitPushPullResult,
  GitReflogEntry,
  GitRemoteInfo,
  GitRepoInfo,
  GitStashEntry,
  GitStageResult,
  GitStatusResult,
  GitTagInfo,
  GitWorktree,
  RebaseStep,
  ResponsesApiResult,
  ResponsesApiStreamChunk,
} from "../types";

const GIT_COMMIT_MSG_CHUNK_CHANNEL = "git:commit-msg:chunk";
const GIT_AI_ASSIST_CHUNK_CHANNEL = "git:ai-assist:chunk";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const createCommitMsgStreamId = (): string =>
  `commit-msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const normalizeStreamChunk = (
  value: unknown,
): ResponsesApiStreamChunk | null => {
  if (!isRecord(value)) {
    return null;
  }

  return {
    contentDelta:
      typeof value.contentDelta === "string" ? value.contentDelta : "",
    thinkingDelta:
      typeof value.thinkingDelta === "string" ? value.thinkingDelta : "",
    content: typeof value.content === "string" ? value.content : "",
    thinking: typeof value.thinking === "string" ? value.thinking : "",
    retrying: typeof value.retrying === "boolean" ? value.retrying : false,
    retryAttempt:
      typeof value.retryAttempt === "number" ? value.retryAttempt : null,
    retryError: typeof value.retryError === "string" ? value.retryError : null,
    retryBackoffMs:
      typeof value.retryBackoffMs === "number" ? value.retryBackoffMs : null,
    streamTokenCount:
      typeof value.streamTokenCount === "number" ? value.streamTokenCount : 0,
    thinkingTokenCount:
      typeof value.thinkingTokenCount === "number"
        ? value.thinkingTokenCount
        : 0,
    thinkingDurationMs:
      typeof value.thinkingDurationMs === "number"
        ? value.thinkingDurationMs
        : 0,
    elapsedMs: typeof value.elapsedMs === "number" ? value.elapsedMs : 0,
    ttftMs: typeof value.ttftMs === "number" ? value.ttftMs : 0,
  };
};

export const gitApi = {
  gitListWorktrees: (directoryId: string): Promise<GitWorktreeInfo[]> =>
    ipcRenderer.invoke("git:worktrees:list", directoryId),
  gitCreateWorktree: (
    directoryId: string,
    branchName: string,
    baseRef: string,
  ): Promise<GitWorktreeInfo> =>
    ipcRenderer.invoke(
      "git:worktrees:create",
      directoryId,
      branchName,
      baseRef,
    ),
  gitRemoveWorktree: (directoryId: string, worktreeId: string): Promise<void> =>
    ipcRenderer.invoke("git:worktrees:remove", directoryId, worktreeId),
  getConversationWorktree: (
    conversationId: string,
  ): Promise<GitWorktreeInfo | null> =>
    ipcRenderer.invoke("git:worktrees:get-conversation", conversationId),
  getConversationWorktrees: (
    conversationIds: string[],
  ): Promise<ConversationWorktreeInfo[]> =>
    ipcRenderer.invoke(
      "git:worktrees:list-conversation-bindings",
      conversationIds,
    ),
  setConversationWorktree: (
    conversationId: string,
    worktreeId: string | null,
  ): Promise<void> =>
    ipcRenderer.invoke(
      "git:worktrees:set-conversation",
      conversationId,
      worktreeId,
    ),
  gitStatus: (repoPath: string): Promise<GitStatusResult> =>
    ipcRenderer.invoke("git:status", repoPath),
  gitHead: (repoPath: string): Promise<GitHeadInfo> =>
    ipcRenderer.invoke("git:head", repoPath),
  startGitWatch: (repoPath: string): Promise<void> =>
    ipcRenderer.invoke("git:start-watch", repoPath),
  stopGitWatch: (repoPath: string): Promise<void> =>
    ipcRenderer.invoke("git:stop-watch", repoPath),
  onGitStatusChanged: (callback: (repoPath: string) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, repoPath: string): void => {
      callback(repoPath);
    };

    ipcRenderer.on("git:status-changed", handler);

    return () => {
      ipcRenderer.removeListener("git:status-changed", handler);
    };
  },
  gitManageBranch: (
    repoPath: string,
    action: "create" | "rename" | "delete",
    branch: string,
    name?: string,
    remote = false,
    force = false,
  ): Promise<GitCheckoutResult> =>
    ipcRenderer.invoke(
      "git:manage-branch",
      repoPath,
      action,
      branch,
      name,
      remote,
      force,
    ),
  gitBranches: (repoPath: string): Promise<GitBranch[]> =>
    ipcRenderer.invoke("git:branches", repoPath),
  gitIdentity: (repoPath: string): Promise<GitIdentity> =>
    ipcRenderer.invoke("git:identity", repoPath),
  gitWorktrees: (repoPath: string): Promise<GitWorktree[]> =>
    ipcRenderer.invoke("git:worktrees", repoPath),
  gitStage: (repoPath: string, filePaths: string[]): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:stage", repoPath, filePaths),
  gitUnstage: (
    repoPath: string,
    filePaths: string[],
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:unstage", repoPath, filePaths),
  gitStageAll: (repoPath: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:stage-all", repoPath),
  gitUnstageAll: (repoPath: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:unstage-all", repoPath),
  gitCommit: (repoPath: string, message: string): Promise<GitCommitResult> =>
    ipcRenderer.invoke("git:commit", repoPath, message),
  gitRemotes: (repoPath: string): Promise<GitRemoteInfo[]> =>
    ipcRenderer.invoke("git:remotes", repoPath),
  /** 按作者邮箱反查 GitHub 头像（邮箱 → 头像地址）；查不到的项不出现在结果中。 */
  gitAuthorAvatars: (
    remoteUrl: string | null,
    emails: string[],
  ): Promise<Record<string, string>> =>
    ipcRenderer.invoke("git:author-avatars", remoteUrl, emails),
  gitPush: (
    repoPath: string,
    remote?: string,
    branch?: string,
    setUpstream?: boolean,
  ): Promise<GitPushPullResult> =>
    ipcRenderer.invoke("git:push", repoPath, remote, branch, setUpstream),
  gitPull: (
    repoPath: string,
    remote?: string,
    branch?: string,
  ): Promise<GitPushPullResult> =>
    ipcRenderer.invoke("git:pull", repoPath, remote, branch),
  gitFetch: (repoPath: string): Promise<GitPushPullResult> =>
    ipcRenderer.invoke("git:fetch", repoPath),
  gitCheckout: (
    repoPath: string,
    branchName: string,
  ): Promise<GitCheckoutResult> =>
    ipcRenderer.invoke("git:checkout", repoPath, branchName),
  gitCreateBranch: (
    repoPath: string,
    branchName: string,
  ): Promise<GitCheckoutResult> =>
    ipcRenderer.invoke("git:create-branch", repoPath, branchName),
  gitFileDiff: (
    repoPath: string,
    filePath: string,
    staged: boolean,
  ): Promise<GitDiffResult> =>
    ipcRenderer.invoke("git:file-diff", repoPath, filePath, staged),
  gitFileContent: (
    repoPath: string,
    filePath: string,
    revision: string | null,
  ): Promise<GitFileContentResult> =>
    ipcRenderer.invoke("git:file-content", repoPath, filePath, revision),
  gitDiscardChanges: (
    repoPath: string,
    filePaths: string[],
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:discard", repoPath, filePaths),
  gitLog: (
    repoPath: string,
    skip: number,
    limit: number,
  ): Promise<GitLogEntry[]> =>
    ipcRenderer.invoke("git:log", repoPath, skip, limit),
  gitCommitStat: (repoPath: string, hash: string): Promise<GitCommitStat> =>
    ipcRenderer.invoke("git:commit-stat", repoPath, hash),
  gitCommitFiles: (repoPath: string, hash: string): Promise<GitCommitFile[]> =>
    ipcRenderer.invoke("git:commit-files", repoPath, hash),
  gitCommitDiff: (repoPath: string, hash: string): Promise<GitDiffResult> =>
    ipcRenderer.invoke("git:commit-diff", repoPath, hash),
  gitCommitFileDiff: (
    repoPath: string,
    hash: string,
    filePath: string,
  ): Promise<GitDiffResult> =>
    ipcRenderer.invoke("git:commit-file-diff", repoPath, hash, filePath),
  discoverGitRepos: (rootPath: string): Promise<GitRepoInfo[]> =>
    ipcRenderer.invoke("git:discover-repos", rootPath),
  getGitScanSettings: (): Promise<{
    maxDepth: number;
    ignoredFolders: string[];
    changeDebounceMs: number;
    remotePollIntervalMs: number;
    statusLimit: number;
    autoRefresh: boolean;
    confirmPullPush: boolean;
    commitConventionCheck: boolean;
  }> => ipcRenderer.invoke("git-settings:get"),
  setGitScanSettings: (value: {
    maxDepth: number;
    ignoredFolders: string[];
    changeDebounceMs: number;
    remotePollIntervalMs: number;
    statusLimit: number;
    autoRefresh: boolean;
    confirmPullPush: boolean;
    commitConventionCheck: boolean;
  }): Promise<{
    maxDepth: number;
    ignoredFolders: string[];
    changeDebounceMs: number;
    remotePollIntervalMs: number;
    statusLimit: number;
    autoRefresh: boolean;
    confirmPullPush: boolean;
    commitConventionCheck: boolean;
  }> => ipcRenderer.invoke("git-settings:set", value),
  generateCommitMessage: (
    repoPath: string,
    /** 提交信息框内容：作为生成偏好（语种/风格）或草稿传给模型。 */
    hint?: string,
    onChunk?: (chunk: ResponsesApiStreamChunk) => void,
    onStreamId?: (streamId: string) => void,
  ): Promise<ResponsesApiResult> => {
    const streamId = createCommitMsgStreamId();
    onStreamId?.(streamId);

    const handleChunk = (_event: IpcRendererEvent, payload: unknown): void => {
      if (!isRecord(payload) || payload.streamId !== streamId) {
        return;
      }

      const chunk = normalizeStreamChunk(payload.chunk);
      if (chunk) {
        onChunk?.(chunk);
      }
    };

    ipcRenderer.on(GIT_COMMIT_MSG_CHUNK_CHANNEL, handleChunk);

    return ipcRenderer
      .invoke("git:generate-commit-message", repoPath, streamId, hint ?? "")
      .finally(() => {
        ipcRenderer.removeListener(GIT_COMMIT_MSG_CHUNK_CHANNEL, handleChunk);
      });
  },
  abortCommitMessage: (streamId: string): Promise<boolean> =>
    ipcRenderer.invoke("chat:abort-response-stream", streamId),
  gitCherryPick: (repoPath: string, hash: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:cherry-pick", repoPath, hash),
  gitRevert: (
    repoPath: string,
    hash: string,
    mainline?: number,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:revert", repoPath, hash, mainline),
  gitReset: (
    repoPath: string,
    hash: string,
    mode: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:reset", repoPath, hash, mode),
  gitAmend: (repoPath: string, message?: string): Promise<GitCommitResult> =>
    ipcRenderer.invoke("git:amend", repoPath, message),
  gitMerge: (
    repoPath: string,
    refName: string,
    noFf: boolean,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:merge", repoPath, refName, noFf),
  gitRebase: (repoPath: string, onto: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:rebase", repoPath, onto),
  gitRebaseSequence: (
    repoPath: string,
    base: string,
    actions: RebaseStep[],
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:rebase-sequence", repoPath, base, actions),
  gitOperationState: (repoPath: string): Promise<GitOperationState> =>
    ipcRenderer.invoke("git:operation-state", repoPath),
  gitOperationContinue: (repoPath: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:operation-continue", repoPath),
  gitOperationAbort: (repoPath: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:operation-abort", repoPath),
  gitOperationSkip: (repoPath: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:operation-skip", repoPath),
  gitResolveConflict: (
    repoPath: string,
    filePath: string,
    strategy: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:resolve-conflict", repoPath, filePath, strategy),
  gitStashList: (repoPath: string): Promise<GitStashEntry[]> =>
    ipcRenderer.invoke("git:stash-list", repoPath),
  gitStashPush: (
    repoPath: string,
    message?: string,
    includeUntracked?: boolean,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:stash-push", repoPath, message, includeUntracked),
  gitStashApply: (repoPath: string, index: number): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:stash-apply", repoPath, index),
  gitStashPop: (repoPath: string, index: number): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:stash-pop", repoPath, index),
  gitStashDrop: (repoPath: string, index: number): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:stash-drop", repoPath, index),
  gitStashDiff: (repoPath: string, index: number): Promise<GitDiffResult> =>
    ipcRenderer.invoke("git:stash-diff", repoPath, index),
  gitTags: (repoPath: string): Promise<GitTagInfo[]> =>
    ipcRenderer.invoke("git:tags", repoPath),
  gitCreateTag: (
    repoPath: string,
    name: string,
    target?: string,
    message?: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:create-tag", repoPath, name, target, message),
  gitDeleteTag: (repoPath: string, name: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:delete-tag", repoPath, name),
  gitPushTag: (
    repoPath: string,
    remote: string,
    name: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:push-tag", repoPath, remote, name),
  gitDeleteRemoteTag: (
    repoPath: string,
    remote: string,
    name: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:delete-remote-tag", repoPath, remote, name),
  gitApplyPatch: (
    repoPath: string,
    patch: string,
    mode: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:apply-patch", repoPath, patch, mode),
  gitDiffStats: (repoPath: string): Promise<GitFileDiffStat[]> =>
    ipcRenderer.invoke("git:diff-stats", repoPath),
  gitAddToGitignore: (
    repoPath: string,
    paths: string[],
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:add-to-gitignore", repoPath, paths),
  gitForcePush: (
    repoPath: string,
    remote?: string,
    branch?: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:force-push", repoPath, remote, branch),
  gitPullWithStrategy: (
    repoPath: string,
    remote: string | undefined,
    branch: string | undefined,
    strategy: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke(
      "git:pull-with-strategy",
      repoPath,
      remote,
      branch,
      strategy,
    ),
  gitFetchSummary: (repoPath: string): Promise<GitFetchSummary> =>
    ipcRenderer.invoke("git:fetch-summary", repoPath),
  gitBranchDivergence: (repoPath: string): Promise<GitBranchDivergence[]> =>
    ipcRenderer.invoke("git:branch-divergence", repoPath),
  gitSetUpstream: (
    repoPath: string,
    branch: string,
    upstream: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:set-upstream", repoPath, branch, upstream),
  gitUnsetUpstream: (
    repoPath: string,
    branch: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:unset-upstream", repoPath, branch),
  gitDeleteRemoteBranch: (
    repoPath: string,
    remote: string,
    branch: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:delete-remote-branch", repoPath, remote, branch),
  gitRemoteAdd: (
    repoPath: string,
    name: string,
    url: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:remote-add", repoPath, name, url),
  gitRemoteRemove: (repoPath: string, name: string): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:remote-remove", repoPath, name),
  gitRemoteSetUrl: (
    repoPath: string,
    name: string,
    url: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:remote-set-url", repoPath, name, url),
  gitRemoteRename: (
    repoPath: string,
    oldName: string,
    newName: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:remote-rename", repoPath, oldName, newName),
  gitLogFiltered: (
    repoPath: string,
    skip: number,
    limit: number,
    filter: GitLogFilter,
  ): Promise<GitLogEntry[]> =>
    ipcRenderer.invoke("git:log-filtered", repoPath, skip, limit, filter),
  gitFileHistory: (
    repoPath: string,
    path: string,
    skip: number,
    limit: number,
  ): Promise<GitLogEntry[]> =>
    ipcRenderer.invoke("git:file-history", repoPath, path, skip, limit),
  gitBlame: (repoPath: string, path: string): Promise<GitBlameLine[]> =>
    ipcRenderer.invoke("git:blame", repoPath, path),
  gitCompareRefs: (
    repoPath: string,
    base: string,
    head: string,
  ): Promise<GitCommitFile[]> =>
    ipcRenderer.invoke("git:compare-refs", repoPath, base, head),
  gitCompareFileDiff: (
    repoPath: string,
    base: string,
    head: string,
    path: string,
  ): Promise<GitDiffResult> =>
    ipcRenderer.invoke("git:compare-file-diff", repoPath, base, head, path),
  gitReflog: (repoPath: string, limit?: number): Promise<GitReflogEntry[]> =>
    ipcRenderer.invoke("git:reflog", repoPath, limit),
  gitCommitSignature: (
    repoPath: string,
    hash: string,
  ): Promise<GitCommitSignature> =>
    ipcRenderer.invoke("git:commit-signature", repoPath, hash),
  gitPrList: (
    repoPath: string,
    state?: string,
  ): Promise<GitPrListResult> =>
    ipcRenderer.invoke("git:pr-list", repoPath, state),
  gitPrForBranch: (
    repoPath: string,
    branch: string,
  ): Promise<GitPrForBranchResult> =>
    ipcRenderer.invoke("git:pr-for-branch", repoPath, branch),
  gitPrCreate: (
    repoPath: string,
    input: GitPrCreateInput,
  ): Promise<GitPrCreateResult> =>
    ipcRenderer.invoke("git:pr-create", repoPath, input),
  gitPrMerge: (
    repoPath: string,
    number: number,
    method?: string,
  ): Promise<GitStageResult> =>
    ipcRenderer.invoke("git:pr-merge", repoPath, number, method),
  gitCiStatus: (
    repoPath: string,
    refs: string[],
  ): Promise<Record<string, GitCiStatus>> =>
    ipcRenderer.invoke("git:ci-status", repoPath, refs),
  /** 流式 AI 辅助：监听 git:ai-assist:chunk 并按 streamId 过滤。 */
  gitAiAssist: (
    repoPath: string,
    task: string,
    payload: string,
    streamId: string,
    onChunk?: (chunk: ResponsesApiStreamChunk) => void,
  ): Promise<ResponsesApiResult> => {
    const handleChunk = (_event: IpcRendererEvent, data: unknown): void => {
      if (!isRecord(data) || data.streamId !== streamId) {
        return;
      }

      const chunk = normalizeStreamChunk(data.chunk);
      if (chunk) {
        onChunk?.(chunk);
      }
    };

    ipcRenderer.on(GIT_AI_ASSIST_CHUNK_CHANNEL, handleChunk);

    return ipcRenderer
      .invoke("git:ai-assist", repoPath, task, payload, streamId)
      .finally(() => {
        ipcRenderer.removeListener(GIT_AI_ASSIST_CHUNK_CHANNEL, handleChunk);
      });
  },
  abortGitAiAssist: (streamId: string): Promise<boolean> =>
    ipcRenderer.invoke("chat:abort-response-stream", streamId),
};
