import { useI18n } from "../../../i18n";
import { profileText } from "./profileMessages";
import { FieldPermissions, type ProfileSectionProps } from "./ProfileRoles";
import { stage } from "./profileBindings";
import { StructuredDefault } from "./StructuredDefault";
import {
  acceptsDefault,
  isSpecial,
  type Candidate,
  type ProfileRow,
} from "./workflowProfile";
export function useCandidateOptions() {
  const t = profileText(useI18n().locale);
  const options = (nodes: Candidate[], current?: string) => (
    <>
      <option value="">—</option>
      {current && !nodes.some((c) => c.path === current) && (
        <option value={current}>
          {current} · {t("missing")}
        </option>
      )}
      {nodes.map((c) => (
        <option key={c.path} value={c.path}>
          {c.path} · {c.nodeType} · {c.type}
        </option>
      ))}
    </>
  );
  return options;
}
export function ProfileCustomFields({
  form,
  graph,
  update,
  loadTemplate,
}: ProfileSectionProps & { loadTemplate: (row: ProfileRow) => void }) {
  const t = profileText(useI18n().locale);
  const options = useCandidateOptions();
  const inputs = graph.candidates.filter(
    (c) => c.type !== "image" && !isSpecial(c.path),
  );
  return (
    <>
      <div className="workflow-profile-line">
        <strong>{t("parameters")}</strong>
        <button
          type="button"
          className="api-settings-form-btn secondary"
          disabled={!inputs.length}
          onClick={() =>
            update({
              rows: [
                ...form.rows,
                {
                  name: "",
                  path: "",
                  ui: {},
                  exposure: "locked",
                  value: "",
                },
              ],
            })
          }
        >
          + {t("add")}
        </button>
      </div>
      <small>{t("policy")}</small>
      {form.rows.map((row, index) => {
        const c = inputs.find((c) => c.path === row.path);
        const numeric = c?.type === "integer" || c?.type === "number";
        const structured = c?.type === "array" || c?.type === "object";
        const widgets = numeric
          ? (["number", "slider"] as const)
          : c?.type === "boolean"
            ? (["toggle"] as const)
            : structured
              ? ([] as const)
              : (["text", "select"] as const);
        const change = (patch: Partial<ProfileRow>) =>
          update({
            rows: form.rows.map((r, i) =>
              i === index ? { ...r, ...patch } : r,
            ),
          });
        const ui = (patch: ProfileRow["ui"]) =>
          change({ ui: { ...row.ui, ...patch } });
        const allowed = acceptsDefault(
          row.name,
          row.path,
          row.exposure,
          row.ui.editable,
        );
        return (
          <div
            className="workflow-profile-grid workflow-profile-row"
            key={row.original || index}
          >
            <label className="workflow-profile-wide">
              {t("node")}
              <select
                value={row.path}
                onChange={(e) => {
                  const path = e.target.value;
                  const name =
                    !row.original && !row.name
                      ? path.slice(path.lastIndexOf(".") + 1)
                      : row.name;
                  change({
                    path,
                    name: stage(name)
                      ? name === "steps"
                        ? "refineSteps"
                        : "refineCfg"
                      : name,
                    exposure: "locked",
                    value: "",
                    explicitEmpty: false,
                    tree: undefined,
                    ui: {
                      ...row.ui,
                      editable: undefined,
                      widget: undefined,
                      step: undefined,
                    },
                  });
                }}
              >
                {options(inputs, row.path)}
              </select>
            </label>
            <label>
              {t("semantic")}
              <input
                readOnly={!!row.original}
                value={row.name}
                placeholder="denoise"
                onChange={(e) => change({ name: e.target.value.trim() })}
              />
            </label>
            <FieldPermissions row={row} change={change} />
            <label>
              {t("caption")}
              <input
                value={row.ui.label ?? ""}
                onChange={(e) => ui({ label: e.target.value })}
              />
            </label>
            <label>
              {t("group")}
              <input
                value={row.ui.group ?? ""}
                onChange={(e) => ui({ group: e.target.value })}
              />
            </label>
            <label>
              {t("widget")}
              <select
                value={row.ui.widget ?? ""}
                onChange={(e) => ui({ widget: e.target.value || undefined })}
              >
                <option value="">{t("auto")}</option>
                {row.ui.widget && !widgets.some((w) => w === row.ui.widget) && (
                  <option value={row.ui.widget}>{row.ui.widget}</option>
                )}
                {widgets.map((w) => (
                  <option value={w} key={w}>
                    {t(w)}
                  </option>
                ))}
              </select>
            </label>
            {numeric && (
              <label>
                {t("step")}
                <input
                  type="number"
                  step="any"
                  value={row.ui.step ?? ""}
                  onChange={(e) =>
                    ui({
                      step: e.target.value ? Number(e.target.value) : undefined,
                    })
                  }
                />
              </label>
            )}
            {structured ? (
              <StructuredDefault
                row={row}
                type={c?.type === "array" ? "array" : "object"}
                disabled={!allowed}
                load={() => loadTemplate(row)}
                change={change}
              />
            ) : (
              <label>
                {t("value")}
                {c?.type === "boolean" ? (
                  <select
                    disabled={!allowed}
                    value={row.value}
                    onChange={(e) => change({ value: e.target.value })}
                  >
                    <option value="">{t("inherit")}</option>
                    <option>true</option>
                    <option>false</option>
                  </select>
                ) : (
                  <input
                    type={numeric ? "number" : "text"}
                    step={c?.type === "integer" ? 1 : "any"}
                    placeholder={row.explicitEmpty ? '""' : t("inherit")}
                    disabled={!allowed || row.explicitEmpty}
                    value={row.value}
                    onChange={(e) => change({ value: e.target.value })}
                  />
                )}
              </label>
            )}
            {allowed && c?.type === "string" && row.value === "" && (
              <label className="workflow-profile-check">
                <input
                  type="checkbox"
                  checked={!!row.explicitEmpty}
                  onChange={(e) => change({ explicitEmpty: e.target.checked })}
                />
                {t("value")} = <code>{'""'}</code>
              </label>
            )}
            <label className="workflow-profile-check">
              <input
                type="checkbox"
                checked={!!row.ui.hidden}
                onChange={(e) => ui({ hidden: e.target.checked })}
              />
              {t("hidden")}
            </label>
            <button
              type="button"
              className="api-settings-form-btn secondary"
              onClick={() =>
                update({ rows: form.rows.filter((_, i) => i !== index) })
              }
            >
              {t("remove")}
            </button>
          </div>
        );
      })}
    </>
  );
}
