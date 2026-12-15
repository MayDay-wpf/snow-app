import {
  useMemo,
  useCallback,
  useRef,
  useState,
  useLayoutEffect,
  useEffect,
} from "react";
import { useI18n } from "../../i18n";
import { drawingText } from "./drawingWorkbenchText";
import { drawingImageSyntax } from "./drawingReferences";
import {
  drawingBridge,
  drawingSubmitter,
  localWorkflow,
} from "./drawingWorkflowBridge";
import {
  layoutAtSize,
  readWorkflowSize,
  workflowDefaultSize,
} from "./drawingWorkflowSize";
import {
  workflowBinding,
  isImageProcess,
  comfyContractCacheKey,
  deriveComfyWorkbenchControls,
  fetchComfyContract,
  type ComfyContract,
  type ComfyLayout,
} from "./comfyContract";
import type { ChannelModelEntry } from "./modelCapabilities";
import type { DrawingReferenceSlots } from "./drawingReferences";
import { workflowInputWarning } from "./drawingWorkflowRequest";
import { IMAGE_GEN_SETTING_CODE } from "../sidebar/imagegenSettings/constants";
import {
  readImageGenSettingsJson,
  readModelItem,
} from "../sidebar/imagegenSettings/utils";
import { parseDrawingJson } from "./drawingJson";
import type { ImageGenChannelValue } from "../sidebar/imagegenSettings/types";
// 按渲染时的键读写，异步回调也只更新启动时的草稿。切换不依赖 effect 清空。
function useDrawingDraft<T>(
  key: string,
  initial: T,
): [T, React.Dispatch<React.SetStateAction<T>>] {
  const [drafts, setDrafts] = useState(() => new Map<string, T>());
  const fallback = useRef(initial).current;
  const update = useCallback(
    (action: React.SetStateAction<T>) => {
      setDrafts((previous) => {
        const value = previous.get(key) ?? fallback;
        const next =
          typeof action === "function"
            ? (action as (current: T) => T)(value)
            : action;
        return Object.is(value, next)
          ? previous
          : new Map(previous).set(key, next);
      });
    },
    [key, fallback],
  );
  return [drafts.get(key) ?? fallback, update];
}

export function selectionKey(
  entry?: ChannelModelEntry,
  channel?: ImageGenChannelValue,
) {
  if (!entry || !channel) return "";
  if (channel.provider !== "comfyui")
    return JSON.stringify([channel.provider, entry.key, channel.baseUrl]);
  const item = entry.item;
  return comfyContractCacheKey({
    entryKey: JSON.stringify([
      entry.key,
      item?.id,
      item?.defaultSize,
      channel.defaultSize,
      item?.supportedResolutions,
      channel.supportedResolutions,
    ]),
    baseUrl: channel.baseUrl,
    itemWorkflow: item?.workflow,
    channelWorkflow: channel.workflow,
    itemParamMap: item?.paramMap,
    channelParamMap: channel.paramMap,
    agentControls: item?.agentControls,
    taskContract: item?.taskContract,
  });
}

export async function readDrawingChannels() {
  const raw = await window.snow.getSystemSettingValue(IMAGE_GEN_SETTING_CODE);
  const { channels } = readImageGenSettingsJson(raw);
  // 设置页的普通 JSON 解析会舍入 u64。只在出现长整数时重读本地模型项，仍沿用同一归一化函数。
  if (raw && /\d{16}/.test(raw) && channels.some(localWorkflow)) {
    const data = parseDrawingJson(raw);
    if (
      data &&
      typeof data === "object" &&
      "channels" in data &&
      Array.isArray(data.channels)
    ) {
      const sources: unknown[] = data.channels;
      channels.forEach((channel, index) => {
        const source = sources[index];
        if (
          localWorkflow(channel) &&
          source &&
          typeof source === "object" &&
          "models" in source &&
          Array.isArray(source.models)
        ) {
          channel.models = source.models
            .map(readModelItem)
            .filter((item) => item.model.trim() !== "");
        }
      });
    }
  }
  return channels.filter(
    (channel) => channel.enabled && channel.model.trim() !== "",
  );
}

