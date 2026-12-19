import {
  REMOTE_CONVERSATION_TITLE_LIMIT,
  type SnowRemoteConversation,
  type SnowRemoteConversationChange,
} from "../renderer/types/remoteControl";
import {
  isUnauthorizedError,
  mutateConversation,
  remoteActionsEnabled,
} from "./api";
import { $, escapeHtml } from "./dom";
import { t } from "./i18n";
import { iconMarkup } from "./icons";
import type { AppContext } from "./types";

/** 与桌面会话菜单一致，仅操作已保存、非运行中的主会话。 */
export const canManageThread = (item: SnowRemoteConversation): boolean =>
  item.conversationType === "main" &&
  (item.status === "active" || item.status === "pin") &&
  !item.isStreaming &&
  !item.attentionRequired;

export const initThreadActions = (
  ctx: AppContext,
  lookup: (id: string) => SnowRemoteConversation | null,
  applySaved: (item: SnowRemoteConversation, focus?: boolean) => void,
) => {
  const dialog = $<HTMLDialogElement>("threadActions");
  const menu = $("threadActionMenu");
  const form = $<HTMLFormElement>("threadRenameForm");
  const input = $<HTMLInputElement>("threadName");
  const pin = $<HTMLButtonElement>("threadPin");
  const error = $("threadActionError");
  const feedback = $("threadFeedback");
  input.maxLength = REMOTE_CONVERSATION_TITLE_LIMIT;
  let target: SnowRemoteConversation | null = null;
  let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
  let saving = false;

  const setBusy = (busy: boolean): void => {
    saving = busy;
    $("threadSaving").hidden = !busy;
    dialog.setAttribute("aria-busy", String(busy));
    dialog.querySelectorAll("button").forEach((button) => {
      button.disabled = busy;
    });
    input.readOnly = busy;
  };

  const renderTargetChrome = (): void => {
    const current = target;
    if (!current) return;
    const name =
      current.summary || current.title || t("remote.threads.untitled");
    if (menu.hidden) {
      $("threadActionTitle").textContent = name;
    } else {
      $("threadActionTitle").textContent = t("remote.threads.rename");
    }
    const pinned = current.status === "pin";
    const label = t(pinned ? "remote.threads.unpin" : "remote.threads.pin");
    pin.innerHTML = `${iconMarkup(pinned ? "pin-off" : "pin")}<span>${escapeHtml(label)}</span>`;
  };

  const syncLatestTarget = (latest: SnowRemoteConversation): void => {
    target = { ...latest };
    applySaved(latest, false);
    renderTargetChrome();
  };

  const conflictMessage = (
    change: SnowRemoteConversationChange,
    latest: SnowRemoteConversation,
  ): string =>
    change.action === "rename"
      ? t("remote.threads.conflictTitle", {
          name: latest.summary || latest.title || t("remote.threads.untitled"),
        })
      : t("remote.threads.conflictPin", {
          state: t(
            latest.status === "pin"
              ? "remote.threads.pinned"
              : "remote.threads.unpinned",
          ),
        });

  const save = async (change: SnowRemoteConversationChange): Promise<void> => {
    const current = target;
    if (!current || !dialog.open || saving || !remoteActionsEnabled) return;
    const { conversationId, directoryId } = current;
    const latest = lookup(conversationId);
    if (
      !latest ||
      latest.directoryId !== directoryId ||
      !canManageThread(latest)
    ) {
      error.textContent = t("remote.threads.unavailable");
      return;
    }
    // 打开编辑后已收到另一台设备的修改：不发送请求，直接刷新目标并保留草稿。
    if (
      change.action === "rename" &&
      (latest.summary || latest.title) !== (current.summary || current.title)
    ) {
      syncLatestTarget(latest);
      error.textContent = conflictMessage(change, latest);
      return;
    }
    if (
      change.action === "pin" &&
      latest.statusRevision !== current.statusRevision
    ) {
      syncLatestTarget(latest);
      error.textContent = conflictMessage(change, latest);
      return;
    }
    const expectedRevision =
      change.action === "rename"
        ? current.nameRevision
        : current.statusRevision;
    setBusy(true);
    error.textContent = "";
    try {
      const result = await mutateConversation(conversationId, directoryId, {
        ...change,
        expectedRevision,
      } as SnowRemoteConversationChange);
      // 离线、解锁或用户返回后，旧响应不得重开抽屉或写入另一次编辑。
      if (!dialog.open || target !== current) return;
      if (result && result.ok === false) {
        if (!result.conflict) throw new Error(t("remote.error.badResponse"));
        if (!result.item) {
          error.textContent = t("remote.threads.unavailable");
          return;
        }
        const refreshed = result.item;
        if (
          refreshed.conversationId !== conversationId ||
          refreshed.directoryId !== directoryId ||
          !canManageThread(refreshed)
        ) {
          error.textContent = t("remote.threads.unavailable");
          return;
        }
        // 另一台设备刚好达成同一个目标（例如都已改名成同一名称/都已取消置顶），
        // 不把幂等结果当作失败，也不强制用户再点一次。
        if (
          change.action === "rename"
            ? (refreshed.summary || refreshed.title) === change.title
            : refreshed.status === (change.pinned ? "pin" : "active")
        ) {
          dialog.close();
          applySaved(refreshed);
          feedback.textContent = t(
            change.action === "rename"
              ? "remote.threads.renamed"
              : change.pinned
                ? "remote.threads.pinned"
                : "remote.threads.unpinned",
          );
          clearTimeout(feedbackTimer);
          feedbackTimer = setTimeout(() => {
            feedback.textContent = "";
          }, 2200);
          void ctx.refresh(true);
          return;
        }
        syncLatestTarget(refreshed);
        error.textContent = conflictMessage(change, refreshed);
        void ctx.refresh(true);
        return;
      }
      if (
        !result?.ok ||
        result.item?.conversationId !== conversationId ||
        result.item.directoryId !== directoryId ||
        (change.action === "pin" &&
          result.item.status !== (change.pinned ? "pin" : "active"))
      ) {
        throw new Error(t("remote.error.badResponse"));
      }
      dialog.close();
      applySaved(result.item);
      feedback.textContent = t(
        change.action === "rename"
          ? "remote.threads.renamed"
          : change.pinned
            ? "remote.threads.pinned"
            : "remote.threads.unpinned",
      );
      clearTimeout(feedbackTimer);
      feedbackTimer = setTimeout(() => {
        feedback.textContent = "";
      }, 2200);
      void ctx.refresh(true);
    } catch (reason) {
      if (!dialog.open || target !== current) return;
      error.textContent =
        reason instanceof Error &&
        !(reason instanceof TypeError) &&
        reason.message
          ? reason.message
          : t("remote.threads.saveFailed");
      if (isUnauthorizedError(reason)) void ctx.refresh(true);
    } finally {
      if (target === current) setBusy(false);
    }
  };

  dialog.onkeydown = (event) => event.stopPropagation();
  dialog.oncancel = (event) => {
    if (saving) event.preventDefault();
  };
  dialog.onclick = (event) => {
    if (event.target === dialog && !saving) dialog.close();
  };
  dialog.onclose = () => {
    if (dialog.open) return;
    target = null;
    input.value = "";
    $("threadActionTitle").textContent = "";
    error.textContent = "";
  };
  $("threadActionClose").onclick = $("threadCancel").onclick = () =>
    dialog.close();
  pin.onclick = () => {
    if (target) void save({ action: "pin", pinned: target.status !== "pin" });
  };
  $("threadRename").onclick = () => {
    if (!target) return;
    menu.hidden = true;
    form.hidden = false;
    error.textContent = "";
    $("threadActionTitle").textContent = t("remote.threads.rename");
    input.value = target.summary || target.title;
    input.focus();
    input.select();
  };
  input.oninput = () => {
    error.textContent = "";
  };
  // 全局 IME 守卫先处理候选上屏的 Enter；用原生表单统一回车与点击保存。
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!target || saving) return;
    const title = input.value.trim();
    if (
      !title ||
      title.length > input.maxLength ||
      /[\x00-\x1f\x7f]/.test(title)
    ) {
      error.textContent = t("remote.threads.invalidName", {
        limit: input.maxLength,
      });
      input.focus();
      return;
    }
    if (title === (target.summary || target.title)) {
      dialog.close();
      return;
    }
    void save({ action: "rename", title });
  };

  return (id: string): void => {
    const item = lookup(id);
    if (!item || !canManageThread(item) || !remoteActionsEnabled || dialog.open)
      return;
    // 每次打开捕获一份独立标识，不能让实时列表重绘或旧请求改变编辑目标。
    target = { ...item };
    setBusy(false);
    error.textContent = "";
    feedback.textContent = "";
    menu.hidden = false;
    form.hidden = true;
    renderTargetChrome();
    dialog.showModal();
    $("threadRename").focus({ preventScroll: true });
  };
};
