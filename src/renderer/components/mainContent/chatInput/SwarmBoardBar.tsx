import {
  ChevronDown,
  ChevronUp,
  ChevronsDown,
  ChevronsUp,
  Send,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useI18n } from "../../../i18n";
import type { SwarmBoardPost } from "../../../../preload/types";
import { stripTopicEcho, topicToneClass } from "../../../utils/swarmPost";
import { BeeIcon } from "../../icons/beeIcon";

type SwarmBoardBarProps = {
  conversationId: string | null;
  /** 运行中轮询刷新，空闲时只在发布后刷新。 */
  isStreaming: boolean;
};

const POLL_INTERVAL_MS = 3000;
const PREVIEW_COUNT = 3;
const MAX_KEPT_POSTS = 100;

export const SwarmBoardBar = ({
  conversationId,
  isStreaming,
}: SwarmBoardBarProps): React.JSX.Element => {
  const { t } = useI18n();
  const [posts, setPosts] = useState<SwarmBoardPost[]>([]);
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(true);
  const [isPublishing, setIsPublishing] = useState(false);
  const [deletingIds, setDeletingIds] = useState<Set<number>>(() => new Set());
  const [expandedPostIds, setExpandedPostIds] = useState<Set<number>>(
    () => new Set(),
  );
  const [error, setError] = useState<string | null>(null);
  const lastIdRef = useRef(0);
  const wasStreamingRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!conversationId) return;
    try {
      const next = await window.snow.listSwarmBoardPosts(
        conversationId,
        lastIdRef.current || undefined,
        50,
      );
      if (next.length === 0) return;
      lastIdRef.current = next[next.length - 1].id;
      setPosts((prev) => [...prev, ...next].slice(-MAX_KEPT_POSTS));
    } catch {
      // 会话尚未落库时静默跳过
    }
  }, [conversationId]);

  useEffect(() => {
    lastIdRef.current = 0;
    wasStreamingRef.current = false;
    setPosts([]);
    setDeletingIds(new Set());
    setExpandedPostIds(new Set());
    setError(null);
    void refresh();
  }, [conversationId, refresh]);

  useEffect(() => {
    if (!isStreaming || !conversationId) return;
    const timer = window.setInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isStreaming, conversationId, refresh]);

  // 流式结束时补刷一次，避免末次轮询之后写入的帖子漏显示。
  useEffect(() => {
    if (isStreaming) {
      wasStreamingRef.current = true;
      return;
    }
    if (!conversationId || !wasStreamingRef.current) return;
    wasStreamingRef.current = false;
    void refresh();
  }, [isStreaming, conversationId, refresh]);

  const publish = useCallback(async () => {
    const content = draft.trim();
    if (!content || !conversationId || isPublishing) return;
    setIsPublishing(true);
    setError(null);
    try {
      await window.snow.publishSwarmBoardPost(conversationId, content);
      setDraft("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsPublishing(false);
    }
  }, [draft, conversationId, isPublishing, refresh]);

  const deletePost = useCallback(
    async (postId: number) => {
      if (!conversationId || deletingIds.has(postId)) return;
      setError(null);
      setDeletingIds((prev) => new Set(prev).add(postId));
      try {
        await window.snow.deleteSwarmBoardPost(conversationId, postId);
        setPosts((prev) => prev.filter((post) => post.id !== postId));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setDeletingIds((prev) => {
          const next = new Set(prev);
          next.delete(postId);
          return next;
        });
      }
    },
    [conversationId, deletingIds],
  );

  const togglePostExpanded = useCallback((postId: number) => {
    setExpandedPostIds((prev) => {
      const next = new Set(prev);
      if (next.has(postId)) next.delete(postId);
      else next.add(postId);
      return next;
    });
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void publish();
    }
  };

  const authorLabel = (post: SwarmBoardPost): string => {
    if (post.authorKind === "user") return t("swarmBoard.authorUser");
    if (post.authorKind === "main") return t("swarmBoard.authorMain");
    return post.authorLabel || t("swarmBoard.authorSubAgent");
  };

  const visiblePosts = expanded ? posts : posts.slice(-PREVIEW_COUNT);
  const hasExpandedPost = visiblePosts.some((post) =>
    expandedPostIds.has(post.id),
  );
  const disabled = !conversationId;

  return (
    <div className={`swarm-board-bar${collapsed ? " is-collapsed" : ""}`}>
      {collapsed ? (
        <button
          type="button"
          className="swarm-board-collapsed"
          onClick={() => setCollapsed(false)}
          aria-label={t("swarmBoard.expandBoard")}
          title={t("swarmBoard.expandBoard")}
        >
          <BeeIcon size={14} className="swarm-board-icon" aria-hidden="true" />
          <span className="swarm-board-collapsed-label">
            {t("swarmBoard.title")}
          </span>
          {posts.length > 0 && (
            <span className="swarm-board-collapsed-count">{posts.length}</span>
          )}
          <ChevronsUp
            size={14}
            className="swarm-board-collapsed-chevron"
            aria-hidden="true"
          />
        </button>
      ) : (
        <>
          {posts.length > 0 && (
            <div
              className={`swarm-board-posts${expanded ? " is-expanded" : ""}${
                hasExpandedPost ? " has-expanded" : ""
              }`}
            >
              {visiblePosts.map((post) => {
                const topic = post.topic.trim();
                const postExpanded = expandedPostIds.has(post.id);
                return (
                  <div
                    key={post.id}
                    className={`swarm-board-post is-${post.authorKind}${
                      postExpanded ? " is-expanded" : ""
                    }`}
                  >
                    <button
                      type="button"
                      className="swarm-board-post-toggle"
                      onClick={() => togglePostExpanded(post.id)}
                      aria-expanded={postExpanded}
                    >
                      <span className="swarm-board-post-author">
                        {authorLabel(post)}
                      </span>
                      {topic && (
                        <span
                          className={`swarm-board-post-topic${topicToneClass(topic)}`}
                        >
                          {topic}
                        </span>
                      )}
                      <span className="swarm-board-post-content">
                        {stripTopicEcho(post.content, topic)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="swarm-board-btn swarm-board-post-delete"
                      disabled={deletingIds.has(post.id)}
                      onClick={() => void deletePost(post.id)}
                      aria-label={t("swarmBoard.delete")}
                      title={t("swarmBoard.delete")}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="swarm-board-input-row">
            <BeeIcon
              size={14}
              className="swarm-board-icon"
              aria-hidden="true"
            />
            <input
              className="swarm-board-input"
              value={draft}
              disabled={disabled || isPublishing}
              placeholder={
                disabled
                  ? t("swarmBoard.placeholderDisabled")
                  : t("swarmBoard.placeholder")
              }
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
              aria-label={t("swarmBoard.placeholder")}
            />
            {posts.length > PREVIEW_COUNT && (
              <button
                type="button"
                className="swarm-board-btn"
                onClick={() => setExpanded((value) => !value)}
                aria-label={
                  expanded ? t("swarmBoard.collapse") : t("swarmBoard.expand")
                }
                title={
                  expanded ? t("swarmBoard.collapse") : t("swarmBoard.expand")
                }
              >
                {expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
              </button>
            )}
            <button
              type="button"
              className="swarm-board-btn"
              disabled={disabled || isPublishing || !draft.trim()}
              onClick={() => void publish()}
              aria-label={t("swarmBoard.publish")}
              title={t("swarmBoard.publish")}
            >
              <Send size={14} />
            </button>
            <button
              type="button"
              className="swarm-board-btn"
              onClick={() => setCollapsed(true)}
              aria-label={t("swarmBoard.collapseBoard")}
              title={t("swarmBoard.collapseBoard")}
            >
              <ChevronsDown size={14} />
            </button>
          </div>
          {error && <div className="swarm-board-error">{error}</div>}
        </>
      )}
    </div>
  );
};
