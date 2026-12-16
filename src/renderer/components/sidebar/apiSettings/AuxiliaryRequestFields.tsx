import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { AuxiliaryRequestOptions } from "../../../../shared/auxiliaryRequest";
import { parseParamOverrideText } from "../../../../shared/modelParamOverrides";
import { useI18n } from "../../../i18n";
import { CustomSelect } from "../../common/CustomSelect";
import { ParamOverrideEditor } from "./ParamOverrideEditor";
import { ApiSettingsHintIcon } from "./ApiSettingsFieldLabel";

type Props = {
  value?: AuxiliaryRequestOptions;
  onChange: (options: AuxiliaryRequestOptions) => void;
  onValidityChange?: (valid: boolean) => void;
  hideEndpointMode?: boolean;
};

type HeaderRow = { id: number; name: string; value: string };
const reserved = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

function validHeaders(rows: HeaderRow[]): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim().toLowerCase();
    if (!name && !row.value) continue;
    if (
      !/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) ||
      reserved.has(name) ||
      seen.has(name) ||
      /[\x00-\x08\x0a-\x1f\x7f]/.test(row.value)
    )
      return false;
    seen.add(name);
  }
  return true;
}

export function AuxiliaryRequestFields({
  value,
  onChange,
  onValidityChange,
  hideEndpointMode,
}: Props): React.JSX.Element {
  const { t } = useI18n();
  const [schemes, setSchemes] = useState<{ value: string; label: string }[]>(
    [],
  );
  const [loadError, setLoadError] = useState(false);
  const [rows, setRows] = useState<HeaderRow[]>(() =>
    Object.entries(value?.headers ?? {}).map(([name, value], id) => ({
      name,
      value,
      id,
    })),
  );
  const [json, setJson] = useState(() =>
    value?.paramOverride ? JSON.stringify(value.paramOverride, null, 2) : "",
  );
  const [invalidJson, setInvalidJson] = useState(false);
  const headersValid = validHeaders(rows);
  const patch = (change: AuxiliaryRequestOptions) => {
    const next = { ...value, ...change };
    for (const key of Object.keys(next) as (keyof AuxiliaryRequestOptions)[]) {
      if (next[key] === undefined) delete next[key];
    }
    onChange(next);
  };

  useEffect(() => {
    onValidityChange?.(headersValid && !invalidJson);
  }, [headersValid, invalidJson, onValidityChange]);

  useEffect(() => {
    let active = true;
    window.snow
      .listCustomHeaderSchemes()
      .then((items) => {
        if (active)
          setSchemes(
            items.map(({ schemeId, name }) => ({
              value: schemeId,
              label: name || schemeId,
            })),
          );
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const editHeaders = (next: HeaderRow[]) => {
    setRows(next);
    if (!validHeaders(next)) return;
    const filled = next.filter((item) => item.name.trim());
    patch({
      headers: filled.length
        ? Object.fromEntries(
            filled.map((item) => [item.name.trim(), item.value]),
          )
        : undefined,
    });
  };
  const editJson = (text: string) => {
    setJson(text);
    const parsed = parseParamOverrideText(text);
    const invalid =
      parsed === undefined ||
      (parsed && "operations" in parsed && !Array.isArray(parsed.operations));
    setInvalidJson(!!invalid);
    if (!invalid) patch({ paramOverride: parsed ?? undefined });
  };
  const auto = t("settings.apiBaseUrlModeAuto");
  const selected = value?.customHeaderSchemeId || "__DISABLED__";
  return (
    <details className="auxiliary-request">
      <summary>{t("settings.auxRequest")}</summary>
      <div className="api-settings-form-section">
        <div className="api-settings-form-grid">
          {!hideEndpointMode && (
            <div className="api-settings-field">
              <span>
                {t("settings.apiBaseUrlMode")}{" "}
                <ApiSettingsHintIcon hint={t("settings.auxEndpointHint")} />
              </span>
              <CustomSelect
                portal
                value={value?.baseUrlMode ?? "auto"}
                options={[
                  { value: "auto", label: auto },
                  {
                    value: "custom",
                    label: t("settings.decisionModelBaseUrlModeCustom"),
                  },
                ]}
                onChange={(mode) =>
                  patch({ baseUrlMode: mode === "custom" ? "custom" : "auto" })
                }
              />
            </div>
          )}
          <div className="api-settings-field">
            <span>{t("settings.apiRequestMethod")}</span>
            <CustomSelect
              portal
              value={value?.method ?? "POST"}
              options={["POST", "PUT", "PATCH", "GET"].map((method) => ({
                value: method,
                label: method,
              }))}
              onChange={(method) =>
                patch({ method: method as AuxiliaryRequestOptions["method"] })
              }
            />
          </div>
          <div className="api-settings-field">
            <span>{t("settings.auxAuth")}</span>
            <CustomSelect
              portal
              value={value?.authType ?? "auto"}
              options={[
                { value: "auto", label: auto },
                { value: "bearer", label: "Bearer" },
                ...["x-api-key", "api-key", "x-goog-api-key"].map((name) => ({
                  value: name,
                  label: name,
                })),
                { value: "none", label: t("settings.auxNoAuth") },
              ]}
              onChange={(auth) =>
                patch({ authType: auth as AuxiliaryRequestOptions["authType"] })
              }
            />
          </div>
          <div className="api-settings-field">
            <span>
              {t("settings.apiCustomHeaderScheme")}{" "}
              <ApiSettingsHintIcon hint={t("settings.auxHeaderPriority")} />
            </span>
            <CustomSelect
              portal
              value={selected}
              options={[
                {
                  value: "__DISABLED__",
                  label: t("settings.apiHeaderSchemeDisabled"),
                },
                ...schemes,
                ...(selected !== "__DISABLED__" &&
                !schemes.some((item) => item.value === selected)
                  ? [{ value: selected, label: selected }]
                  : []),
              ]}
              onChange={(id) =>
                patch({
                  customHeaderSchemeId: id === "__DISABLED__" ? undefined : id,
                })
              }
            />
            {loadError && (
              <small className="param-override-error">
                {t("settings.customHeadersLoadError")}
              </small>
            )}
          </div>
        </div>
        {rows.map((row) => (
          <div key={row.id} className="custom-headers-editor-row">
            <label className="api-settings-field">
              <span>{t("settings.customHeadersHeaderName")}</span>
              <input
                value={row.name}
                placeholder="X-Request-ID"
                spellCheck={false}
                onChange={(e) =>
                  editHeaders(
                    rows.map((item) =>
                      item === row ? { ...item, name: e.target.value } : item,
                    ),
                  )
                }
              />
            </label>
            <label className="api-settings-field">
              <span>{t("settings.customHeadersHeaderValue")}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={row.value}
                onChange={(e) =>
                  editHeaders(
                    rows.map((item) =>
                      item === row ? { ...item, value: e.target.value } : item,
                    ),
                  )
                }
              />
            </label>
            <button
              type="button"
              className="icon-btn ghost danger custom-headers-remove-btn"
              aria-label={t("settings.customHeadersRemoveHeader")}
              onClick={() => editHeaders(rows.filter((item) => item !== row))}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
        {!headersValid && (
          <small className="param-override-error">
            {t("settings.auxHeaderInvalid")}
          </small>
        )}
        <div className="api-settings-form-section-header">
          <button
            type="button"
            className="api-settings-form-btn secondary model-params-overrides-add"
            onClick={() =>
              setRows([
                ...rows,
                { id: (rows.at(-1)?.id ?? -1) + 1, name: "", value: "" },
              ])
            }
          >
            <Plus size={14} />
            {t("settings.customHeadersAddHeader")}
          </button>
        </div>
        <strong className="api-settings-form-section-title">
          {t("settings.formParamOverride")}
        </strong>
        <ParamOverrideEditor
          compact
          disabled={false}
          value={json}
          onChange={editJson}
        />
      </div>
    </details>
  );
}
