/**
 * ImageGenPromptParams —— 生图结果的「提示词 + 生效参数」共享展示区。
 *
 * 单图卡片（ImageGenToolCall）与并行图集（ImageGenGallery）共用同一个视图，
 * 保证「同一份数据只有一种读法」：
 *
 *   - 正向 / 负向提示词各占一行，长文默认折叠到 3 行（可展开/收起）；
 *   - 每行带独立复制按钮，只复制该行的文本；
 *   - 工作流只显示文件名，完整路径放 title（消息流里摊绝对路径毫无信息量）；
 *   - 生效参数统一成标签行，负向提示词不再藏进「工作流详情」里。
 *
 * 刻意不在这里做任何数据推导：负向来源、工作流展示名都来自 imagegenUtils 的
 * 纯函数，便于 scripts 里的断言直接覆盖。
 */
import { useEffect, useRef, useState } from "react";
import {
  Ban,
  Check,
  ChevronDown,
  Copy,
  Image as ImageIcon,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useI18n } from "../../../../i18n";
import {
  resolveNegativePrompt,
  resolvePromptSource,
  workflowFileLabel,
  type EffectiveImageParams,
  type ParsedImageGenArgs,
  type PromptSource,
  type ResolvedPromptLine,
} from "./imagegenUtils";

type ImageGenPromptParamsProps = {
  /** 本次调用的请求参数（可能为 null：arguments 无法解析时不伪造内容） */
  args: ParsedImageGenArgs | null;
  /** 引擎从提交图读回的生效参数（仅按工作流出图的 provider 有） */
  effective?: EffectiveImageParams;
  /**
   * 图集用：逐请求提示词列表。提供时优先按列表逐条展示
   * （各调用提示词不同时，单条 `args.prompt` 不足以表达全貌）。
   */
  promptTexts?: string[];
  /**
   * 图集用：逐调用负向提示词（已判定来源）。提供时按内容去重，
   * 一致的只显示一次，不一致的逐条带序号展示。
   */
  negatives?: Array<ResolvedPromptLine | null>;
  /** 是否为图集：影响提示词分条展示与种子点击行为 */
  gallery?: boolean;
  /** 是否展示请求级标签（provider / model / quality …） */
  showRequestTags?: boolean;
  /** 折叠详情（单图卡片的工作流详情） */
  details?: React.ReactNode;
};

/** 复制反馈：1.5s 后自动复位，避免按钮永久停在「已复制」。 */
const useCopyFeedback = (): [boolean, (text: string) => void] => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return [
    copied,
    (text: string) => {
      void navigator.clipboard
        .writeText(text)
        .then(() => setCopied(true))
        .catch((error: unknown) => {
          console.warn("[imagegen] copy prompt failed", error);
        });
    },
  ];
};

/** 提示词来源徽标：请求给的 / 沿用模板。 */
const PromptSourceBadge = ({
  source,
}: {
  source: PromptSource | null;
}): React.JSX.Element | null => {
  const { t } = useI18n();
  if (!source) {
    return null;
  }
  return (
    <span className="tool-call-imagegen-prompt-source">
      {source === "template"
        ? t("toolCall.imagegen.fromTemplate")
        : t("toolCall.imagegen.fromRequest")}
    </span>
  );
};

/**
 * 单行提示词：3 行折叠 + 展开/收起 + 复制。
 *
 * 折叠判定用实际溢出（scrollHeight > clientHeight），而不是按字数猜 ——
 * 中英混排、tag 串和自然语言的行宽差太多，字数阈值必然误判。
 */
