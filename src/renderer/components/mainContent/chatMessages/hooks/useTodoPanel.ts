import { useMemo, useRef } from "react";
import type { ChatConversationMessage } from "../utils/conversationTypes";

export type TodoStatus = "pending" | "inProgress" | "completed";

export type TodoItem = {
  id: string;
  content: string;
  status: TodoStatus;
  createdAt: string;
  updatedAt: string;
  parentId?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isValidStatus = (value: unknown): value is TodoStatus =>
  typeof value === "string" &&
  ["pending", "inProgress", "completed"].includes(value);

/**
 * Parse a todo-manage tool result JSON into a TodoItem array.
 * Returns null if the result is not a valid todo list.
 * 远控桥（RemoteControlBridge）复用同一解析：它拿到的是直接调用工具后的
 * 结果 JSON，与消息里的工具结果同形，因此不再重复实现校验。
 */
export const parseTodoResult = (
  result: string | undefined,
): { todos: TodoItem[]; sessionId: string } | null => {
  if (!result) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(result);
    if (!isRecord(parsed)) {
      return null;
    }

    // A `message` field is only an accompanying hint (e.g. "no TODOs yet"),
    // it does not invalidate a well-formed todo list.
    if (typeof parsed.error === "string") {
      return null;
    }

    if (typeof parsed.sessionId === "string" && Array.isArray(parsed.todos)) {
      const todos = parsed.todos
        .filter(isRecord)
        .map((t) => ({
          id: typeof t.id === "string" ? t.id : "",
          content: typeof t.content === "string" ? t.content : "",
          status: isValidStatus(t.status) ? t.status : "pending",
          createdAt: typeof t.createdAt === "string" ? t.createdAt : "",
          updatedAt: typeof t.updatedAt === "string" ? t.updatedAt : "",
          parentId: typeof t.parentId === "string" ? t.parentId : undefined,
        }))
        .filter((t) => t.id);
      return { todos, sessionId: parsed.sessionId };
    }

    return null;
  } catch {
    return null;
  }
};

const EMPTY_TODOS: TodoItem[] = [];

/**
 * Extract the latest TODO list from conversation messages by scanning
 * all tool calls to `todo-todo-manage` and taking the last
 * successful result that contains a todo array.
 */
export const useTodoPanel = (
  messages: ChatConversationMessage[],
): {
  todos: TodoItem[];
  sessionId: string | null;
  /** 最后一条可用 todo 结果原文；不变即待办未变化，供下游当刷新键。 */
  signature: string | null;
  totalCount: number;
  completedCount: number;
  incompleteCount: number;
} => {
  // 结果文本不变时保持 todos / sessionId 引用稳定，避免流式期间下游反复重建。
  const cacheRef = useRef<{
    signature: string | null;
    todos: TodoItem[];
    sessionId: string | null;
  }>({ signature: null, todos: EMPTY_TODOS, sessionId: null });

  // 从尾部倒序取最近一条可解析结果：流式期间每 token 都会重跑，必须命中即停。
  const signature = useMemo(() => {
    const cached = cacheRef.current.signature;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const toolCalls = messages[i].toolCalls;
      if (!toolCalls) {
        continue;
      }
      for (let j = toolCalls.length - 1; j >= 0; j -= 1) {
        const toolCall = toolCalls[j];
        if (toolCall.name !== "todo-todo-manage" || !toolCall.result) {
          continue;
        }
        // 已解析过的结果直接复用，省掉每 token 的 JSON.parse。
        if (toolCall.result === cached) {
          return cached;
        }
        if (parseTodoResult(toolCall.result) !== null) {
          return toolCall.result;
        }
      }
    }
    return null;
  }, [messages]);

  if (cacheRef.current.signature !== signature) {
    const parsed = signature ? parseTodoResult(signature) : null;
    cacheRef.current = {
      signature,
      todos: parsed?.todos ?? EMPTY_TODOS,
      sessionId: parsed?.sessionId ?? null,
    };
  }
  const { todos, sessionId } = cacheRef.current;

  const totalCount = todos.length;
  const completedCount = todos.filter((t) => t.status === "completed").length;
  const incompleteCount = totalCount - completedCount;

  return {
    todos,
    sessionId,
    signature,
    totalCount,
    completedCount,
    incompleteCount,
  };
};
