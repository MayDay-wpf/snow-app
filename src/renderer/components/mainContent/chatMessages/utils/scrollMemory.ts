const MAX_ENTRIES = 80;

const positions = new Map<string, number>();

export const saveScrollPosition = (
  conversationId: string,
  scrollTop: number,
): void => {
  if (!conversationId || !Number.isFinite(scrollTop)) {
    return;
  }
  positions.delete(conversationId);
  positions.set(conversationId, Math.max(0, scrollTop));
  if (positions.size > MAX_ENTRIES) {
    const oldest = positions.keys().next().value;
    if (oldest) {
      positions.delete(oldest);
    }
  }
};

export const readScrollPosition = (conversationId: string): number | null => {
  if (!conversationId) {
    return null;
  }
  return positions.get(conversationId) ?? null;
};

export const clearScrollPosition = (conversationId: string): void => {
  positions.delete(conversationId);
};
