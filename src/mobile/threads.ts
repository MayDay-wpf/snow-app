import type {
  SnowRemoteConversation,
  SnowRemoteState,
} from "../renderer/types/remoteControl";
import {
  fetchMoreConversations,
  selectConversation,
  startNewChat,
} from "./api";
import { $, escapeHtml } from "./dom";
import { relativeTime } from "./format";
import { t } from "./i18n";
import { iconMarkup, type MobileIconName } from "./icons";
import { showNotice } from "./notice";
import {
  beginOverlay,
  closeOverlays,
  hideOverlays,
  rememberOverlayTrigger,
} from "./overlays";
import { canManageThread, initThreadActions } from "./threadActions";
import type { AppContext } from "./types";

/**
 * 会话选择列表（左侧抽屉），按工作区分组。
 *
 * 展示内容与桌面侧边栏对齐：
 * - 每条会话带运行状态（需处理 / 已暂停 / 运行中 / 已完成），与桌面同源；
 * - 主会话可展开树形子层（Workflow 节点会话 → 其子代理，以及主会话直接
 *   派生的子代理），子会话可直接点击打开；
 * - 工作区分组可收起：默认只展开当前使用的工作区（未使用的项目默认收起）。
 *
 * 分页模型：
 * - state 下发每个工作区的置顶项和普通会话首页（conversationTotals 仅含普通项）；
 * - 「加载更多」按 offset = 该组已加载普通会话数向前翻页，结果累积在
 *   extraByDirectory，与会话内记录一样不受 state 窗口滑动影响；
 * - 列表渲染带签名比较：数据未变化时完全不触碰 DOM（每轮轮询零成本），
 *   只有内容/加载状态/展开状态（含分组收起）变化才重建。
 */

/** 每次「加载更多」的分页大小（与 bridge 首屏页长同量级）。 */
const THREADS_PAGE_SIZE = 20;

/** 通过「加载更多」追加的条目（offset > 首屏页），key = directoryId。 */
const extraByDirectory = new Map<string, SnowRemoteConversation[]>();
/** 分页响应里的总数覆盖（state.conversationTotals 的补充/刷新）。 */
const totalOverrides = new Map<string, number>();
let loadingDirectory: string | null = null;
let lastState: SnowRemoteState | null = null;
let renderedKey = "";
/** 已展开子层的会话 id（主会话与 Workflow 节点会话共用一套展开状态）。 */
const expandedIds = new Set<string>();
/** 分组（工作区）展开状态的手动覆盖：true = 展开，false = 收起；未覆盖走默认。 */
const groupOverrides = new Map<string, boolean>();
/** 搜索结果默认全部展开；搜索中的折叠只对当前关键词生效。 */
let searchQuery = "";
const searchCollapsedIds = new Set<string>();
const searchGroupOverrides = new Map<string, boolean>();
/**
 * 乐观选中的目标会话：点击会话后立即按它高亮条目（不等服务端响应），
 * 快照的 activeConversationId 追上目标后自动解除。
 */
let pendingConversationId: string | null = null;

/** 列表应高亮的会话：优先乐观选中的目标，其次快照里的活动会话。 */
const activeConversationIdOf = (next: SnowRemoteState): string | null =>
  pendingConversationId ?? next.activeConversationId ?? null;

type ThreadGroup = {
  name: string;
  directoryId: string;
  items: SnowRemoteConversation[];
  activeCount: number;
  total: number;
};

/**
 * 排序规则与桌面侧边栏一致（renderer/components/sidebar/mainSidebar/chats/
 * conversationSort.ts）：先展示手动置顶项，其次是运行中 / 需关注的会话，各组
 * 按 updatedAt 倒序。
 *
 * 必须比较时间戳而不是字符串字典序：占位会话的 updatedAt 是 ISO 格式（带 T
 * 与 Z），数据库返回的是 SQLite 本地时间格式（空格分隔、无时区），两种格式的
 * 字典序与真实时间顺序不一致，会把新会话排到旧会话下方。
 */
const conversationTime = (conversation: SnowRemoteConversation): number => {
  const raw = conversation.updatedAt.trim();
  if (!raw) return 0;
  const time = new Date(
    raw.includes("T") ? raw : raw.replace(" ", "T"),
  ).getTime();
  return Number.isNaN(time) ? 0 : time;
};

const compareConversations = (
  left: SnowRemoteConversation,
  right: SnowRemoteConversation,
): number =>
  conversationTime(right) - conversationTime(left) ||
  right.conversationId.localeCompare(left.conversationId);

/** 状态字段缺失时按普通会话展示，避免将 undefined 转成 NaN 破坏排序。 */
const threadRank = (item: SnowRemoteConversation): number => {
  if (item.status === "pin") return 0;
  return item.isStreaming || item.attentionRequired ? 1 : 2;
};