const PromptLine = ({
  icon,
  label,
  text,
  source,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  text: string;
  source: PromptSource | null;
  tone?: "negative";
}): React.JSX.Element => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [copied, copy] = useCopyFeedback();

  useEffect(() => {
    const element = bodyRef.current;
    if (!element) {
      return;
    }
    const measure = (): void => {
      // 展开态必然不溢出；收起态才判断是否需要「展开」按钮。
      if (expanded) {
        return;
      }
      setOverflowing(element.scrollHeight > element.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, expanded]);

  /** 折叠正文是否需要「展开」入口：实测溢出优先，超长文本兜底（旧版 Chromium
   *  的 -webkit-box 偶发不更新 scrollHeight）。 */
  const needsToggle = overflowing || expanded || text.length > 320;

  return (
    <div
      className={`tool-call-imagegen-param-item tool-call-imagegen-prompt-row${
        tone === "negative" ? " tool-call-imagegen-prompt-row-negative" : ""
      }`}
    >
      {icon}
      <span className="tool-call-imagegen-param-label">{label}</span>
      <PromptSourceBadge source={source} />
      <button
        type="button"
        className="tool-call-imagegen-prompt-copy"
        onClick={() => copy(text)}
        title={
          copied
            ? t("toolCall.imagegen.promptCopied")
            : t("toolCall.imagegen.copyPrompt")
        }
        aria-label={t("toolCall.imagegen.copyPrompt")}
      >
        {copied ? (
          <Check size={11} aria-hidden="true" />
        ) : (
          <Copy size={11} aria-hidden="true" />
        )}
      </button>
      <div
        ref={bodyRef}
        className={`tool-call-imagegen-prompt-text${
          expanded ? " is-expanded" : ""
        }`}
      >
        {text}
      </div>
      {needsToggle ? (
        <button
          type="button"
          className="tool-call-imagegen-prompt-toggle"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
        >
          <ChevronDown
            size={11}
            aria-hidden="true"
            className={expanded ? "is-flipped" : undefined}
          />
          {expanded
            ? t("toolCall.imagegen.collapse")
            : t("toolCall.imagegen.expand")}
        </button>
      ) : null}
    </div>
  );
};

export const ImageGenPromptParams = ({
  args,
  effective,
  promptTexts,
  negatives,
  gallery = false,
  showRequestTags = false,
  details,
}: ImageGenPromptParamsProps): React.JSX.Element | null => {
  const { t } = useI18n();

  const positiveTexts = (
    promptTexts && promptTexts.length > 0
      ? promptTexts
      : args
        ? args.prompts && args.prompts.length > 1
          ? args.prompts
          : [args.prompts?.[0] ?? args.prompt]
        : []
  ).filter((text) => text.trim() !== "");

  // 负向词：提供逐调用列表时按内容去重（图集里各调用的模板负向词通常一致，
  // 重复 N 遍只会挤占高度）；未提供时按当前调用的生效值/请求值判定。
  const negativeCandidates = negatives
    ? negatives.filter((item): item is ResolvedPromptLine => item !== null)
    : [resolveNegativePrompt(effective, args)].filter(
        (item): item is ResolvedPromptLine => item !== null,
      );
  const negativeLines: ResolvedPromptLine[] = [];
  for (const item of negativeCandidates) {
    if (
      !negativeLines.some(
        (existing) =>
          existing.text === item.text && existing.source === item.source,
      )
    ) {
      negativeLines.push(item);
    }
  }
  const positiveSource = resolvePromptSource(effective, args);

  const hasAnyContent =
    positiveTexts.length > 0 ||
    negativeLines.length > 0 ||
    effective !== undefined ||
    showRequestTags;

  if (!hasAnyContent) {
    return null;
  }

  const workflowLabel = effective?.workflow
    ? workflowFileLabel(effective.workflow)
    : "";
  const sizeLabel =
    effective?.width !== undefined && effective?.height !== undefined
      ? `${effective.width}×${effective.height}`
      : "";

  // 种子只在顶部工具栏出现一次（可点击复制），这里不再重复。
  const hasEffectiveTags =
    Boolean(workflowLabel) ||
    Boolean(sizeLabel) ||
    effective?.steps !== undefined ||
    effective?.cfg !== undefined ||
    (effective?.diff?.length ?? 0) > 0;

  return (
    <div className="tool-call-imagegen-params">
      {positiveTexts.length === 1 ? (
        <PromptLine
          icon={<Sparkles size={11} aria-hidden="true" />}
          label={t("toolCall.imagegen.positivePrompt")}
          text={positiveTexts[0]}
          source={positiveSource}
        />
      ) : positiveTexts.length > 1 ? (
        <div className="tool-call-imagegen-param-item tool-call-imagegen-prompt-row">
          <Sparkles size={11} aria-hidden="true" />
          <span className="tool-call-imagegen-param-label">
            {t("toolCall.imagegen.prompts", {
              values: { count: positiveTexts.length },
            })}
          </span>
          <div className="tool-call-imagegen-param-value tool-call-imagegen-prompts">
            {positiveTexts.map((text, index) => (
              <div
                key={`${index}-${text}`}
                className="tool-call-imagegen-prompts-item"
              >
                <span className="tool-call-imagegen-prompts-index">
                  {index + 1}
                </span>
                <code>{text}</code>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {negativeLines.map((line, index) => (
        <PromptLine
          key={`${line.source}-${line.text}`}
          icon={<Ban size={11} aria-hidden="true" />}
          label={
            negativeLines.length > 1
              ? `${t("toolCall.imagegen.negativePrompt")} ${index + 1}`
              : t("toolCall.imagegen.negativePrompt")
          }
          text={line.text}
          source={line.source}
          tone="negative"
        />
      ))}

      {showRequestTags && args ? (
        <RequestTags
          args={args}
          gallery={gallery}
          // 工作流模式已经有「尺寸」生效标签，请求侧不再重复；
          // 非工作流 provider 没有生效参数，尺寸只能从这里出。
          showSize={
            sizeLabel === "" &&
            !effective?.stageValues?.size &&
            !effective?.stageValues?.width &&
            !effective?.stageValues?.height
          }
        />
      ) : null}

      {hasEffectiveTags ? (
        <div className="tool-call-imagegen-param-item">
          <SlidersHorizontal size={11} aria-hidden="true" />
          <span className="tool-call-imagegen-param-label">
            {t("toolCall.imagegen.effectiveParams")}
          </span>
          <div className="tool-call-imagegen-param-tags">
            {workflowLabel ? (
              <span
                className="tool-call-imagegen-param-tag"
                title={effective?.workflow}
              >
                {t("toolCall.imagegen.workflow")}: {workflowLabel}
              </span>
            ) : null}
            {sizeLabel ? (
              <span className="tool-call-imagegen-param-tag">
                {t("toolCall.imagegen.size")}: {sizeLabel}
              </span>
            ) : null}
            {effective?.steps !== undefined ? (
              <span className="tool-call-imagegen-param-tag">
                {t("toolCall.imagegen.steps")}: {effective.steps}
              </span>
            ) : null}
            {effective?.cfg !== undefined ? (
              <span className="tool-call-imagegen-param-tag">
                {t("toolCall.imagegen.cfg")}: {effective.cfg}
              </span>
            ) : null}
            {(effective?.diff?.length ?? 0) > 0 ? (
              <span className="tool-call-imagegen-param-tag tool-call-imagegen-param-tag-warn">
                {t("toolCall.imagegen.diffNotice", {
                  values: { count: effective!.diff!.length },
                })}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 请求与提交不一致的明细：只在真有不一致时出现，不占常驻高度 */}
      {effective?.diff?.length ? (
        <div className="tool-call-imagegen-param-item tool-call-imagegen-prompt-row">
          <span className="tool-call-imagegen-param-label">
            {t("toolCall.imagegen.paramDiff")}
          </span>
          <div className="tool-call-imagegen-diff-list">
            {effective.diff.map((item) => (
              <span
                key={`diff-${item.name}`}
                className="tool-call-imagegen-diff-item"
              >
                <code>{item.name}</code>
                <span
                  className="tool-call-imagegen-diff-arrow"
                  aria-hidden="true"
                >
                  →
                </span>
                <code>{formatDiffValue(item.requested)}</code>
                <span
                  className="tool-call-imagegen-diff-arrow"
                  aria-hidden="true"
                >
                  →
                </span>
                <code>{formatDiffValue(item.effective)}</code>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {details}
    </div>
  );
};

/** 差异值展示：字符串不额外加引号，其它类型交给 JSON 兜底。 */
const formatDiffValue = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "—";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value) ?? String(value);
};

/** 请求级标签（服务商 / 模型 / 质量 …）：与生效参数分开，避免两者混为一谈。 */
const RequestTags = ({
  args,
  gallery,
  showSize,
}: {
  args: ParsedImageGenArgs;
  gallery: boolean;
  showSize: boolean;
}): React.JSX.Element | null => {
  const { t } = useI18n();
  const tags: Array<{ key: string; text: string }> = [];
  const push = (key: string, text: string): void => {
    tags.push({ key, text });
  };

  if (args.provider) {
    push("provider", `${t("toolCall.imagegen.provider")}: ${args.provider}`);
  }
  if (args.model) {
    push("model", `${t("toolCall.imagegen.model")}: ${args.model}`);
  }
  if (args.size && showSize) {
    push("size", `${t("toolCall.imagegen.size")}: ${args.size}`);
  }
  if (args.quality) {
    push("quality", `${t("toolCall.imagegen.quality")}: ${args.quality}`);
  }
  if (args.outputCompression !== undefined) {
    push(
      "compression",
      `${t("toolCall.imagegen.outputCompression")}: ${args.outputCompression}%`,
    );
  }
  if (args.personGeneration) {
    push(
      "personGeneration",
      `${t("toolCall.imagegen.personGeneration")}: ${args.personGeneration}`,
    );
  }
  if (args.webSearch === true) {
    push("webSearch", t("toolCall.imagegen.webSearch"));
  }
  if (args.imageSearch === true) {
    push("imageSearch", t("toolCall.imagegen.imageSearch"));
  }
  if (args.thinkingLevel) {
    push(
      "thinkingLevel",
      `${t("toolCall.imagegen.thinkingLevel")}: ${args.thinkingLevel}`,
    );
  }
  if (args.inputFidelity) {
    push(
      "inputFidelity",
      `${t("toolCall.imagegen.inputFidelity")}: ${args.inputFidelity}`,
    );
  }
  if (args.background) {
    push(
      "background",
      `${t("toolCall.imagegen.background")}: ${args.background}`,
    );
  }
  if (args.moderation) {
    push(
      "moderation",
      `${t("toolCall.imagegen.moderation")}: ${args.moderation}`,
    );
  }
  if (args.stream === true) {
    push("stream", t("toolCall.imagegen.streaming"));
  }
  // 图集场景每格本身就是一张图，再挂「n 张」只会重复工具栏的计数
  if (!gallery && args.n !== undefined && args.n > 1) {
    push(
      "count",
      t("toolCall.imagegen.countParam", { values: { count: args.n } }),
    );
  }

  if (tags.length === 0) {
    return null;
  }

  return (
    <div className="tool-call-imagegen-param-item">
      <ImageIcon size={11} aria-hidden="true" />
      <div className="tool-call-imagegen-param-tags">
        {tags.map((tag) => (
          <span key={tag.key} className="tool-call-imagegen-param-tag">
            {tag.text}
          </span>
        ))}
      </div>
    </div>
  );
};
