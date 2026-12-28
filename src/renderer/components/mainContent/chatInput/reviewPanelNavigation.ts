export const OPEN_REVIEW_PANEL_EVENT = "review:open-panel";

export type ReviewPanelOpenRequest = {
  /** 审查目标仓库路径；缺省使用当前项目目录。 */
  workDir?: string;
};

let pendingOpenRequest: ReviewPanelOpenRequest | null = null;

export const requestOpenReviewPanel = (
  request: ReviewPanelOpenRequest = {},
): void => {
  pendingOpenRequest = request;
  window.dispatchEvent(new CustomEvent(OPEN_REVIEW_PANEL_EVENT));
};

export const consumeReviewPanelRequest = (): ReviewPanelOpenRequest | null => {
  if (pendingOpenRequest === null) {
    return null;
  }
  const request = pendingOpenRequest;
  pendingOpenRequest = null;
  return request;
};