/** state 首页 + 本地加载的更多页，按工作区合并去重并排序。 */
const buildGroups = (next: SnowRemoteState): ThreadGroup[] => {
  const groups = new Map<string, ThreadGroup>();
  const stateIds = new Set(
    next.conversations.map((conversation) => conversation.conversationId),
  );
  const add = (
    conversation: SnowRemoteConversation,
    countForPaging = true,
  ): void => {
    const name =
      conversation.workspaceName || t("remote.threads.otherWorkspace");
    let group = groups.get(conversation.directoryId);
    if (!group) {
      group = {
        name,
        directoryId: conversation.directoryId,
        items: [],
        activeCount: 0,
        total: 0,
      };
      groups.set(conversation.directoryId, group);
    }
    group.items.push(conversation);
    if (conversation.status !== "pin" && countForPaging) group.activeCount += 1;
  };

  for (const conversation of next.conversations) add(conversation);
  for (const [directoryId, extra] of extraByDirectory) {
    for (const conversation of extra) {
      if (!stateIds.has(conversation.conversationId)) add(conversation);
    }
  }
  // 快照中的活动会话是首页以外的保底：即使刚取消置顶把它挤出普通会话首屏，
  // 仍保留在列表中可见（并与首页和加载过的后续页去重）。
  const knownIds = new Set(
    Array.from(groups.values()).flatMap((group) =>
      group.items.map((item) => item.conversationId),
    ),
  );
  const active = next.activeConversation;
  if (
    active &&
    active.conversationId === next.activeConversationId &&
    !knownIds.has(active.conversationId)
  ) {
    // 非连续分页窗口里的活动项不能计入「加载更多」的偏移量，否则会跳过一条会话。
    add(active, false);
  }

  for (const group of groups.values()) {
    // total 永远表示普通项分页总数，不能把首页外单独保底的活动项混入；
    // activeCount 只按普通项计数，以免保底不会多出虚假的「加载更多」。
    group.total =
      totalOverrides.get(group.directoryId) ??
      next.conversationTotals[group.directoryId] ??
      group.activeCount;
    group.items.sort(
      (left, right) =>
        threadRank(left) - threadRank(right) ||
        compareConversations(left, right),
    );
  }
  return Array.from(groups.values());
};

/**
 * 会话（含树形子层）的签名片段：任一可见字段变化都必须触发列表重建，
 * 因此运行状态、子代理名与子树结构全部参与比较。
 */
const conversationDigest = (conversation: SnowRemoteConversation): string =>
  [
    conversation.conversationId,
    conversation.updatedAt,
    conversation.status,
    conversation.title,
    conversation.summary,
    conversation.lastMessagePreview,
    conversation.conversationType,
    conversation.subAgentName,
    conversation.runStatus,
    conversation.isStreaming ? "1" : "0",
    conversation.isPaused ? "1" : "0",
    conversation.attentionRequired ? "1" : "0",
    conversation.isCompleted ? "1" : "0",
    conversation.children.map(conversationDigest).join("\u0006"),
  ].join("\u0003");

const threadsSignature = (
  groups: ThreadGroup[],
  groupState: string,
  activeConversationId: string | null,
): string =>
  [
    // 分钟级时间桶：让相对时间标签自然刷新，同时避免每轮重建。
    String(Math.floor(Date.now() / 60000)),
    activeConversationId ?? "",
    loadingDirectory ?? "",
    // 展开状态参与签名：点击箭头后无需等待下一轮快照即可重绘。
    searchQuery,
    Array.from(searchQuery ? searchCollapsedIds : expandedIds)
      .sort()
      .join(","),
    // 分组（项目）收起状态同理参与签名。
    groupState,
    groups
      .map((group) =>
        [
          group.directoryId,
          group.name,
          String(group.total),
          group.items.map(conversationDigest).join("\u0001"),
        ].join("\u0002"),
      )
      .join("\u0004"),
  ].join("\u0005");

/** 列表条目的状态指示（图标 + 色调 + 无障碍文案）。 */
type ThreadStatus = {
  icon: MobileIconName;
  tone: string;
  label: string;
};

/** 主会话状态：需处理 > 已暂停 > 运行中 > 已完成（优先级同桌面侧边栏）。 */
const conversationStatus = (
  conversation: SnowRemoteConversation,
): ThreadStatus | null => {
  if (conversation.attentionRequired) {
    return {
      icon: "circle-alert",
      tone: "attention",
      label: t("remote.threads.statusAttention"),
    };
  }
  if (conversation.isPaused) {
    return {
      icon: "pause",
      tone: "paused",
      label: t("remote.threads.statusPaused"),
    };
  }
  if (conversation.isStreaming) {
    return {
      icon: "loader-circle",
      tone: "running",
      label: t("remote.threads.statusStreaming"),
    };
  }
  if (conversation.isCompleted) {
    return {
      icon: "circle-check",
      tone: "completed",
      label: t("remote.threads.statusCompleted"),
    };
  }
  return null;
};

