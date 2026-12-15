import {
  buildWorkflowParams,
  matchesComfySchema,
  layoutErrorI18nKey,
  resolveRequestSeed,
  workflowRequestAllowedKeys,
  workflowInputIssue,
  presetReferenceCount,
  type ComfyWorkbenchControls,
} from "./comfyContract.ts";
import type { useI18n } from "../../i18n";
import { drawingText } from "./drawingWorkbenchText.ts";
import {
  occupiedReferences,
  resolveImagePlaceholders,
  type DrawingReferenceSlots,
} from "./drawingReferences.ts";
import type { ImageGenTaskContract } from "../sidebar/imagegenSettings/types";
import type { DrawingWorkflow } from "./useDrawingWorkflow";

/** 表单提示与提交复核共用同一个门禁。不能把有缺口的角色列表压紧后交给后端。 */
export function workflowInputWarning(
  {
    binding,
    task,
    comfyControls,
    promptWritable,
    refImages,
    contract,
  }: {
    binding: { blocked: boolean };
    task?: ImageGenTaskContract;
    comfyControls: ComfyWorkbenchControls | null;
    promptWritable: boolean;
    refImages: DrawingReferenceSlots;
    contract: { workflowHash?: string } | null;
  },
  { t, locale }: Pick<ReturnType<typeof useI18n>, "t" | "locale">,
): string | null {
  const count = occupiedReferences(refImages).length;
  const issue = workflowInputIssue({
    blocked: binding.blocked,
    upscale: task?.operation === "upscale",
    imageSlots: comfyControls?.imageSlots,
    promptWritable,
    referenceCount: count,
    referenceSpan: refImages.length,
    ready: !!comfyControls,
    task,
    writableRoles: comfyControls?.roles,
  });
  if (issue === "referenceGap")
    return drawingText(locale, issue).replace(
      "{slot}",
      String(refImages.findIndex((image) => !image) + 1),
    );
  if (issue === "exactReferences")
    return drawingText(locale, issue)
      .replace("{count}", String(presetReferenceCount(task)))
      .replace("{current}", String(count));
  if (
    issue === "unavailable" &&
    contract?.workflowHash &&
    task?.profile &&
    contract.workflowHash !== task.profile.workflowHash
  )
    return drawingText(locale, "changed");
  if (issue) return drawingText(locale, issue);
  if (!count) return null;
  if (!comfyControls)
    return t("rightPanel.aiDrawing.workflowContractRefBlocked");
  const limit = comfyControls.roles.length;
  if (!limit) return t("rightPanel.aiDrawing.refUnsupportedWorkflow");
  return count > limit
    ? t("rightPanel.aiDrawing.refLimitExceeded", { values: { count: limit } })
    : null;
}

