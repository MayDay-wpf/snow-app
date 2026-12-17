import type { Locale } from "../../i18n";
import { historyText } from "../mainContent/chatMessages/toolCalls/imagegenHistory.ts";
import type { ParsedImageGenResult } from "../mainContent/chatMessages/toolCalls/imagegenUtils";

const messages = {
  historyView: ["图库视图", "圖庫檢視", "Gallery view"],
  carousel: ["轮播模式", "輪播模式", "Carousel view"],
  grid: ["网格模式", "網格模式", "Grid view"],
  combined: ["组合模式", "組合模式", "Combined view"],
  app: ["绘画应用", "繪畫應用", "Drawing app"],
  cloud: ["云端", "雲端", "Cloud"],
  workflow: ["工作流", "工作流", "Workflow"],
  t2i: ["文生图", "文生圖", "Text to image"],
  i2i: ["图生图", "圖生圖", "Image to image"],
  edit: ["编辑", "編輯", "Edit"],
  upscale: ["放大", "放大", "Upscale"],
  process: ["处理图片", "處理圖片", "Process image"],
  restoreDraft: ["恢复到工作台", "還原至工作台", "Restore to workbench"],
  originalRun: ["查看原历史运行", "檢視原始執行紀錄", "View original run"],
  exportWorkflow: [
    "导出原工作流副本",
    "匯出原始工作流副本",
    "Export original workflow copy",
  ],
  exported: [
    "工作流副本已保存。可在设置 → 图像生成中重新绑定，未自动运行。",
    "工作流副本已儲存。可在設定 → 圖像生成中重新綁定，未自動執行。",
    "Workflow copy saved. Rebind in Settings → Image generation. Nothing was run.",
  ],
  exportFailed: [
    "导出失败。请确认快照可用，并选择可写目录下全新的 .api.json 文件，不可覆盖。",
    "匯出失敗。請確認快照可用，並選擇可寫入目錄下全新的 .api.json 檔案，不可覆寫。",
    "Export failed. Check the snapshot and choose a new .api.json file in a writable folder. Existing files cannot be overwritten.",
  ],
  restored: [
    "已恢复可编辑草稿，未运行。请核对参数。",
    "已還原可編輯草稿，未執行。請核對參數。",
    "Editable draft restored. Review before running.",
  ],
  missingExecutionHash: [
    "快照缺少有效的执行指纹，无法核验历史条件。未恢复草稿，请查看原运行并手动填写。",
    "快照缺少有效的執行指紋，無法核對歷史條件。未還原草稿，請檢視原始紀錄並手動填寫。",
    "No valid execution hash. The draft was not restored. View the original run and enter the values manually.",
  ],
  executionLocked: [
    "提交时将核验历史执行条件。",
    "提交時將核對歷史執行條件。",
    "Run settings will be checked against the snapshot.",
  ],
  unlockExecution: [
    "解除锁定，使用当前预设",
    "解除鎖定，使用目前預設",
    "Unlock and use current preset",
  ],
  imageOnly: ["仅图片 · 无快照", "僅圖片 · 無快照", "Image only · no snapshot"],
  noSnapshot: [
    "本地快照缺失或不可读，请刷新图库或选择带快照的结果。",
    "本機快照遺失或無法讀取，請重新整理圖庫或選擇含快照的結果。",
    "Local snapshot missing or unreadable. Refresh the gallery or choose a saved run.",
  ],
  wrongPreset: [
    "请先选择原渠道、模型和相同版本的预设，再刷新契约。",
    "請先選擇原通道、模型與相同版本的預設，再重新整理契約。",
    "Select the original channel, model and preset revision, then refresh the contract.",
  ],
  snapshotInput: [
    "快照参数与当前表单不兼容，请查看原运行并手动填写。",
    "快照參數與目前表單不相容，請檢視原始紀錄並手動填寫。",
    "Incompatible snapshot values. Review the original run and enter them manually.",
  ],
  snapshotImage: [
    "原图缺失或图槽不匹配，请恢复源文件或按角色重新选图。",
    "原圖遺失或圖槽不符，請還原來源檔或依角色重新選圖。",
    "Missing image or mismatched slots. Restore the files or reselect images in role order.",
  ],
  restoreBusy: [
    "请等待生成或优化结束，再恢复草稿。",
    "請等待生成或最佳化結束，再還原草稿。",
    "Wait for generation or optimization to finish before restoring.",
  ],
  staleDraft: [
    "草稿已变更，未覆盖。需要恢复请重试。",
    "草稿已變更，未覆寫。如需還原請重試。",
    "Draft changed; nothing overwritten. Retry to restore.",
  ],
  closeRun: ["关闭", "關閉", "Close"],
  manualOnly: ["仅工作台可写", "僅工作台可寫", "Workbench only"],
  bridgeMissing: [
    "本地工作台不可用，请更新并重启应用",
    "本機工作台無法使用，請更新並重新啟動應用程式",
    "Local workbench unavailable. Update and restart the app.",
  ],
  layoutLoad: ["读取模板", "讀取範本", "Load template"],
  layoutFailed: [
    "未能读取完整布局，请刷新契约或新建空白布局",
    "無法讀取完整佈局，請重新整理契約或建立空白佈局",
    "Cannot read the full layout. Refresh the contract or start a blank layout.",
  ],
  newLayout: ["新建空白布局", "建立空白佈局", "Start blank"],
  invalidSeed: [
    "请输入契约范围内的非负整数种子",
    "請輸入契約範圍內的非負整數種子",
    "Enter a non-negative integer seed within the contract limits.",
  ],
  optional: ["提示词可选", "提示詞選填", "Optional prompt"],
  needsImage: [
    "放大前请添加原图",
    "放大前請加入原圖",
    "Add an image to upscale",
  ],
  needsReference: ["请添加参考图", "請加入參考圖", "Add a reference image"],
  exactReferences: [
    "请按角色顺序加入 {count} 张参考图（当前 {current} 张）",
    "請依角色順序加入 {count} 張參考圖（目前 {current} 張）",
    "Provide exactly {count} images in role order ({current} selected).",
  ],
  referenceGap: [
    "请补齐第 {slot} 个参考图槽位，或移除后面的图片。",
    "請補齊第 {slot} 個參考圖欄位，或移除後面的圖片。",
    "Fill reference slot {slot} or remove the images after it.",
  ],
  referenceFull: [
    "没有可用的参考图槽位，未更改参考图或提示词。",
    "沒有可用的參考圖欄位，未變更參考圖或提示詞。",
    "No reference slot available. Images and prompt unchanged.",
  ],
  unavailable: [
    "预设未就绪，请刷新契约或检查设置",
    "預設未就緒，請重新整理契約或檢查設定",
    "Preset not ready. Refresh the contract or check settings.",
  ],
  changed: [
    "工作流已变更，请在设置中重新确认预设",
    "工作流已變更，請在設定中重新確認預設",
    "Workflow changed. Review the preset in settings.",
  ],
  locked: [
    "此工作流未开放提示词",
    "此工作流未開放提示詞",
    "Prompt unavailable for this workflow",
  ],
  invalid: ["不符合参数约束", "不符合參數限制", "Invalid parameter"],
  basic: ["基本参数", "基本參數", "Basic"],
  advanced: ["高级参数", "進階參數", "Advanced"],
  preset: ["预设默认", "預設值", "Preset default"],
  template: ["工作流模板", "工作流範本", "Workflow template"],
  override: ["手动覆盖", "手動覆寫", "Override"],
  reset: ["恢复默认", "還原預設值", "Reset"],
  base: ["原图", "原圖", "Base"],
  mask: ["蒙版", "遮罩", "Mask"],
  control: ["控制图", "控制圖", "Control"],
  reference: ["参考图", "參考圖", "Reference"],
  partial: ["仅返回部分结果", "僅回傳部分結果", "Partial results"],
  missingOutputs: [
    "缺少 {count} 个输出",
    "缺少 {count} 個輸出",
    "Missing outputs: {count}",
  ],
  stageValues: ["各阶段参数", "各階段參數", "Stage values"],
  notSubmitted: [
    "已取消，任务未提交到引擎。",
    "已取消，任務未提交至引擎。",
    "Cancelled before submission to the engine.",
  ],
  unknown: [
    "无法确认是否已停止，请检查引擎队列。",
    "無法確認是否已停止，請檢查引擎佇列。",
    "Stop not confirmed. Check the engine queue.",
  ],
} as const;