/**
 * 子会话（Workflow 节点 / 子代理）状态：运行态来自 DB 的 runStatus，
 * 待确认（提问 / 授权）优先；静态状态回落到节点 / 子代理图标。
 */
const childStatus = (conversation: SnowRemoteConversation): ThreadStatus => {
  if (conversation.attentionRequired) {
    return {
      icon: "circle-alert",
      tone: "attention",
      label: t("remote.threads.statusAttention"),
    };
  }
  if (conversation.runStatus === "running") {
    return {
      icon: "loader-circle",
      tone: "running",
      label: t("remote.threads.statusStreaming"),
    };
  }
  if (conversation.runStatus === "failed") {
    return {
      icon: "circle-x",
      tone: "failed",
      label: t("remote.threads.statusFailed"),
    };
  }
  if (conversation.runStatus === "completed") {
    return {
      icon: "circle-check",
      tone: "completed",
      label: t("remote.threads.statusCompleted"),
    };
  }
  return {
    icon:
      conversation.conversationType === "workflow_node" ? "workflow" : "bot",
    tone: "idle",
    label: "",
  };
};

/** 主会话展示名（与桌面一致：summary 优先，其次 title）。 */
const conversationName = (conversation: SnowRemoteConversation): string =>
  conversation.summary || conversation.title || t("remote.threads.untitled");

/** 子会话展示名：子代理摘要优先，其次子代理名 / 节点标题。 */
const childName = (conversation: SnowRemoteConversation): string =>
  (conversation.conversationType === "sub_agent" ? conversation.summary : "") ||
  conversation.subAgentName ||
  conversation.title ||
  t(
    conversation.conversationType === "workflow_node"
      ? "remote.threads.workflowNode"
      : "remote.threads.subAgent",
  );

/**
 * 子层是否展开：手动展开优先；当前激活会话位于子层时自动展开（不写入状态），
 * 保证从手机端打开节点 / 子代理会话后，列表里能直接看到它在树中的位置。
 */
const isChildrenExpanded = (
  conversation: SnowRemoteConversation,
  activeConversationId: string | null,
): boolean =>
  expandedIds.has(conversation.conversationId) ||
  (activeConversationId !== null &&
    conversation.children.some(
      (child) =>
        child.conversationId === activeConversationId ||
        child.children.some(
          (grandChild) => grandChild.conversationId === activeConversationId,
        ),
    ));

/**
 * 只为命中项和它的父链建立索引，不改动原始子树（类型徽标仍取完整子树）。
 * 摘要可能遮住命中的标题或子代理名，搜索时优先展示实际匹配的字段。
 */
const searchThreads = (group: ThreadGroup) => {
  if (!searchQuery || group.name.toLowerCase().includes(searchQuery))
    return null;
  const matches = new Map<SnowRemoteConversation, string>();
  const visit = (item: SnowRemoteConversation): void => {
    item.children.forEach(visit);
    const name = [item.summary, item.subAgentName, item.title].find((field) =>
      field?.toLowerCase().includes(searchQuery),
    );
    if (name || item.children.some((child) => matches.has(child))) {
      matches.set(item, name || "");
    }
  };
  group.items.forEach(visit);
  return matches;
};

/** 圆形徽标标记：运行状态与会话类型图标共用同一外观（桌面 .chat-item-icon）。 */
const badgeMarkup = (
  icon: MobileIconName,
  tone: string,
  modifier: string,
  label: string,
): string => {
  const described = label
    ? ` title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"`
    : "";
  return `<span class="thread-item-status${tone ? ` ${tone}` : ""}${modifier}"${described}>${iconMarkup(icon)}</span>`;
};

/**
 * 主会话类型图标（无运行状态时），优先级与桌面 ChatItem 一致：
 * Workflow 主会话（存在节点会话）> 分支会话 > 默认对话图标；
 * 默认图标在会话直接派生了子代理时加紫色描边（桌面 .has-sub-agents）。
 */
const conversationTypeBadgeHtml = (
  conversation: SnowRemoteConversation,
): string => {
  const children = conversation.children;
  if (children.some((child) => child.conversationType === "workflow_node")) {
    return badgeMarkup(
      "workflow",
      "workflow",
      "",
      t("remote.threads.workflowSession"),
    );
  }
  if (conversation.isForked) {
    return badgeMarkup(
      "git-fork",
      "forked",
      "",
      t("remote.threads.forkedSession"),
    );
  }
  const hasSubAgents = children.some(
    (child) => child.conversationType === "sub_agent",
  );
  return badgeMarkup(
    "message-square-more",
    "",
    hasSubAgents ? " has-sub-agents" : "",
    hasSubAgents ? t("remote.threads.hasSubAgents") : "",
  );
};

/**
 * 会话徽标：与桌面 .chat-item-icon 同构——带描边与底色的圆形图标，
 * 优先级为「运行状态 > 会话类型」。
 * 子会话的静态图标由 childStatus 提供（bot / workflow），不会落到类型图标。
 */
