import { ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import type {
  MemoryKind,
  MemoryPage,
  MemoryRecord,
  MemoryScopeFilter,
  MemoryStats,
  MemoryStatus,
} from "../types";

export const memoryApi = {
  listProjectMemories: (
    directoryId: string,
    limit: number,
    offset: number,
    status?: MemoryStatus,
    kind?: MemoryKind,
    scope?: MemoryScopeFilter,
  ): Promise<MemoryPage> =>
    ipcRenderer.invoke(
      "memories:list",
      directoryId,
      limit,
      offset,
      status,
      kind,
      scope,
    ),

  /** 关键词检索（复用 AI 侧 memory-search 的相关性排序），返回分页 + 命中总数。 */
  searchProjectMemories: (
    directoryId: string,
    query: string,
    limit: number,
    offset: number,
    status?: MemoryStatus,
    kind?: MemoryKind,
    scope?: MemoryScopeFilter,
  ): Promise<MemoryPage> =>
    ipcRenderer.invoke(
      "memories:search",
      directoryId,
      query,
      limit,
      offset,
      status,
      kind,
      scope,
    ),

  createProjectMemory: (
    directoryId: string,
    kind: MemoryKind,
    title: string,
    content: string,
    importance?: number,
    tags?: string[],
    isGlobal?: boolean,
  ): Promise<MemoryRecord> =>
    ipcRenderer.invoke(
      "memories:create",
      directoryId,
      kind,
      title,
      content,
      importance,
      tags,
      isGlobal,
    ),

  updateProjectMemory: (
    memoryId: string,
    updates: {
      kind?: MemoryKind;
      title?: string;
      content?: string;
      importance?: number;
      status?: MemoryStatus;
      tags?: string[];
      /** 作用域迁移："" = 跨项目，项目 ID = 归入该项目。 */
      directoryId?: string;
    },
  ): Promise<MemoryRecord> =>
    ipcRenderer.invoke(
      "memories:update",
      memoryId,
      updates.kind,
      updates.title,
      updates.content,
      updates.importance,
      updates.status,
      updates.tags,
      updates.directoryId,
    ),

  deleteProjectMemory: (memoryId: string): Promise<boolean> =>
    ipcRenderer.invoke("memories:delete", memoryId),

  clearProjectMemories: (directoryId: string): Promise<number> =>
    ipcRenderer.invoke("memories:clear", directoryId),

  /** 清空跨项目用户记忆（全局作用域）；返回删除条数。 */
  clearGlobalMemories: (): Promise<number> =>
    ipcRenderer.invoke("memories:clear-global"),

  getProjectMemoryStats: (directoryId: string): Promise<MemoryStats> =>
    ipcRenderer.invoke("memories:stats", directoryId),

  /** 删除确认弹窗用：统计一组会话（含级联子会话）关联的记忆条数。 */
  countProjectMemoriesByConversations: (
    conversationIds: string[],
  ): Promise<number> =>
    ipcRenderer.invoke("memories:count-by-conversations", conversationIds),

  listProjectMemoriesByConversation: (
    conversationId: string,
    limit?: number,
  ): Promise<MemoryRecord[]> =>
    ipcRenderer.invoke("memories:list-by-conversation", conversationId, limit),

  /** 会话树溯源：一次取回主会话 + 子代理 / WorkFlow 节点会话保存的记忆。 */
  listProjectMemoriesByConversations: (
    conversationIds: string[],
    limit?: number,
  ): Promise<MemoryRecord[]> =>
    ipcRenderer.invoke(
      "memories:list-by-conversations",
      conversationIds,
      limit,
    ),

  deleteProjectMemoriesByConversation: (
    conversationId: string,
  ): Promise<number> =>
    ipcRenderer.invoke("memories:delete-by-conversation", conversationId),

  /** 回滚预览：列出被回滚轮次（含级联会话）保存的项目记忆清单。 */
  listProjectMemoriesForRollback: (
    conversationId: string,
    boundaryMessageId?: string,
    boundaryResponseId?: string,
    cascadeConversationIds?: string[],
  ): Promise<MemoryRecord[]> =>
    ipcRenderer.invoke(
      "memories:list-for-rollback",
      conversationId,
      boundaryMessageId,
      boundaryResponseId,
      cascadeConversationIds,
    ),

  /** 回滚确认后：按 memory_id 批量删除记忆，返回删除条数。 */
  deleteProjectMemoriesByIds: (memoryIds: string[]): Promise<number> =>
    ipcRenderer.invoke("memories:delete-by-ids", memoryIds),

  /** AI 记忆写工具（memory-save/update/delete）成功后由主进程广播。 */
  onMemoriesChanged: (
    callback: (directoryId: string | undefined) => void,
  ): (() => void) => {
    const handler = (
      _event: IpcRendererEvent,
      directoryId: string | undefined,
    ): void => {
      callback(directoryId);
    };

    ipcRenderer.on("memories:changed", handler);

    return () => {
      ipcRenderer.removeListener("memories:changed", handler);
    };
  },
};
