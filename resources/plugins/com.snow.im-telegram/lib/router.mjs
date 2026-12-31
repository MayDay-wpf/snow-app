/**
 * Telegram 消息路由：准入、会话绑定、命令、流式回推、审批回包、附件与断线补发。
 *
 * 数据来源与出口全部走插件元数据 / 写动作：
 * - 读取：`messages`（会话消息）、`runtime`（是否仍在流式）、`interactions`（待授权 / 待答提问）；
 * - 写入：`conversations.sendMessage` / `conversations.create` / `conversations.abort` /
 *   `conversations.activate` / `conversations.setApiProfile`，以及 `interactions.*` 四个回包动作。
 *
 * 回推方式（对比飞书只能用卡片更新）：
 * - 私聊：用 Bot API 10.x 的 `sendMessageDraft` / `sendRichMessageDraft` 草稿做流式预览，
 *   回合结束再发一条正式消息（草稿 30 秒后自毁，不能当作最终结果）；
 * - 群组 / 话题：草稿只支持私聊，因此先发一条占位消息，再用 `editMessageText` 持续更新；
 * - 富消息（`sendRichMessage`）支持 Markdown 直出（标题 / 列表 / 表格 / 公式），
 *   失败时依次退回 HTML 与纯文本。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";

import {
  MAX_RICH_CHARS,
  MAX_TEXT_CHARS,
  downloadBinary,
  markdownToHtml,
  markdownToPlain,
  splitText,
  tailWindow,
  toRichMarkdown,
} from "./telegram.mjs";

const DATA_ROOT = join(homedir(), ".snowapp");
/** 非图片附件（pdf / zip / 视频…）落到收件箱，标签值用绝对路径。 */
const INBOX_ROOT = join(DATA_ROOT, "telegram-inbox");
const TURN_TIMEOUT_MS = 20 * 60 * 1000;
/** 投递后等待回合开始流式的上限（超过即认为该回合没有输出）。 */
const TURN_START_GRACE_MS = 20000;
const APPROVAL_TTL_MS = 5 * 60 * 1000;
const MAX_SEEN_EVENTS = 500;
const MIN_UPDATE_INTERVAL_MS = 1000;
const OUTBOX_RETRY_MS = 15000;
const APPROVAL_TICK_INTERVAL = 2;
const OUTBOX_EVERY_TICKS = 4;
/** 相册（media_group）多张图片合并成一条消息再投递。 */
const MEDIA_GROUP_WINDOW_MS = 1500;
const TYPING_INTERVAL_MS = 4000;

const APPROVE_PATTERN = /^(批准|同意|允许|可以|通过|确认|yes|y|ok|approve|allow|1)$/i;
const REJECT_PATTERN = /^(拒绝|不同意|不允许|否|no|n|reject|deny|cancel|2)$/i;
/** 宿主报「会话不存在」时的错误文案（删会话、换项目都会命中）。 */
const MISSING_CONVERSATION_PATTERN = /not found|不存在|已删除|已被删除|已移除|no such/i;
/** 编辑同一条消息内容没变时 Telegram 返回 400，属于正常情况。 */
const NOT_MODIFIED_PATTERN = /message is not modified/i;
const PARSE_ERROR_PATTERN = /can't parse entities|unsupported start tag|unclosed|entity/i;

const IMAGE_EXTENSIONS = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
};

const IMAGE_MIME_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