const statusBadgeHtml = (
  conversation: SnowRemoteConversation,
  status: ThreadStatus | null,
): string => {
  if (status) {
    return badgeMarkup(status.icon, status.tone, "", status.label);
  }
  return conversationTypeBadgeHtml(conversation);
};

/**
 * 状态文案胶囊（桌面 .chat-item-status-label）：主会话在「需处理 / 已完成」时
 * 展示文字，子会话只在「需处理」时展示——否则一个流程跑完会出现满屏「已完成」。
 */
const statusPillHtml = (
  status: ThreadStatus | null,
  isChild: boolean,
): string => {
  if (!status?.label) return "";
  const visible =
    status.tone === "attention" || (!isChild && status.tone === "completed");
  return visible
    ? `<span class="thread-item-status-label ${status.tone}">${escapeHtml(status.label)}</span>`
    : "";
};

/** 单个会话条目（含其展开后的树形子层）；depth 决定缩进层级。 */
const conversationHtml = (
  conversation: SnowRemoteConversation,
  activeConversationId: string | null,
  depth: number,
  matches: ReadonlyMap<SnowRemoteConversation, string> | null,
): string => {
  const isChild = depth > 0;
  const active = conversation.conversationId === activeConversationId;
  const children = matches
    ? conversation.children.filter((child) => matches.has(child))
    : conversation.children;
  const expanded = searchQuery
    ? !searchCollapsedIds.has(conversation.conversationId)
    : isChildrenExpanded(conversation, activeConversationId);
  const toggleHtml =
    children.length > 0
      ? `<span class="thread-item-toggle" data-toggle-children="${escapeHtml(conversation.conversationId)}" role="button" tabindex="-1" aria-expanded="${expanded}" aria-label="${escapeHtml(t(expanded ? "remote.threads.collapseChildren" : "remote.threads.expandChildren"))}"><span class="thread-item-chevron${expanded ? " expanded" : ""}">${iconMarkup("chevron-right")}</span></span>`
      : "";
  const name =
    matches?.get(conversation) ||
    (isChild ? childName(conversation) : conversationName(conversation));
  const pinned = !isChild && conversation.status === "pin";
  const pinMark = pinned
    ? `<span class="thread-pin-mark" role="img" aria-label="${escapeHtml(t("remote.threads.pinned"))}">${iconMarkup("pin")}</span>`
    : "";
  const nameHtml = `${pinMark}<span class="thread-item-title">${escapeHtml(name)}</span>`;
  const status = isChild
    ? childStatus(conversation)
    : conversationStatus(conversation);
  const badgeHtml = statusBadgeHtml(conversation, status);
  const pillHtml = statusPillHtml(status, isChild);
  // 子会话只展示名称与时间，保持树形紧凑（与桌面子代理面板一致）。
  const previewHtml = isChild
    ? ""
    : `<span class="thread-item-preview">${escapeHtml(conversation.lastMessagePreview || t("remote.threads.noPreview"))}</span>`;
  const nestedHtml = expanded
    ? children
        .map((child) =>
          conversationHtml(child, activeConversationId, depth + 1, matches),
        )
        .join("")
    : "";

  const id = escapeHtml(conversation.conversationId);
  const row = `<button type="button" class="thread-item${active ? " active" : ""}" data-conversation="${id}" data-directory="${escapeHtml(conversation.directoryId)}" data-depth="${depth}"><span class="thread-item-head">${toggleHtml}${badgeHtml}${nameHtml}${pillHtml}</span>${previewHtml}<span class="thread-item-time">${escapeHtml(relativeTime(conversation.updatedAt))}</span></button>`;
  if (isChild) return row + nestedHtml;
  const actions = canManageThread(conversation)
    ? `<button type="button" class="thread-manage" data-thread-actions="${id}" aria-label="${escapeHtml(t("remote.threads.manage", { name }))}" aria-haspopup="dialog" aria-controls="threadActions">${iconMarkup("ellipsis")}</button>`
    : "";
  return `<div class="thread-row">${row}${actions}</div>${nestedHtml}`;
};

/**
 * 默认展开的分组 = 当前使用的工作区；该工作区不在列表里（无活动工作区 /
 * 会话都在别处）时退回第一组，避免打开列表看到一片全收起的空列表。
 */
const defaultOpenDirectory = (
  groups: ThreadGroup[],
  state: SnowRemoteState,
): string => {
  const workspaceId = state.workspace?.directoryId ?? "";
  if (groups.some((group) => group.directoryId === workspaceId)) {
    return workspaceId;
  }
  return groups[0]?.directoryId ?? "";
};

/** 搜索时展示所有匹配分组，普通模式下默认只展开当前工作区。 */
const isGroupExpanded = (directoryId: string, defaultOpen: string): boolean =>
  searchQuery
    ? (searchGroupOverrides.get(directoryId) ?? true)
    : (groupOverrides.get(directoryId) ?? directoryId === defaultOpen);

