/** 桌面与移动端共用的结果记录。路由和版本只取结果顶层，不从模板推测。 */
export type ImageGenHistory = {
  provider?: "comfyui" | "openai" | "gemini" | "novelai";
  /** 老错误可能只有 error，没有 status、任务或渠道。不能当普通云端成功回放。 */
  failed?: true;
  retryRouteUnavailable?: true;
  canVarySeed?: boolean;
  inputImageCount?: number;
  layoutWarning?: true;
  partial?: boolean;
  missingOutputCount?: number;
  stageValues?: Record<string, (string | number)[]>;
  channelId?: string;
  model?: string;
  workflowHash?: string;
  executionHash?: string;
  profileRevision?: number;
  profileId?: string;
  profileLabel?: string;
  promptIds?: string[];
  artifactCount?: number;
};

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/** 仅展示合法 u64；原生结果可用十进制字符串，原始请求不能借此转型。 */
export const displaySeed = (
  value: unknown,
  fromResult = false,
): number | string | undefined => {
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const text =
    typeof value === "bigint"
      ? String(value)
      : fromResult && typeof value === "string"
        ? value.trim()
        : "";
  return /^\d{1,20}$/.test(text) && BigInt(text) <= 18446744073709551615n
    ? text
    : undefined;
};

/** 早期同步错误只有 error，后台终态也可能只有状态和 message。 */
export const imageGenErrorMessage = (
  result: Record<string, unknown>,
): string | undefined => {
  if (typeof result.error === "string") return result.error;
  // 已经入库的产物与取消清理回执可以共存，不能在解析图片前丢弃整批。
  if (
    result.status === "cancelled" &&
    result.provider === "comfyui" &&
    result.isError !== true &&
    Array.isArray(result.content) &&
    result.content.some(
      (block) =>
        block?.type === "image" &&
        nonEmpty(block.path) &&
        nonEmpty(block.mimeType),
    )
  )
    return undefined;
  if (
    result.status === "failed" ||
    result.status === "cancelled" ||
    result.status === "error" ||
    result.isError === true ||
    result.success === false
  ) {
    return nonEmpty(result.message)
      ? result.message
      : String(result.status ?? "Image generation failed");
  }
  return undefined;
};

export const isWorkflowHistory = (history?: ImageGenHistory): boolean =>
  !!history &&
  (history.provider === "comfyui" ||
    !!history.workflowHash ||
    !!history.executionHash ||
    !!history.profileId ||
    history.profileRevision !== undefined ||
    history.canVarySeed !== undefined ||
    history.inputImageCount !== undefined ||
    !!history.stageValues);

