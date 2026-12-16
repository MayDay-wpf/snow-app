import { useState } from "react";
import { useI18n } from "../../../i18n";
import { Modal } from "../../common/Modal";
import { profileText } from "./profileMessages";
import { normalizeModelList, resolvePrimaryIndex } from "./panelLogic";
import { COMFY_PLACEHOLDER_MODEL_ID } from "./constants";
import type { ImageGenChannelValue } from "./types";

/** 仅投影现有模型数组。空占位不作为应用显示，不缓存渠道对象。 */
export function ComfyAppList({
  channel,
  disabled,
  onSelect,
  onRemove,
  active,
}: {
  channel: ImageGenChannelValue;
  disabled: boolean;
  onSelect: (index: number, action: "select" | "edit" | "copy") => void;
  onRemove?: (index: number) => void;
  active?: number;
}) {
  const t = profileText(useI18n().locale);
  const models = normalizeModelList(channel);
  const primary = resolvePrimaryIndex(models, channel.model);
  return (
    <div className="workflow-app-list">
      {models.map((item, index) => {
        const workflow = item.workflow?.trim() || channel.workflow?.trim();
        if (
          !item.model.trim() ||
          (!workflow && item.model === COMFY_PLACEHOLDER_MODEL_ID)
        )
          return null;
        const p = item.taskContract?.profile;
        const name =
          typeof p?.label === "string" ? p.label : item.name || item.model;
        const source = workflow?.startsWith("{")
          ? "JSON"
          : workflow || item.model;
        return (
          <div
            key={item.id || index}
            className="workflow-profile-line"
            data-active={active === index}
          >
            <button
              type="button"
              disabled={disabled}
              className="workflow-app-name"
              onClick={() => onSelect(index, "select")}
            >
              <strong>{name}</strong>
              <small>
                {[
                  item.model,
                  source !== item.model ? source : null,
                  item.taskContract?.operation,
                  Number.isInteger(p?.revision) ? `r${p?.revision}` : null,
                  primary === index && item.enabled !== false
                    ? t("defaultApp")
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </button>
            <button
              className="api-settings-form-btn secondary"
              type="button"
              disabled={disabled}
              onClick={() => onSelect(index, "edit")}
            >
              {t(p ? "editPreset" : "create")}
            </button>
            <button
              className="api-settings-form-btn secondary"
              type="button"
              disabled={disabled}
              onClick={() => onSelect(index, "copy")}
            >
              {t("copy")}
            </button>
            {onRemove && (
              <button
                className="api-settings-form-btn secondary"
                type="button"
                disabled={disabled || models.length < 2}
                onClick={() => onRemove(index)}
              >
                {t("deleteApp")}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ComfyAppsEntry({
  channels,
  disabled,
  onOpen,
  onAdd,
}: {
  channels: ImageGenChannelValue[];
  disabled: boolean;
  onOpen: (
    channel: ImageGenChannelValue,
    index?: number,
    action?: "select" | "edit" | "copy",
  ) => void;
  onAdd: () => void;
}) {
  const t = profileText(useI18n().locale);
  const [open, setOpen] = useState(false);
  const local = channels.filter((c) => c.provider === "comfyui");
  return (
    <>
      <button
        type="button"
        className="api-settings-action-btn secondary"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {t("apps")}
      </button>
      <Modal
        open={open}
        title={t("apps")}
        description={t("workflows")}
        closeLabel={t("close")}
        onClose={() => setOpen(false)}
        closeOnEscape
        size="large"
        className="workflow-profile-modal"
      >
        {local.map((channel) => {
          const choose = (
            index?: number,
            action?: "select" | "edit" | "copy",
          ) => {
            setOpen(false);
            onOpen(channel, index, action);
          };
          return (
            <section className="workflow-profile-bar" key={channel.id}>
              <div className="workflow-profile-line">
                <strong>{channel.name || channel.id}</strong>
                <button
                  type="button"
                  className="api-settings-form-btn secondary"
                  disabled={disabled}
                  onClick={() => choose()}
                >
                  {t("manage")} · {t("attach")}
                </button>
              </div>
              <ComfyAppList
                channel={channel}
                disabled={disabled}
                onSelect={choose}
              />
            </section>
          );
        })}
        {!local.length && (
          <button
            type="button"
            className="api-settings-form-btn secondary"
            onClick={() => {
              setOpen(false);
              onAdd();
            }}
          >
            + ComfyUI
          </button>
        )}
      </Modal>
    </>
  );
}
