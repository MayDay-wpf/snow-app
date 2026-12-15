import { useI18n } from "../../../i18n";
import { profileText } from "./profileMessages";
import {
  emptyTree,
  jsonKinds,
  safeNumbers,
  treeDepth,
  treeValue,
  valueTree,
  type ValueTree,
  type JsonKind,
} from "./profileValues";
import type { ProfileRow } from "./workflowProfile";

const button = "api-settings-form-btn secondary";

/** 每层只操作自己的条目，数字和键名保留输入中间态，提交校验统一走 treeValue。 */
function Entries({
  node,
  change,
  depth = 0,
  full,
}: {
  node: ValueTree;
  change: (node: ValueTree) => void;
  depth?: number;
  full: boolean;
}) {
  const t = profileText(useI18n().locale);
  const object = node.kind === "object";
  const update = (entries: ValueTree["entries"]) =>
    change({ ...node, entries });
  return (
    <div className="workflow-tree" data-kind={node.kind}>
      {node.entries.map(({ key, child }, i) => {
        const set = (next: ValueTree, nextKey = key) =>
          update(
            node.entries.map((entry, j) =>
              j === i ? { key: nextKey, child: next } : entry,
            ),
          );
        const changeText = (text: string) => set({ ...child, text });
        const name = object ? key || t("key") : `[${i}]`;
        return (
          <div key={i}>
            <div className="workflow-profile-line">
              {object ? (
                <input
                  data-key
                  aria-label={`${t("key")} ${i + 1}`}
                  placeholder={t("key")}
                  value={key}
                  onChange={(e) => set(child, e.target.value)}
                />
              ) : (
                <code>{name}</code>
              )}
              <select
                data-type
                aria-label={`${name} · ${t("widget")}`}
                value={child.kind}
                onChange={(e) => set(emptyTree(e.target.value as JsonKind))}
              >
                {jsonKinds.map((kind) => (
                  <option key={kind}>{kind}</option>
                ))}
              </select>
              {child.kind === "boolean" ? (
                <select
                  aria-label={name}
                  value={child.text}
                  onChange={(e) => changeText(e.target.value)}
                >
                  <option>false</option>
                  <option>true</option>
                </select>
              ) : child.kind === "number" ? (
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label={name}
                  value={child.text}
                  onChange={(e) => changeText(e.target.value)}
                />
              ) : child.kind === "string" ? (
                <textarea
                  rows={1}
                  aria-label={name}
                  value={child.text}
                  onChange={(e) => changeText(e.target.value)}
                />
              ) : null}
              <button
                type="button"
                className={button}
                aria-label={`${t("remove")} ${name}`}
                onClick={() => update(node.entries.filter((_, j) => i !== j))}
              >
                {t("remove")}
              </button>
            </div>
            {(child.kind === "object" || child.kind === "array") && (
              <Entries
                node={child}
                change={set}
                depth={depth + 1}
                full={full}
              />
            )}
          </div>
        );
      })}
      <button
        type="button"
        data-add
        className={button}
        disabled={full || depth >= treeDepth}
        onClick={() =>
          update([...node.entries, { key: "", child: emptyTree("string") }])
        }
      >
        + {t("addEntry")}
      </button>
    </div>
  );
}

function original(text: string) {
  if (!text) return;
  try {
    const value: unknown = JSON.parse(text);
    if (safeNumbers(value)) return valueTree(value);
  } catch {
    return;
  }
}

export function StructuredDefault({
  row,
  type,
  disabled,
  load,
  change,
}: {
  row: ProfileRow;
  type: "array" | "object";
  disabled: boolean;
  load: () => void;
  change: (patch: Partial<ProfileRow>) => void;
}) {
  const t = profileText(useI18n().locale);
  const tree = row.tree ?? original(row.value);
  const result = tree && treeValue(tree);
  const error = result && "error" in result ? result.error : undefined;
  const set = (tree?: ValueTree) =>
    change({ tree, value: "", explicitEmpty: false });
  return (
    <fieldset
      className="workflow-structured"
      disabled={disabled}
      data-structured={row.name}
    >
      <legend>
        {t("value")} · {type}
      </legend>
      <div className="workflow-profile-line">
        <button type="button" data-template className={button} onClick={load}>
          {t("fromTemplate")}
        </button>
        <button
          type="button"
          data-empty
          className={button}
          onClick={() => set(emptyTree(type))}
        >
          {t("emptyValue")}
        </button>
        <button
          type="button"
          data-inherit
          className={button}
          disabled={!tree && !row.value}
          onClick={() => set()}
        >
          {t("inherit")}
        </button>
      </div>
      {error && <small role="alert">{t(error)}</small>}
      {tree?.kind === type ? (
        <Entries node={tree} change={set} full={error === "largeValue"} />
      ) : row.value ? (
        <small role="alert">{t("largeValue")}</small>
      ) : (
        <small>{t("inherit")}</small>
      )}
    </fieldset>
  );
}
