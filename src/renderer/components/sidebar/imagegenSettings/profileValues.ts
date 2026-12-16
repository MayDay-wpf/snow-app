import { bindings, canonical } from "./profileBindings";

/** 包括指数写法、负数和溢出到 Infinity 的 JSON 数字。字符串不作数字处理。 */
export function safeNumbers(value: unknown): boolean {
  const stack = [value];
  while (stack.length) {
    const v = stack.pop();
    if (
      typeof v === "number" &&
      (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v)))
    )
      return false;
    if (v && typeof v === "object")
      for (const child of Object.values(v)) stack.push(child);
  }
  return true;
}

export const unsafeNumberMessage =
  "数值超出安全范围，整数必须在 ±9007199254740991 内；已拒绝保存以免丢失精度。";
export const jsonKinds = [
  "string",
  "number",
  "boolean",
  "null",
  "array",
  "object",
] as const;
export type JsonKind = (typeof jsonKinds)[number];
/** 保留重复键、未输完的数字等中间态，绝不先转 Number 再填回输入框。 */
export type ValueTree = {
  kind: JsonKind;
  text: string;
  entries: { key: string; child: ValueTree }[];
};
export const emptyTree = (kind: JsonKind): ValueTree => ({
  kind,
  text: kind === "number" ? "0" : kind === "boolean" ? "false" : "",
  entries: [],
});
export const validKey = (key: string) =>
  !!key.trim() && !["constructor", "prototype", "__proto__"].includes(key);
export const treeDepth = 12;
export const treeLimit = 512;

/** 大模板仍可用高级 JSON 无损维护；不生成不受限的 DOM 树或截断模板。 */
export function valueTree(value: unknown): ValueTree | undefined {
  let count = 0;
  function visit(v: unknown, depth: number): ValueTree | undefined {
    if (++count > treeLimit || depth > treeDepth) return;
    if (v === null) return emptyTree("null");
    if (
      typeof v === "number" ||
      typeof v === "string" ||
      typeof v === "boolean"
    )
      return {
        ...emptyTree(
          typeof v === "number"
            ? "number"
            : typeof v === "string"
              ? "string"
              : "boolean",
        ),
        text: String(v),
      };
    if (!v || typeof v !== "object") return;
    const tree = emptyTree(Array.isArray(v) ? "array" : "object");
    for (const [key, value] of Object.entries(v)) {
      const child = visit(value, depth + 1);
      if (!child) return;
      tree.entries.push({ key, child });
    }
    return tree;
  }
  return visit(value, 0);
}

export function treeValue(
  tree: ValueTree,
):
  | { value: unknown }
  | { error: "invalidDefault" | "unsafeNumber" | "invalidKey" | "largeValue" } {
  let count = 0;
  function visit(n: ValueTree, depth: number): ReturnType<typeof treeValue> {
    if (++count > treeLimit || depth > treeDepth)
      return { error: "largeValue" };
    switch (n.kind) {
      case "null":
        return { value: null };
      case "string":
        return { value: n.text };
      case "boolean":
        return { value: n.text === "true" };
      case "number": {
        if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(n.text))
          return { error: "invalidDefault" };
        const value = Number(n.text);
        return safeNumbers(value) ? { value } : { error: "unsafeNumber" };
      }
      case "array":
      case "object": {
        const fields = new Map<string, unknown>();
        for (const { key, child } of n.entries) {
          if (n.kind === "object" && (!validKey(key) || fields.has(key)))
            return { error: "invalidKey" };
          const result = visit(child, depth + 1);
          if ("error" in result) return result;
          fields.set(
            n.kind === "array" ? String(fields.size) : key,
            result.value,
          );
        }
        return {
          value:
            n.kind === "array"
              ? Array.from(fields.values())
              : Object.fromEntries(fields),
        };
      }
    }
  }
  return visit(tree, 0);
}

/** 只读完整模板，不用示例或当前预设代替它。原生多目标仅返回首个目标的模板值。 */
export function templateAt(raw: string | undefined, path: string) {
  const input = bindings(raw).find(
    (i) =>
      i.mapsTo.length &&
      canonical(i.mapsTo[0]) === canonical(path) &&
      (i.templateValue != null || i.schema?.default != null),
  );
  return input?.templateValue ?? input?.schema?.default;
}
