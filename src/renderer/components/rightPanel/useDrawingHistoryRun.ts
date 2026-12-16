import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { drawingBridge } from "./drawingWorkflowBridge";
import { drawingJson } from "./drawingJson";
import {
  parseDrawingSnapshot,
  restoreDrawingDraft,
  snapshotPreviews,
} from "./drawingSnapshot";
import { drawingText } from "./drawingWorkbenchText";
import { collectChannelModelEntries } from "./modelCapabilities";
import {
  readDrawingChannels,
  selectionKey,
  type DrawingWorkflow,
} from "./useDrawingWorkflow";

/** 读原运行与恢复均无生成能力。仅在所有输入可用且当前草稿未变时批量写回。 */
export function useDrawingHistoryRun(
  workflow: DrawingWorkflow,
  busy: boolean,
  notice: (message: { kind: "ok" | "error"; text: string }) => void,
  afterRestore: () => void,
) {
  const { locale } = useI18n();
  const [original, setOriginal] = useState<string | null>(null);
  const sequence = useRef(0);
  const revision = useRef(0);
  const {
    requestContext,
    draftPrompt,
    draftSeed,
    comfyNegative,
    comfySize,
    comfyLayout,
    comfyScalarValues,
    refImages,
  } = workflow;
  useLayoutEffect(() => {
    revision.current++;
  }, [
    requestContext,
    draftPrompt,
    draftSeed,
    comfyNegative,
    comfySize,
    comfyLayout,
    comfyScalarValues,
    refImages,
    busy,
  ]);
  useLayoutEffect(
    () => () => {
      sequence.current++;
    },
    [],
  );
  async function readRun(id: string, action: "view" | "restore" | "export") {
    const seq = ++sequence.current;
    const version = revision.current;
    const stale = () =>
      seq !== sequence.current || version !== revision.current;
    try {
      const bridge = drawingBridge();
      if (action === "export") {
        if (!bridge.exportComfySnapshot) throw Error("bridgeMissing");
        const status = await bridge
          .exportComfySnapshot(id)
          .catch(() => "failed");
        if (seq !== sequence.current || status === "canceled") return;
        notice(
          status === "saved"
            ? { kind: "ok", text: drawingText(locale, "exported") }
            : { kind: "error", text: drawingText(locale, "exportFailed") },
        );
        return;
      }
      const read = bridge.readComfySnapshot;
      if (!read) throw Error("bridgeMissing");
      if (action === "restore" && busy) throw Error("restoreBusy");
      const snapshot = parseDrawingSnapshot(await read(id));
      if (seq !== sequence.current) return;
      if (action === "view") {
        setOriginal(drawingJson(snapshot, 2));
        return;
      }
      if (stale()) throw Error("staleDraft");
      const draft = restoreDrawingDraft(snapshot, workflow);
      if (draft.images.length) {
        if (!bridge.readComfySnapshotReferences) throw Error("bridgeMissing");
        if (typeof snapshot.snapshotId !== "string")
          throw Error("snapshotImage");
        const urls = await bridge
          .readComfySnapshotReferences(id, snapshot.snapshotId)
          .catch(() => []);
        if (stale()) throw Error("staleDraft");
        draft.images = snapshotPreviews(draft.images, urls);
      }
      const channels = await readDrawingChannels();
      const matches = collectChannelModelEntries(channels).filter(
        (item) =>
          item.channelId === snapshot.channelId && item.id === snapshot.model,
      );
      if (
        matches.length !== 1 ||
        selectionKey(
          matches[0],
          channels.find((channel) => channel.id === snapshot.channelId),
        ) !== workflow.draftKey
      )
        throw Error("wrongPreset");
      if (stale()) throw Error("staleDraft");
      workflow.setExecutionHash(draft.executionHash);
      workflow.setDraftPrompt(draft.prompt);
      workflow.setDraftSeed(draft.seed);
      workflow.setComfySize(draft.size);
      workflow.setComfyNegative(draft.negative);
      workflow.setComfyScalarValues(draft.values);
      workflow.setComfyLayout(draft.layout);
      workflow.setRefImages(draft.images);
      afterRestore();
      notice({ kind: "ok", text: drawingText(locale, "restored") });
    } catch (error) {
      if (seq !== sequence.current) return;
      const key = error instanceof Error ? error.message : "";
      const known = [
        "bridgeMissing",
        "restoreBusy",
        "staleDraft",
        "snapshotImage",
        "snapshotInput",
        "missingExecutionHash",
        "wrongPreset",
      ] as const;
      notice({
        kind: "error",
        text: drawingText(locale, known.find((k) => k === key) ?? "noSnapshot"),
      });
    }
  }
  return { readRun, original, closeRun: () => setOriginal(null) };
}
