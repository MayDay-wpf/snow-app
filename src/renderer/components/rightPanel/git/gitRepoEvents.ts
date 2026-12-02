/**
 * 仓库数据更新广播：status 刷新成功即视为仓库数据已变化，提交图等订阅者
 * 共用这一触发点，避免各自维护刷新时机。
 */
export const GIT_REPO_UPDATED_EVENT = "snow:git-repo-updated";

type GitRepoUpdatedDetail = {
  repoPath: string;
};

/** 广播某仓库的数据已更新；空路径直接忽略。 */
export const notifyGitRepoUpdated = (
  repoPath: string | null | undefined,
): void => {
  if (!repoPath) {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<GitRepoUpdatedDetail>(GIT_REPO_UPDATED_EVENT, {
      detail: { repoPath },
    }),
  );
};

/** 订阅指定仓库的数据更新，返回取消订阅函数。 */
export const subscribeGitRepoUpdated = (
  repoPath: string,
  handler: () => void,
): (() => void) => {
  const listener = (event: Event): void => {
    if (
      (event as CustomEvent<GitRepoUpdatedDetail>).detail?.repoPath === repoPath
    ) {
      handler();
    }
  };
  window.addEventListener(GIT_REPO_UPDATED_EVENT, listener);
  return () => {
    window.removeEventListener(GIT_REPO_UPDATED_EVENT, listener);
  };
};