const readStages = (value: unknown): ImageGenHistory["stageValues"] => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const entries: [string, (number | string)[]][] = [];
  for (const [key, stages] of Object.entries(value)) {
    // 不过滤单独某一项，避免把后面的阶段挪到错误的位置。
    if (
      !nonEmpty(key) ||
      !Array.isArray(stages) ||
      !stages.length ||
      !stages.every(
        (item) =>
          typeof item === "string" ||
          typeof item === "bigint" ||
          Number.isFinite(item),
      )
    )
      continue;
    entries.push([
      key,
      stages.map((item) => (typeof item === "bigint" ? String(item) : item)),
    ]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
};

export const readImageGenHistory = (
  result: Record<string, unknown>,
): ImageGenHistory | undefined => {
  const history: ImageGenHistory = {};
  if (imageGenErrorMessage(result) !== undefined) history.failed = true;
  if (result.retryRouteUnavailable === true)
    history.retryRouteUnavailable = true;
  if (typeof result.canVarySeed === "boolean")
    history.canVarySeed = result.canVarySeed;
  if (typeof result.partial === "boolean") history.partial = result.partial;
  for (const key of ["inputImageCount", "missingOutputCount"] as const) {
    const count = result[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
      history[key] = count;
  }
  const stages = readStages(result.stageValues);
  if (stages) history.stageValues = stages;
  for (const key of [
    "workflowHash",
    "executionHash",
    "profileId",
    "profileLabel",
  ] as const) {
    const value = result[key];
    if (nonEmpty(value)) history[key] = value;
  }
  const revision = result.profileRevision;
  if (
    typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 0
  ) {
    history.profileRevision = revision;
  }
  if (Array.isArray(result.promptIds)) {
    const ids = result.promptIds.filter(nonEmpty);
    if (ids.length) history.promptIds = ids;
  }
  if (Array.isArray(result.artifacts))
    history.artifactCount = result.artifacts.length;
  // 旧记录可能只有工作流展示名。它可标识本地结果，但不能充当模型或渠道 ID。
  const effective = result.effectiveParams;
  const provider = nonEmpty(result.provider)
    ? result.provider.trim().toLowerCase()
    : "";
  if (
    provider === "comfyui" ||
    (typeof effective === "object" &&
      effective !== null &&
      "workflow" in effective &&
      nonEmpty(effective.workflow))
  ) {
    history.provider = "comfyui";
    if (result.layoutWarning === true) history.layoutWarning = true;
  } else if (
    history.failed &&
    (provider === "openai" || provider === "gemini" || provider === "novelai")
  ) {
    history.provider = provider;
  }
  if (isWorkflowHistory(history) || history.failed) {
    if (nonEmpty(result.channelId)) history.channelId = result.channelId.trim();
    if (nonEmpty(result.model)) history.model = result.model.trim();
  }
  return Object.keys(history).length ? history : undefined;
};

export const hasImageGenVersion = (history?: ImageGenHistory): boolean =>
  !!history?.workflowHash;

const copy = {
  "zh-CN": {
    profile: "预设",
    channel: "渠道 ID",
    model: "模型",
    inputs: "输入图槽位数",
    seed: "种子变体",
    allowed: "可用",
    locked: "没有可写种子",
    stages: "分阶段参数",
    missingOutputs: "缺失输出数",
    partial: "部分输出未生成",
    layoutWarning: "MOSS 布局可能未完全生效，请核对成图。",
    unavailable: "无法核实原渠道和模型。请指定渠道 ID 和模型后重新发起请求。",
    id: "预设 ID",
    revision: "版本",
    hash: "工作流指纹",
    prompts: "任务 ID",
    artifacts: "产物数",
    checked: "核对原版本重跑",
    latest: "用最新版本重跑",
    hint: "重跑和变体会核对工作流指纹及已记录的预设版本，不一致则拒绝。核对不保证像素一致。",
    missing: "未记录完整版本，无法核对原工作流。",
    confirm: "移除旧版本和指纹，按原请求路由使用最新工作流重跑？结果可能不同。",
    failed: "重跑失败",
  },
  "zh-TW": {
    profile: "預設",
    channel: "渠道 ID",
    model: "模型",
    inputs: "輸入圖槽位數",
    seed: "種子變體",
    allowed: "可用",
    locked: "沒有可寫種子",
    stages: "分階段參數",
    missingOutputs: "缺失輸出數",
    partial: "部分輸出未產生",
    layoutWarning: "MOSS 佈局可能未完全生效，請核對成圖。",
    unavailable: "無法核實原渠道和模型。請指定渠道 ID 和模型後重新提出請求。",
    id: "預設 ID",
    revision: "版本",
    hash: "工作流指紋",
    prompts: "任務 ID",
    artifacts: "產物數",
    checked: "核對原版本重跑",
    latest: "用最新版本重跑",
    hint: "重跑和變體會核對工作流指紋及已記錄的預設版本，不一致則拒絕。核對不保證像素一致。",
    missing: "未記錄完整版本，無法核對原工作流。",
    confirm: "移除舊版本與指紋，依原請求路由使用最新工作流重跑？結果可能不同。",
    failed: "重跑失敗",
  },
  en: {
    profile: "Preset",
    channel: "Channel ID",
    model: "Model",
    inputs: "Image input slots",
    seed: "Seed variation",
    allowed: "Available",
    locked: "No writable seed",
    stages: "Stage values",
    missingOutputs: "Missing outputs",
    partial: "Some outputs were not generated",
    layoutWarning: "The MOSS layout may not have been fully applied. Check the image.",
    unavailable:
      "Cannot verify the original channel and model. Start a new request with an explicit channel ID and model.",
    id: "Preset ID",
    revision: "Revision",
    hash: "Workflow hash",
    prompts: "Prompt IDs",
    artifacts: "Artifacts",
    checked: "Check original version and rerun",
    latest: "Rerun with latest version",
    hint: "Reruns and variants check the workflow hash and any recorded preset revision. A match does not guarantee identical pixels.",
    missing:
      "Incomplete version record. The original workflow cannot be verified.",
    confirm:
      "Remove the old revision and hash and rerun with the latest workflow on the original route? Results may differ.",
    failed: "Rerun failed",
  },
};

export const historyText = (locale: string) =>
  locale === "zh-CN" || locale === "zh-TW" ? copy[locale] : copy.en;

export const historyRows = (
  history: ImageGenHistory,
  locale: string,
): [string, string][] => {
  const text = historyText(locale);
  const rows: [string, string][] = [];
  if (history.profileLabel) rows.push([text.profile, history.profileLabel]);
  if (history.profileId) rows.push([text.id, history.profileId]);
  if (history.profileRevision !== undefined)
    rows.push([text.revision, String(history.profileRevision)]);
  if (history.workflowHash) rows.push([text.hash, history.workflowHash]);
  if (history.promptIds?.length)
    rows.push([text.prompts, history.promptIds.join(", ")]);
  if (history.artifactCount !== undefined)
    rows.push([text.artifacts, String(history.artifactCount)]);
  if (history.channelId) rows.push([text.channel, history.channelId]);
  if (history.model) rows.push([text.model, history.model]);
  if (history.inputImageCount !== undefined)
    rows.push([text.inputs, String(history.inputImageCount)]);
  if (history.canVarySeed !== undefined)
    rows.push([text.seed, history.canVarySeed ? text.allowed : text.locked]);
  for (const [name, values] of Object.entries(history.stageValues ?? {}))
    rows.push([`${text.stages} · ${name}`, values.join(" → ")]);
  return rows;
};

/** 本地按缺失输出提示；云端继续兼容只在预览末尾给出的并发失败详情。 */
export const partialFailureNote = (
  history: ImageGenHistory | undefined,
  preview: string,
  locale: string,
): string => {
  const missing = history?.missingOutputCount;
  if (missing) return `${historyText(locale).missingOutputs}: ${missing}`;
  const legacy = preview.match(
    /(\d+\/\d+ parallel requests failed: [\s\S]*)$/,
  )?.[1];
  return legacy ?? (history?.partial ? historyText(locale).partial : "");
};
