import { Plus, Trash2 } from "lucide-react";
import type { PrivacySettings, PrivacyWord } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { ApiSettingsHintIcon } from "../apiSettings/ApiSettingsFieldLabel";

type GlobalLists = Pick<PrivacySettings, "allowlist" | "words">;

type PrivacyGlobalListsProps = GlobalLists & {
  disabled: boolean;
  onChange: (patch: GlobalLists) => void;
};

export function PrivacyGlobalLists({
  allowlist = [],
  words = [],
  disabled,
  onChange,
}: PrivacyGlobalListsProps): React.JSX.Element {
  const { t } = useI18n();
  const updateWord = (index: number, patch: Partial<PrivacyWord>) => {
    onChange({
      words: words.map((word, i) => i === index ? { ...word, ...patch } : word),
    });
  };

  return (
    <>
      <div className="api-settings-form-section">
        <label className="api-settings-field wide">
          <span>{t("settings.privacyAllowlist")}</span>
          <textarea
            className="privacy-preview-input"
            rows={3}
            value={allowlist.join("\n")}
            onChange={(event) => onChange({ allowlist: event.target.value.split("\n") })}
            placeholder={t("settings.privacyAllowlistHint")}
            disabled={disabled}
            spellCheck={false}
          />
        </label>
      </div>
      <div className="api-settings-form-section">
        <div className="api-settings-form-section-header">
          <strong className="api-settings-form-section-title">
            {t("settings.privacyWords")}
            <ApiSettingsHintIcon hint={t("settings.privacyWordsHint")} />
          </strong>
          <button
            type="button"
            className="api-settings-action-btn secondary"
            disabled={disabled || words.some((word) => !word.value.trim())}
            onClick={() => onChange({ words: [...words, { value: "" }] })}
          >
            <Plus size={15} />
            {t("settings.privacyWordAdd")}
          </button>
        </div>
        {words.map((word, index) => (
          <div className="privacy-word-row" key={index}>
            <input
              type="text"
              aria-label={`${t("settings.privacyWords")} ${index + 1}`}
              autoComplete="off"
              spellCheck={false}
              value={word.value}
              disabled={disabled}
              onChange={(event) => updateWord(index, { value: event.target.value })}
            />
            {(["ignoreCase", "wholeWord"] as const).map((flag) => (
              <label key={flag} className="toggle-switch">
                <input
                  type="checkbox"
                  checked={word[flag] ?? false}
                  onChange={(event) => updateWord(index, { [flag]: event.target.checked })}
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>{t(`settings.privacyWord.${flag}`)}</span>
              </label>
            ))}
            <button
              type="button"
              className="api-settings-action-btn secondary"
              aria-label={`${t("settings.privacyWordRemove")} ${index + 1}`}
              title={t("settings.privacyWordRemove")}
              disabled={disabled}
              onClick={() => onChange({ words: words.filter((_, i) => i !== index) })}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
    </>
  );
}
