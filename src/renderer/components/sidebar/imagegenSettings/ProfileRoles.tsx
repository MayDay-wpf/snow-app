import { useI18n } from "../../../i18n";
import { SamplingPermissions, TargetChecks } from "./ProfileTargets";
import { profileText } from "./profileMessages";
import {
  acceptsDefault,
  type ProfileDraft,
  type ProfileGraph,
  type ProfileRow,
} from "./workflowProfile";
import {
  acceptsRole,
  automaticMap,
  recommendsAngle,
  rolePaths,
  stage,
  targets,
} from "./profileBindings";

export function FieldPermissions({
  row,
  change,
}: {
  row: ProfileRow;
  change: (patch: Partial<ProfileRow>) => void;
}) {
  const t = profileText(useI18n().locale);
  const edit = (exposure: ProfileRow["exposure"], editable?: boolean) =>
    change({
      exposure,
      ui: { ...row.ui, editable },
      ...(!acceptsDefault(row.name, row.path, exposure, editable)
        ? { value: "", tree: undefined, explicitEmpty: false }
        : {}),
    });
  return (
    <>
      <label>
        {t("user")}
        <select
          data-user={row.name}
          value={row.ui.editable === undefined ? "" : String(row.ui.editable)}
          onChange={(e) =>
            edit(
              row.exposure,
              e.target.value === "" ? undefined : e.target.value === "true",
            )
          }
        >
          <option value="">{t("inherit")}</option>
          <option value="true">{t("yes")}</option>
          <option value="false">{t("no")}</option>
        </select>
      </label>
      <label>
        AI · {t("permission")}
        <select
          data-ai={row.name}
          value={row.exposure}
          onChange={(e) =>
            edit(e.target.value as ProfileRow["exposure"], row.ui.editable)
          }
        >
          <option value="">{t("inherit")}</option>
          {row.exposure === "basic" && <option value="basic">basic</option>}
          <option value="locked">{t("locked")}</option>
          <option value="advanced">{t("advanced")}</option>
        </select>
      </label>
    </>
  );
}
export type ProfileSectionProps = {
  form: ProfileDraft;
  graph: ProfileGraph;
  update: (patch: Partial<ProfileDraft>) => void;
};
export function ProfileRoles({ form, graph, update }: ProfileSectionProps) {
  const t = profileText(useI18n().locale);
  const auto = automaticMap(graph);
  return (
    <>
      <strong>{t("standard")}</strong>
      <small>{t("stages")}</small>
      <details className="workflow-automatic" open>
        <summary>{t("automatic")}</summary>
        <div className="workflow-profile-line">
          {Object.entries(auto).map(([name, paths]) => (
            <code key={name}>
              {name} → {targets(paths).join(", ") || t("none")}
            </code>
          ))}
        </div>
      </details>
      {form.standard.map((row) => {
        const { name, path, multiple } = row;
        const choices = graph.candidates.filter((c) => acceptsRole(name, c));
        const paths = rolePaths(row, auto);
        const change = (patch: Partial<ProfileRow>) =>
          update({
            standard: form.standard.map((r) =>
              r === row ? { ...r, ...patch } : r,
            ),
          });
        return (
          <div key={name} className="workflow-profile-grid workflow-role">
            <label className="workflow-profile-wide">
              {name}
              <select
                data-role={name}
                value={multiple?.length ? "multiple" : multiple ? "off" : path}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "multiple") {
                    change({
                      path: "",
                      multiple: paths.length ? [...paths] : [""],
                    });
                    return;
                  }
                  change({
                    path: v === "off" ? "" : v,
                    multiple: v === "off" ? [] : undefined,
                    value: v === "off" ? "" : row.value,
                  });
                }}
              >
                <option value="">
                  {t("auto")} ·{" "}
                  {targets(auto[name]).join(", ") || t("optional")}
                </option>
                <option value="off">{t("none")}</option>
                <option value="multiple">
                  {t("multiple")} · {multiple?.join(", ")}
                </option>

                {path && !choices.some((c) => c.path === path) && (
                  <option value={path}>
                    {path} · {t("missing")}
                  </option>
                )}
                {choices.map((c) => (
                  <option key={c.path} value={c.path}>
                    {c.path} · {c.nodeType}
                  </option>
                ))}
              </select>
            </label>
            {!!multiple?.length && (
              <TargetChecks
                name={name}
                choices={choices}
                paths={paths}
                change={(next) =>
                  change({ multiple: next.length ? next : [""] })
                }
              />
            )}
            {!!paths.length && (
              <>
                <FieldPermissions row={row} change={change} />
                <label className="workflow-profile-check">
                  <input
                    type="checkbox"
                    checked={!!row.ui.hidden}
                    onChange={(e) =>
                      change({ ui: { ...row.ui, hidden: e.target.checked } })
                    }
                  />
                  {t("hidden")}
                </label>
              </>
            )}
            {stage(name) && paths.length > 0 && (
              <label>
                {t("value")}
                <input
                  data-default={name}
                  type="number"
                  step={name === "steps" ? 1 : "any"}
                  placeholder={t("inherit")}
                  disabled={
                    !acceptsDefault(
                      name,
                      paths[0],
                      row.exposure,
                      row.ui.editable,
                    )
                  }
                  value={row.value}
                  onChange={(e) => change({ value: e.target.value })}
                />
              </label>
            )}
          </div>
        );
      })}
      <label>
        {t("syntax")}
        <select
          data-syntax
          value={form.imageSyntax ?? ""}
          onChange={(e) =>
            update({
              imageSyntax: e.target.value as ProfileDraft["imageSyntax"],
            })
          }
        >
          {!form.imageSyntax && <option value="">{t("inherit")}</option>}
          <option value="none">{t("none")}</option>
          <option value="angle">{"<image1>"}</option>
          <option value="bracket">[Image 1]</option>
        </select>
      </label>
      {recommendsAngle(graph) && <small>{t("recommend")}</small>}
      <SamplingPermissions form={form} graph={graph} update={update} />
    </>
  );
}
