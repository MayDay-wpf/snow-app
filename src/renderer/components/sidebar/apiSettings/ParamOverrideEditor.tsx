import { useEffect, useRef, useState } from "react";
import { Braces, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { useI18n } from "../../../i18n";
import { CustomSelect } from "../../common/CustomSelect";

type ParamOverrideEditorProps = {
  /** JSON 文本（snowcfg.paramOverride 或 modelOverrides[*].params）。 */
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  /** 模型行内的紧凑模式：JSON 文本域更矮。 */
  compact?: boolean;
};

type EditorMode = "visual" | "json";

type VisualValueType = "string" | "number" | "boolean" | "null";
type RowMode = "set" | "delete";
type RowSource = "top" | "operation" | "new";

type VisualRow = {
  id: string;
  source: RowSource;
  opIndex?: number;
  path: string;
  mode: RowMode;
  keepOrigin: boolean;
  type: VisualValueType;
  value: string;
  /** 新建行在填写值之前不写入 JSON，避免先产生空字符串覆盖。 */
  touched: boolean;
};

type AdvancedOperation = {
  index: number;
  raw: unknown;
};

type PreservedTopLevel = {
  key: string;
  value: unknown;
};

type ParsedSpec =
  | {
      ok: true;
      rows: VisualRow[];
      advanced: AdvancedOperation[];
      preserved: PreservedTopLevel[];
    }
  | { ok: false };

type BuiltValue = { include: true; value: unknown } | { include: false };

const PARAM_OVERRIDE_PLACEHOLDER = `{
  "temperature": 0.7,
  "operations": [
    { "mode": "set", "path": "reasoning.effort", "value": "high" },
    { "mode": "set", "path": "generationConfig.thinkingConfig.thinkingBudget", "value": 8192 },
    { "mode": "set", "path": "messages.0.content", "value": "patched first message" },
    { "mode": "delete", "path": "stream_options.include_usage" }
  ]
}`;

const SIMPLE_SET_KEYS = new Set(["mode", "path", "value", "keep_origin"]);
const SIMPLE_DELETE_KEYS = new Set(["mode", "path"]);

let rowSequence = 0;

const createRowId = (): string => {
  rowSequence += 1;
  return `param-override-row-${rowSequence}`;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const inferScalar = (
  value: unknown,
): { type: VisualValueType; value: string } | null => {
  if (typeof value === "string") {
    return { type: "string", value };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return { type: "number", value: String(value) };
  }
  if (typeof value === "boolean") {
    return { type: "boolean", value: value ? "true" : "false" };
  }
  if (value === null) {
    return { type: "null", value: "" };
  }
  return null;
};

const isSimpleOperation = (
  raw: unknown,
): raw is Record<string, unknown> & { mode: RowMode; path: string } => {
  if (!isRecord(raw)) {
    return false;
  }
  const mode = raw.mode;
  if (mode !== "set" && mode !== "delete") {
    return false;
  }
  if (typeof raw.path !== "string" || !raw.path.trim()) {
    return false;
  }
  const allowed = mode === "set" ? SIMPLE_SET_KEYS : SIMPLE_DELETE_KEYS;
  if (!Object.keys(raw).every((key) => allowed.has(key))) {
    return false;
  }
  if ("keep_origin" in raw && typeof raw.keep_origin !== "boolean") {
    return false;
  }
  if (mode === "delete") {
    return true;
  }
  return inferScalar(raw.value ?? null) !== null;
};

const rowFromOperation = (
  operation: Record<string, unknown> & { mode: RowMode; path: string },
  index: number,
): VisualRow => {
  const inferred: { type: VisualValueType; value: string } =
    operation.mode === "set"
      ? (inferScalar(operation.value ?? null) ?? { type: "null", value: "" })
      : { type: "null", value: "" };
  return {
    id: createRowId(),
    source: "operation",
    opIndex: index,
    path: operation.path,
    mode: operation.mode,
    keepOrigin: operation.mode === "set" && operation.keep_origin === true,
    ...inferred,
    touched: true,
  };
};

const parseSpec = (text: string): ParsedSpec => {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: true, rows: [], advanced: [], preserved: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false };
  }
  if (!isRecord(parsed)) {
    return { ok: false };
  }

  const rows: VisualRow[] = [];
  const advanced: AdvancedOperation[] = [];
  const preserved: PreservedTopLevel[] = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (key.toLowerCase() === "operations") {
      if (!Array.isArray(value)) {
        return { ok: false };
      }
      value.forEach((operation, index) => {
        if (isSimpleOperation(operation)) {
          rows.push(rowFromOperation(operation, index));
        } else {
          advanced.push({ index, raw: operation });
        }
      });
      continue;
    }
    const inferred = inferScalar(value);
    if (inferred) {
      rows.push({
        id: createRowId(),
        source: "top",
        path: key,
        mode: value === null ? "delete" : "set",
        keepOrigin: false,
        ...inferred,
        touched: true,
      });
    } else {
      preserved.push({ key, value });
    }
  }

  return { ok: true, rows, advanced, preserved };
};

