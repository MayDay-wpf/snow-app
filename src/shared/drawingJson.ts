// Chromium / Node 原生 rawJSON 校验单个 JSON 字面量；旧环境拒绝而不舍入。
const rawNumber = (source: string): unknown =>
  (JSON as JSON & { rawJSON: (source: string) => unknown }).rawJSON(source);

/** IPC 是 JSON 文本。超过安全范围的整数必须从原始字面量读取，禁止经 Number 回写。 */
export function parseDrawingJson(text: string, mode?: "imagegen"): unknown {
  return JSON.parse(
    text,
    (key, value: unknown, context?: { source?: string }) => {
      if (typeof value !== "number") return value;
      // 生图的 seed 只接受 u64。小数、指数和 -0 可能已经舍入成合法整数，
      // 点号键也只保留原词法，由原生层拒绝写入，不改成顶层 seed。
      if (mode === "imagegen" && /(?:^|\.)(?:noise_)?seed$/.test(key)) {
        if (!context?.source) throw new RangeError("Missing seed literal");
        if (!/^\d+$/.test(context.source)) return rawNumber(context.source);
      }
      if (Number.isSafeInteger(value)) return value;
      if (context?.source && /^-?\d+$/.test(context.source))
        return BigInt(context.source);
      if (!Number.isFinite(value) || Number.isInteger(value))
        throw new RangeError("Inexact number");
      return value;
    },
  );
}

export function drawingJson(value: unknown, space?: number): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) =>
      typeof item === "bigint" ? rawNumber(String(item)) : item,
    space,
  );
}
