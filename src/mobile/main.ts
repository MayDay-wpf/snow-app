import type { SnowRemoteState } from "../renderer/types/remoteControl";
import { setRemoteActionsEnabled } from "./api";
import { initComposer, renderComposer, syncSessionContext } from "./composer";
import { createConnection } from "./connection";
import { initControls, renderControls } from "./controls";
import { $, escapeHtml } from "./dom";
import { sessionContextKey } from "./format";
import { initGit, renderGit } from "./git";
import { initI18n, t } from "./i18n";
import { hydrateIcons, iconMarkup } from "./icons";
import { initInteractions, renderInteractions } from "./interactions";
import { runStatsDigest } from "./messageActions";
import { showNotice } from "./notice";
import { initOverlays } from "./overlays";
import { closeRemotePanels, initPanels, renderPanels } from "./panels";
import { initPending, renderPending } from "./pending";
import { initRollback } from "./rollback";
import { initSettings } from "./settings";
import { applyStreamCursorConfig, streamCursorDigest } from "./streamCursor";
import { applyAccentColor, applyUiFontFamily, initTheme } from "./theme";
import { clearThreads, initThreads, renderThreads } from "./threads";
import {
  beginConversationSwitch,
  cancelConversationSwitch,
  clearTimeline,
  initTimeline,
  renderTimeline,
  stickToBottomIfNear,
} from "./timeline";
import { initTodos, renderTodos } from "./todos";
import { correctionDigest } from "./tools/correction";
import { initTopbar, renderTopbar } from "./topbar";
import { initTranscriptStyle } from "./transcriptStyle";
import type { AppContext } from "./types";
import { installImeKeyboardGuard } from "../shared/imeKeyboard";
import { hideUnlock, initUnlock, showUnlock } from "./unlock";
import { initWorkflow, workflowDigest } from "./workflow";

// 输入法守卫先于各面板安装，避免合成中的 Enter 误触发送/提交。
installImeKeyboardGuard();

/**
 * Mobile 远控页入口：装配各功能模块，维护状态同步与整体渲染。
 *
 * 状态同步：优先走 /api/live 实时通道（服务端推送增量补丁），
 * 通道不可用时回落到 /api/state 轮询。
 *
 * 渲染策略：
 * - 每轮快照都刷新廉价区域（顶栏、chips、面板列表、会话列表、交互卡片）；
 * - 消息区通过签名比较跳过无变化的整段重建，并维护自动跟随与「回到底部」按钮；
 * - 短暂离线保留最后一次同步的会话；配对失效才清空历史并请求解锁。
 */
let currentState: SnowRemoteState | null = null;
let lastSignature = "";

const buildSignature = (next: SnowRemoteState): string =>
  next.activeConversationId +
  "|" +
  // 流式光标形态参与签名：桌面切换光标后，正在流式的消息必须立即重建光标节点。
  streamCursorDigest() +
  "|" +
  next.isStreaming +
  "|" +
  next.isCompacting +
  "|" +
  (next.compactionError ?? "") +
  "|" +
  (next.compactionPreview ?? "").length +
  "|" +
  // 回滚入口可见性参与签名（与 timeline.ts 的判定同源）：桌面切到子代理会话、
  // 或会话身份判定完成后「能否回滚」发生变化时，用户消息上的回滚按钮必须立即
  // 跟随消失，不能等下一次消息变化才重绘。
  String(next.rollbackAvailable !== false) +
  "|" +
  // 「是否还有更早记录」参与签名：它只影响时间线的「加载更早」入口，桌面
  // 分页状态变化（历史加载完成 / 已翻到最早）不一定伴随消息窗口变化，漏掉
  // 它会让入口停留在旧结论上（隐藏着打不开，或显示着却已无内容）。
  (next.hasOlderMessages ?? "") +
  "|" +
  // 运行统计（最后一条 AI 消息的操作栏）变化必须驱动消息区重绘。
  runStatsDigest(next.runStats) +
  "|" +
  next.messages
    .map(
      (message) =>
        message.id +
        ":" +
        message.status +
        ":" +
        message.content.length +
        ":" +
        (message.thinking || "").length +
        ":" +
        (message.toolCalls || [])
          .map(
            (tool) =>
              tool.interactionId +
              ":" +
              tool.status +
              ":" +
              // 参数是流式增长的（arguments 边收边拼），长度必须参与签名，
              // 否则参数变化不会触发消息区重绘。
              (tool.arguments || "").length +
              ":" +
              (tool.result || "").length +
              ":" +
              (tool.streamingStdout || "").length +
              ":" +
              // 纠错 Agent 的尝试追加 / 状态与结果变化必须触发消息区重绘。
              correctionDigest(tool.correction) +
              ":" +
              // workflow 卡片快照（节点进度）变化必须触发消息区重绘。
              workflowDigest(tool.workflow),
          )
          .join(","),
    )
    .join("|");

const render = (next: SnowRemoteState, recovered: boolean): void => {
  applyAccentColor(next.theme?.accentColor);
  applyUiFontFamily(next.theme?.fontFamily);
  applyStreamCursorConfig(next.theme?.streamCursor);
  // 先合并分页缓存，避免置顶变更把当前会话挤出首页时顶栏退回「新对话」。
  renderThreads(next);
  renderTopbar(next);
  renderControls(next);
  renderGit(next);
  renderComposer(next);
  renderPending(next);
  renderTodos(next);
  renderPanels(next);
  renderInteractions(next);
  const signature = buildSignature(next);
  if (recovered || signature !== lastSignature) {
    const isFirstRender = lastSignature === "";
    lastSignature = signature;
    renderTimeline(next, isFirstRender);
  }
};

