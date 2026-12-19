import type {
  ChatConversationRecord,
  WorkspaceDirectoryRecord,
} from "../../preload";
import {
  REMOTE_CONVERSATION_TITLE_LIMIT,
  type SnowRemoteConversation,
  type SnowRemoteConversationChange,
  type SnowRemoteConversationMutationResult,
  type SnowRemoteState,
} from "../types/remoteControl";
import type { useChatConversationContext } from "./mainContent/chatMessages";

type ConversationContext = Pick<
  ReturnType<typeof useChatConversationContext>,
  | "conversationListVersion"
  | "streamingConversationIds"
  | "attentionRequiredConversationIds"
  | "updateConversationSummary"
  | "refreshConversations"
>;

type ListSnapshot = Pick<
  SnowRemoteState,
  "conversations" | "conversationTotals"
>;
const FIRST_PAGE_SIZE = 30;
const LIST_TTL_MS = 5_000;

type RevisionSource = Pick<
  ChatConversationRecord,
  "title" | "summary" | "status"
>;

/** 两个 32 位 FNV 变体拼成稳定的非安全摘要，仅用于发现陈旧修改。 */
const revisionHash = (input: string): string => {
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193);
    right = Math.imul(right ^ (code + index), 0x85ebca6b);
  }
  return `${(left >>> 0).toString(36)}.${(right >>> 0).toString(36)}`;
};

/** 名称版本来自数据库原始 title/summary，而不是手机端经过脱敏和截断的显示名。 */
export const nameRevisionOf = (
  record: Pick<RevisionSource, "title" | "summary">,
): string =>
  `n1:${revisionHash(JSON.stringify([record.title ?? "", record.summary ?? ""]))}`;

/** 管理状态版本来自数据库原始 status。 */
export const statusRevisionOf = (
  record: Pick<RevisionSource, "status">,
): string => `s1:${record.status ?? ""}`;

/** 用原始记录刷新远端 DTO 的版本字段，防止预览转换丢失用于并发校验的信息。 */
export const withConversationRevisions = <T extends SnowRemoteConversation>(
  item: T,
  record: RevisionSource,
): T => ({
  ...item,
  nameRevision: nameRevisionOf(record),
  statusRevision: statusRevisionOf(record),
});

/** 普通会话分页只包含 active；置顶项独立查询，不占用普通列表的分页额度。 */
const loadWorkspace = async (workspace: WorkspaceDirectoryRecord) => {
  const [page, pins] = await Promise.all([
    window.snow.listChatConversationsPaginated(
      workspace.directoryId,
      FIRST_PAGE_SIZE,
      0,
    ),
    window.snow.listPinnedConversations(workspace.directoryId),
  ]);
  // 两次读取之间可能发生置顶操作，同一 ID 不能重复出现在实时补丁的键列表中。
  const items = new Map(page.items.map((item) => [item.conversationId, item]));
  for (const item of pins) items.set(item.conversationId, item);
  return { workspace, items: Array.from(items.values()), total: page.total };
};

const requireTarget = (
  record: ChatConversationRecord | null,
  directoryId: string,
): ChatConversationRecord => {
  if (
    !record ||
    record.directoryId !== directoryId ||
    record.conversationType !== "main" ||
    (record.status !== "active" && record.status !== "pin")
  ) {
    throw new Error("目标会话不可用，请刷新列表后重试");
  }
  return record;
};

