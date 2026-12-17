import { useI18n } from "../../../i18n";
import { bindings, canonical, targets } from "./profileBindings";
import { profileText } from "./profileMessages";
import { safeNumbers } from "./profileValues";
import type { ImageGenModelItem } from "./types";
import type { ParamMap, ProfileGraph } from "./workflowProfile";

/** 仅展示最终 describe 返回的落点和权限。不得把所有候选终点当成实际输出。 */
export function ProfileReview({
  item,
  graph,
  map,
}: {
  item: ImageGenModelItem;
  graph: ProfileGraph;
  map: ParamMap;
}) {
  const t = profileText(useI18n().locale);
  const task = item.taskContract;
  const plan = graph.executionPlan;
  const inputs = bindings(graph.contractJson);
  const output = (id: string) =>
    [id, graph.outputNodes.find((n) => n.id === id)?.nodeType]
      .filter(Boolean)
      .join(" · ");
  const permission = (flag: unknown) =>
    flag === true ? t("yes") : flag === false ? t("no") : "—";
  const defaults = task?.profile?.defaults;
  const requested = { ...map };
  for (const [key, ref] of Object.entries(task?.inputs ?? {}))
    if (ref.nodePath) requested[key] = ref.nodePath;
  const hiddenPaths = new Set(
    inputs
      .filter((i) => task?.profile?.ui[i.name]?.hidden)
      .flatMap((i) => i.mapsTo.map(canonical)),
  );
  return (
    <section className="workflow-profile-review">
      <strong>
        {t("actual")} · {task?.operation} · r{task?.profile?.revision}
      </strong>
      <span>
        {t("requestedOutputs")}:{" "}
        {task?.outputs?.nodeIds?.map(output).join(", ") || t("inherit")}
      </span>
      {plan ? (
        <span data-plan>
          {t("activeNodes")}: {plan.activeNodeCount} / {plan.totalNodeCount} ·{" "}
          {t("actualOutputs")}:{" "}
          {plan.outputNodeIds.map(output).join(", ") || t("none")}
        </span>
      ) : (
        <small>{t("noPlan")}</small>
      )}
      {inputs.map((input, index) => {
        const { name, mapsTo } = input;
        const ui = task?.profile?.ui[name];
        const hidden =
          ui?.hidden || mapsTo.some((path) => hiddenPaths.has(canonical(path)));
        const expected = Object.hasOwn(requested, name)
          ? targets(requested[name])
          : undefined;
        const changed =
          expected &&
          (expected.length !== mapsTo.length ||
            expected.some((p, i) => canonical(p) !== canonical(mapsTo[i])));
        const role =
          typeof input.role === "string"
            ? input.role
            : task?.inputs?.[name]?.role;
        const preset =
          input.defaultSource === "preset" ||
          (input.defaultSource !== "template" &&
            (input.presetValue != null ||
              (!!defaults && Object.hasOwn(defaults, name))));
        const value =
          input.effectiveDefault ??
          (preset
            ? (input.presetValue ?? defaults?.[name])
            : (input.templateValue ?? input.schema?.default));
        const encoded =
          value == null || hidden || input.valueType === "image"
            ? undefined
            : safeNumbers(value)
              ? JSON.stringify(value)
              : t("unsafeNumber");
        const legacy =
          input.exposed === true &&
          (input.exposure === "advanced" || input.exposure === "basic");
        const ai =
          input.exposed === false || input.exposure === "locked"
            ? false
            : (input.agentWritable ??
              (typeof input.exposed === "boolean" ? legacy : undefined));
        const user =
          input.workbenchEditable ??
          ui?.editable ??
          (typeof input.exposed === "boolean" ? legacy : undefined);
        return (
          <div key={`${name}:${index}`} data-review={name}>
            <code>
              {name} → {mapsTo.join(", ") || t("optional")}{" "}
              {typeof input.resolvedFrom === "string" &&
                `· ${input.resolvedFrom}`}{" "}
              {role && `· ${role}`}
            </code>
            {changed && expected && (
              <small>
                {t("requested")}: {expected.join(", ") || t("none")}
              </small>
            )}
            <span>
              {t("user")}: {permission(user)} · AI: {permission(ai)} · exposed:{" "}
              {permission(input.exposed)}{" "}
              {typeof input.exposure === "string" && `· ${input.exposure}`}{" "}
              {hidden && `· ${t("hidden")}`}
            </span>
            {encoded !== undefined &&
              (encoded.length > 120 ? (
                <details>
                  <summary>
                    {t("value")} · {t(preset ? "preset" : "template")}
                  </summary>
                  <pre>{encoded}</pre>
                </details>
              ) : (
                <span>
                  {t("value")} · {t(preset ? "preset" : "template")}:{" "}
                  <code>{encoded}</code>
                </span>
              ))}
          </div>
        );
      })}
      {Object.entries(requested)
        .filter(([name]) => !inputs.some((i) => i.name === name))
        .map(([name, paths]) => (
          <small key={name}>
            {t("requested")} · {name} → {targets(paths).join(", ") || t("none")}{" "}
            · {t("optional")}
          </small>
        ))}
    </section>
  );
}
