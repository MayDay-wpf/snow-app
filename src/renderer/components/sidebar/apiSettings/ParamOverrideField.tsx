import { useI18n } from "../../../i18n";
import { ApiSettingsHintIcon } from "./ApiSettingsFieldLabel";
import { ParamOverrideEditor } from "./ParamOverrideEditor";

type ParamOverrideFieldProps = {
  /** 高级参数覆盖 JSON 文本（snowcfg.paramOverride）。 */
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
};

/** 档案级高级参数覆盖：可视化路径编辑 + JSON 原文编辑。 */
export function ParamOverrideField({
  value,
  onChange,
  disabled,
}: ParamOverrideFieldProps): React.JSX.Element {
  const { t } = useI18n();

  return (
    <div className="api-settings-form-section">
      <div className="api-settings-form-section-header">
        <strong className="api-settings-form-section-title">
          {t("settings.formParamOverride", {
            defaultValue: "Advanced request overrides",
          })}
          <ApiSettingsHintIcon
            hint={
              <span className="param-override-hint">
                {t("settings.apiParamOverrideHint", {
                  defaultValue:
                    "Leave empty to keep the request body unchanged; model-level advanced JSON runs first and profile-level rules apply last.\nObject keys are written literally into the top level (dots are not paths).\nUse operations paths for nested parameters: reasoning.effort, generationConfig.thinkingConfig.thinkingBudget, messages.0.content; -1, * and a[0].b are supported; set creates missing levels, merge merges objects, keep_origin preserves existing values.\nOperations: set, delete, merge, append, prepend, copy, move, replace, regex_replace, trim_prefix, trim_suffix, ensure_prefix, ensure_suffix, trim_space, to_lower, to_upper, return_error.\nConditions: full, prefix, suffix, contains, regex, gt, gte, lt, lte with AND/OR logic.",
                })}
              </span>
            }
          />
        </strong>
      </div>
      <ParamOverrideEditor
        value={value}
        onChange={onChange}
        disabled={disabled}
      />
    </div>
  );
}