/** 每个远控桥实例持有自己的快照。只缓存静态字段，运行态和子树仍由桥实时挂载。 */
export const createRemoteConversationList = (
  getContext: () => ConversationContext,
  toRemote: (
    record: ChatConversationRecord,
    workspaceName: string,
  ) => SnowRemoteConversation,
) => {
  let cache: ListSnapshot = { conversations: [], conversationTotals: {} };
  let expiresAt = 0;
  let version = -1;
  let generation = 0;

  const reload = async (ticket: number): Promise<void> => {
    const directories = await window.snow.listWorkspaceDirectories();
    const pages = await Promise.all(directories.map(loadWorkspace));
    if (ticket !== generation) return;
    cache = {
      conversations: pages
        .flatMap(({ workspace, items }) =>
          items.map((item) =>
            withConversationRevisions(toRemote(item, workspace.name), item),
          ),
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      conversationTotals: Object.fromEntries(
        pages.map(({ workspace, total }) => [workspace.directoryId, total]),
      ),
    };
    expiresAt = Date.now() + LIST_TTL_MS;
  };

  const snapshot = (): ListSnapshot => {
    const nextVersion = getContext().conversationListVersion;
    if (nextVersion !== version || Date.now() >= expiresAt) {
      version = nextVersion;
      const ticket = ++generation;
      // 跨工作区查询不能阻塞首帧和聊天推送。保留旧快照，失败时缩短重试间隔。
      expiresAt = Date.now() + LIST_TTL_MS;
      void reload(ticket).catch(() => {
        if (ticket === generation) expiresAt = Date.now() + 1_000;
      });
    }
    return cache;
  };

  const mutate = async (
    conversationId: string,
    directoryId: string,
    change: SnowRemoteConversationChange,
  ): Promise<SnowRemoteConversationMutationResult> => {
    if (!conversationId?.trim() || !directoryId?.trim())
      throw new Error("会话参数无效");
    const [directories, record] = await Promise.all([
      window.snow.listWorkspaceDirectories(),
      window.snow.getChatConversation(conversationId),
    ]);
    const workspace = directories.find(
      (item) => item.directoryId === directoryId,
    );
    if (!workspace) throw new Error("目标工作区不可用");
    const target = requireTarget(record, directoryId);
    const context = getContext();
    if (
      context.streamingConversationIds.has(conversationId) ||
      context.attentionRequiredConversationIds.has(conversationId)
    ) {
      throw new Error("请在会话运行结束后再操作");
    }
    const changeWithRevision = change as SnowRemoteConversationChange & {
      expectedRevision?: unknown;
    };
    const rawRevision = changeWithRevision?.expectedRevision;
    const expectedRevision =
      rawRevision === undefined || rawRevision === null
        ? undefined
        : rawRevision;
    if (
      expectedRevision !== undefined &&
      (typeof expectedRevision !== "string" || !expectedRevision.trim())
    ) {
      throw new Error("会话版本无效");
    }
    const expected =
      typeof expectedRevision === "string"
        ? expectedRevision.trim()
        : undefined;

    const invalidateAndRefresh = (): void => {
      generation += 1;
      expiresAt = 0;
      getContext().refreshConversations();
    };

    const conflictResult = async (
      fallback: SnowRemoteConversation | null,
    ): Promise<SnowRemoteConversationMutationResult> => {
      const latest = await window.snow
        .getChatConversation(conversationId)
        .catch(() => null);
      let item = fallback;
      if (
        latest &&
        latest.directoryId === directoryId &&
        latest.conversationType === "main"
      ) {
        item = withConversationRevisions(
          toRemote(latest, workspace.name),
          latest,
        );
      } else if (latest === null) {
        item = null;
      }
      invalidateAndRefresh();
      return { ok: false, conflict: true, item };
    };

    const currentItem = (): SnowRemoteConversation =>
      withConversationRevisions(toRemote(target, workspace.name), target);

    if (expected !== undefined) {
      const actual =
        change?.action === "rename"
          ? nameRevisionOf(target)
          : statusRevisionOf(target);
      if (actual !== expected) return conflictResult(currentItem());
    }

    if (change?.action === "rename" && typeof change.title === "string") {
      const title = change.title.trim();
      if (
        !title ||
        title.length > REMOTE_CONVERSATION_TITLE_LIMIT ||
        /[\x00-\x1f\x7f]/.test(title)
      ) {
        throw new Error("会话名称无效");
      }
      if (expected !== undefined) {
        const written = await window.snow.renameConversationIfUnchanged(
          conversationId,
          title,
          target.title ?? "",
          target.summary ?? "",
        );
        if (!written) return conflictResult(currentItem());
      } else {
        await window.snow.renameConversation(conversationId, title);
      }
      getContext().updateConversationSummary(conversationId, title);
    } else if (change?.action === "pin" && typeof change.pinned === "boolean") {
      const status = change.pinned ? "pin" : "active";
      if (expected !== undefined) {
        if (status !== target.status) {
          const written = await window.snow.updateConversationStatusIfUnchanged(
            conversationId,
            status,
            target.status,
          );
          if (!written) return conflictResult(currentItem());
        }
      } else if (status !== target.status) {
        await window.snow.updateConversationStatus(conversationId, status);
      }
    } else {
      throw new Error("会话操作无效");
    }
    getContext().refreshConversations();
    // 回读真实 updatedAt、标题、状态及版本，使用与常规快照相同的预览脱敏逻辑。
    const saved = requireTarget(
      await window.snow.getChatConversation(conversationId),
      directoryId,
    );
    const item = withConversationRevisions(
      toRemote(saved, workspace.name),
      saved,
    );
    // 作废写入前发起的后台查询，立即将修改交给所有订阅端；下一轮补齐分页边界。
    generation += 1;
    expiresAt = 0;
    const previous =
      cache.conversations.find(
        (row) => row.conversationId === conversationId,
      ) ?? currentItem();
    const delta =
      Number(item.status === "active") - Number(previous.status === "active");
    cache = {
      conversations: [
        item,
        ...cache.conversations.filter(
          (row) => row.conversationId !== conversationId,
        ),
      ],
      conversationTotals: {
        ...cache.conversationTotals,
        [directoryId]: Math.max(
          0,
          (cache.conversationTotals[directoryId] ?? 0) + delta,
        ),
      },
    };
    return { ok: true, item };
  };

  return { snapshot, mutate };
};
