import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAnchoredPortalPosition } from "./useAnchoredPortalPosition";
import { useI18n } from "../../../i18n";
import { formatTokens } from "../../../utils/formatTokens";
import type { TokenUsage } from "../../../../preload";

type TokenUsageRingProps = {
  tokenUsage: TokenUsage | null;
  maxContextTokens?: number | null;
  isLoading?: boolean;
};

// 与发送按钮 (.send-btn) 保持相同的 28x28 尺寸
const RING_SIZE = 28;
const STROKE_WIDTH = 2.5;
const RADIUS = (RING_SIZE - STROKE_WIDTH) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export const TokenUsageRing = ({
  tokenUsage,
  maxContextTokens,
  isLoading = false,
}: TokenUsageRingProps): React.JSX.Element | null => {
  const { locale, t } = useI18n();
  const [showTooltip, setShowTooltip] = useState(false);

  const segments = useMemo(() => {
    if (!tokenUsage) {
      return null;
    }

    const input = tokenUsage.inputTokens;
    const output = tokenUsage.outputTokens;
    const cacheRead = Math.min(tokenUsage.cacheReadInputTokens, input);
    const cacheCreation = Math.min(
      tokenUsage.cacheCreationInputTokens,
      input - cacheRead,
    );

    // Rust normalizes all providers so input includes cache reads and cache
    // writes. Both are therefore subsets of input, not additional totals.
    const total = input + output;

    if (total === 0) {
      return null;
    }

    const max =
      maxContextTokens && maxContextTokens > 0 ? maxContextTokens : total;
    const ratio = Math.min(total / max, 1);
    const filled = ratio * CIRCUMFERENCE;
    const remaining = CIRCUMFERENCE - filled;
    const nonCachedInput = input - cacheRead - cacheCreation;

    const inputLength = filled * (nonCachedInput / total);
    const outputLength = filled * (output / total);
    const cacheWriteLength = filled * (cacheCreation / total);
    const cacheLength = filled * (cacheRead / total);

    return {
      input,
      output,
      cacheCreation,
      cacheRead,
      nonCachedInput,
      total,
      max,
      ratio,
      filled,
      remaining,
      inputLength,
      outputLength,
      cacheWriteLength,
      cacheLength,
    };
  }, [tokenUsage, maxContextTokens]);

  // 组件在 isLoading / !segments 分支会提前 return，导致绑定
  // onMouseEnter/Leave 的交互 wrapper 被卸载，mouseleave 事件丢失，
  // showTooltip 被卡在 true。当数据恢复后组件重新挂载交互分支时，
  // tooltip 会在鼠标未悬停的情况下莫名弹出。这里在进入非交互分支前
  // 重置状态，避免悬挂的 true 值。
  useEffect(() => {
    if (isLoading || !segments) {
      setShowTooltip(false);
    }
  }, [isLoading, segments]);

  // API 配置加载期间 maxContextTokens 尚未就绪，此时用 total 作为分母
  // 会算出 ratio=1 的虚假满状态。渲染空环占位保持布局稳定，等配置
  // 加载完成后再计算并显示真实比例。
  const wrapperRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const tooltipPosition = useAnchoredPortalPosition(wrapperRef, tooltipRef, {
    open: showTooltip,
    align: "right",
    placement: "up",
    gap: 8,
    offsetX: 4,
  });

  if (isLoading) {
    return (
      <div className="token-usage-ring-wrapper">
        <svg
          width={RING_SIZE}
          height={RING_SIZE}
          viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
          className="token-usage-ring"
        >
          <circle
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RADIUS}
            fill="none"
            strokeWidth={STROKE_WIDTH}
            className="token-usage-ring-bg"
          />
        </svg>
        <span className="token-usage-ring-text">--</span>
      </div>
    );
  }

  if (!segments) {
    return null;
  }

  // tooltip 中的 token 数值用 K / M / B / T / Q / Qi 紧凑单位显示（共享
  // formatTokens 实现，见 utils/formatTokens.ts），便于快速阅读
  const formatPercent = (value: number): string => {
    const rounded = Math.round(value * 10) / 10;
    return `${rounded.toLocaleString(locale, {
      maximumFractionDigits: 1,
    })}%`;
  };
  const percent = Math.round(segments.ratio * 100);
  const tooltipContent = (
    <>
      <div className="token-usage-tooltip-row">
        <span className="token-usage-dot token-usage-dot-input" />
        <span className="token-usage-label">
          {t("chatInput.tokenUsage.input")}
        </span>
        <span className="token-usage-value">
          {formatTokens(segments.nonCachedInput, locale)}
        </span>
      </div>
      <div className="token-usage-tooltip-row">
        <span className="token-usage-dot token-usage-dot-output" />
        <span className="token-usage-label">
          {t("chatInput.tokenUsage.output")}
        </span>
        <span className="token-usage-value">
          {formatTokens(segments.output, locale)}
        </span>
      </div>
      {segments.cacheCreation > 0 && (
        <div className="token-usage-tooltip-row">
          <span className="token-usage-dot token-usage-dot-cache" />
          <span className="token-usage-label">
            {t("chatInput.tokenUsage.cacheWrite")}
          </span>
          <span className="token-usage-value">
            {formatTokens(segments.cacheCreation, locale)}
          </span>
        </div>
      )}
      {segments.cacheRead > 0 && (
        <div className="token-usage-tooltip-row">
          <span className="token-usage-dot token-usage-dot-cache-read" />
          <span className="token-usage-label">
            {t("chatInput.tokenUsage.cacheHit")}
          </span>
          <span className="token-usage-value">
            {formatTokens(segments.cacheRead, locale)}
          </span>
        </div>
      )}
      <div className="token-usage-tooltip-divider" />
      <div className="token-usage-tooltip-row">
        <span className="token-usage-label">
          {t("chatInput.tokenUsage.total")}
        </span>
        <span className="token-usage-value">
          {formatTokens(segments.total, locale)}
        </span>
      </div>
      {segments.cacheRead > 0 && (
        <div className="token-usage-tooltip-row">
          <span className="token-usage-label">
            {t("chatInput.tokenUsage.cacheHitRate")}
          </span>
          <span className="token-usage-value">
            {formatPercent((segments.cacheRead / segments.input) * 100)}
          </span>
        </div>
      )}
      {maxContextTokens && maxContextTokens > 0 && (
        <div className="token-usage-tooltip-row">
          <span className="token-usage-label">
            {t("chatInput.tokenUsage.context")}
          </span>
          <span className="token-usage-value">
            {formatTokens(segments.max, locale)}
          </span>
        </div>
      )}
    </>
  );

  return (
    <div
      ref={wrapperRef}
      className="token-usage-ring-wrapper"
      onMouseEnter={() => setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
    >
      <svg
        width={RING_SIZE}
        height={RING_SIZE}
        viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
        className="token-usage-ring"
      >
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RADIUS}
          fill="none"
          strokeWidth={STROKE_WIDTH}
          className="token-usage-ring-bg"
        />
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RADIUS}
          fill="none"
          strokeWidth={STROKE_WIDTH}
          strokeLinecap="butt"
          className="token-usage-ring-input"
          strokeDasharray={`${segments.inputLength} ${
            CIRCUMFERENCE - segments.inputLength
          }`}
          strokeDashoffset={0}
        />
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RADIUS}
          fill="none"
          strokeWidth={STROKE_WIDTH}
          strokeLinecap="butt"
          className="token-usage-ring-output"
          strokeDasharray={`${segments.outputLength} ${
            CIRCUMFERENCE - segments.outputLength
          }`}
          strokeDashoffset={-segments.inputLength}
        />
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RADIUS}
          fill="none"
          strokeWidth={STROKE_WIDTH}
          strokeLinecap="butt"
          className="token-usage-ring-cache-write"
          strokeDasharray={`${segments.cacheWriteLength} ${
            CIRCUMFERENCE - segments.cacheWriteLength
          }`}
          strokeDashoffset={-(segments.inputLength + segments.outputLength)}
        />
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RADIUS}
          fill="none"
          strokeWidth={STROKE_WIDTH}
          strokeLinecap="butt"
          className="token-usage-ring-cache"
          strokeDasharray={`${segments.cacheLength} ${
            CIRCUMFERENCE - segments.cacheLength
          }`}
          strokeDashoffset={
            -(
              segments.inputLength +
              segments.outputLength +
              segments.cacheWriteLength
            )
          }
        />
      </svg>
      <span
        className={`token-usage-ring-text${
          percent === 100 ? " is-compact" : ""
        }`}
      >
        {percent}%
      </span>
      {showTooltip &&
        createPortal(
          <div
            ref={tooltipRef}
            className="token-usage-tooltip"
            style={{
              position: "fixed",
              left: tooltipPosition?.left ?? 0,
              top: tooltipPosition?.top ?? 0,
              right: "auto",
              bottom: "auto",
              zIndex: 110,
              visibility: tooltipPosition ? "visible" : "hidden",
            }}
          >
            {tooltipContent}
          </div>,
          document.body,
        )}
    </div>
  );
};
