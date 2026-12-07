/**
 * 仓库数据更新广播：status 刷新成功即视为仓库数据已变化，提交图等订阅者
 * 共用这一触发点，避免各自维护刷新时机。
 */
export const GIT_REPO_UPDATED_EVENT = "snow:git-repo-updated";

type GitRepoUpdatedDetail = {
  repoPath: string;
  /** true = 主动操作（提交 / 拉取 / 手动刷新）触发：提交图需把新提交带回视野。 */
  revealNewCommits: boolean;
};

/** 广播某仓库的数据已更新；空路径直接忽略。 */
export const notifyGitRepoUpdated = (
  repoPath: string | null | undefined,
  options?: { revealNewCommits?: boolean },
): void => {
  if (!repoPath) {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<GitRepoUpdatedDetail>(GIT_REPO_UPDATED_EVENT, {
      detail: {
        repoPath,
        revealNewCommits: options?.revealNewCommits ?? false,
      },
    }),
  );
};

/** 订阅指定仓库的数据更新，返回取消订阅函数。 */
export const subscribeGitRepoUpdated = (
  repoPath: string,
  handler: (detail: { revealNewCommits: boolean }) => void,
): (() => void) => {
  const listener = (event: Event): void => {
    const detail = (event as CustomEvent<GitRepoUpdatedDetail>).detail;
    if (detail?.repoPath === repoPath) {
      handler({ revealNewCommits: detail.revealNewCommits === true });
    }
  };
  window.addEventListener(GIT_REPO_UPDATED_EVENT, listener);
  return () => {
    window.removeEventListener(GIT_REPO_UPDATED_EVENT, listener);
  };
};
