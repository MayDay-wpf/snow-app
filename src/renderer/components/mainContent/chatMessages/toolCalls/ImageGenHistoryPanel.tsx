import { AlertCircle } from "lucide-react";
import { useI18n } from "../../../../i18n";
import {
  hasImageGenVersion,
  historyRows,
  historyText,
  partialFailureNote,
} from "./imagegenHistory";
import type { ImageGenRunOptions, ImageGenVersionMode } from "./imagegenRun";
import {
  imageGenFailureText,
  type ParsedImageGenResult,
} from "./imagegenUtils";

type Props = {
  result: ParsedImageGenResult;
  options: ImageGenRunOptions;
  failed?: string;
  slotLabel?: string;
  disabled?: boolean;
  onRun: (version: ImageGenVersionMode) => void;
};

/** 一次调用可能对应多张图片。缺图、阶段摘要和重试都按调用展示，不推测缺失格。 */
export const ImageGenHistoryPanel = ({
  result,
  options: { workflow, canRun },
  failed,
  slotLabel,
  disabled,
  onRun,
}: Props): React.JSX.Element | null => {
  const { t, locale } = useI18n();
  const { history } = result;
  const retry = failed !== undefined || result.type === "error";
  const partial =
    result.type === "success"
      ? partialFailureNote(history, result.contentPreview, locale)
      : "";
  if (!workflow && !retry && !partial && (canRun || result.type !== "success"))
    return null;
  const text = historyText(locale);
  const checked = hasImageGenVersion(history);
  const rows = history ? historyRows(history, locale) : [];
  const label = history?.profileLabel ?? history?.profileId;
  const summary = [
    slotLabel,
    label && `${text.profile}: ${label}`,
    history?.profileRevision !== undefined &&
      `${text.revision}: ${history.profileRevision}`,
    history?.workflowHash?.slice(0, 12),
    history?.stageValues && text.stages,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div style={{ overflowWrap: "anywhere", fontSize: "0.9em" }}>
      {partial ? (
        <div
          className="tool-call-imagegen-partial-warning"
          role="alert"
          title={partial}
        >
          <AlertCircle size={12} aria-hidden="true" />
          <span>
            {slotLabel && `${slotLabel} · `}
            {t("toolCall.imagegen.partialFailed")} {partial}
          </span>
        </div>
      ) : null}
      {history?.layoutWarning && result.type === "success" ? (
        <div className="tool-call-imagegen-partial-warning" role="alert">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{text.layoutWarning}</span>
        </div>
      ) : null}
      {rows.length ? (
        <details className="tool-call-imagegen-workflow-details">
          <summary>
            {summary ||
              (workflow
                ? t("toolCall.imagegen.workflowDetails")
                : text.channel)}
          </summary>
          {rows.map(([key, value]) => (
            <div key={key}>
              {key}: <code>{value}</code>
            </div>
          ))}
        </details>
      ) : slotLabel && !partial ? (
        <strong>{slotLabel}</strong>
      ) : null}
      {failed !== undefined ? (
        <div role="alert" className="tool-call-error">
          {text.failed}: {imageGenFailureText(failed, t)}
        </div>
      ) : null}
      {!canRun ? (
        <div role="status">{text.unavailable}</div>
      ) : workflow ? (
        <div>{checked ? text.hint : text.missing}</div>
      ) : null}
      {canRun && (workflow || retry) ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {checked || retry ? (
            <button
              type="button"
              className="tool-call-imagegen-retry"
              disabled={disabled}
              onClick={() => onRun("checked")}
            >
              {checked ? text.checked : t("toolCall.imagegen.retry")}
            </button>
          ) : null}
          {workflow ? (
            <button
              type="button"
              className="tool-call-imagegen-download-all"
              disabled={disabled}
              onClick={() => {
                if (window.confirm(text.confirm)) onRun("latest");
              }}
            >
              {text.latest}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