export const drawingText = (
  locale: Locale,
  key: keyof typeof messages,
): string => messages[key][locale === "zh-CN" ? 0 : locale === "zh-TW" ? 1 : 2];

/** 画布和「固定此种子」共用同一份成功回执，不从请求张数或当前表单推断。 */
export function drawingResultSummary(
  locale: Locale,
  {
    history,
    effectiveParams,
  }: Extract<ParsedImageGenResult, { type: "success" }>,
) {
  const missing = history?.missingOutputCount ?? 0;
  const partial = history?.partial || missing > 0;
  const note = partial ? drawingText(locale, "partial") : "";
  const stages: Record<string, (number | string)[]> =
    history?.stageValues ?? {};
  const stageText = Object.entries(stages)
    .map(([name, values]) => `${name}: ${values.join(" → ")}`)
    .join(" · ");
  // 旧回执可能还带有首阶段的 seed。只有各阶段与它一致时才能当作共同种子。
  const seed = effectiveParams?.seed;
  const seeds = [...(stages.seed ?? []), ...(stages.noise_seed ?? [])];
  return {
    partialNote: [
      note,
      missing > 0 && drawingText(locale, "missingOutputs").replace("{count}", String(missing)),
      history?.layoutWarning && historyText(locale).layoutWarning,
    ].filter(Boolean).join(" · "),
    stageText: stageText
      ? `${drawingText(locale, "stageValues")} · ${stageText}`
      : "",
    seed: seeds.every((value) => String(value) === String(seed))
      ? seed
      : undefined,
  };
}
