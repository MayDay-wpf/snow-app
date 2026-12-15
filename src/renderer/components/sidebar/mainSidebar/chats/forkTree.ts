import type { ChatConversationRecord } from "../../../../../preload";
import {
  getTimeGroup,
  parseDbTimestamp,
  type TimeGroup,
  type TimeGroupKey,
} from "../chatTimeGroup";

export type ForkNode = {
  conversation: ChatConversationRecord;
  children: ForkNode[];
  /** 树内层级：0 = 顶层（origin 或降级的分支） */
  depth: number;
  rootId: string;
  /** 父会话已不存在（列表完整加载后仍找不到父）：降级顶层并标注 */
  parentMissing: boolean;
  /** 子树（含自身）最新更新时间，用于整组上浮排序 */
  latestUpdatedAt: number;
  /** 子树（含自身）是否有运行中的会话 */
  hasRunning: boolean;
};

export type ForkForest = {
  roots: ForkNode[];
  nodeById: Map<string, ForkNode>;
};

type BuildForkForestOptions = {
  runningIds?: Set<string>;
  /** 全部已知会话 id（如置顶 + 普通列表）：父在别的分组时不算已删除 */
  knownIds?: Set<string>;
  /** 列表是否已完整加载（无更多分页）；未完整时缺失的父不标注已删除 */
  isComplete?: boolean;
};

const timestampOf = (conversation: ChatConversationRecord): number =>
  parseDbTimestamp(conversation.updatedAt).getTime();

const compareNodes = (a: ForkNode, b: ForkNode): number =>
  Number(b.hasRunning) - Number(a.hasRunning) ||
  b.latestUpdatedAt - a.latestUpdatedAt ||
  b.conversation.conversationId.localeCompare(a.conversation.conversationId);

/** 按 forkedFromConversationId 构建 fork 森林，带环检测与父缺失降级。 */
export function buildForkForest(
  conversations: ChatConversationRecord[],
  options: BuildForkForestOptions = {},
): ForkForest {
  const { runningIds, knownIds, isComplete = false } = options;
  const nodeById = new Map<string, ForkNode>();
  for (const conversation of conversations) {
    nodeById.set(conversation.conversationId, {
      conversation,
      children: [],
      depth: 0,
      rootId: conversation.conversationId,
      parentMissing: false,
      latestUpdatedAt: timestampOf(conversation),
      hasRunning: runningIds?.has(conversation.conversationId) ?? false,
    });
  }
  const known = knownIds ?? nodeById;

  // 父节点必须在当前列表内且父链不成环，否则视为顶层
  const resolveParent = (
    conversation: ChatConversationRecord,
  ): ForkNode | null => {
    const parentId = conversation.forkedFromConversationId;
    if (!parentId || parentId === conversation.conversationId) {
      return null;
    }
    const parent = nodeById.get(parentId);
    if (!parent) {
      return null;
    }
    let cursor: ForkNode | undefined = parent;
    let steps = 0;
    while (cursor) {
      if (cursor.conversation.conversationId === conversation.conversationId) {
        return null;
      }
      const nextId = cursor.conversation.forkedFromConversationId;
      if (!nextId) {
        break;
      }
      cursor = nodeById.get(nextId);
      steps += 1;
      if (steps > nodeById.size) {
        return null;
      }
    }
    return parent;
  };

  const roots: ForkNode[] = [];
  for (const conversation of conversations) {
    const node = nodeById.get(conversation.conversationId) as ForkNode;
    const parent = resolveParent(conversation);
    if (parent) {
      parent.children.push(node);
      continue;
    }
    const parentId = conversation.forkedFromConversationId;
    node.parentMissing =
      parentId !== "" &&
      parentId !== conversation.conversationId &&
      isComplete &&
      !known.has(parentId);
    roots.push(node);
  }

  const aggregate = (node: ForkNode): void => {
    let latest = timestampOf(node.conversation);
    let hasRunning = runningIds?.has(node.conversation.conversationId) ?? false;
    for (const child of node.children) {
      aggregate(child);
      if (child.latestUpdatedAt > latest) {
        latest = child.latestUpdatedAt;
      }
      if (child.hasRunning) {
        hasRunning = true;
      }
    }
    node.latestUpdatedAt = latest;
    node.hasRunning = hasRunning;
  };

  const assignDepth = (node: ForkNode, depth: number, rootId: string): void => {
    node.depth = depth;
    node.rootId = rootId;
    node.children.sort(compareNodes);
    for (const child of node.children) {
      assignDepth(child, depth + 1, rootId);
    }
  };

  for (const root of roots) {
    aggregate(root);
  }
  roots.sort(compareNodes);
  for (const root of roots) {
    assignDepth(root, 0, root.conversation.conversationId);
  }

  return { roots, nodeById };
}

/** 深度优先展平子树（父在前、分支紧随其后），用于多选/快捷键顺序。 */
export function flattenForkConversations(
  roots: ForkNode[],
): ChatConversationRecord[] {
  const out: ChatConversationRecord[] = [];
  const visit = (node: ForkNode): void => {
    out.push(node.conversation);
    for (const child of node.children) {
      visit(child);
    }
  };
  for (const root of roots) {
    visit(root);
  }
  return out;
}

/**
 * 收集需要自动展开的分支组祖先 id：激活会话所在链路或运行中分支的祖先，
 * 与子代理树「激活/运行中的子会话自动展开父级」保持一致。
 */
export function collectForkExpandedAncestorIds(
  forests: ForkForest[],
  activeConversationId: string | undefined,
): string[] {
  const result = new Set<string>();
  const visit = (node: ForkNode, ancestors: string[]): void => {
    for (const child of node.children) {
      const nextAncestors = [...ancestors, node.conversation.conversationId];
      if (
        child.conversation.conversationId === activeConversationId ||
        child.hasRunning
      ) {
        for (const id of nextAncestors) {
          result.add(id);
        }
      }
      visit(child, nextAncestors);
    }
  };
  for (const forest of forests) {
    for (const root of forest.roots) {
      visit(root, []);
    }
  }
  return [...result];
}

/**
 * 以 fork 根为单位做时间分组：整组按最新更新时间与运行态上浮，
 * group.conversations 仅放顶层根，memberConversations 含全部后代。
 * rootRunningIds 指定时只按根自身是否运行归入 running 组（工作台列表
 * 的运行中会话由顶部区块单独承载，分支运行不带走 origin）。
 */
export function groupForkForestByTime(
  forest: ForkForest,
  now: Date = new Date(),
  options?: { rootRunningIds?: Set<string> },
): TimeGroup[] {
  const rootRunningIds = options?.rootRunningIds;
  const buckets = new Map<TimeGroupKey, ForkNode[]>();
  for (const root of forest.roots) {
    const isRunning = rootRunningIds
      ? rootRunningIds.has(root.conversation.conversationId)
      : root.hasRunning;
    const key: TimeGroupKey = isRunning
      ? "running"
      : getTimeGroup(new Date(root.latestUpdatedAt), now);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(root);
    } else {
      buckets.set(key, [root]);
    }
  }

  const orderedKeys: TimeGroupKey[] = [
    "running",
    "today",
    "yesterday",
    "last7days",
    "earlier",
  ];
  const groups: TimeGroup[] = [];
  for (const key of orderedKeys) {
    const bucket = buckets.get(key);
    if (!bucket || bucket.length === 0) {
      continue;
    }
    bucket.sort(compareNodes);
    groups.push({
      key,
      conversations: bucket.map((node) => node.conversation),
      memberConversations: flattenForkConversations(bucket),
    });
  }
  return groups;
}
