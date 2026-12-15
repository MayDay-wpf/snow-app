import { useI18n } from "../../../i18n";
import { profileText } from "./profileMessages";
import { canonical } from "./profileBindings";
import {
  samplingCandidates,
  samplingFields,
  type SamplingDraft,
} from "./profileSampling";
import type { ProfileSectionProps } from "./ProfileRoles";
import type { Candidate } from "./workflowProfile";

/** 保留原始路径拼写和点击顺序。即使旧落点失效也可逐项取消。 */
export function TargetChecks({
  name,
  choices,
  paths,
  change,
}: {
  name: string;
  choices: Candidate[];
  paths: string[];
  change: (next: string[]) => void;
}) {
  const t = profileText(useI18n().locale);
  const selected = new Set(paths.map(canonical));
  const items = [
    ...paths.map((path) => ({
      path,
      nodeType:
        choices.find((c) => canonical(c.path) === canonical(path))?.nodeType ??
        t("missing"),
    })),
    ...choices.filter((c) => !selected.has(canonical(c.path))),
  ];
  return (
    <fieldset className="workflow-targets" data-targets={name}>
      <legend>
        {name} · {t("multiple")} ({paths.length})
      </legend>
      {!items.length && <small>{t("optional")}</small>}
      {items.map(({ path, nodeType }, index) => (
        <label className="workflow-profile-check" key={`${path}:${index}`}>
          <input
            type="checkbox"
            value={path}
            checked={index < paths.length}
            onChange={(e) =>
              change(
                e.target.checked
                  ? [...paths, path]
                  : paths.filter((_, i) => i !== index),
              )
            }
          />
          {path || "—"} · {nodeType}
        </label>
      ))}
    </fieldset>
  );
}

export function SamplingPermissions({
  form,
  graph,
  update,
}: ProfileSectionProps) {
  const t = profileText(useI18n().locale);
  return (
    <section className="workflow-sampling">
      <strong>{t("sampling")}</strong>
      <small>{t("samplingHelp")}</small>
      {samplingFields.map((name) => {
        const row = form.sampling[name];
        const change = (patch: Partial<SamplingDraft>) =>
          update({
            sampling: { ...form.sampling, [name]: { ...row, ...patch } },
          });
        return (
          <div key={name}>
            <label className="workflow-profile-check">
              <input
                type="checkbox"
                data-authorize={name}
                checked={row.allowed}
                onChange={(e) => change({ allowed: e.target.checked })}
              />
              {t("authorize")} · {name}
            </label>
            {row.allowed && (
              <TargetChecks
                name={name}
                choices={samplingCandidates(graph, name)}
                paths={row.paths}
                change={(paths) => change({ paths })}
              />
            )}
          </div>
        );
      })}
    </section>
  );
}
