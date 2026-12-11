import { useEffect, useState } from "react";
import { Braces, Loader2, Plus, Trash2, Wand2 } from "lucide-react";
import { useI18n } from "../../../i18n";
import type { ApiModelsConfig, Model } from "../../../../preload";
import type { ModelParamOverrideRow } from "../../../../shared/modelParamOverrides";
import { ApiModelCombobox } from "./ApiModelCombobox";
import {
  ApiSettingsFieldLabel,
  ApiSettingsHintIcon,
} from "./ApiSettingsFieldLabel";
import { ParamOverrideEditor } from "./ParamOverrideEditor";

type ModelParamOverrideFeedback = {
  index: number;
  text: string;
  tone: "success" | "error";
};

type ModelParamOverridesFieldProps = {
  rows: ModelParamOverrideRow[];
  onChange: (rows: ModelParamOverrideRow[]) => void;
  disabled: boolean;
  /** 查询模型参数用的当前表单渠道快照（未保存的改动也可用）。 */
  config: ApiModelsConfig;
  /** 可选模型清单（与档案的模型下拉共用同一份数据源）。 */
  models: Model[];
  isLoadingModels: boolean;
  modelOptionsError: string | null;
  hasLoadedModels: boolean;
  /** 新增行默认优先填充的模型（档案的先进模型）。 */
  preferredModel: string;
  onRequestModels: () => void;
  onRetryModels: () => void;
};

/** 从模型清单里挑一个尚未覆盖的模型；优先档案先进模型。 */
const pickDefaultModel = (
  models: Model[],
  rows: ModelParamOverrideRow[],
  preferredModel: string,
): string => {
  const used = new Set(
    rows
      .map((row) => row.model.trim().toLowerCase())
      .filter((model) => Boolean(model)),
  );
  const candidates = [
    preferredModel.trim(),
    ...models.map((model) => model.id),
  ];
  return (
    candidates.find(
      (model) => Boolean(model) && !used.has(model.trim().toLowerCase()),
    ) ?? ""
  );
};

