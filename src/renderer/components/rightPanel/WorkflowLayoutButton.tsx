import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { DrawingLayoutEditor } from "./DrawingLayoutEditor";
import { drawingBridge } from "./drawingWorkflowBridge";
import { readLayoutDraft } from "./drawingWorkflowSize";
import type { DrawingWorkflow } from "./useDrawingWorkflow";
import type { ComfyLayout } from "./comfyContract";
import { drawingText } from "./drawingWorkbenchText";

/** 编辑器副本和提交草稿独立，取消或读失败均不写回。 */
export function WorkflowLayoutButton({
  workflow,
}: {
  workflow: DrawingWorkflow;
}) {
  const { t, locale } = useI18n();
  const {
    selectedEntry,
    requestContext,
    contract,
    comfyLayout,
    comfyLayoutCanvasSize: size,
    setComfyLayout,
  } = workflow;
  const [editing, setEditing] = useState<ComfyLayout | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const generation = useRef(0);
  useLayoutEffect(() => {
    setEditing(null);
    setStatus("idle");
    return () => {
      generation.current++;
    };
  }, [requestContext, comfyLayout, size.width, size.height]);
  async function edit() {
    if (comfyLayout) {
      setEditing(comfyLayout);
      return;
    }
    if (!workflow.local) {
      setEditing({ ...size, items: [] });
      return;
    }
    const version = ++generation.current;
    const hash = contract?.workflowHash;
    const read = drawingBridge().readComfyLayoutTemplate;
    if (!selectedEntry || !hash?.trim() || !read) {
      setStatus("error");
      return;
    }
    setStatus("loading");
    try {
      // IPC 按给定哈希读取，返回完整布局文本（不是 describe 的摘要）。
      const raw = await read(selectedEntry.channelId, selectedEntry.id, hash);
      if (
        version !== generation.current ||
        workflow.currentContext.current !== requestContext ||
        workflow.currentContext.current.contract?.workflowHash !== hash
      )
        return;
      const draft = readLayoutDraft(raw, size);
      setStatus(draft ? "idle" : "error");
      setEditing(draft);
    } catch {
      if (version === generation.current) setStatus("error");
    }
  }
  return (
    <>
      <button
        type="button"
        disabled={status === "loading"}
        onClick={() => void edit()}
      >
        {status === "loading"
          ? `${drawingText(locale, "layoutLoad")}…`
          : t("rightPanel.aiDrawing.layout.edit")}
      </button>
      {status === "error" && (
        <>
          <span role="alert">{drawingText(locale, "layoutFailed")}</span>
          <button
            type="button"
            onClick={() => setEditing({ ...size, items: [] })}
          >
            {drawingText(locale, "newLayout")}
          </button>
        </>
      )}
      {editing && (
        <DrawingLayoutEditor
          open
          layout={editing}
          size={size}
          onApply={(next, canvas) => {
            if (workflow.currentContext.current === requestContext)
              setComfyLayout({ ...next, ...canvas });
            setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