/** 分组头（项目名 + 收起/展开箭头 + 条目数）：整行可点，收起后不渲染条目。 */
const groupHeaderHtml = (
  group: ThreadGroup,
  expanded: boolean,
  count: number,
): string => {
  const toggleLabel = t(
    expanded ? "remote.threads.collapseGroup" : "remote.threads.expandGroup",
  );
  return (
    `<button class="workspace-toggle" type="button" data-toggle-group="${escapeHtml(group.directoryId)}" aria-expanded="${expanded}" aria-label="${escapeHtml(toggleLabel)}: ${escapeHtml(group.name)}">` +
    `<span class="thread-item-chevron${expanded ? " expanded" : ""}">${iconMarkup("chevron-right")}</span>` +
    `<span class="workspace-name">${escapeHtml(group.name)}</span>` +
    `<span class="workspace-count">${count}</span>` +
    `</button>`
  );
};

const groupHtml = (
  group: ThreadGroup,
  activeConversationId: string | null,
  expanded: boolean,
): string => {
  // 仅过滤展示项；加载更多的判断和 offset 始终使用完整分组。
  const matches = searchThreads(group);
  const visible = matches
    ? group.items.filter((item) => matches.has(item))
    : group.items;
  if (!visible.length) return "";
  const header = groupHeaderHtml(group, expanded, visible.length);
  if (!expanded) {
    return `<section class="workspace-group collapsed">${header}</section>`;
  }

  const items = visible
    .map((conversation) =>
      conversationHtml(conversation, activeConversationId, 0, matches),
    )
    .join("");

  let footer = "";
  if (group.activeCount < group.total) {
    const loading = loadingDirectory === group.directoryId;
    const label = loading
      ? t("remote.threads.loading")
      : t("remote.threads.loadMore");
    const disabled = loadingDirectory !== null;
    footer = `<div class="thread-more"><button class="thread-more-button${loading ? " loading" : ""}" type="button" data-load-more="${escapeHtml(group.directoryId)}"${disabled ? " disabled" : ""}>${escapeHtml(label)}</button></div>`;
  }

  return `<section class="workspace-group">${header}${items}${footer}</section>`;
};

/** 重命名或取消置顶使普通首页发生位移时，将被挤出的会话移入已加载的后续页。 */
const syncLoadedPages = (
  previous: SnowRemoteState,
  next: SnowRemoteState,
): void => {
  // 不能只遍历 extraByDirectory：用户可能从未点过「加载更多」，
  // 此时取消置顶仍会把活动会话挤出首页，需要为首次加载的分组也保留被挤出的行。
  const directories = new Set<string>([
    ...Object.keys(previous.conversationTotals),
    ...Object.keys(next.conversationTotals),
    ...extraByDirectory.keys(),
    ...previous.conversations.map((row) => row.directoryId),
    ...next.conversations.map((row) => row.directoryId),
  ]);
  for (const directoryId of directories) {
    const extra = extraByDirectory.get(directoryId) ?? [];
    const total = next.conversationTotals[directoryId];
    if (previous.conversationTotals[directoryId] !== total)
      totalOverrides.delete(directoryId);
    if (previous.conversations === next.conversations) continue;
    const head = next.conversations.filter(
      (row) => row.directoryId === directoryId,
    );
    if (!head.length) {
      extraByDirectory.delete(directoryId);
      totalOverrides.delete(directoryId);
      continue;
    }
    const ids = new Set(head.map((row) => row.conversationId));
    const remaining = extra.filter((row) => !ids.has(row.conversationId));
    const activeCount = head.filter((row) => row.status !== "pin").length;
    const room = (total ?? 0) - activeCount - remaining.length;
    if (room > 0 && total >= previous.conversationTotals[directoryId]) {
      const loadedIds = new Set(remaining.map((row) => row.conversationId));
      const displaced = previous.conversations.filter(
        (row) =>
          row.directoryId === directoryId &&
          row.status === "active" &&
          !ids.has(row.conversationId) &&
          !loadedIds.has(row.conversationId),
      );
      remaining.unshift(...displaced.slice(0, room));
    }
    if (remaining.length) extraByDirectory.set(directoryId, remaining);
    else extraByDirectory.delete(directoryId);
  }
};