export function useDrawingWorkflow(
  selectedEntry: ChannelModelEntry | undefined,
  effectiveChannel: ImageGenChannelValue | undefined,
  loadSettings: () => Promise<void>,
) {
  const { t, locale } = useI18n();
  const local = localWorkflow(effectiveChannel);
  const isComfyEntry = effectiveChannel?.provider === "comfyui";
  const task = isComfyEntry ? selectedEntry?.item?.taskContract : undefined;
  const profile = task?.profile;
  const promptOptional = isImageProcess(task);
  const draftKey = useMemo(
    () => selectionKey(selectedEntry, effectiveChannel),
    [selectedEntry, effectiveChannel],
  );
  const comfyContractKey = isComfyEntry ? draftKey : "";
  const draftKeyRef = useRef(draftKey);
  useLayoutEffect(() => {
    draftKeyRef.current = draftKey;
  }, [draftKey]);
  const [draftPrompt, setDraftPrompt] = useDrawingDraft<string>(draftKey, "");
  const [draftSeed, setDraftSeed] = useDrawingDraft<string>(draftKey, "");
  const [refImages, setRefImages] = useDrawingDraft<DrawingReferenceSlots>(
    draftKey,
    [],
  );
  const [comfyContractState, setComfyContractState] = useState<{
    key: string;
    contract: ComfyContract | null;
    loading: boolean;
  }>({ key: "", contract: null, loading: false });
  /** 每个 (渠道, 模型) 的契约在本次会话内缓存；改了设置可点「刷新」重读。 */
  const comfyContractCacheRef = useRef(new Map<string, ComfyContract | null>());
  const [comfyContractNonce, setComfyContractNonce] = useState(0);
  useEffect(() => {
    if (!comfyContractKey || !selectedEntry) {
      return;
    }
    const cached = comfyContractCacheRef.current.get(comfyContractKey);
    if (cached !== undefined) {
      setComfyContractState({
        key: comfyContractKey,
        contract: cached,
        loading: false,
      });
      return;
    }
    let disposed = false;
    setComfyContractState({
      key: comfyContractKey,
      contract: null,
      loading: true,
    });
    const item = selectedEntry.item;
    void fetchComfyContract(selectedEntry.channelId, selectedEntry.id, {
      workflow: local
        ? item?.workflow?.trim() || effectiveChannel?.workflow?.trim() || ""
        : "",
      baseUrl: effectiveChannel?.baseUrl,
      paramMap: item?.paramMap?.trim() || effectiveChannel?.paramMap?.trim(),
      taskContract: item?.taskContract,
      agentControls: item?.agentControls,
    }).then((contract) => {
      // 过期请求（已切到另一个条目/工作流）不能写缓存：否则下次切回来会
      // 命中一份属于旧键的结果。失败同样不缓存（ComfyUI 稍后启动可重读）。
      if (!disposed) {
        if (contract) {
          comfyContractCacheRef.current.set(comfyContractKey, contract);
        }
        setComfyContractState({
          key: comfyContractKey,
          contract,
          loading: false,
        });
      }
    });
    return () => {
      disposed = true;
    };
  }, [
    comfyContractKey,
    selectedEntry,
    effectiveChannel,
    local,
    comfyContractNonce,
  ]);

  const refreshComfyContract = useCallback(() => {
    comfyContractCacheRef.current.delete(comfyContractKey);
    setComfyContractState({
      key: comfyContractKey,
      contract: null,
      loading: true,
    });
    void loadSettings();
    setComfyContractNonce((value) => value + 1);
  }, [comfyContractKey, loadSettings]);

  /** 当前条目的契约翻译结果（只认属于当前条目的契约，避免切换瞬间串台）。 */
  const contract =
    comfyContractKey &&
    comfyContractState.key === comfyContractKey &&
    !comfyContractState.loading
      ? comfyContractState.contract
      : null;
  const binding = useMemo(
    () => workflowBinding(contract, profile),
    [contract, profile],
  );
  const comfyControls = useMemo(
    () =>
      contract && !binding.blocked
        ? deriveComfyWorkbenchControls(
            local
              ? contract
              : {
                  ...contract,
                  inputs: contract.inputs.map((input) => ({
                    ...input,
                    workbenchEditable:
                      input.agentWritable ??
                      (input.exposed &&
                        ["basic", "advanced"].includes(input.exposure)),
                  })),
                },
            task,
          )
        : null,
    [contract, task, binding, local],
  );
  const promptWritable =
    !isComfyEntry ||
    (comfyControls
      ? comfyControls.visible.has("prompt")
      : !profile &&
        selectedEntry?.item?.agentControls?.prompt?.exposure !== "locked");
  const promptHint = !promptWritable
    ? drawingText(locale, "locked")
    : profile?.ui?.prompt?.label ||
      (promptOptional
        ? drawingText(locale, "optional")
        : t("rightPanel.aiDrawing.promptPlaceholder"));
  const inputWarning = isComfyEntry
    ? workflowInputWarning(
        { binding, task, comfyControls, promptWritable, refImages, contract },
        { t, locale },
      )
    : null;
  // 历史约束和输入使用同一草稿键，不能写入共享契约或在失败后自动清除。
  const [executionHash, setExecutionHash] = useDrawingDraft<string | undefined>(
    draftKey,
    undefined,
  );
  const requestContext = useMemo(
    () => ({ draftKey, contract, executionHash }),
    [draftKey, contract, executionHash],
  );
  const currentContext = useRef(requestContext);
  useLayoutEffect(() => {
    currentContext.current = requestContext;
  }, [requestContext]);

  const comfyContractLoading =
    !!comfyContractKey &&
    (comfyContractState.key !== comfyContractKey || comfyContractState.loading);

  const [comfySize, setComfySize] = useDrawingDraft<string>(draftKey, "");
  const sizeLabel =
    [profile?.ui?.width?.label, profile?.ui?.height?.label]
      .filter(Boolean)
      .join(" × ") || t("rightPanel.aiDrawing.workflowSize");
  const [comfyNegative, setComfyNegative] = useDrawingDraft<string>(
    draftKey,
    "",
  );
  const [comfyScalarValues, setComfyScalarValues] = useDrawingDraft<
    Record<string, string>
  >(draftKey, {});
  const [layoutDraft, setComfyLayout] = useDrawingDraft<ComfyLayout | null>(
    draftKey,
    null,
  );
  const changeField = (name: string, value: string) =>
    setComfyScalarValues((prev) => ({ ...prev, [name]: value }));

  const defaultSize = useMemo(
    () =>
      workflowDefaultSize(
        contract,
        profile,
        selectedEntry?.item?.defaultSize?.trim() ||
          effectiveChannel?.defaultSize,
      ),
    [contract, profile, selectedEntry, effectiveChannel],
  );
  const comfyLayoutCanvasSize = useMemo(
    () =>
      readWorkflowSize(comfySize) ??
      defaultSize ?? { width: 1536, height: 1024 },
    [comfySize, defaultSize],
  );
  const comfyLayout = useMemo(
    () =>
      layoutDraft ? layoutAtSize(layoutDraft, comfyLayoutCanvasSize) : null,
    [layoutDraft, comfyLayoutCanvasSize],
  );
  /** 尺寸候选：模型项声明的分辨率（与 Agent 工具摘要同一份配置）。 */
  const comfySizeOptions = useMemo(() => {
    const raw =
      selectedEntry?.item?.supportedResolutions?.trim() ||
      effectiveChannel?.supportedResolutions?.trim() ||
      "";
    return [
      ...new Set(
        raw
          .split(/[\s,;|]+/)
          .map((token) => token.trim().toLowerCase())
          .filter((token) => /^\d+x\d+$/.test(token)),
      ),
    ];
  }, [selectedEntry, effectiveChannel]);

  const comfyBasicScalars = useMemo(
    () =>
      (comfyControls?.scalars ?? []).filter(
        (control) => control.exposure === "basic",
      ),
    [comfyControls],
  );
  const comfyAdvancedScalars = useMemo(
    () =>
      (comfyControls?.scalars ?? []).filter(
        (control) => control.exposure === "advanced",
      ),
    [comfyControls],
  );

  const imageSyntax = drawingImageSyntax(
    isComfyEntry,
    selectedEntry?.id ?? "",
    task,
  );
  const submit = drawingSubmitter(local, drawingBridge());
  const workflowWarning =
    !submit && isComfyEntry
      ? drawingText(locale, "bridgeMissing")
      : inputWarning;
  return {
    selectedEntry,
    local,
    isComfyEntry,
    task,
    profile,
    promptOptional,
    draftKey,
    draftKeyRef,
    draftPrompt,
    setDraftPrompt,
    draftSeed,
    setDraftSeed,
    refImages,
    setRefImages,
    contract,
    binding,
    comfyControls,
    promptWritable,
    promptHint,
    workflowWarning,
    executionHash,
    setExecutionHash,
    requestContext,
    currentContext,
    comfyContractLoading,
    refreshComfyContract,
    comfySize,
    setComfySize,
    sizeLabel,
    defaultSize,
    comfyNegative,
    setComfyNegative,
    comfyScalarValues,
    setComfyScalarValues,
    comfyLayout,
    setComfyLayout,
    changeField,
    comfyLayoutCanvasSize,
    comfySizeOptions,
    comfyBasicScalars,
    comfyAdvancedScalars,
    imageSyntax,
    submit,
  };
}
export type DrawingWorkflow = ReturnType<typeof useDrawingWorkflow>;