/** 从通用生成参数中剥离云端配置。失败时调用方必须丢弃整个请求。 */
export function prepareDrawingRequest(
  args: Record<string, unknown>,
  workflow: DrawingWorkflow,
  seed: string,
  supportsSeed: boolean | undefined,
  { t, locale }: ReturnType<typeof useI18n>,
): string | null {
  const {
    isComfyEntry: workflowDriven,
    selectedEntry,
    comfyControls,
    profile,
    comfySize,
    comfySizeOptions,
    binding,
    executionHash,
    comfyNegative,
    comfyScalarValues,
    comfyLayout,
    comfyLayoutCanvasSize,
  } = workflow;
  if (workflowDriven) {
    // 图片由调用方在通过门禁后从本次草稿逐槽读取，不允许复用旧请求的 images。
    delete args.images;
    const warning = workflowInputWarning(workflow, { t, locale });
    if (warning) return warning;
  }
  // 展开后再校验工作流 prompt 的 schema；none 模式也不能忽略失效的编号。
  if (typeof args.prompt === "string") {
    const { expanded, unresolved } = resolveImagePlaceholders(
      args.prompt,
      workflow.refImages,
      workflow.imageSyntax,
    );
    if (unresolved.length) {
      return t("rightPanel.aiDrawing.refPlaceholderOutOfRange", {
        values: {
          refs: unresolved.map((n) => `{{Image ${n}}}`).join("、"),
          count: occupiedReferences(workflow.refImages).length,
        },
      });
    }
    if (expanded.trim()) args.prompt = expanded.trim();
    else if (workflow.promptOptional) delete args.prompt;
    else return `${drawingText(locale, "invalid")}: prompt`;
  }
  // 只认当前草稿的历史约束。契约未就绪时不能降级成无指纹请求。
  delete args.executionHash;
  if (executionHash !== undefined) {
    if (
      !workflowDriven ||
      !workflow.local ||
      !selectedEntry ||
      !profile ||
      !comfyControls ||
      binding.blocked ||
      !executionHash.trim()
    )
      return drawingText(locale, "unavailable");
    args.executionHash = executionHash;
  }
  // 种子：显式填写 → 校验后原值提交（不取整、不降精度）；
  // 旧工作流保留随机种子；预设的默认值只由后端应用。
  const seedDecision = resolveRequestSeed(seed, {
    supportsSeed:
      workflowDriven &&
      !comfyControls &&
      selectedEntry?.item?.agentControls?.seed?.exposure === "locked"
        ? false
        : supportsSeed,
    workflowDriven,
    contractReady: !!comfyControls,
    usePresetDefault: !!profile,
  });
  if (seedDecision.error) {
    return drawingText(locale, "invalidSeed");
  }
  if (seedDecision.seed !== undefined) {
    args.seed = seedDecision.seed;
  }
  // ComfyUI 工作流参数：只提交契约里可写的语义，留空 = 沿用模板（不传）。
  // 先清掉通用分支按 OpenAI 尺寸体系组出来的残留值（持久化的 ratio 等），
  // 否则它们会穿过下面的白名单覆盖模板尺寸。
  if (workflowDriven) {
    delete args.size;
    delete args.negativePrompt;
    delete args.params;
  }
  if (workflowDriven && comfyControls) {
    Object.assign(args, binding.args);
    if (workflow.local && selectedEntry && profile) {
      args.workflowChannelId = selectedEntry.channelId;
      args.workflowProfileId = selectedEntry.item?.id;
    }
    if (comfyControls.sizeWritable && comfySize) {
      // 下拉候选来自配置；但持久化的旧值可能不在新工作流的候选里。提交前
      // 复查成员资格，否则会把一个界面无法表达、执行侧也可能不认的尺寸发出去。
      if (
        comfySizeOptions.length
          ? !comfySizeOptions.includes(comfySize)
          : !profile || !/^[1-9]\d*x[1-9]\d*$/.test(comfySize)
      ) {
        return t("rightPanel.aiDrawing.workflowSizeNotAllowed", {
          defaultValue: "尺寸 {{size}} 不在当前工作流的候选列表里，请重新选择",
          values: { size: comfySize },
        });
      }
      args.size = comfySize;
    }
    if (comfyControls.negativeWritable && comfyNegative.trim() !== "") {
      args.negativePrompt = comfyNegative.trim();
    }
    const dedicated: Record<string, unknown> = {
      prompt: args.prompt,
      seed: args.seed,
      negative: args.negativePrompt,
    };
    if (typeof args.size === "string")
      [dedicated.width, dedicated.height] = args.size.split("x").map(Number);
    for (const [key, value] of Object.entries(dedicated)) {
      if (value === undefined) continue;
      const input = comfyControls.visible.get(key);
      if (!input || !matchesComfySchema(value, input.schema ?? {})) {
        return `${drawingText(locale, "invalid")}: ${key}`;
      }
    }
    // 只遍历当前契约的控件：换工作流后残留在表单里的旧键（不在本次控件列表）
    // 不会被带过去；越界在提交前拦下，边界与执行侧同源（节点 ∩ agentControls）。
    // 布局只在用户明确启用自定义布局时提交（null = 沿用模板）。
    const built = buildWorkflowParams(comfyControls, comfyScalarValues, {
      layout: comfyLayout,
      layoutSize: comfyLayoutCanvasSize,
    });
    if (built.error) {
      return `${drawingText(locale, "invalid")}: ${built.error}`;
    }
    if (built.layoutError) {
      return t(layoutErrorI18nKey(built.layoutError), {
        defaultValue: "布局无效，请检查区块坐标与内容",
        values: {
          index: "index" in built.layoutError ? built.layoutError.index + 1 : 0,
        },
      });
    }
    if (Object.keys(built.params).length > 0) {
      // 语义键（steps / cfg / layout），不是节点号：由后端按 paramMap 落点。
      args.params = built.params;
    }
  }
  // ComfyUI 工作流模式：参数集合由工作流决定，这里用**白名单**收口。
  // 只隐藏控件不够——上一次选中模型残留的 size / quality / thinkingLevel
  // 仍会被组进 args，覆盖模板值或让没有对应输入的工作流直接报错。
  // 白名单本身也是契约未就绪时的硬保险：只剩纯提示词 + 显式 seed + 路由。
  if (workflowDriven) {
    const allowed = new Set(
      workflowRequestAllowedKeys({ contractReady: comfyControls !== null }),
    );
    for (const key of Object.keys(args)) {
      if (!allowed.has(key)) {
        delete args[key];
      }
    }
  }
  return null;
}
