import type { ForkNode } from "./forkTree";

/** 渲染层看到的当前行 fork 元信息 */
export type ForkRowView = {
  /** 直接分支数量 */
  branchCount: number;
  /** 父会话已不存在：降级为顶层展示并标注 */
  parentMissing: boolean;
  /** 当前行本身是一级或多级分支 */
  isBranch: boolean;
  /** 直接分支节点：展开后渲染在会话树面板内 */
  children: ForkNode[];
};

export const EMPTY_FORK_NODE_LIST: ForkNode[] = [];

export const EMPTY_FORK_ROW: ForkRowView = {
  branchCount: 0,
  parentMissing: false,
  isBranch: false,
  children: EMPTY_FORK_NODE_LIST,
};

export const forkRowViewOf = (node: ForkNode): ForkRowView => ({
  branchCount: node.children.length,
  parentMissing: node.parentMissing,
  isBranch: node.depth > 0,
  children: node.children,
});