/** 档案级「模型参数覆盖」编辑区：模型 id → 上下文窗口 / 输出上限 / 高级 JSON。 */
export function ModelParamOverridesField({
  rows,
  onChange,
  disabled,
  config,
  models,
  isLoadingModels,
  modelOptionsError,
  hasLoadedModels,
  preferredModel,
  onRequestModels,
  onRetryModels,
}: ModelParamOverridesFieldProps): React.JSX.Element {
  const { t } = useI18n();
  const [fetchingIndex, setFetchingIndex] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<ModelParamOverrideFeedback | null>(
    null,
  );
  const [expandedRows, setExpandedRows] = useState<Set<number>>(new Set());
  // 模型清单尚未加载时新增的行：清单到达后自动补一个默认模型。
  const [pendingDefaultModel, setPendingDefaultModel] = useState(false);

  useEffect(() => {
    if (!pendingDefaultModel) {
      return;
    }
    if (models.length === 0) {
      if (hasLoadedModels) {
        setPendingDefaultModel(false);
      }
      return;
    }
    setPendingDefaultModel(false);
    const emptyIndex = rows.findIndex((row) => !row.model.trim());
    if (emptyIndex < 0) {
      return;
    }
    const nextModel = pickDefaultModel(models, rows, preferredModel);
    if (!nextModel) {
      return;
    }
    onChange(
      rows.map((row, rowIndex) =>
        rowIndex === emptyIndex ? { ...row, model: nextModel } : row,
      ),
    );
  }, [
    pendingDefaultModel,
    models,
    hasLoadedModels,
    rows,
    preferredModel,
    onChange,
  ]);

  const updateRow = (
    index: number,
    patch: Partial<ModelParamOverrideRow>,
  ): void => {
    setFeedback(null);
    onChange(
      rows.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    );
  };

  const removeRow = (index: number): void => {
    setFeedback(null);
    setExpandedRows(new Set<number>());
    onChange(rows.filter((_, rowIndex) => rowIndex !== index));
  };

  const addRow = (): void => {
    setFeedback(null);
    setExpandedRows(new Set<number>());
    const nextModel = pickDefaultModel(models, rows, preferredModel);
    onChange([
      ...rows,
      { model: nextModel, maxContextTokens: "", maxTokens: "", params: "" },
    ]);
    if (!nextModel && models.length === 0) {
      setPendingDefaultModel(true);
      onRequestModels();
    }
  };

  const toggleRow = (index: number): void => {
    setFeedback(null);
    setExpandedRows((previous) => {
      const next = new Set(previous);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  const fetchRowLimits = async (index: number): Promise<void> => {
    const model = rows[index]?.model.trim();
    if (!model) {
      return;
    }
    setFetchingIndex(index);
    setFeedback(null);
    try {
      const limits = await window.snow.resolveModelLimitsForConfig(
        config,
        model,
      );
      const contextLength =
        limits?.contextLength != null && limits.contextLength > 0
          ? limits.contextLength
          : null;
      const maxOutputTokens =
        limits?.maxOutputTokens != null && limits.maxOutputTokens > 0
          ? limits.maxOutputTokens
          : null;
      if (contextLength == null && maxOutputTokens == null) {
        setFeedback({
          index,
          text: t("settings.apiModelOverridesFetchFailed", {
            defaultValue: "No parameters found for this model.",
          }),
          tone: "error",
        });
        return;
      }
      onChange(
        rows.map((row, rowIndex) =>
          rowIndex === index
            ? {
                ...row,
                maxContextTokens:
                  contextLength != null
                    ? String(contextLength)
                    : row.maxContextTokens,
                maxTokens:
                  maxOutputTokens != null
                    ? String(maxOutputTokens)
                    : row.maxTokens,
              }
            : row,
        ),
      );
      setFeedback({
        index,
        text: t("settings.apiModelOverridesFetched", {
          defaultValue: "Filled from the model catalog.",
        }),
        tone: "success",
      });
    } catch (error) {
      setFeedback({
        index,
        text:
          error instanceof Error
            ? error.message
            : t("settings.apiModelOverridesFetchFailed", {
                defaultValue: "No parameters found for this model.",
              }),
        tone: "error",
      });
    } finally {
      setFetchingIndex(null);
    }
  };

  return (
    <div className="api-settings-form-section">
      <div className="api-settings-form-section-header">
        <strong className="api-settings-form-section-title">
          {t("settings.formModelOverrides", {
            defaultValue: "Model parameter overrides",
          })}
          <ApiSettingsHintIcon
            hint={t("settings.apiModelOverridesHint", {
              defaultValue:
                "Override the context window, max output and request body for specific model IDs; empty fields fall back to the profile values.",
            })}
          />
        </strong>
        <button
          type="button"
          className="api-settings-form-btn secondary model-params-overrides-add"
          onClick={addRow}
          disabled={disabled}
        >
          <Plus size={15} strokeWidth={1.9} />
          <span>
            {t("settings.apiModelOverridesAdd", { defaultValue: "Add model" })}
          </span>
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="model-params-overrides-empty">
          {t("settings.apiModelOverridesEmpty", {
            defaultValue:
              "No overrides. Every model uses the profile context, output limits and request body.",
          })}
        </p>
      ) : (
        <div className="model-params-overrides">
          {rows.map((row, index) => {
            const expanded = expandedRows.has(index);
            return (
              <div className="model-params-override-row" key={index}>
                <ApiModelCombobox
                  label={t("settings.apiModelOverridesModel", {
                    defaultValue: "Model ID",
                  })}
                  value={row.model}
                  placeholder={t("settings.apiModelOverridesModelPlaceholder", {
                    defaultValue: "Select a model",
                  })}
                  disabled={disabled}
                  models={models}
                  isLoading={isLoadingModels}
                  error={modelOptionsError}
                  hasLoaded={hasLoadedModels}
                  showContextWindow
                  loadingText={t("settings.loadingModels", {
                    defaultValue: "Loading models...",
                  })}
                  noModelsText={t("chat.noModelsFound", {
                    defaultValue: "No models found",
                  })}
                  retryText={t("common.retry", { defaultValue: "Retry" })}
                  onChange={(value) => updateRow(index, { model: value })}
                  onRequestModels={onRequestModels}
                  onRetry={onRetryModels}
                />
                <label className="api-settings-field">
                  <span>
                    {t("settings.apiModelOverridesContext", {
                      defaultValue: "Context window",
                    })}
                  </span>
                  <input
                    value={row.maxContextTokens}
                    inputMode="numeric"
                    placeholder={t("settings.apiModelOverridesInherit", {
                      defaultValue: "Inherit",
                    })}
                    onChange={(event) =>
                      updateRow(index, { maxContextTokens: event.target.value })
                    }
                    disabled={disabled}
                  />
                </label>
                <label className="api-settings-field">
                  <span>
                    {t("settings.apiModelOverridesMaxTokens", {
                      defaultValue: "Max output",
                    })}
                  </span>
                  <input
                    value={row.maxTokens}
                    inputMode="numeric"
                    placeholder={t("settings.apiModelOverridesInherit", {
                      defaultValue: "Inherit",
                    })}
                    onChange={(event) =>
                      updateRow(index, { maxTokens: event.target.value })
                    }
                    disabled={disabled}
                  />
                </label>
                <div className="model-params-override-actions">
                  <button
                    type="button"
                    className={`model-params-override-icon-btn${expanded || row.params.trim() ? " is-active" : ""}`}
                    title={t("settings.apiModelOverridesAdvanced", {
                      defaultValue: "Advanced JSON",
                    })}
                    aria-label={t("settings.apiModelOverridesAdvanced", {
                      defaultValue: "Advanced JSON",
                    })}
                    aria-expanded={expanded}
                    disabled={disabled}
                    onClick={() => toggleRow(index)}
                  >
                    <Braces size={14} />
                  </button>
                  <button
                    type="button"
                    className="model-params-override-icon-btn"
                    title={t("settings.apiModelOverridesFetch", {
                      defaultValue: "Fill from model catalog",
                    })}
                    aria-label={t("settings.apiModelOverridesFetch", {
                      defaultValue: "Fill from model catalog",
                    })}
                    disabled={
                      disabled || fetchingIndex !== null || !row.model.trim()
                    }
                    onClick={() => void fetchRowLimits(index)}
                  >
                    {fetchingIndex === index ? (
                      <Loader2 size={14} className="spin" />
                    ) : (
                      <Wand2 size={14} />
                    )}
                  </button>
                  <button
                    type="button"
                    className="model-params-override-icon-btn"
                    title={t("settings.apiModelOverridesRemove", {
                      defaultValue: "Remove override",
                    })}
                    aria-label={t("settings.apiModelOverridesRemove", {
                      defaultValue: "Remove override",
                    })}
                    disabled={disabled}
                    onClick={() => removeRow(index)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                {expanded && (
                  <div className="model-params-override-advanced">
                    <div className="api-settings-field">
                      <ApiSettingsFieldLabel
                        hint={t("settings.apiModelOverridesAdvancedHint", {
                          defaultValue:
                            "Object keys are written literally into the request body top level, so dots are not paths; use operations paths for nested parameters (for example reasoning.effort, generationConfig.thinkingConfig.thinkingBudget or messages.0.content). set creates missing intermediate levels.",
                        })}
                      >
                        {t("settings.apiModelOverridesAdvancedLabel", {
                          defaultValue: "Advanced request JSON (optional)",
                        })}
                      </ApiSettingsFieldLabel>
                    </div>
                    <ParamOverrideEditor
                      compact
                      value={row.params}
                      onChange={(params) => updateRow(index, { params })}
                      disabled={disabled}
                    />
                  </div>
                )}
                {feedback?.index === index && (
                  <p
                    className={`model-params-override-feedback${feedback.tone === "error" ? " is-error" : ""}`}
                  >
                    {feedback.text}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