/** 图片魔数：Telegram 的 file_path 扩展名不一定可靠，落盘前按内容判定。 */
const IMAGE_SIGNATURES = [
  { extension: ".png", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { extension: ".jpg", bytes: [0xff, 0xd8, 0xff] },
  { extension: ".gif", bytes: [0x47, 0x49, 0x46] },
  { extension: ".bmp", bytes: [0x42, 0x4d] },
];

const describe = (error) => (error instanceof Error ? error.message : String(error));

/** 当天日期目录（本地时区，与宿主 upload 目录的日期口径一致）。 */
const dateStamp = () => {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

/** 按魔数判断真实图片格式；不是受支持的图片时返回空串。 */
const sniffImage = (buffer) => {
  const signature = IMAGE_SIGNATURES.find((item) =>
    item.bytes.every((byte, index) => buffer[index] === byte),
  );
  if (signature) {
    return signature.extension;
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("latin1", 0, 4) === "RIFF" &&
    buffer.toString("latin1", 8, 12) === "WEBP"
  ) {
    return ".webp";
  }
  return "";
};

const sanitizeName = (name) => {
  const base = String(name ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim();
  const trimmed = base.slice(0, 80);
  return trimmed || "attachment";
};

/** 私聊 / 群组 / 话题各自绑定：话题（message_thread_id）单独一条会话。 */
const bindingKey = (chatId, threadId) => `${chatId}:${threadId || 0}`;

const renderModeOf = (config) =>
  ["rich", "html", "plain"].includes(config?.renderMode) ? config.renderMode : "rich";

export const createRouter = ({ ctx, store, api, log, credentials }) => {
  const turns = new Map();
  const pending = new Map();
  const seenEvents = new Set();
  const seenOrder = [];
  const mediaGroups = new Map();
  /** 相册里只有带说明的那一条会 @机器人，其余分片的媒体要跟着一起收。 */
  const allowedMediaGroups = new Map();
  let tickCount = 0;
  let lastOutboxAttempt = 0;
  let draftSeed = Math.floor(Math.random() * 900000) + 1000;

  const token = () => credentials()?.token ?? "";

  /** 更新去重：同一 chat 的 message_id 不会重复，但仍防止补发导致的双份。 */
  const seen = (keys) => {
    const list = keys.filter(Boolean);
    if (list.length === 0) {
      return false;
    }
    if (list.some((key) => seenEvents.has(key))) {
      return true;
    }
    for (const key of list) {
      seenEvents.add(key);
      seenOrder.push(key);
    }
    while (seenOrder.length > MAX_SEEN_EVENTS) {
      seenEvents.delete(seenOrder.shift());
    }
    return false;
  };

  const isMissingConversation = (error) => MISSING_CONVERSATION_PATTERN.test(describe(error));

  /* ------------------------------------------------------------ 发送 */

  const sendChunk = async ({
    chatId,
    threadId,
    text,
    mode,
    replyToMessageId,
  }) => {
    const bearer = token();
    if (mode === "rich") {
      try {
        return await api.sendRichMessage(bearer, {
          chatId,
          threadId,
          markdown: toRichMarkdown(text),
          replyToMessageId,
        });
      } catch (error) {
        log(`富消息发送失败，改用 HTML：${describe(error)}`);
      }
    }
    if (mode !== "plain") {
      try {
        return await api.sendMessage(bearer, {
          chatId,
          threadId,
          text: markdownToHtml(text),
          parseMode: "HTML",
          replyToMessageId,
        });
      } catch (error) {
        if (!PARSE_ERROR_PATTERN.test(describe(error))) {
          throw error;
        }
        log(`HTML 渲染失败，改用纯文本：${describe(error)}`);
      }
    }
    return api.sendMessage(bearer, {
      chatId,
      threadId,
      text: markdownToPlain(text),
      replyToMessageId,
    });
  };

  const sendText = async ({ chatId, threadId, text, config, replyToMessageId }) => {
    const content = String(text ?? "");
    if (!content.trim()) {
      return true;
    }
    const mode = renderModeOf(config);
    const chunks = splitText(content, mode === "rich" ? MAX_RICH_CHARS : MAX_TEXT_CHARS);
    for (let index = 0; index < chunks.length; index += 1) {
      try {
        await sendChunk({
          chatId,
          threadId,
          text: chunks[index],
          mode,
          replyToMessageId: index === 0 ? replyToMessageId : undefined,
        });
      } catch (error) {
        log(`回复 Telegram 失败：${describe(error)}`);
        await store.pushOutbox({
          chatId,
          threadId,
          text: chunks[index],
          mode,
          at: Date.now(),
        });
        return false;
      }
    }
    return true;
  };

  const reply = (context, text, config) =>
    sendText({
      chatId: context.chatId,
      threadId: context.threadId,
      text,
      config,
      replyToMessageId: config?.replyToMessage === false ? undefined : context.messageId,
    });

  /* -------------------------------------------------------- 附件下载 */

  const ensureFile = async ({ fileId, maxBytes }) => {
    const bearer = token();
    const file = await api.getFile(bearer, fileId);
    const filePath = String(file?.file_path ?? "");
    if (!filePath) {
      throw new Error("Telegram 未返回 file_path");
    }
    // 第一个参数是宿主的网络栈（遵循应用代理），漏传会导致 URL 被当成 fetch。
    const downloaded = await downloadBinary(ctx.net.fetch, api.fileUrl(bearer, filePath), {
      maxBytes,
      log,
    });
    return { ...downloaded, filePath };
  };

  const saveFileAsAttachment = async ({ fileId, fileName, filePath, buffer, config }) => {
    const dir = join(INBOX_ROOT, dateStamp());
    await mkdir(dir, { recursive: true });
    let name = sanitizeName(fileName || "attachment");
    if (!extname(name)) {
      const suffix = extname(filePath || "");
      if (suffix) {
        name = `${name}${suffix}`;
      }
    }
    const path = join(dir, `${Date.now()}-${name}`);
    await writeFile(path, buffer);
    log(`已保存附件 ${path}（${buffer.length} 字节）`);
    return `@@file:${path}@@`;
  };

  /**
   * 图片：小图直接以 data URL 交给会话（`@@image:data:<mime>;base64,…@@`）。
   * 渲染层把标签值原样当 `<img src>` 用，只有 data URL 在刚发出去时就能预览；
   * 落库时宿主会把 data URL 落盘成 `upload/<日期>/<hash>.<ext>` 短标签。
   * 超过 `maxImageMb` 的大图按普通文件交付，避免 base64 撑大消息与数据库。
   */
  const saveImage = async ({ fileId, config }) => {
    const maxImageBytes = Math.max(1, Number(config.maxImageMb) || 4) * 1024 * 1024;
    const maxBytes = Math.max(1, Number(config.maxAttachmentMb) || 20) * 1024 * 1024;
    const { buffer, contentType, filePath } = await ensureFile({ fileId, maxBytes });
    if (buffer.length > maxImageBytes) {
      log(`图片超过 ${Math.round(maxImageBytes / 1024 / 1024)}MB，按文件交付`);
      return saveFileAsAttachment({ fileId, fileName: "", filePath, buffer, config });
    }
    const declared = String(contentType ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const extension = sniffImage(buffer) || IMAGE_EXTENSIONS[declared] || "";
    if (!extension) {
      log(`资源不是受支持的图片，按文件处理（${declared || "未知类型"}）`);
      return saveFileAsAttachment({ fileId, fileName: "", filePath, buffer, config });
    }
    const mimeType =
      IMAGE_MIME_TYPES[extension] ?? (declared.startsWith("image/") ? declared : "image/png");
    log(`已接收图片 ${extension}（${buffer.length} 字节，以 data URL 交给会话）`);
    return `@@image:data:${mimeType};base64,${buffer.toString("base64")}@@`;
  };

  const saveAttachment = async ({ fileId, fileName, config }) => {
    const maxBytes = Math.max(1, Number(config.maxAttachmentMb) || 20) * 1024 * 1024;
    const { buffer, filePath } = await ensureFile({ fileId, maxBytes });
    return saveFileAsAttachment({ fileId, fileName, filePath, buffer, config });
  };

  /** 解析一条消息：文字 / 说明 + 附件标签；单个附件失败只记一条提示。 */
  const parseMessage = async ({ message, config }) => {
    const attachments = [];
    const notes = [];
    const push = async (task, label) => {
      try {
        attachments.push(await task());
      } catch (error) {
        notes.push(`[${label}失败：${describe(error)}]`);
        await store.log("warn", `${label}失败：${describe(error)}`);
      }
    };

    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const best = message.photo[message.photo.length - 1];
      await push(() => saveImage({ fileId: best.file_id, config }), "图片下载");
    }
    if (message.document) {
      await push(
        () =>
          saveAttachment({
            fileId: message.document.file_id,
            fileName: message.document.file_name,
            config,
          }),
        "附件下载",
      );
    }
    if (message.video) {
      await push(
        () =>
          saveAttachment({
            fileId: message.video.file_id,
            fileName: message.video.file_name || "video.mp4",
            config,
          }),
        "视频下载",
      );
    }
    if (message.animation) {
      await push(
        () =>
          saveAttachment({
            fileId: message.animation.file_id,
            fileName: message.animation.file_name || "animation.mp4",
            config,
          }),
        "动图下载",
      );
    }
    if (message.audio) {
      const label = [message.audio.performer, message.audio.title].filter(Boolean).join(" - ");
      await push(
        () =>
          saveAttachment({
            fileId: message.audio.file_id,
            fileName: message.audio.file_name || `${label || "audio"}.mp3`,
            config,
          }),
        "音频下载",
      );
    }
    if (message.voice) {
      await push(
        () =>
          saveAttachment({
            fileId: message.voice.file_id,
            fileName: "voice.ogg",
            config,
          }),
        "语音下载",
      );
    }
    if (message.video_note) {
      await push(
        () =>
          saveAttachment({
            fileId: message.video_note.file_id,
            fileName: "video_note.mp4",
            config,
          }),
        "视频留言下载",
      );
    }
    if (message.sticker) {
      const sticker = message.sticker;
      if (sticker.is_animated || sticker.is_video) {
        await push(
          () =>
            saveAttachment({
              fileId: sticker.file_id,
              fileName: sticker.is_animated ? "sticker.tgs" : "sticker.webm",
              config,
            }),
          "贴纸下载",
        );
      } else {
        await push(() => saveImage({ fileId: sticker.file_id, config }), "贴纸下载");
      }
    }

    const unsupported = [
      ["location", "位置"],
      ["venue", "地点"],
      ["contact", "联系人"],
      ["poll", "投票"],
      ["dice", "骰子"],
      ["game", "游戏"],
      ["invoice", "发票"],
      ["story", "快拍"],
    ].find(([field]) => message[field]);

    const text = String(message.text ?? message.caption ?? "").trim();
    return {
      text: [text, ...notes].filter(Boolean).join("\n"),
      attachments,
      unsupported: !text && attachments.length === 0 ? unsupported?.[1] ?? "" : "",
      hasMedia: attachments.length > 0 || Boolean(message.photo || message.document || message.video),
    };
  };

  /* ------------------------------------------------------ 会话 / 绑定 */

  const readMessages = async (conversationId) => {
    const response = await ctx.metadata.get(["messages", "runtime"], {
      params: { conversationId },
    });
    return {
      items: response?.domains?.messages?.items ?? null,
      streaming: (response?.domains?.runtime?.streamingSessions ?? []).some(
        (session) => session.conversationId === conversationId && session.isStreaming,
      ),
    };
  };

  const lastAssistantText = (items, baselineId) => {
    if (!Array.isArray(items)) {
      return "";
    }
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item?.role !== "assistant") {
        continue;
      }
      if (baselineId && item.id === baselineId) {
        return "";
      }
      return String(item.content ?? "");
    }
    return "";
  };

  const baselineOf = (items) =>
    Array.isArray(items)
      ? [...items].reverse().find((item) => item?.role === "assistant")?.id ?? ""
      : "";

  const activate = async (conversationId) => {
    const result = await ctx.write.run("conversations.activate", { conversationId });
    if (!result.ok) {
      log(`切换焦点会话失败：${result.error ?? "未知原因"}`);
    }
  };

  const bindingFor = async (key) => (await store.bindings())[key] ?? null;

  const bindingByConversation = async (conversationId) => {
    if (!conversationId) {
      return null;
    }
    const map = await store.bindings();
    for (const [key, binding] of Object.entries(map)) {
      if (binding?.conversationId === conversationId) {
        return { key, ...binding };
      }
    }
    return null;
  };

  /** 结算失败里「已经不存在」的文案：说明该请求已在电脑端处理或已过期。 */
  const STALE_REQUEST_PATTERN = /不存在|已过期|过期|不属于|not found|expired/i;

  /** 丢弃某个聊天（或全部）的待处理请求，避免旧问答把后续普通消息吃掉。 */
  const clearPending = (key) => {
    if (!key) {
      pending.clear();
      return;
    }
    for (const [id, item] of [...pending.entries()]) {
      if (item.key === key) {
        pending.delete(id);
      }
    }
  };

  const setBinding = async (key, patch) => {
    const map = await store.bindings();
    const previous = map[key]?.conversationId ?? "";
    map[key] = { ...(map[key] ?? {}), ...patch, updatedAt: Date.now() };
    await store.saveBindings(map);
    // 换了会话就作废旧会话的待答提问 / 待授权：它们的 id 只对新会话之外无效。
    if (previous && patch?.conversationId && previous !== patch.conversationId) {
      clearPending(key);
    }
    return map[key];
  };

  const removeBinding = async (key) => {
    const map = await store.bindings();
    delete map[key];
    await store.saveBindings(map);
    clearPending(key);
  };

  const ensureConversation = async ({ context, config, title, content }) => {
    if (!config.directoryId) {
      await reply(
        context,
        "尚未配置默认项目，无法新建会话。请在电脑端的「Telegram 连接」插件面板中选择项目。",
        config,
      );
      return null;
    }
    const created = await ctx.write.run("conversations.create", {
      directoryId: config.directoryId,
      title: title || (context.chatType === "private" ? "Telegram 私聊" : "Telegram 群聊"),
      text: content,
      autoReply: true,
      ...(config.apiProfile ? { apiProfile: config.apiProfile } : {}),
    });
    if (!created.ok) {
      await reply(context, `新建会话失败：${created.error ?? "未知原因"}`, config);
      return null;
    }
    const data = created.data ?? {};
    const binding = await setBinding(context.key, {
      conversationId: String(data.conversationId ?? ""),
      directoryId: String(data.directoryId ?? config.directoryId),
      chatId: context.chatId,
      threadId: context.threadId,
      chatType: context.chatType,
      title: String(data.title ?? title ?? ""),
    });
    await store.log("info", `已为会话 ${context.key} 新建并绑定会话 ${binding.conversationId}`);
    return binding;
  };

  /* -------------------------------------------------------- 流式回推 */

  const chunkLimitOf = (mode) => (mode === "rich" ? MAX_RICH_CHARS : MAX_TEXT_CHARS);

  const editChunk = async (turn, text) => {
    const bearer = token();
    if (turn.mode === "rich") {
      try {
        await api.editMessageRich(bearer, {
          chatId: turn.chatId,
          messageId: turn.messageId,
          markdown: toRichMarkdown(text),
        });
        return;
      } catch (error) {
        if (NOT_MODIFIED_PATTERN.test(describe(error))) {
          return;
        }
        log(`富消息编辑失败，改用 HTML：${describe(error)}`);
      }
    }
    if (turn.mode !== "plain") {
      try {
        await api.editMessageText(bearer, {
          chatId: turn.chatId,
          messageId: turn.messageId,
          text: markdownToHtml(text),
          parseMode: "HTML",
        });
        return;
      } catch (error) {
        if (NOT_MODIFIED_PATTERN.test(describe(error))) {
          return;
        }
        if (!PARSE_ERROR_PATTERN.test(describe(error))) {
          throw error;
        }
        log(`HTML 编辑失败，改用纯文本：${describe(error)}`);
      }
    }
    try {
      await api.editMessageText(bearer, {
        chatId: turn.chatId,
        messageId: turn.messageId,
        text: markdownToPlain(text),
      });
    } catch (error) {
      if (!NOT_MODIFIED_PATTERN.test(describe(error))) {
        throw error;
      }
    }
  };

  const sendDraft = async (turn, text) => {
    const bearer = token();
    if (turn.mode === "rich" && text) {
      await api.sendRichMessageDraft(bearer, {
        chatId: turn.chatId,
        threadId: turn.threadId,
        draftId: turn.draftId,
        markdown: toRichMarkdown(text),
      });
      return;
    }
    await api.sendMessageDraft(bearer, {
      chatId: turn.chatId,
      threadId: turn.threadId,
      draftId: turn.draftId,
      text,
    });
  };

  const showProgress = async (turn, now) => {
    if (turn.finalOnly) {
      return;
    }
    if (turn.useDraft && !turn.placeholderSent) {
      turn.placeholderSent = true;
      try {
        // 空文本即 Telegram 的「Thinking…」占位。
        await sendDraft(turn, "");
      } catch (error) {
        turn.useDraft = false;
        log(`草稿不可用，本回合改用编辑消息回推：${describe(error)}`);
      }
      return;
    }
    if (!turn.useDraft && turn.showTyping && now - turn.typingAt >= TYPING_INTERVAL_MS) {
      turn.typingAt = now;
      try {
        await api.sendChatAction(token(), {
          chatId: turn.chatId,
          threadId: turn.threadId,
        });
      } catch {
        // 输入状态只是装饰，失败忽略。
      }
    }
  };

  /** 流式回推：私聊走草稿，其余用占位消息 + editMessageText。 */
  const pushStreaming = async (turn, text) => {
    const rendered = tailWindow(text);
    if (!rendered) {
      return;
    }
    if (turn.useDraft) {
      if (rendered === turn.lastDraftText) {
        turn.lastSource = text;
        return;
      }
      await sendDraft(turn, rendered);
      turn.lastDraftText = rendered;
      turn.lastSource = text;
      turn.lastUpdateAt = Date.now();
      return;
    }
    if (turn.messageId) {
      if (rendered === turn.lastRendered) {
        turn.lastSource = text;
        return;
      }
      await editChunk(turn, rendered);
      turn.lastRendered = rendered;
      turn.lastSource = text;
      turn.lastUpdateAt = Date.now();
      return;
    }
    const message = await sendChunk({
      chatId: turn.chatId,
      threadId: turn.threadId,
      text: rendered,
      mode: turn.mode,
      replyToMessageId: turn.replyToMessageId,
    });
    turn.messageId = Number(message?.message_id ?? 0);
    turn.lastRendered = rendered;
    turn.lastSource = text;
    turn.lastUpdateAt = Date.now();
  };

  /**
   * 收尾：草稿模式必须再发正式消息（草稿会自毁）；有占位消息则把首片写进去，
   * 其余分片另发。结果**不进补发队列**：已经展示过的内容再补发一遍就是重复回复。
   */
  const finalizeTurn = async (turn, text) => {
    const content = String(text ?? "").trim();
    if (!content) {
      if (!turn.messageId && !turn.useDraft) {
        await store.log("warn", `回合没有产生任何输出：${turn.conversationId}`);
      }
      return;
    }
    const chunks = splitText(content, chunkLimitOf(turn.mode));
    if (!turn.messageId) {
      for (let index = 0; index < chunks.length; index += 1) {
        try {
          await sendChunk({
            chatId: turn.chatId,
            threadId: turn.threadId,
            text: chunks[index],
            mode: turn.mode,
            replyToMessageId: index === 0 ? turn.replyToMessageId : undefined,
          });
        } catch (error) {
          log(`最终结果发送失败：${describe(error)}`);
          await store.pushOutbox({
            chatId: turn.chatId,
            threadId: turn.threadId,
            text: chunks[index],
            mode: turn.mode,
            at: Date.now(),
          });
        }
      }
      return;
    }
    try {
      await editChunk(turn, chunks[0]);
      turn.lastRendered = chunks[0];
      turn.lastSource = content;
    } catch (error) {
      log(`更新占位消息失败：${describe(error)}`);
      if (turn.lastRendered !== chunks[0]) {
        for (const chunk of chunks) {
          await sendText({
            chatId: turn.chatId,
            threadId: turn.threadId,
            text: chunk,
            config: { renderMode: turn.mode },
          });
        }
        return;
      }
    }
    for (const chunk of chunks.slice(1)) {
      await sendText({
        chatId: turn.chatId,
        threadId: turn.threadId,
        text: chunk,
        config: { renderMode: turn.mode },
      });
    }
  };

  const startTurn = ({ context, conversationId, baselineId, config }) => {
    const existing = turns.get(conversationId);
    if (existing) {
      existing.replyToMessageId = existing.replyToMessageId || context.messageId;
      return existing;
    }
    const mode = renderModeOf(config);
    const isPrivate = context.chatType === "private";
    const turn = {
      key: context.key,
      chatId: context.chatId,
      threadId: context.threadId,
      replyToMessageId: context.messageId,
      conversationId,
      baselineId,
      mode,
      finalOnly: config.pushMode !== "stream",
      useDraft: Boolean(config.useDraft) && isPrivate,
      showTyping: config.showTyping !== false,
      draftId: (draftSeed = (draftSeed + 1) % 2147483646) + 1,
      placeholderSent: false,
      lastDraftText: null,
      messageId: 0,
      lastRendered: "",
      lastSource: "",
      sawStreaming: false,
      lastUpdateAt: 0,
      typingAt: 0,
      startedAt: Date.now(),
      idleTicks: 0,
    };
    turns.set(conversationId, turn);
    return turn;
  };

  const pollTurn = async (turn) => {
    const { items, streaming } = await readMessages(turn.conversationId);
    const text = lastAssistantText(items, turn.baselineId);
    const now = Date.now();
    if (now - turn.startedAt > TURN_TIMEOUT_MS) {
      await finalizeTurn(turn, text || turn.lastSource);
      turns.delete(turn.conversationId);
      await store.log(
        "warn",
        `回合超过 ${Math.round(TURN_TIMEOUT_MS / 60000)} 分钟，停止回推：${turn.conversationId}`,
      );
      return;
    }
    if (!text) {
      await showProgress(turn, now);
    }
    if (
      !turn.finalOnly &&
      text &&
      text !== turn.lastSource &&
      (now - turn.lastUpdateAt >= MIN_UPDATE_INTERVAL_MS || !turn.messageId)
    ) {
      try {
        await pushStreaming(turn, text);
      } catch (error) {
        if (turn.useDraft) {
          turn.useDraft = false;
          log(`草稿回推失败，本回合改用编辑消息：${describe(error)}`);
        } else {
          log(`流式回推失败，本回合改为一次性回推：${describe(error)}`);
          turn.finalOnly = true;
        }
      }
    }
    if (streaming) {
      turn.sawStreaming = true;
      turn.idleTicks = 0;
      return;
    }
    // 回合还没开始流式且没有输出时不要判定结束：模型可能仍在准备第一个响应。
    if (!turn.sawStreaming && !text) {
      if (now - turn.startedAt > TURN_START_GRACE_MS) {
        turns.delete(turn.conversationId);
        await store.log(
          "warn",
          `回合在 ${TURN_START_GRACE_MS / 1000} 秒内没有开始：${turn.conversationId}`,
        );
      }
      return;
    }
    turn.idleTicks += 1;
    if (turn.idleTicks < 2) {
      return;
    }
    await finalizeTurn(turn, text || turn.lastSource || turn.lastRendered);
    turns.delete(turn.conversationId);
    const state = await store.state();
    await store.patchState({
      stats: { delivered: (state.stats?.delivered ?? 0) + 1 },
    });
  };

  const tickTurns = async () => {
    for (const turn of [...turns.values()]) {
      try {
        await pollTurn(turn);
      } catch (error) {
        log(`回合轮询失败：${describe(error)}`);
      }
    }
  };

  /* ---------------------------------------------------------- 审批 */

  const promptAuthorization = (item) => {
    const lines = [`**待批准的工具授权**：\`${item.name ?? "未知工具"}\``];
    if (item.sensitive) {
      lines.push("", "- 敏感命令：只能由电脑端确认，回复「拒绝」可以拒绝");
    }
    let preview = "";
    try {
      preview = JSON.stringify(item.arguments ?? null);
    } catch {
      preview = "";
    }
    if (preview && preview !== "null") {
      lines.push(
        "",
        "**参数**",
        "",
        "```json",
        preview.slice(0, 800).replace(/```/g, "'''"),
        "```",
      );
    }
    lines.push("", "回复「批准」或「拒绝」。");
    return lines.join("\n");
  };

  const promptQuestion = (item) => {
    const options = Array.isArray(item.options) ? item.options : [];
    const lines = ["**待回答的选择题**", "", String(item.question ?? "")];
    if (options.length > 0) {
      lines.push("");
      options.forEach((option, index) => {
        lines.push(`${index + 1}. ${option}`);
      });
    }
    lines.push(
      "",
      options.length > 1
        ? "单选回序号，多选用逗号分隔（如 1,3）；也可以直接回复自定义答案。"
        : "回复序号或直接回复自定义答案。",
    );
    return lines.join("\n");
  };

  const tickApprovals = async () => {
    const config = await store.config();
    if (!config.forwardApprovals) {
      return;
    }
    const now = Date.now();
    for (const [id, item] of [...pending.entries()]) {
      if (now - item.at > APPROVAL_TTL_MS) {
        pending.delete(id);
        await store.log("warn", `待处理请求已超时（${id}），未在 Telegram 侧结算`);
      }
    }
    const response = await ctx.metadata.get(["interactions", "runtime"]);
    const interactions = response?.domains?.interactions ?? {};
    const activeId = response?.domains?.runtime?.conversation?.conversationId ?? "";
    if (!activeId) {
      return;
    }
    const binding = await bindingByConversation(activeId);
    if (!binding) {
      return;
    }
    const items = [
      ...(interactions.authorizations ?? []).map((item) => ({
        kind: "authorization",
        id: item.authorizationId,
        item,
      })),
      ...(interactions.questions ?? []).map((item) => ({
        kind: "question",
        id: item.questionId,
        item,
      })),
    ];
    // 对账：当前激活会话里已经不存在的请求（电脑端已处理 / 已过期）要从待处理表里删掉，
    // 否则下一条普通消息会被当成它的答案提交，然后报「问题不存在」。
    const live = new Set(items.map((entry) => entry.id).filter(Boolean));
    for (const [id, item] of [...pending.entries()]) {
      if (item.conversationId === activeId && !live.has(id)) {
        pending.delete(id);
      }
    }

    for (const entry of items) {
      if (!entry.id || pending.has(entry.id)) {
        continue;
      }
      pending.set(entry.id, {
        kind: entry.kind,
        key: binding.key,
        chatId: binding.chatId ?? Number(binding.key.split(":")[0]),
        threadId: binding.threadId ?? 0,
        conversationId: activeId,
        options: Array.isArray(entry.item?.options) ? entry.item.options : [],
        name: String(entry.item?.name ?? ""),
        at: Date.now(),
      });
      const text =
        entry.kind === "authorization"
          ? promptAuthorization(entry.item)
          : promptQuestion(entry.item);
      await sendText({
        chatId: binding.chatId ?? Number(binding.key.split(":")[0]),
        threadId: binding.threadId ?? 0,
        text,
        config,
      });
      await store.log("info", `已推送待处理请求到 Telegram（${entry.id}）`);
    }
  };

  /** 把 Telegram 回复结算到本机待授权 / 待答提问；返回是否消费了这条消息。 */
  const resolvePending = async ({ context, text, config }) => {
    const binding = await bindingFor(context.key);
    const conversationId = binding?.conversationId ?? "";
    const entries = [...pending.entries()].filter(
      ([, item]) =>
        item.key === context.key &&
        (!conversationId || item.conversationId === conversationId),
    );
    if (entries.length === 0) {
      return false;
    }
    const [id, entry] = entries[entries.length - 1];
    const answer = String(text ?? "").trim();
    if (!answer) {
      return false;
    }
    const answerContext = { ...context, messageId: undefined };
    if (entry.kind === "authorization") {
      if (REJECT_PATTERN.test(answer)) {
        const result = await ctx.write.run("interactions.rejectAuthorization", {
          authorizationId: id,
          reason: "在 Telegram 中拒绝",
        });
        pending.delete(id);
        await reply(answerContext, result.ok ? "已拒绝该工具授权。" : `拒绝失败：${result.error}`, config);
        return true;
      }
      if (APPROVE_PATTERN.test(answer)) {
        const result = await ctx.write.run("interactions.approveAuthorization", {
          authorizationId: id,
        });
        if (result.ok) {
          pending.delete(id);
          await reply(answerContext, "已批准该工具授权。", config);
        } else if (STALE_REQUEST_PATTERN.test(String(result.error ?? ""))) {
          pending.delete(id);
          await store.log("warn", `待批准授权已失效（${id}），本条按普通消息投递`);
          return false;
        } else {
          await reply(
            answerContext,
            `批准失败：${result.error ?? "未知原因"}（敏感命令只能由电脑端确认，可回复「拒绝」）`,
            config,
          );
        }
        return true;
      }
      return false;
    }

    const options = Array.isArray(entry.options) ? entry.options : [];
    const numbers = answer.match(/\d+/g) ?? [];
    const selected = [];
    for (const raw of numbers) {
      const option = options[Number(raw) - 1];
      if (option) {
        selected.push(option);
      }
    }
    if (selected.length > 0 && options.length > 0) {
      const result = await ctx.write.run("interactions.answerQuestion", {
        questionId: id,
        selectedOptions: selected,
        customAnswers: [],
      });
      pending.delete(id);
      if (!result.ok && STALE_REQUEST_PATTERN.test(String(result.error ?? ""))) {
        // 这条问答已经在电脑端处理 / 已过期：不要吞掉用户这条消息，按普通消息继续投递。
        await store.log("warn", `待答提问已失效（${id}），本条按普通消息投递`);
        return false;
      }
      await reply(
        answerContext,
        result.ok ? `已提交：${selected.join("、")}` : `提交失败：${result.error}`,
        config,
      );
      return true;
    }
    const result = await ctx.write.run("interactions.answerQuestion", {
      questionId: id,
      selectedOptions: [],
      customAnswers: [answer],
    });
    if (result.ok) {
      pending.delete(id);
      await reply(answerContext, "已提交自定义答案。", config);
      return true;
    }
    pending.delete(id);
    if (STALE_REQUEST_PATTERN.test(String(result.error ?? ""))) {
      await store.log("warn", `待答提问已失效（${id}），本条按普通消息投递`);
      return false;
    }
    await reply(answerContext, `提交失败：${result.error ?? "未知原因"}`, config);
    return true;
  };

  /* ---------------------------------------------------------- 命令 */

  const helpText = [
    "**可用命令**",
    "",
    "- `/new [标题]` — 新建会话并绑定本聊天",
    "- `/stop` — 中止当前绑定会话的运行",
    "- `/status` — 查看连接与绑定状态",
    "- `/model [档案名]` — 查看或切换绑定会话的 API 档案（`-` 跟随全局）",
    "- `/unbind` — 解除本聊天与 Snow 会话的绑定",
    "- `/help` — 显示本帮助",
    "",
    "直接发消息即可下任务；发送图片、文件或语音会交给当前会话（相册会合并成一条）。",
  ].join("\n");

  const handleCommand = async ({ command, argument, context, config }) => {
    const binding = await bindingFor(context.key);
    if (command === "start") {
      const state = await store.state();
      const bot = credentials();
      await reply(
        { ...context, messageId: undefined },
        [
          `已连接到 Snow App${bot?.botUsername ? `（@${bot.botUsername}）` : ""}。`,
          "",
          `- 长轮询：${state.status}${state.detail ? `（${state.detail}）` : ""}`,
          `- 本聊天绑定会话：${binding?.conversationId || "未绑定"}`,
          "",
          helpText,
        ].join("\n"),
        config,
      );
      return true;
    }
    if (command === "help") {
      await reply({ ...context, messageId: undefined }, helpText, config);
      return true;
    }
    if (command === "status") {
      const state = await store.state();
      await reply(
        { ...context, messageId: undefined },
        [
          "**连接状态**",
          "",
          `- 长轮询：${state.status}${state.detail ? `（${state.detail}）` : ""}`,
          `- Bot：${state.botUsername ? `@${state.botUsername}` : "未连接"}`,
          `- 默认项目：${config.directoryId || "未配置"}`,
          `- 本聊天绑定会话：${binding?.conversationId || "未绑定"}`,
          `- 回复方式：${
            config.pushMode === "stream"
              ? `流式回推（${config.useDraft ? "草稿" : "编辑消息"}）`
              : "仅最终结果"
          }`,
          `- 渲染：${
            renderModeOf(config) === "rich"
              ? "富消息（Markdown）"
              : renderModeOf(config) === "html"
                ? "HTML"
                : "纯文本"
          }`,
          `- 统计：收到 ${state.stats?.received ?? 0}（私聊 ${state.stats?.receivedDirect ?? 0} / 群聊 ${state.stats?.receivedGroup ?? 0}） / 投递 ${state.stats?.delivered ?? 0} / 拒绝 ${state.stats?.denied ?? 0}`,
        ].join("\n"),
        config,
      );
      return true;
    }
    if (command === "unbind") {
      if (!binding) {
        await reply({ ...context, messageId: undefined }, "本聊天尚未绑定会话。", config);
        return true;
      }
      await removeBinding(context.key);
      await reply(
        { ...context, messageId: undefined },
        "已解除绑定，下一条消息会新建会话。",
        config,
      );
      return true;
    }
    if (command === "new") {
      if (!config.directoryId) {
        await reply(
          { ...context, messageId: undefined },
          "尚未配置默认项目，请先在插件面板中选择项目。",
          config,
        );
        return true;
      }
      const created = await ctx.write.run("conversations.create", {
        directoryId: config.directoryId,
        title:
          argument || (context.chatType === "private" ? "Telegram 私聊" : "Telegram 群聊"),
        autoReply: false,
        ...(config.apiProfile ? { apiProfile: config.apiProfile } : {}),
      });
      if (!created.ok) {
        await reply(
          { ...context, messageId: undefined },
          `新建会话失败：${created.error ?? "未知原因"}`,
          config,
        );
        return true;
      }
      const data = created.data ?? {};
      await setBinding(context.key, {
        conversationId: String(data.conversationId ?? ""),
        directoryId: String(data.directoryId ?? config.directoryId),
        chatId: context.chatId,
        threadId: context.threadId,
        chatType: context.chatType,
        title: String(data.title ?? ""),
      });
      await reply(
        { ...context, messageId: undefined },
        `已新建并绑定会话：${data.title || data.conversationId}\n\n下一条消息会投递到该会话。`,
        config,
      );
      return true;
    }
    if (command === "stop") {
      if (!binding) {
        await reply({ ...context, messageId: undefined }, "本聊天尚未绑定会话。", config);
        return true;
      }
      const result = await ctx.write.run("conversations.abort", {
        conversationId: binding.conversationId,
      });
      if (!result.ok && isMissingConversation(result.error)) {
        await removeBinding(context.key);
        await reply(
          { ...context, messageId: undefined },
          "原绑定会话已被删除，已解除绑定，下一条消息会新建会话。",
          config,
        );
        return true;
      }
      await reply(
        { ...context, messageId: undefined },
        result.ok
          ? result.data?.aborted
            ? "已请求中止当前回合。"
            : "当前没有运行中的回合。"
          : `中止失败：${result.error ?? "未知原因"}`,
        config,
      );
      return true;
    }
    if (command === "model") {
      const profiles = await ctx.metadata.get("apiProfiles");
      const list = profiles?.domains?.apiProfiles ?? [];
      const names = Array.isArray(list)
        ? list.map((item) => String(item?.profileName ?? "")).filter(Boolean)
        : [];
      if (!argument) {
        await reply(
          { ...context, messageId: undefined },
          names.length
            ? [
                "**可用 API 档案**",
                "",
                ...names.map((name) => `- \`${name}\``),
                "",
                "用法：`/model <档案名>`，传 `-` 表示跟随全局激活档案。",
              ].join("\n")
            : "没有可用的 API 档案。",
          config,
        );
        return true;
      }
      if (!binding) {
        await reply(
          { ...context, messageId: undefined },
          "本聊天尚未绑定会话，先发送一条消息或使用 /new。",
          config,
        );
        return true;
      }
      const profileName = argument === "-" ? "" : argument;
      if (profileName && !names.includes(profileName)) {
        await reply({ ...context, messageId: undefined }, `未知的 API 档案：${profileName}`, config);
        return true;
      }
      const result = await ctx.write.run("conversations.setApiProfile", {
        conversationId: binding.conversationId,
        apiProfile: profileName,
      });
      if (!result.ok && isMissingConversation(result.error)) {
        await removeBinding(context.key);
        await reply(
          { ...context, messageId: undefined },
          "原绑定会话已被删除，已解除绑定，下一条消息会新建会话。",
          config,
        );
        return true;
      }
      await reply(
        { ...context, messageId: undefined },
        result.ok
          ? profileName
            ? `已把本会话绑定到档案 ${profileName}。`
            : "已恢复跟随全局激活档案。"
          : `切换失败：${result.error ?? "未知原因"}`,
        config,
      );
      return true;
    }
    await reply(
      { ...context, messageId: undefined },
      `未知命令：/${command}\n\n${helpText}`,
      config,
    );
    return true;
  };

  /* ---------------------------------------------------------- 投递 */

  const rebuildConversation = async ({ context, config, content }) => {
    await removeBinding(context.key);
    const binding = await ensureConversation({ context, config, title: "", content });
    if (!binding) {
      return null;
    }
    if (config.followActive) {
      await activate(binding.conversationId);
    }
    startTurn({ context, conversationId: binding.conversationId, baselineId: "", config });
    return binding;
  };

  const deliver = async ({ context, text, attachments, config }) => {
    const content = [text, ...attachments].filter(Boolean).join("\n");
    if (!content.trim()) {
      return;
    }
    const binding = await bindingFor(context.key);
    const conversationId = binding?.conversationId ?? "";
    if (conversationId) {
      const { items } = await readMessages(conversationId);
      const baselineId = baselineOf(items);
      const sent = await ctx.write.run("conversations.sendMessage", {
        conversationId,
        text: content,
      });
      if (!sent.ok) {
        const error = String(sent.error ?? "未知原因");
        if (isMissingConversation(error)) {
          await store.log("warn", `绑定会话已不存在（${conversationId}），改为新建会话`);
          await reply(
            { ...context, messageId: undefined },
            "原绑定会话已被删除，正在新建会话并重新绑定。",
            config,
          );
          await rebuildConversation({ context, config, content });
          return;
        }
        await reply({ ...context, messageId: undefined }, `投递失败：${error}`, config);
        return;
      }
      if (config.followActive) {
        await activate(conversationId);
      }
      startTurn({ context, conversationId, baselineId, config });
      await store.log("info", `已把消息投递到会话 ${conversationId}`);
      return;
    }

    const created = await ensureConversation({ context, config, title: "", content });
    if (!created) {
      return;
    }
    if (config.followActive) {
      await activate(created.conversationId);
    }
    startTurn({ context, conversationId: created.conversationId, baselineId: "", config });
  };

  /* ------------------------------------------------ 相册（媒体组）合并 */

  const flushMediaGroups = async () => {
    const now = Date.now();
    for (const [key, group] of [...mediaGroups.entries()]) {
      if (group.dueAt > now) {
        continue;
      }
      mediaGroups.delete(key);
      try {
        await deliver({
          context: group.context,
          text: group.texts.join("\n"),
          attachments: group.attachments,
          config: group.config,
        });
      } catch (error) {
        log(`投递相册失败：${describe(error)}`);
      }
    }
  };

  const queueMediaGroup = ({ message, context, parsed, config }) => {
    const key = `${context.key}:${message.media_group_id}`;
    const existing = mediaGroups.get(key);
    const group =
      existing ?? { context, texts: [], attachments: [], dueAt: 0, config };
    if (parsed.text) {
      group.texts.push(parsed.text);
    }
    group.attachments.push(...parsed.attachments);
    group.dueAt = Date.now() + MEDIA_GROUP_WINDOW_MS;
    group.config = config;
    mediaGroups.set(key, group);
  };

  /* ------------------------------------------------------ 更新入口 */

  const mentioned = (message, bot) => {
    if (!bot?.botUsername) {
      return false;
    }
    if (message.reply_to_message?.from?.id && message.reply_to_message.from.id === bot.botId) {
      return true;
    }
    const username = String(bot.botUsername).toLowerCase();
    // 图片 / 文件 / 视频的说明文字在 caption 上，实体在 caption_entities 上。
    const text = String(message.text ?? message.caption ?? "");
    const entities = [...(message.entities ?? []), ...(message.caption_entities ?? [])];
    for (const entity of entities) {
      if (entity?.type === "mention") {
        const value = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
        if (value === `@${username}`) {
          return true;
        }
      }
      if (entity?.type === "text_mention" && entity.user?.id === bot.botId) {
        return true;
      }
    }
    return false;
  };

  const stripBotMention = (text, bot) => {
    if (!bot?.botUsername) {
      return String(text ?? "").trim();
    }
    const pattern = new RegExp(`@${String(bot.botUsername).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi");
    return String(text ?? "")
      .replace(pattern, " ")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  };

  const parseCommand = (text) => {
    const match = String(text ?? "").match(
      /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/,
    );
    if (!match) {
      return null;
    }
    return {
      command: match[1].toLowerCase(),
      target: String(match[2] ?? ""),
      argument: String(match[3] ?? "").trim(),
    };
  };

  /** 记录一条待批准的私聊用户，并只提示一次。 */
  const denyUnknown = async ({ context, userId, user, config }) => {
    const state = await store.state();
    const openId = String(userId);
    const known = (state.pendingUsers ?? []).some((item) => item.userId === openId);
    if (!known) {
      const name = [user?.first_name, user?.last_name].filter(Boolean).join(" ");
      const pendingUsers = [
        ...(state.pendingUsers ?? []).filter((item) => item.userId !== openId),
        {
          userId: openId,
          username: String(user?.username ?? ""),
          name,
          at: Date.now(),
        },
      ].slice(-50);
      await store.patchState({
        pendingUsers,
        stats: { denied: (state.stats?.denied ?? 0) + 1 },
      });
      await store.log("warn", `拒绝未授权私聊：${openId}`);
    }
    await reply(
      { ...context, messageId: undefined },
      [
        "**当前 Telegram 账号未获授权**",
        "",
        `- 用户 ID：\`${openId}\``,
        ...(user?.username ? [`- 用户名：@${user.username}`] : []),
        "",
        "请在电脑端的「Telegram 连接」插件面板中加入白名单（或打开「允许所有私聊」）。",
      ].join("\n"),
      config,
    );
  };

  /** 用户在草稿上点了「停止」：中止绑定会话的运行。 */
  const handleStopGeneration = async (payload) => {
    const chatId = payload?.chat?.id;
    const threadId = payload?.message_thread_id ?? 0;
    if (!chatId) {
      return;
    }
    const key = bindingKey(chatId, threadId);
    const binding = await bindingFor(key);
    if (!binding?.conversationId) {
      return;
    }
    const result = await ctx.write.run("conversations.abort", {
      conversationId: binding.conversationId,
    });
    if (result.ok) {
      await store.log("info", `用户从 Telegram 停止了回合：${binding.conversationId}`);
      const turn = turns.get(binding.conversationId);
      if (turn) {
        turn.finalOnly = true;
      }
    }
  };

  const handleUpdate = async (update) => {
    if (!credentials()?.token) {
      return;
    }
    if (update?.stopped_message_generation) {
      await handleStopGeneration(update.stopped_message_generation);
      return;
    }
    const message = update?.message;
    const chat = message?.chat;
    const from = message?.from;
    if (!message || !chat || !from) {
      return;
    }
    if (from.is_bot) {
      return;
    }
    const chatType = String(chat.type ?? "");
    if (chatType !== "private" && chatType !== "group" && chatType !== "supergroup") {
      return;
    }
    const context = {
      chatId: Number(chat.id),
      chatType,
      threadId: Number(message.message_thread_id ?? 0),
      messageId: Number(message.message_id ?? 0),
      userId: Number(from.id ?? 0),
      user: from,
    };
    context.key = bindingKey(context.chatId, context.threadId);

    if (
      seen([
        `m:${context.chatId}:${context.messageId}`,
        `g:${context.chatId}:${message.media_group_id ?? ""}:${context.messageId}`,
      ])
    ) {
      return;
    }

    const config = await store.config();
    const state = await store.state();
    const isGroup = chatType !== "private";
    await store.patchState({
      lastUpdateAt: Date.now(),
      stats: {
        received: (state.stats?.received ?? 0) + 1,
        ...(isGroup
          ? { receivedGroup: (state.stats?.receivedGroup ?? 0) + 1 }
          : { receivedDirect: (state.stats?.receivedDirect ?? 0) + 1 }),
      },
    });
    if (!config.enabled) {
      return;
    }

    if (isGroup) {
      const groupId = String(message.media_group_id ?? "");
      const mediaKey = groupId ? `${context.chatId}:${groupId}` : "";
      const alreadyAllowed =
        Boolean(mediaKey) &&
        Date.now() - Number(allowedMediaGroups.get(mediaKey) ?? 0) < 30000;
      if (config.groupRequireMention && !alreadyAllowed && !mentioned(message, credentials())) {
        return;
      }
      if (mediaKey) {
        allowedMediaGroups.set(mediaKey, Date.now());
        if (allowedMediaGroups.size > 60) {
          const cutoff = Date.now() - 30000;
          for (const [key, at] of [...allowedMediaGroups.entries()]) {
            if (at < cutoff) {
              allowedMediaGroups.delete(key);
            }
          }
        }
      }
    } else if (
      !config.allowAllDirect &&
      !(config.allowUserIds ?? []).map(String).includes(String(context.userId))
    ) {
      await denyUnknown({ context, userId: context.userId, user: from, config });
      return;
    }

    let parsed;
    try {
      parsed = await parseMessage({ message, config });
    } catch (error) {
      await store.log("error", `解析消息失败：${describe(error)}`);
      await reply({ ...context, messageId: undefined }, `处理消息失败：${describe(error)}`, config);
      return;
    }

    const rawText = stripBotMention(parsed.text, credentials());
    const text = rawText;
    if (parsed.hasMedia && message.media_group_id) {
      queueMediaGroup({ message, context, parsed, config });
      return;
    }
    if (!text && parsed.attachments.length === 0) {
      if (parsed.unsupported) {
        await reply(
          { ...context, messageId: undefined },
          `暂不支持的消息类型：${parsed.unsupported}`,
          config,
        );
      }
      return;
    }

    const command = parseCommand(text);
    if (command) {
      const target = command.target.toLowerCase();
      const self = String(credentials()?.botUsername ?? "").toLowerCase();
      if (target && self && target !== self) {
        // 群里 /cmd@otherbot 不是给我们的。
        return;
      }
      await handleCommand({
        command: command.command,
        argument: command.argument,
        context,
        config,
      });
      return;
    }

    if (await resolvePending({ context, text, config })) {
      return;
    }
    await deliver({ context, text, attachments: parsed.attachments, config });
  };

  /* ---------------------------------------------------------- 补发 */

  const flushOutbox = async () => {
    const list = await store.outbox();
    if (list.length === 0) {
      return;
    }
    const now = Date.now();
    if (now - lastOutboxAttempt < OUTBOX_RETRY_MS) {
      return;
    }
    lastOutboxAttempt = now;
    const config = await store.config();
    const remaining = [];
    for (const entry of list) {
      const ok = await sendText({
        chatId: entry.chatId,
        threadId: entry.threadId,
        text: entry.text,
        config: { ...config, renderMode: entry.mode ?? config.renderMode },
      });
      if (ok) {
        await store.log("info", `补发已完成（${entry.chatId}）`);
      } else {
        remaining.push(entry);
      }
    }
    await store.saveOutbox(remaining.slice(-20));
  };

  /** 每秒由后台模块调用：驱动回合回推、相册合并、审批轮询与补发。 */
  const tick = async () => {
    tickCount += 1;
    await tickTurns();
    await flushMediaGroups();
    if (tickCount % APPROVAL_TICK_INTERVAL === 0) {
      await tickApprovals();
    }
    if (tickCount % OUTBOX_EVERY_TICKS === 0) {
      await flushOutbox();
    }
  };

  const reset = () => {
    turns.clear();
    pending.clear();
    mediaGroups.clear();
  };

  return { handleUpdate, tick, reset };
};
