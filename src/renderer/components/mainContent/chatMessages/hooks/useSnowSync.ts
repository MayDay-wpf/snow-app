import { useEffect } from "react";
import { resolveAdaptivePageSize } from "../utils/adaptivePaging";
import { buildConversationMessages } from "../utils/conversationHelpers";
import {
  toMessageRecordRefs,
  type ConversationContextValue,
} from "../utils/conversationTypes";

function protectedIds(ctx: ConversationContextValue) {
  const ids = new Set([
    ...ctx.streamingConversationIds,
    ...ctx.attentionRequiredConversationIds,
    ...ctx.backgroundCompactingIds,
  ]);
  if (ctx.isCompacting && ctx.compactingConversationId)
    ids.add(ctx.compactingConversationId);
  return ids;
}

// Refresh persisted history in place. Selecting the conversation would change
// focus, fire selection hooks and reset local draft/mode state.
export function useSnowSync(
  ctx: ConversationContextValue,
  detached: boolean,
  panelLoads: Map<string, Promise<void>>,
) {
  useEffect(() => {
    if (!detached)
      void window.snow.syncBusy([...protectedIds(ctx)]).catch(() => {});
  }, [
    ctx,
    detached,
    ctx.streamingConversationIds,
    ctx.attentionRequiredConversationIds,
    ctx.backgroundCompactingIds,
    ctx.isCompacting,
    ctx.compactingConversationId,
  ]);

  useEffect(() => {
    if (detached) return;
    let disposed = false;
    async function refresh(id: string) {
      await Promise.all([
        ctx.historyLoadPromisesRef.current.get(id),
        panelLoads.get(id),
      ]);
      const cached = ctx.sessionsRef.current[id];
      if (!cached || disposed || protectedIds(ctx).has(id)) return;
      const [page, record] = await Promise.all([
        window.snow.listChatMessagesPaginated(
          id,
          "",
          resolveAdaptivePageSize(),
        ),
        window.snow.getChatConversation(id),
      ]);
      if (!record || disposed) return;
      const messages = buildConversationMessages(page.items);
      ctx.setSessions((sessions) => {
        const current = sessions[id];
        const ref = ctx.sessionsRefData.current.get(id);
        if (
          !current ||
          current.messages !== cached.messages ||
          current.isStreaming ||
          current.isPaused ||
          current.isLoadingOlderMessages ||
          ref?.isSending ||
          ref?.streamPromise ||
          ref?.summaryPromise ||
          protectedIds(ctx).has(id)
        )
          return sessions;
        return {
          ...sessions,
          [id]: {
            ...current,
            messages,
            messageRecords: toMessageRecordRefs(page.items),
            summary: record.summary || record.title,
            hasMoreMessages: page.hasMore,
          },
        };
      });
    }
    const unsubscribe = window.snow.onSyncChanged((ids) => {
      ctx.setConversationListVersion((v) => v + 1);
      for (const id of ids) {
        if (
          ctx.sessionsRef.current[id] ||
          ctx.historyLoadPromisesRef.current.has(id) ||
          panelLoads.has(id)
        )
          void refresh(id).catch(() => {});
      }
    });
    return () => {
      disposed = true;
      unsubscribe();
      void window.snow.syncBusy([]).catch(() => {});
    };
  }, [ctx, detached, panelLoads]);
}