/** 仅合并服务端确认的字段，保留运行态和子树，不能直接修改 WebSocket 补丁基准。 */
const applySavedThread = (
  saved: SnowRemoteConversation,
  focus = true,
): void => {
  if (!lastState) return;
  const {
    conversationId,
    directoryId,
    title,
    summary,
    status,
    updatedAt,
    nameRevision,
    statusRevision,
  } = saved;
  const prior = findConversation(lastState, conversationId);
  if (!prior || prior.directoryId !== directoryId) return;
  const updated = {
    ...prior,
    title,
    summary,
    status,
    updatedAt,
    nameRevision,
    statusRevision,
  };
  const change =
    Number(status === "active") - Number(prior.status === "active");
  const total =
    totalOverrides.get(directoryId) ??
    lastState.conversationTotals[directoryId] ??
    0;
  totalOverrides.delete(directoryId);
  renderThreads({
    ...lastState,
    conversations: [
      updated,
      ...lastState.conversations.filter(
        (row) => row.conversationId !== conversationId,
      ),
    ],
    conversationTotals: {
      ...lastState.conversationTotals,
      [directoryId]: Math.max(0, total + change),
    },
  });
  if (lastState.activeConversationId === conversationId)
    $("threadTitle").textContent = conversationName(updated);
  if (!focus) return;
  const button = Array.from(
    $("threadList").querySelectorAll<HTMLButtonElement>(
      "[data-thread-actions]",
    ),
  ).find((row) => row.dataset.threadActions === conversationId);
  // 移动端菜单按钮不显示（改为长按），焦点回退到抽屉关闭按钮。
  const visibleButton = button && button.offsetParent !== null ? button : null;
  (visibleButton ?? $("closeSheet")).focus({ preventScroll: true });
  visibleButton?.scrollIntoView({ block: "nearest" });
};

/** 会话选择列表渲染（由 main.ts 每轮快照调用）。 */
export const renderThreads = (next: SnowRemoteState): void => {
  if (lastState && next !== lastState) syncLoadedPages(lastState, next);
  // 选中目标在服务端快照追上后清除；该状态也可能让上一轮列表中的活动项消失，
  // 因此必须把选中状态纳入 renderedKey，而不仅是分组签名。
  lastState = next;
  // 快照已追上乐观选中：解除覆盖，之后一律以快照为准。
  const wasPending = pendingConversationId;
  if (pendingConversationId === next.activeConversationId) {
    pendingConversationId = null;
  }
  const activeConversationId = activeConversationIdOf(next);
  // activeConversation 独立快照变化也必须触发顶层标题等重绘，哪怕分组未变。
  if (wasPending !== pendingConversationId) renderedKey = "";
  const groups = buildGroups(next);
  const defaultOpen = defaultOpenDirectory(groups, next);
  const expandedByDirectory = new Map(
    groups.map((group) => [
      group.directoryId,
      isGroupExpanded(group.directoryId, defaultOpen),
    ]),
  );
  const groupState = groups
    .map(
      (group) =>
        group.directoryId +
        (expandedByDirectory.get(group.directoryId) ? ":1" : ":0"),
    )
    .join(",");
  const key = threadsSignature(groups, groupState, activeConversationId);
  if (key === renderedKey) return;
  renderedKey = key;

  const html = groups
    .map((group) =>
      groupHtml(
        group,
        activeConversationId,
        expandedByDirectory.get(group.directoryId) === true,
      ),
    )
    .join("");
  $("threadList").innerHTML =
    html ||
    `<div class="empty" role="status">${escapeHtml(t(searchQuery ? "remote.threads.noResults" : "remote.threads.empty"))}</div>`;
};

/** 配对失效时同时作废分页缓存和在途请求，重新解锁后只展示新快照。 */
let pairingGeneration = 0;
export const clearThreads = (): void => {
  pairingGeneration += 1;
  loadingDirectory = null;
  lastState = null;
  pendingConversationId = null;
  renderedKey = "";
  extraByDirectory.clear();
  totalOverrides.clear();
  expandedIds.clear();
  groupOverrides.clear();
  searchQuery = "";
  searchCollapsedIds.clear();
  searchGroupOverrides.clear();
  $<HTMLInputElement>("threadSearch").value = "";
  $("threadSearchClear").hidden = true;
  $("threadFeedback").textContent = "";
  $("threadList").replaceChildren();
};

const loadMoreConversations = async (directoryId: string): Promise<void> => {
  if (loadingDirectory || !lastState) return;
  const generation = pairingGeneration;
  const group = buildGroups(lastState).find(
    (item) => item.directoryId === directoryId,
  );
  if (!group) return;

  loadingDirectory = directoryId;
  renderThreads(lastState);
  try {
    const page = await fetchMoreConversations(
      directoryId,
      group.activeCount,
      THREADS_PAGE_SIZE,
    );
    if (generation !== pairingGeneration || !lastState) return;
    // 翻页期间若置顶状态改变，旧偏移量已失效，不能再用旧页覆盖新的总数。
    const current = buildGroups(lastState).find(
      (item) => item.directoryId === directoryId,
    );
    if (
      !current ||
      current.activeCount !== group.activeCount ||
      current.total !== group.total
    )
      return;
    const known = new Set([
      ...lastState.conversations.map(
        (conversation) => conversation.conversationId,
      ),
      ...(extraByDirectory.get(directoryId) ?? []).map(
        (conversation) => conversation.conversationId,
      ),
    ]);
    const extra = extraByDirectory.get(directoryId) ?? [];
    for (const conversation of page.items) {
      if (known.has(conversation.conversationId)) continue;
      known.add(conversation.conversationId);
      extra.push(conversation);
    }
    extraByDirectory.set(directoryId, extra);
    totalOverrides.set(directoryId, page.total);
  } catch (error) {
    if (generation !== pairingGeneration) return;
    showNotice(
      (error as Error).message || t("remote.threads.loadMoreFailed"),
      true,
    );
  } finally {
    if (generation === pairingGeneration) {
      loadingDirectory = null;
      if (lastState) renderThreads(lastState);
    }
  }
};

