import { ipcMain } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import type { NativeBridge } from "../../native/types";
import { safeSend } from "../../utils/safeSend";

const MEMORY_KINDS = [
  "fact",
  "decision",
  "preference",
  "pitfall",
  "task_state",
] as const;

const MEMORY_STATUSES = ["active", "pending", "archived"] as const;

const requireDirectoryId = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Directory ID is required for project memories");
  }
  return value.trim();
};

const requireMemoryId = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Memory ID is required");
  }
  return value.trim();
};

const optionalKind = (value: unknown): string | undefined =>
  typeof value === "string" &&
  (MEMORY_KINDS as readonly string[]).includes(value.trim().toLowerCase())
    ? value.trim().toLowerCase()
    : undefined;

const optionalStatus = (value: unknown): string | undefined =>
  typeof value === "string" &&
  (MEMORY_STATUSES as readonly string[]).includes(value.trim().toLowerCase())
    ? value.trim().toLowerCase()
    : undefined;

const optionalTags = (value: unknown): string[] | undefined =>
  Array.isArray(value)
    ? value
        .filter((tag): tag is string => typeof tag === "string")
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag !== "")
    : undefined;

const optionalImportance = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(5, Math.max(1, Math.round(value)));
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) {
      return Math.min(5, Math.max(1, parsed));
    }
  }
  return undefined;
};

const optionalScope = (value: unknown): string | undefined =>
  typeof value === "string" &&
  ["all", "project", "global"].includes(value.trim().toLowerCase())
    ? value.trim().toLowerCase()
    : undefined;

