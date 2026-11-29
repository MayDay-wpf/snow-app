/** 档案按模型覆盖的上下文窗口 / 输出上限（snowcfg.modelOverrides）。 */
export type ModelParamOverride = {
  maxContextTokens?: number;
  maxTokens?: number;
};

/** 档案编辑表单里的覆盖行（模型 id + 两个可空数字）。 */
export type ModelParamOverrideRow = {
  model: string;
  maxContextTokens: string;
  maxTokens: string;
};

/** 只依赖档案里与模型参数相关的字段，便于在渲染层各处复用。 */
export type ModelParamOverrideSource = {
  configJson?: string | null;
  maxContextTokens?: number | null;
  maxTokens?: number | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toPositiveInteger = (value: unknown): number | null => {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value, 10)
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return Math.floor(parsed);
};

const parseSnowcfg = (configJson: string | null | undefined): unknown => {
  if (!configJson) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(configJson);
    return isRecord(parsed) && isRecord(parsed.snowcfg) ? parsed.snowcfg : null;
  } catch {
    return null;
  }
};

/** 读取档案里整张覆盖表（无效条目会被忽略）。 */
export const readModelParamOverrides = (
  configJson: string | null | undefined,
): Record<string, ModelParamOverride> => {
  const snowcfg = parseSnowcfg(configJson);
  const rawOverrides = isRecord(snowcfg) ? snowcfg.modelOverrides : null;
  if (!isRecord(rawOverrides)) {
    return {};
  }
  const overrides: Record<string, ModelParamOverride> = {};
  for (const [rawModel, rawValue] of Object.entries(rawOverrides)) {
    const model = rawModel.trim();
    if (!model || !isRecord(rawValue)) {
      continue;
    }
    const maxContextTokens =
      toPositiveInteger(rawValue.maxContextTokens) ?? undefined;
    const maxTokens = toPositiveInteger(rawValue.maxTokens) ?? undefined;
    if (maxContextTokens == null && maxTokens == null) {
      continue;
    }
    overrides[model] = { maxContextTokens, maxTokens };
  }
  return overrides;
};

/** 覆盖表 → 表单行（按模型 id 排序，便于稳定展示）。 */
export const modelParamOverrideRows = (
  configJson: string | null | undefined,
): ModelParamOverrideRow[] =>
  Object.entries(readModelParamOverrides(configJson))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([model, override]) => ({
      model,
      maxContextTokens:
        override.maxContextTokens != null
          ? String(override.maxContextTokens)
          : "",
      maxTokens: override.maxTokens != null ? String(override.maxTokens) : "",
    }));

/** 表单行 → 覆盖表：空模型 id / 两个值都为空的行不写入；重复 id 后者覆盖前者。 */
export const buildModelParamOverrideMap = (
  rows: readonly ModelParamOverrideRow[],
): Record<string, ModelParamOverride> => {
  const overrides: Record<string, ModelParamOverride> = {};
  for (const row of rows) {
    const model = row.model.trim();
    if (!model) {
      continue;
    }
    const maxContextTokens = toPositiveInteger(row.maxContextTokens);
    const maxTokens = toPositiveInteger(row.maxTokens);
    if (maxContextTokens == null && maxTokens == null) {
      continue;
    }
    overrides[model] = {
      ...(maxContextTokens != null ? { maxContextTokens } : {}),
      ...(maxTokens != null ? { maxTokens } : {}),
    };
  }
  return overrides;
};

/** 查找指定模型的覆盖：先精确匹配，再忽略大小写匹配。 */
export const findModelParamOverride = (
  configJson: string | null | undefined,
  modelId: string | null | undefined,
): ModelParamOverride | null => {
  const model = modelId?.trim();
  if (!model) {
    return null;
  }
  const overrides = readModelParamOverrides(configJson);
  const exact = overrides[model];
  if (exact) {
    return exact;
  }
  const matched = Object.entries(overrides).find(
    ([key]) => key.toLowerCase() === model.toLowerCase(),
  );
  return matched?.[1] ?? null;
};

/** 按当前模型解析档案的生效参数：模型覆盖优先，未覆盖时回落到档案值。 */
export const resolveModelParams = (
  config: ModelParamOverrideSource,
  modelId: string | null | undefined,
): { maxContextTokens: number | null; maxTokens: number | null } => {
  const override = findModelParamOverride(config.configJson, modelId);
  return {
    maxContextTokens:
      override?.maxContextTokens ??
      toPositiveInteger(config.maxContextTokens) ??
      null,
    maxTokens:
      override?.maxTokens ?? toPositiveInteger(config.maxTokens) ?? null,
  };
};