/** 新建会话：创建 → 失效消息区缓存 → 刷新快照（顶栏按钮与动作面板共用）。 */
export const createNewChat = async (ctx: AppContext): Promise<void> => {
  await startNewChat();
  ctx.invalidateTimeline();
  await ctx.refresh(false);
};

/**
 * 切换会话（会话列表、只读收尾栏的「返回主会话」与 Workflow 节点会话共用）：
 * 关闭浮层 → 立即高亮目标条目并显示骨架屏 → 通知桌面端切换 → 刷新快照。
 *
 * 选中与骨架屏是乐观反馈（不等服务端响应），与桌面端「选中即切换、历史加载中
 * 显示骨架屏」一致：点击的瞬间列表条目就切换、消息区进入加载占位，桌面端切换
 * 结果到达后由快照接管；请求失败或快照未跟上则回退到真实快照。
 * directoryId 为空时由桌面端按会话记录解析。
 */
export const selectThread = async (
  ctx: AppContext,
  conversationId: string,
  directoryId: string,
): Promise<void> => {
  if (!conversationId) return;
  closeOverlays(false);
  // 已是当前会话：只收起列表，不重复切换（避免多余的骨架屏闪烁）。
  if (conversationId === lastState?.activeConversationId) return;
  pendingConversationId = conversationId;
  if (lastState) renderThreads(lastState);
  ctx.beginConversationSwitch(conversationId);
  // 骨架屏已就位：让下一次快照必定重绘消息区（即使签名未变），避免过渡态滞留。
  ctx.invalidateTimeline();
  try {
    await selectConversation(conversationId, directoryId);
    await ctx.refresh(false);
  } catch (error) {
    showNotice((error as Error).message, true);
  } finally {
    if (pendingConversationId === conversationId) {
      // 切换未生效（请求失败 / 快照未跟上）：撤销乐观选中，回退到真实快照。
      pendingConversationId = null;
      if (lastState) renderThreads(lastState);
      ctx.cancelConversationSwitch();
    }
  }
};

const openThreadSheet = (): void => {
  rememberOverlayTrigger();
  hideOverlays();
  beginOverlay();
  $("scrim").classList.add("open");
  $("threadSheet").classList.add("open");
  // 将键盘焦点移入抽屉，但不主动唤起手机软键盘。
  $("closeSheet").focus({ preventScroll: true });
};

/**
 * 递归查找会话（含 Workflow 节点与子代理子层）：顶栏标题据此识别子会话，
 * 避免打开子会话后标题退化为「新对话」。
 */
export const findConversation = (
  state: SnowRemoteState | null,
  conversationId: string | null,
): SnowRemoteConversation | null => {
  if (!state || !conversationId) return null;
  const search = (
    items: SnowRemoteConversation[],
  ): SnowRemoteConversation | null => {
    for (const item of items) {
      if (item.conversationId === conversationId) return item;
      const found = search(item.children);
      if (found) return found;
    }
    return null;
  };
  const match = search(state.conversations);
  if (match) return match;
  for (const extra of extraByDirectory.values()) {
    const loaded = search(extra);
    if (loaded) return loaded;
  }
  // 当前活动会话可能被分页挤出首页：优先保留快照单独下发的身份，顶栏不退回「新对话」。
  const active = state.activeConversation;
  if (active?.conversationId === conversationId) return active;
  if (active?.children.length) {
    const found = search(active.children);
    if (found) return found;
  }
  return null;
};

