/** 蜂群看板帖子展示辅助：主题色调与正文回显剥离（看板栏与工具卡片共用）。 */

const SUCCESS_TOPICS = new Set(["done", "completed", "finished", "完成"]);
const DANGER_TOPICS = new Set(["blocker", "blocked", "error", "阻塞"]);

export const topicToneClass = (topic: string): string => {
  const normalized = topic.trim().toLowerCase();
  if (SUCCESS_TOPICS.has(normalized)) return " is-success";
  if (DANGER_TOPICS.has(normalized)) return " is-danger";
  return "";
};

export const stripTopicEcho = (content: string, topic: string): string => {
  const trimmedTopic = topic.trim();
  if (!trimmedTopic) return content;
  const text = content.trimStart();
  const tag = `[${trimmedTopic}]`;
  if (!text.toLowerCase().startsWith(tag.toLowerCase())) return content;
  return text.slice(tag.length).trimStart() || content;
};