const buildScalarValue = (row: VisualRow): BuiltValue => {
  if (row.type === "null") {
    return { include: true, value: null };
  }
  if (row.type === "boolean") {
    return { include: true, value: row.value === "true" };
  }
  if (row.type === "number") {
    if (!row.value.trim()) {
      return { include: false };
    }
    const parsed = Number(row.value);
    if (!Number.isFinite(parsed)) {
      return { include: false };
    }
    return { include: true, value: parsed };
  }
  return { include: true, value: row.value };
};

const buildOperation = (row: VisualRow): Record<string, unknown> | null => {
  const path = row.path.trim();
  if (!path) {
    return null;
  }
  if (row.mode === "delete") {
    return { mode: "delete", path };
  }
  const built = buildScalarValue(row);
  if (!built.include) {
    return null;
  }
  return {
    mode: "set",
    path,
    ...(row.keepOrigin ? { keep_origin: true } : {}),
    value: built.value,
  };
};

const buildSpec = (
  rows: readonly VisualRow[],
  advanced: readonly AdvancedOperation[],
  preserved: readonly PreservedTopLevel[],
): Record<string, unknown> => {
  const spec: Record<string, unknown> = {};
  for (const item of preserved) {
    spec[item.key] = item.value;
  }

  const slots = new Map<number, unknown>();
  for (const item of advanced) {
    slots.set(item.index, item.raw);
  }
  const appended: unknown[] = [];

  for (const row of rows) {
    if (!row.touched) {
      continue;
    }
    const path = row.path.trim();
    if (!path) {
      continue;
    }
    if (row.source === "operation" && row.opIndex != null) {
      const operation = buildOperation(row);
      if (operation) {
        slots.set(row.opIndex, operation);
      }
      continue;
    }
    if (row.source === "top") {
      if (row.mode === "delete") {
        appended.push({ mode: "delete", path });
        continue;
      }
      const built = buildScalarValue(row);
      if (built.include) {
        spec[path] = built.value;
      }
      continue;
    }
    const operation = buildOperation(row);
    if (operation) {
      appended.push(operation);
    }
  }

  const operations = [...slots.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, operation]) => operation)
    .concat(appended);
  if (operations.length > 0) {
    spec.operations = operations;
  }
  return spec;
};

const serializeSpec = (spec: Record<string, unknown>): string =>
  Object.keys(spec).length > 0 ? JSON.stringify(spec, null, 2) : "";