export const initThreads = (ctx: AppContext): void => {
  const search = $<HTMLInputElement>("threadSearch");
  const clear = $("threadSearchClear");
  const list = $("threadList");
  const openActions = initThreadActions(
    ctx,
    (id) => findConversation(lastState, id),
    applySavedThread,
  );
  let savedScrollTop = 0;
  const updateSearch = (): void => {
    clear.hidden = !search.value;
    const query = search.value.trim().toLowerCase();
    if (query === searchQuery) return;
    if (!searchQuery) savedScrollTop = list.scrollTop;
    searchQuery = query;
    searchCollapsedIds.clear();
    searchGroupOverrides.clear();
    if (lastState) renderThreads(lastState);
    list.scrollTop = query ? 0 : savedScrollTop;
  };
  const clearSearch = (): void => {
    search.value = "";
    updateSearch();
    search.focus({ preventScroll: true });
  };
  search.oninput = updateSearch;
  clear.onclick = clearSearch;
  search.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      event.stopPropagation();
      clearSearch();
    } else if (event.key === "Enter") {
      search.blur();
    }
  };
  $("historyButton").onclick = openThreadSheet;
  $("closeSheet").onclick = () => {
    closeOverlays(false);
  };
  $("scrim").onclick = () => {
    closeOverlays(false);
  };
  // 移动端长按会话条目打开操作菜单；PC 端使用条目内的菜单按钮。
  let pressTimer = 0;
  let pressItem: HTMLElement | null = null;
  let pressX = 0;
  let pressY = 0;
  const isWideLayout = (): boolean =>
    window.matchMedia("(min-width: 900px)").matches;
  const cancelLongPress = (): void => {
    if (pressTimer) window.clearTimeout(pressTimer);
    pressTimer = 0;
    pressItem = null;
  };
  // 长按触发后吞掉紧随其后的 click，避免选中会话或误关刚弹出的菜单。
  const swallowNextClick = (): void => {
    let timeout = 0;
    function done(): void {
      window.clearTimeout(timeout);
      document.removeEventListener("click", swallow, true);
    }
    function swallow(event: Event): void {
      event.preventDefault();
      event.stopPropagation();
      done();
    }
    timeout = window.setTimeout(done, 600);
    document.addEventListener("click", swallow, true);
  };
  list.addEventListener("pointerdown", (event) => {
    if (isWideLayout() || !event.isPrimary) return;
    const target = event.target as HTMLElement;
    if (
      target.closest(
        "[data-thread-actions], [data-toggle-children], [data-toggle-group], [data-load-more]",
      )
    ) {
      return;
    }
    const item = target.closest<HTMLElement>(".thread-item");
    if (!item) return;
    cancelLongPress();
    pressItem = item;
    pressX = event.clientX;
    pressY = event.clientY;
    pressTimer = window.setTimeout(() => {
      const conversationId = pressItem?.dataset.conversation ?? "";
      cancelLongPress();
      if (!conversationId) return;
      const conversation = findConversation(lastState, conversationId);
      if (!conversation || !canManageThread(conversation)) return;
      swallowNextClick();
      openActions(conversationId);
    }, 500);
  });
  list.addEventListener("pointermove", (event) => {
    if (!pressItem) return;
    if (Math.hypot(event.clientX - pressX, event.clientY - pressY) > 10) {
      cancelLongPress();
    }
  });
  list.addEventListener("pointerup", cancelLongPress);
  list.addEventListener("pointercancel", cancelLongPress);
  list.addEventListener("pointerleave", cancelLongPress);
  // 移动端长按条目时拦截系统文本选择 / 上下文菜单，并兜底打开操作菜单。
  list.addEventListener("contextmenu", (event) => {
    if (isWideLayout()) return;
    const item = (event.target as HTMLElement).closest<HTMLElement>(
      ".thread-item",
    );
    if (!item) return;
    event.preventDefault();
    cancelLongPress();
    const conversationId = item.dataset.conversation ?? "";
    const conversation = findConversation(lastState, conversationId);
    if (!conversation || !canManageThread(conversation)) return;
    swallowNextClick();
    openActions(conversationId);
  });
  list.onclick = async (event) => {
    const target = event.target as HTMLElement;
    const manage = target.closest<HTMLButtonElement>("[data-thread-actions]");
    if (manage) {
      openActions(manage.dataset.threadActions ?? "");
      return;
    }
    const loadMoreButton = target.closest<HTMLElement>("[data-load-more]");
    if (loadMoreButton) {
      const directoryId = loadMoreButton.dataset.loadMore ?? "";
      if (directoryId) await loadMoreConversations(directoryId);
      return;
    }
    // 子层展开/收起：不打开会话，只重绘列表（签名变化即触发重建）。
    const toggle = target.closest<HTMLElement>("[data-toggle-children]");
    if (toggle) {
      const conversationId = toggle.dataset.toggleChildren ?? "";
      if (conversationId) {
        const toggled = searchQuery ? searchCollapsedIds : expandedIds;
        if (!toggled.delete(conversationId)) toggled.add(conversationId);
        if (lastState) renderThreads(lastState);
      }
      return;
    }
    // 分组（项目）收起/展开：不打开会话，只重绘列表。
    const groupToggle = target.closest<HTMLElement>("[data-toggle-group]");
    if (groupToggle) {
      const directoryId = groupToggle.dataset.toggleGroup ?? "";
      if (directoryId && lastState) {
        const overrides = searchQuery ? searchGroupOverrides : groupOverrides;
        const expanded = groupToggle.getAttribute("aria-expanded") === "true";
        overrides.set(directoryId, !expanded);
        renderThreads(lastState);
      }
      return;
    }
    const button = target.closest<HTMLElement>(".thread-item");
    if (!button) return;
    await selectThread(
      ctx,
      button.dataset.conversation ?? "",
      button.dataset.directory ?? "",
    );
  };
};
