import type { comfyProgressText } from "../../../../utils/comfyProgress";

/** 预览图会占满缩略图区域，图注须能独立展示完整进度。 */
export function ComfyProgressCaption({
  text,
  index,
}: {
  text: ReturnType<typeof comfyProgressText>;
  index?: number;
}) {
  return (
    <figcaption
      className="tool-call-imagegen-figure-caption"
      style={{
        gridTemplateColumns: index ? "auto minmax(0, 1fr)" : "minmax(0, 1fr)",
      }}
      title={text.full}
    >
      {index && (
        <span className="tool-call-imagegen-figure-index">{index}</span>
      )}
      <span
        style={{
          whiteSpace: "normal",
          overflowWrap: "anywhere",
          textAlign: "center",
        }}
      >
        <span role="status" style={{ color: "var(--text-secondary)" }}>
          {text.label}
        </span>
        {text.detail && (
          <>
            <br />
            {text.detail}
          </>
        )}
      </span>
    </figcaption>
  );
}