/** 请求参数覆盖编辑器：可视化路径编辑 + JSON 原文编辑双标签。 */
export function ParamOverrideEditor({
  value,
  onChange,
  disabled,
  compact = false,
}: ParamOverrideEditorProps): React.JSX.Element {
  const { t } = useI18n();
  const invalidMessage = t("settings.apiParamOverrideInvalidJson", {
    defaultValue: "Advanced overrides must be a valid JSON object.",
  });

  const [initialSpec] = useState<ParsedSpec>(() => parseSpec(value));
  const [mode, setMode] = useState<EditorMode>(() => {
    if (!initialSpec.ok) {
      return "json";
    }
    const hasVisualRows = initialSpec.rows.length > 0;
    const hasAdvanced =
      initialSpec.advanced.length > 0 || initialSpec.preserved.length > 0;
    return hasVisualRows || !hasAdvanced ? "visual" : "json";
  });
  const [rows, setRows] = useState<VisualRow[]>(() =>
    initialSpec.ok ? initialSpec.rows : [],
  );
  const [advanced, setAdvanced] = useState<AdvancedOperation[]>(() =>
    initialSpec.ok ? initialSpec.advanced : [],
  );
  const [preserved, setPreserved] = useState<PreservedTopLevel[]>(() =>
    initialSpec.ok ? initialSpec.preserved : [],
  );
  const [jsonDraft, setJsonDraft] = useState(value);
  const [error, setError] = useState(() =>
    initialSpec.ok ? "" : invalidMessage,
  );
  const lastEmittedRef = useRef(value);

  useEffect(() => {
    if (value === lastEmittedRef.current) {
      return;
    }
    lastEmittedRef.current = value;
    setJsonDraft(value);
    const parsed = parseSpec(value);
    if (parsed.ok) {
      setRows(parsed.rows);
      setAdvanced(parsed.advanced);
      setPreserved(parsed.preserved);
      setError("");
    } else {
      setMode("json");
      setError(invalidMessage);
    }
  }, [value, invalidMessage]);

  const commitRows = (
    nextRows: VisualRow[],
    nextAdvanced: AdvancedOperation[] = advanced,
    nextPreserved: PreservedTopLevel[] = preserved,
  ): void => {
    setRows(nextRows);
    const nextValue = serializeSpec(
      buildSpec(nextRows, nextAdvanced, nextPreserved),
    );
    if (nextValue === lastEmittedRef.current) {
      return;
    }
    lastEmittedRef.current = nextValue;
    onChange(nextValue);
  };

  const applyParsed = (parsed: Extract<ParsedSpec, { ok: true }>): void => {
    setRows(parsed.rows);
    setAdvanced(parsed.advanced);
    setPreserved(parsed.preserved);
    setError("");
  };

  const switchMode = (next: EditorMode): void => {
    if (next === mode) {
      return;
    }
    if (next === "visual") {
      const parsed = parseSpec(jsonDraft);
      if (!parsed.ok) {
        setError(invalidMessage);
        return;
      }
      applyParsed(parsed);
    } else {
      setJsonDraft(lastEmittedRef.current);
    }
    setMode(next);
  };

  const handleJsonChange = (text: string): void => {
    setJsonDraft(text);
    lastEmittedRef.current = text;
    onChange(text);
    const parsed = parseSpec(text);
    if (parsed.ok) {
      applyParsed(parsed);
    } else {
      setError(invalidMessage);
    }
  };

  const formatJson = (): void => {
    const parsed = parseSpec(jsonDraft);
    if (!parsed.ok) {
      setError(invalidMessage);
      return;
    }
    let formatted = "";
    try {
      formatted = JSON.stringify(JSON.parse(jsonDraft), null, 2);
    } catch {
      setError(invalidMessage);
      return;
    }
    if (formatted === jsonDraft) {
      return;
    }
    setJsonDraft(formatted);
    lastEmittedRef.current = formatted;
    onChange(formatted);
    applyParsed(parsed);
  };

  const addRow = (): void => {
    setRows([
      ...rows,
      {
        id: createRowId(),
        source: "top",
        path: "",
        mode: "set",
        keepOrigin: false,
        type: "string",
        value: "",
        touched: false,
      },
    ]);
  };

  const updateRow = (
    id: string,
    patch: Partial<Pick<VisualRow, "path" | "mode" | "type" | "value">>,
  ): void => {
    const touchesValue =
      patch.mode !== undefined ||
      patch.type !== undefined ||
      patch.value !== undefined;
    const nextRows = rows.map((row) => {
      if (row.id !== id) {
        return row;
      }
      const updated: VisualRow = {
        ...row,
        touched: row.touched || touchesValue,
        ...patch,
      };
      if (patch.path !== undefined) {
        const needsOperation = /\.|\[|\*/.test(updated.path);
        if (row.source === "top" && needsOperation) {
          updated.source = "new";
        } else if (row.source === "new" && !needsOperation) {
          updated.source = "top";
        }
      }
      if (patch.type !== undefined) {
        if (patch.type === "boolean") {
          updated.value = row.value === "false" ? "false" : "true";
        } else if (patch.type === "null") {
          updated.value = "";
        } else if (
          patch.type === "number" &&
          !Number.isFinite(Number(updated.value))
        ) {
          updated.value = "";
        }
      }
      // 从删除切回设置时默认按字符串填空，避免保留 null 类型直接写入 null。
      if (
        patch.mode === "set" &&
        row.mode === "delete" &&
        updated.type === "null"
      ) {
        updated.type = "string";
        updated.value = "";
      }
      // 顶层 null 的语义是删除该键，可视化上直接归一为删除操作。
      if (updated.source === "top" && updated.type === "null") {
        if (patch.mode === "set") {
          updated.type = "string";
          updated.value = "";
        } else {
          updated.mode = "delete";
        }
      }
      // 切换操作/类型后值为空视为尚未填写，避免意外写入空字符串。
      if (
        (patch.mode !== undefined || patch.type !== undefined) &&
        updated.mode === "set" &&
        updated.type !== "boolean" &&
        updated.type !== "null" &&
        !updated.value
      ) {
        updated.touched = false;
      }
      return updated;
    });
    commitRows(nextRows);
  };

  const removeRow = (id: string): void => {
    commitRows(rows.filter((row) => row.id !== id));
  };

  const advancedCount = advanced.length + preserved.length;

  return (
    <div
      className={`param-override-editor${compact ? " is-compact" : ""}`}
      role="region"
    >
      <div className="param-override-toolbar">
        <div className="segmented-tabs param-override-tabs" role="tablist">
          <button
            aria-selected={mode === "visual"}
            className={`segmented-tab${mode === "visual" ? " active" : ""}`}
            disabled={disabled}
            onClick={() => switchMode("visual")}
            role="tab"
            type="button"
          >
            <SlidersHorizontal size={13} strokeWidth={2} />
            <span>
              {t("settings.paramOverrideVisualTab", {
                defaultValue: "Visual",
              })}
            </span>
          </button>
          <button
            aria-selected={mode === "json"}
            className={`segmented-tab${mode === "json" ? " active" : ""}`}
            disabled={disabled}
            onClick={() => switchMode("json")}
            role="tab"
            type="button"
          >
            <Braces size={13} strokeWidth={2} />
            <span>JSON</span>
          </button>
        </div>
        <div className="param-override-toolbar-actions">
          {mode === "visual" ? (
            <button
              type="button"
              className="api-settings-form-btn secondary model-params-overrides-add"
              onClick={addRow}
              disabled={disabled}
            >
              <Plus size={15} strokeWidth={1.9} />
              <span>
                {t("settings.paramOverrideAddRow", {
                  defaultValue: "Add parameter",
                })}
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="api-settings-form-btn secondary model-params-overrides-add"
              onClick={formatJson}
              disabled={disabled || !jsonDraft.trim()}
            >
              <Braces size={15} strokeWidth={1.9} />
              <span>
                {t("settings.apiParamOverrideFormat", {
                  defaultValue: "Format JSON",
                })}
              </span>
            </button>
          )}
        </div>
      </div>

      {mode === "visual" ? (
        <div className="param-override-visual" role="tabpanel">
          {advancedCount > 0 && (
            <p className="param-override-note">
              {t("settings.paramOverrideAdvancedKept", {
                defaultValue:
                  "{{count}} advanced rule(s) stay JSON-only and are preserved.",
                values: { count: advancedCount },
              })}
              <button
                type="button"
                className="param-override-note-link"
                onClick={() => switchMode("json")}
              >
                {t("settings.paramOverrideViewJson", {
                  defaultValue: "View JSON",
                })}
              </button>
            </p>
          )}
          {rows.length === 0 ? (
            <p className="param-override-empty">
              {t("settings.paramOverrideEmpty", {
                defaultValue:
                  "No overrides. Add a parameter to patch the request body.",
              })}
            </p>
          ) : (
            <div className="param-override-rows">
              {rows.map((row) => (
                <div className="param-override-row" key={row.id}>
                  <div className="param-override-row-head">
                    <div className="api-settings-field">
                      <input
                        aria-label={t("settings.paramOverridePath", {
                          defaultValue: "Parameter path",
                        })}
                        disabled={disabled}
                        placeholder={t(
                          "settings.paramOverridePathPlaceholder",
                          {
                            defaultValue:
                              "Top-level key or path, e.g. reasoning.effort",
                          },
                        )}
                        value={row.path}
                        onChange={(event) =>
                          updateRow(row.id, { path: event.target.value })
                        }
                      />
                    </div>
                    <button
                      type="button"
                      className="model-params-override-icon-btn"
                      title={t("settings.paramOverrideRemoveRow", {
                        defaultValue: "Remove parameter",
                      })}
                      aria-label={t("settings.paramOverrideRemoveRow", {
                        defaultValue: "Remove parameter",
                      })}
                      disabled={disabled}
                      onClick={() => removeRow(row.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  <div className="param-override-row-body">
                    <div className="api-settings-field">
                      <CustomSelect
                        ariaLabel={t("settings.paramOverrideMode", {
                          defaultValue: "Operation",
                        })}
                        disabled={disabled}
                        options={[
                          {
                            value: "set",
                            label: t("settings.paramOverrideModeSet", {
                              defaultValue: "Set",
                            }),
                          },
                          {
                            value: "delete",
                            label: t("settings.paramOverrideModeDelete", {
                              defaultValue: "Delete",
                            }),
                          },
                        ]}
                        value={row.mode}
                        onChange={(nextMode) =>
                          updateRow(row.id, {
                            mode: nextMode === "delete" ? "delete" : "set",
                          })
                        }
                      />
                    </div>
                    <div className="api-settings-field">
                      <CustomSelect
                        ariaLabel={t("settings.paramOverrideType", {
                          defaultValue: "Value type",
                        })}
                        disabled={disabled || row.mode === "delete"}
                        options={[
                          {
                            value: "string",
                            label: t("settings.paramOverrideTypeString", {
                              defaultValue: "String",
                            }),
                          },
                          {
                            value: "number",
                            label: t("settings.paramOverrideTypeNumber", {
                              defaultValue: "Number",
                            }),
                          },
                          {
                            value: "boolean",
                            label: t("settings.paramOverrideTypeBoolean", {
                              defaultValue: "Boolean",
                            }),
                          },
                          {
                            value: "null",
                            label: "null",
                          },
                        ]}
                        value={row.type}
                        onChange={(nextType) =>
                          updateRow(row.id, {
                            type: nextType as VisualValueType,
                          })
                        }
                      />
                    </div>
                    {row.mode === "delete" ? (
                      <div className="param-override-static">
                        {t("settings.paramOverrideDeleteHint", {
                          defaultValue:
                            "Remove this field from the request body",
                        })}
                      </div>
                    ) : row.type === "null" ? (
                      <div className="param-override-static">null</div>
                    ) : row.type === "boolean" ? (
                      <div className="api-settings-field">
                        <CustomSelect
                          ariaLabel={t("settings.paramOverrideValue", {
                            defaultValue: "Value",
                          })}
                          disabled={disabled}
                          options={[
                            {
                              value: "true",
                              label: t("settings.paramOverrideBooleanTrue", {
                                defaultValue: "true",
                              }),
                            },
                            {
                              value: "false",
                              label: t("settings.paramOverrideBooleanFalse", {
                                defaultValue: "false",
                              }),
                            },
                          ]}
                          value={row.value === "false" ? "false" : "true"}
                          onChange={(nextValue) =>
                            updateRow(row.id, { value: nextValue })
                          }
                        />
                      </div>
                    ) : (
                      <div className="api-settings-field">
                        <input
                          aria-label={t("settings.paramOverrideValue", {
                            defaultValue: "Value",
                          })}
                          disabled={disabled}
                          placeholder={
                            row.type === "number"
                              ? t("settings.paramOverrideNumberPlaceholder", {
                                  defaultValue: "Number, e.g. 0.7",
                                })
                              : t("settings.paramOverrideValuePlaceholder", {
                                  defaultValue: "Value",
                                })
                          }
                          step={row.type === "number" ? "any" : undefined}
                          type={row.type === "number" ? "number" : "text"}
                          value={row.value}
                          onChange={(event) =>
                            updateRow(row.id, { value: event.target.value })
                          }
                        />
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="param-override-json-panel" role="tabpanel">
          <label className="api-settings-field">
            <textarea
              className={`api-settings-field-textarea param-override-json${compact ? " is-compact" : ""}`}
              value={jsonDraft}
              placeholder={PARAM_OVERRIDE_PLACEHOLDER}
              spellCheck={false}
              rows={compact ? 7 : 9}
              onChange={(event) => handleJsonChange(event.target.value)}
              disabled={disabled}
            />
          </label>
        </div>
      )}

      {error && <p className="param-override-error">{error}</p>}
    </div>
  );
}