const setActionsAvailable = (enabled: boolean): void => {
  setRemoteActionsEnabled(enabled);
  for (const id of [
    "historyButton",
    "topActions",
    "remoteToolbar",
    "plusButton",
    "interactions",
    "pendingMessages",
    "readonlyBar",
    "loadEarlier",
  ]) {
    $(id).inert = !enabled;
  }
};

const showState = (next: SnowRemoteState): void => {
  const recovered = !$("connectionBar").hidden;
  if (recovered || !currentState) {
    $("connectionBar").hidden = true;
    setActionsAvailable(true);
  }
  syncSessionContext(sessionContextKey(next));
  currentState = next;
  hideUnlock();
  render(next, recovered);
  if (recovered) showNotice(t("remote.connection.restored"));
};

const clearPairedSession = (): void => {
  if (currentState) {
    renderInteractions({
      ...currentState,
      pendingAuthorizations: [],
      pendingQuestions: [],
    });
  }
  currentState = null;
  lastSignature = "";
  clearTimeline();
  clearThreads();
  renderPending(null);
  renderControls(null);
  renderTodos(null);
  renderGit(null);
};

const showOffline = (
  message: string,
  unauthorized: boolean,
  silent: boolean,
): void => {
  const bar = $("connectionBar");
  if (bar.hidden || unauthorized) {
    closeRemotePanels();
    setActionsAvailable(false);
    $("usagePopover").hidden = true;
    $("usageRing").setAttribute("aria-expanded", "false");
    if (unauthorized) clearPairedSession();
    renderComposer(currentState);
  }
  $("statusDot").className = "status-dot offline";
  bar.hidden = unauthorized;
  if (!unauthorized) {
    const label = t(
      navigator.onLine
        ? "remote.connection.offline"
        : "remote.connection.noNetwork",
    );
    if ($("connectionMessage").textContent !== label)
      $("connectionMessage").textContent = label;
  }
  if (currentState) {
    $("threadSubtitle").textContent = t("remote.connection.stale");
  } else {
    $("threadTitle").textContent = t(
      unauthorized
        ? "remote.empty.unauthorized.title"
        : "remote.empty.failed.title",
    );
    $("threadSubtitle").textContent = "";
    const action = unauthorized
      ? `<button class="empty-action" type="button" data-unlock-open>${t("remote.unlock.open")}</button>`
      : "";
    $("messages").innerHTML =
      `<div class="empty"><div><div class="empty-mark">${iconMarkup("wifi-off")}</div><strong>${escapeHtml(message)}</strong><span>${t("remote.empty.offline.hint")}</span>${action}</div></div>`;
  }
  if (unauthorized) showUnlock("");
  else if (!silent) showNotice(message, true);
};

const connection = createConnection(showState, showOffline);
const ctx: AppContext = {
  refresh: connection.refresh,
  getState: () => currentState,
  invalidateTimeline: () => {
    lastSignature = "";
  },
  beginConversationSwitch,
  cancelConversationSwitch,
};

// ── 启动装配 ──────────────────────────────────────────────────────────────
// 注意：initI18n 会移除 <html data-i18n-pending>，在此之前样式表一直隐藏
// body，避免默认语言文案的闪烁；整个装配是同步的，不会出现半初始化截图。

hydrateIcons();
initI18n();
initTheme();
initTranscriptStyle();
initOverlays();
initPanels(ctx);
initGit();
initTopbar(ctx);
initThreads(ctx);
initSettings();
initInteractions(ctx);
initTimeline();
initRollback(ctx);
initWorkflow(ctx);
initComposer(ctx);
initPending(ctx);
initTodos(ctx);
initControls(ctx);
initUnlock(connection.unlock);
setActionsAvailable(false);
renderControls(null);
renderComposer(null);

const retry = $<HTMLButtonElement>("retryConnection");
retry.onclick = async () => {
  if (retry.disabled) return;
  retry.disabled = true;
  $("retryLabel").textContent = t("remote.connection.retrying");
  try {
    await connection.retry();
  } finally {
    retry.disabled = false;
    $("retryLabel").textContent = t("remote.connection.retry");
  }
};

const viewport = window.visualViewport;
if (viewport) {
  /**
   * 软键盘遮挡高度 → CSS 变量（样式层据此压缩整页高度，卡片按钮不被键盘盖住）。
   * 小于阈值的高度差来自地址栏收缩 / 渲染误差，不参与补偿，避免整页抖动。
   * 视口变矮后若用户原本贴底，继续保持贴底，正在读的正文不会被顶走。
   */
  const syncKeyboardOffset = (): void => {
    const covered = Math.max(0, window.innerHeight - viewport.height);
    document.documentElement.style.setProperty(
      "--keyboard-offset",
      (covered > 80 ? covered : 0) + "px",
    );
    // 等样式与布局真正生效后再补偿（单次 rAF 可能仍读到旧的可视高度）。
    requestAnimationFrame(() =>
      requestAnimationFrame(() => stickToBottomIfNear()),
    );
  };
  viewport.addEventListener("resize", syncKeyboardOffset);
  syncKeyboardOffset();
}

if (location.search) {
  history.replaceState(null, "", location.pathname + location.hash);
}
connection.start();
