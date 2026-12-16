import { useI18n } from "../../i18n";
import { coerceScalarValue, type ComfyScalarControl } from "./comfyContract";
import { drawingText } from "./drawingWorkbenchText";
import "./DrawingWorkflowFields.css";

export function DrawingWorkflowFields({
  controls,
  values,
  onChange,
}: {
  controls: ComfyScalarControl[];
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
}) {
  const { locale } = useI18n();
  const groups = new Map<string, ComfyScalarControl[]>();
  for (const control of controls) {
    const group = control.group || drawingText(locale, control.exposure);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(control);
  }
  if (!groups.size) return null;
  return (
    <div className="drawing-workflow-fields">
      {Array.from(groups, ([group, fields]) => (
        <fieldset key={group}>
          <legend>{group}</legend>
          <div className="drawing-workflow-grid">
            {fields.map((field) => {
              const { name, kind, widget, min, max, step, templateValue } =
                field;
              const value = Object.hasOwn(values, name) ? values[name] : "";
              const invalid = !!coerceScalarValue(field, value).error;
              const numeric = kind === "integer" || kind === "number";
              const json = kind === "object" || kind === "array";
              const multiline =
                json ||
                (kind === "string" &&
                  (widget === "textarea" ||
                    widget === "multiline" ||
                    field.schema["x-multiline"] === true));
              const options =
                kind === "boolean" ? ["true", "false"] : field.options;
              const range =
                min !== undefined || max !== undefined
                  ? `${min ?? "…"} – ${max ?? "…"}`
                  : "";
              const inherit = drawingText(locale, field.source);
              const hint =
                templateValue === undefined
                  ? inherit
                  : `${inherit}: ${templateValue}`;
              const changed = value.trim() !== "";
              const props = {
                value,
                "aria-invalid": invalid,
                "aria-label": field.label,
                onChange: (
                  event: React.ChangeEvent<
                    HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
                  >,
                ) => onChange(name, event.currentTarget.value),
              };
              return (
                <div
                  key={name}
                  className={multiline ? "is-wide" : ""}
                  title={[
                    name,
                    field.resolvedFrom,
                    field.description,
                    field.recommended,
                    field.agentWritable === false &&
                      drawingText(locale, "manualOnly"),
                    hint,
                  ]
                    .filter(Boolean)
                    .join("\n")}
                >
                  <div className="drawing-field-label">
                    <strong>{field.label}</strong>
                    {changed ? (
                      <button
                        type="button"
                        title={`${drawingText(locale, "reset")} · ${hint}`}
                        onClick={() => onChange(name, "")}
                      >
                        {drawingText(locale, "override")} ×
                      </button>
                    ) : (
                      <small>{inherit}</small>
                    )}
                  </div>
                  {options ? (
                    <select {...props}>
                      <option value="">{hint}</option>
                      {options.map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                  ) : multiline ? (
                    <textarea
                      {...props}
                      rows={json ? 3 : 2}
                      spellCheck={!json}
                      placeholder={json ? `${kind} · ${hint}` : hint}
                    />
                  ) : (
                    <>
                      <input
                        {...props}
                        type={kind === "number" ? "number" : "text"}
                        inputMode={kind === "integer" ? "numeric" : undefined}
                        min={min}
                        max={max}
                        step={step ?? "any"}
                        placeholder={templateValue ?? inherit}
                      />
                      {numeric &&
                        widget === "slider" &&
                        min !== undefined &&
                        max !== undefined && (
                          <input
                            {...props}
                            type="range"
                            min={min}
                            max={max}
                            step={step ?? "any"}
                            value={value || templateValue || min}
                          />
                        )}
                    </>
                  )}
                  {invalid && (
                    <small role="alert">
                      {drawingText(locale, "invalid")} · {kind} {range}{" "}
                      {field.schema.multipleOf
                        ? `× ${field.schema.multipleOf}`
                        : ""}
                    </small>
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
