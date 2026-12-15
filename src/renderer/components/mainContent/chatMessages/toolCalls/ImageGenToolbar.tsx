/**
 * ImageGenToolbar —— 生图结果区顶部的统计行与操作按钮组。
 *
 * 单图卡片此前独占这套按钮（生成变体 / 复制参数 / 复制图片 / 全部保存），
 * 并行图集则完全没有入口。抽成共享组件后两个视图行为一致：
 * 图集把「生成变体」解释为「对每个调用并行重跑」，单图就是重跑这一次调用。
 */
import {
  Copy,
  Download,
  Image as ImageIcon,
  Link2,
  Loader2,
  Sparkles,
} from "lucide-react";
import { useI18n } from "../../../../i18n";

type ImageGenToolbarProps = {
  imageCount: number;
  /** 实际生效种子：工具栏里只出现一次（参数区不再重复） */
  seed?: number | string | null;
  seedSource?: "request" | "template";
  /** 生成变体中：按钮转圈并禁用 */
  variantRunning?: boolean;
  /** 没有可变体的成功调用时禁用，不冒充仍在生成。 */
  onVariant?: () => void;
  onCopyArgs: () => void;
  copiedArgs: boolean;
  onCopyImage: () => void;
  copyingImage: boolean;
  copiedImage: boolean;
  onDownloadAll: () => void;
  downloadingAll: boolean;
  /** 还没有可复制/可保存的图时禁用后两个按钮 */
  hasImages: boolean;
};

export const ImageGenToolbar = ({
  imageCount,
  seed,
  seedSource,
  variantRunning = false,
  onVariant,
  onCopyArgs,
  copiedArgs,
  onCopyImage,
  copyingImage,
  copiedImage,
  onDownloadAll,
  downloadingAll,
  hasImages,
}: ImageGenToolbarProps): React.JSX.Element => {
  const { t } = useI18n();

  return (
    <div className="tool-call-imagegen-toolbar">
      <span className="tool-call-imagegen-toolbar-count">
        <ImageIcon size={11} aria-hidden="true" />
        {t("toolCall.imagegen.count", { values: { count: imageCount } })}
        {seed !== undefined && seed !== null && seed !== "" ? (
          <button
            type="button"
            className="tool-call-imagegen-seed"
            title={`${t("toolCall.imagegen.seed")}: ${seed}${
              seedSource === "template"
                ? ` · ${t("toolCall.imagegen.seedFromTemplate")}`
                : ""
            } · ${t("toolCall.imagegen.seedCopy")}`}
            onClick={() => {
              void navigator.clipboard.writeText(String(seed));
            }}
          >
            {t("toolCall.imagegen.seed")}: {seed}
            {seedSource === "template"
              ? ` · ${t("toolCall.imagegen.seedFromTemplate")}`
              : ""}
          </button>
        ) : null}
      </span>
      <span className="tool-call-imagegen-toolbar-actions">
        <button
          type="button"
          className="tool-call-imagegen-download-all"
          onClick={onVariant}
          disabled={variantRunning || !onVariant}
        >
          {variantRunning ? (
            <Loader2
              className="tool-call-icon-spinning"
              size={12}
              aria-hidden="true"
            />
          ) : (
            <Sparkles size={12} aria-hidden="true" />
          )}
          {variantRunning
            ? t("toolCall.imagegen.generating")
            : t("toolCall.imagegen.variant")}
        </button>
        <button
          type="button"
          className="tool-call-imagegen-download-all"
          onClick={onCopyArgs}
        >
          <Link2 size={12} aria-hidden="true" />
          {copiedArgs
            ? t("toolCall.imagegen.argsCopied")
            : t("toolCall.imagegen.copyArgs")}
        </button>
        <button
          type="button"
          className="tool-call-imagegen-download-all"
          onClick={onCopyImage}
          disabled={copyingImage || !hasImages}
          title={t("toolCall.imagegen.copyImageHint")}
        >
          <Copy size={12} aria-hidden="true" />
          {copiedImage
            ? t("toolCall.imagegen.imageCopied")
            : t("toolCall.imagegen.copyImage")}
        </button>
        <button
          type="button"
          className="tool-call-imagegen-download-all"
          onClick={onDownloadAll}
          disabled={downloadingAll || !hasImages}
        >
          <Download size={12} aria-hidden="true" />
          {downloadingAll
            ? t("toolCall.imagegen.saving")
            : t("toolCall.imagegen.downloadAll")}
        </button>
      </span>
    </div>
  );
};