export const registerMemoryHandlers = (native: NativeBridge): void => {
  ipcMain.handle(
    "memories:list",
    (
      _event,
      directoryId: unknown,
      limit: unknown,
      offset: unknown,
      status: unknown,
      kind: unknown,
      scope: unknown,
    ) => {
      const safeLimit =
        typeof limit === "number" && limit > 0 ? Math.floor(limit) : 50;
      const safeOffset =
        typeof offset === "number" && offset > 0 ? Math.floor(offset) : 0;
      const scopeFilter = optionalScope(scope);
      // 全局视图不依赖项目；项目 / 全部视图仍要求已选项目。
      const safeDirectoryId =
        scopeFilter === "global"
          ? typeof directoryId === "string"
            ? directoryId.trim()
            : ""
          : requireDirectoryId(directoryId);
      return native.listProjectMemories(
        safeDirectoryId,
        safeLimit,
        safeOffset,
        optionalStatus(status),
        optionalKind(kind),
        scopeFilter,
      );
    },
  );

  // 面板关键词检索：与列表同形的分页返回（条目 + 命中总数 + 是否有更多），
  // 排序复用 AI 侧 memory-search 的打分逻辑。
  ipcMain.handle(
    "memories:search",
    (
      _event,
      directoryId: unknown,
      query: unknown,
      limit: unknown,
      offset: unknown,
      status: unknown,
      kind: unknown,
      scope: unknown,
    ) => {
      if (typeof query !== "string" || !query.trim()) {
        throw new Error("Search query is required");
      }
      const safeLimit =
        typeof limit === "number" && limit > 0 ? Math.floor(limit) : 30;
      const safeOffset =
        typeof offset === "number" && offset > 0 ? Math.floor(offset) : 0;
      const scopeFilter = optionalScope(scope);
      const safeDirectoryId =
        scopeFilter === "global"
          ? typeof directoryId === "string"
            ? directoryId.trim()
            : ""
          : requireDirectoryId(directoryId);
      return native.searchProjectMemories(
        safeDirectoryId,
        query.trim(),
        safeLimit,
        safeOffset,
        optionalStatus(status),
        optionalKind(kind),
        scopeFilter,
      );
    },
  );

  ipcMain.handle(
    "memories:create",
    (
      _event,
      directoryId: unknown,
      kind: unknown,
      title: unknown,
      content: unknown,
      importance: unknown,
      tags: unknown,
      isGlobal: unknown,
    ) => {
      if (typeof title !== "string" || !title.trim()) {
        throw new Error("Memory title is required");
      }
      if (typeof content !== "string" || !content.trim()) {
        throw new Error("Memory content is required");
      }
      return native.upsertProjectMemory(
        // 跨项目记忆以空 directory_id 存储
        isGlobal === true ? "" : requireDirectoryId(directoryId),
        optionalKind(kind) ?? "fact",
        title,
        content,
        optionalImportance(importance) ?? 2,
        optionalTags(tags),
        // 手动面板创建：source=user，status=active
        "user",
        "active",
      );
    },
  );

  ipcMain.handle(
    "memories:update",
    (
      _event,
      memoryId: unknown,
      kind: unknown,
      title: unknown,
      content: unknown,
      importance: unknown,
      status: unknown,
      tags: unknown,
      directoryId: unknown,
    ) => {
      return native.updateProjectMemory(
        requireMemoryId(memoryId),
        optionalKind(kind),
        typeof title === "string" && title.trim() ? title : undefined,
        typeof content === "string" && content.trim() ? content : undefined,
        optionalImportance(importance),
        optionalStatus(status),
        optionalTags(tags),
        // "" = 迁为跨项目，非空 = 归入该项目
        typeof directoryId === "string" ? directoryId.trim() : undefined,
      );
    },
  );

  ipcMain.handle("memories:delete", (_event, memoryId: unknown) => {
    return native.deleteProjectMemory(requireMemoryId(memoryId));
  });

  ipcMain.handle("memories:clear", (_event, directoryId: unknown) => {
    return native.clearProjectMemories(requireDirectoryId(directoryId));
  });

  // 清空跨项目用户记忆：影响所有项目的注入内容，渲染层需二次确认。
  ipcMain.handle("memories:clear-global", (event) => {
    return native.clearGlobalMemories().then((deleted) => {
      if (deleted > 0) {
        safeSend(event.sender, "memories:changed", undefined);
      }
      return deleted;
    });
  });

  ipcMain.handle("memories:stats", (_event, directoryId: unknown) => {
    // 全局视图没有激活项目：空目录仍可返回全局计数。
    const safeDirectoryId =
      typeof directoryId === "string" ? directoryId.trim() : "";
    return native.getProjectMemoryStats(safeDirectoryId);
  });

  ipcMain.handle(
    "memories:count-by-conversations",
    (_event, conversationIds: unknown) => {
      const safeIds = Array.isArray(conversationIds)
        ? conversationIds.filter(
            (id): id is string => typeof id === "string" && id.trim() !== "",
          )
        : [];
      return native.countProjectMemoriesByConversations(safeIds);
    },
  );

  ipcMain.handle(
    "memories:list-by-conversation",
    (_event, conversationId: unknown, limit: unknown) => {
      if (typeof conversationId !== "string" || !conversationId.trim()) {
        throw new Error("Conversation ID is required");
      }
      const safeLimit =
        typeof limit === "number" && limit > 0 ? Math.floor(limit) : 50;
      return native.listProjectMemoriesByConversation(
        conversationId.trim(),
        safeLimit,
      );
    },
  );

  // 会话树溯源：主会话 + 其子代理 / WorkFlow 节点会话保存的记忆一并返回。
  ipcMain.handle(
    "memories:list-by-conversations",
    (_event, conversationIds: unknown, limit: unknown) => {
      const safeIds = Array.isArray(conversationIds)
        ? conversationIds.filter(
            (id): id is string => typeof id === "string" && id.trim() !== "",
          )
        : [];
      if (safeIds.length === 0) {
        return Promise.resolve([]);
      }
      const safeLimit =
        typeof limit === "number" && limit > 0 ? Math.floor(limit) : 200;
      return native.listProjectMemoriesByConversations(safeIds, safeLimit);
    },
  );

  ipcMain.handle(
    "memories:delete-by-conversation",
    (_event, conversationId: unknown) => {
      if (typeof conversationId !== "string" || !conversationId.trim()) {
        throw new Error("Conversation ID is required");
      }
      return native.deleteProjectMemoriesByConversation(conversationId.trim());
    },
  );

  // 回滚预览：列出将被清理的记忆（boundary 二选一，cascade 为级联会话）。
  ipcMain.handle(
    "memories:list-for-rollback",
    (
      _event,
      conversationId: unknown,
      boundaryMessageId: unknown,
      boundaryResponseId: unknown,
      cascadeConversationIds: unknown,
    ) => {
      if (typeof conversationId !== "string" || !conversationId.trim()) {
        throw new Error("Conversation ID is required");
      }
      const safeBoundaryMessageId =
        typeof boundaryMessageId === "string" && boundaryMessageId.trim()
          ? boundaryMessageId.trim()
          : undefined;
      const safeBoundaryResponseId =
        typeof boundaryResponseId === "string" && boundaryResponseId.trim()
          ? boundaryResponseId.trim()
          : undefined;
      const safeCascadeIds = Array.isArray(cascadeConversationIds)
        ? cascadeConversationIds.filter(
            (id): id is string => typeof id === "string" && id.trim() !== "",
          )
        : [];
      return native.listProjectMemoriesForRollback(
        conversationId.trim(),
        safeBoundaryMessageId,
        safeBoundaryResponseId,
        safeCascadeIds,
      );
    },
  );

  // 回滚确认后：按 memory_id 批量删除记忆。
  ipcMain.handle(
    "memories:delete-by-ids",
    async (_event: IpcMainInvokeEvent, memoryIds: unknown) => {
      const safeIds = Array.isArray(memoryIds)
        ? memoryIds.filter(
            (id): id is string => typeof id === "string" && id.trim() !== "",
          )
        : [];
      const deleted = await native.deleteProjectMemoriesByIds(safeIds);
      // 记忆有实际删除时广播变更（回滚清理等场景），侧边栏徽标据此
      // 刷新；directoryId 传 undefined 让各窗口刷新自己活动项目的统计。
      if (deleted > 0) {
        safeSend(_event.sender, "memories:changed", undefined);
      }
      return deleted;
    },
  );
};
