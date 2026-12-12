export type ApplyPatchOpType =
  | "create_file"
  | "update_file"
  | "delete_file"
  | "unknown";

export type ParsedApplyPatchArgs = {
  opType: ApplyPatchOpType;
  filePath: string;
  diff: string;
};

export type ReconstructedV4aDiff = {
  oldContent: string;
  newContent: string;
  additions: number;
  deletions: number;
  hunkCount: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const normalizeApplyPatchOpType = (raw: unknown): ApplyPatchOpType => {
  if (typeof raw !== "string") return "unknown";
  switch (raw.trim()) {
    case "create_file":
    case "update_file":
    case "delete_file":
      return raw.trim() as ApplyPatchOpType;
    default:
      return "unknown";
  }
};

export const parseApplyPatchArgs = (
  rawArgs: string,
): ParsedApplyPatchArgs | null => {
  if (!rawArgs) return null;
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (!isRecord(parsed)) return null;
    const operation = isRecord(parsed.operation) ? parsed.operation : parsed;
    const opType = normalizeApplyPatchOpType(operation.type);
    const rawPath =
      typeof operation.path === "string" && operation.path.trim()
        ? operation.path
        : typeof parsed.filePath === "string" && parsed.filePath.trim()
          ? parsed.filePath
          : typeof parsed.path === "string"
            ? parsed.path
            : "";
    const filePath = rawPath.trim();
    if (!filePath && opType === "unknown") {
      return null;
    }
    const diff =
      typeof operation.diff === "string"
        ? operation.diff
        : typeof parsed.diff === "string"
          ? parsed.diff
          : "";
    return {
      opType,
      filePath,
      diff,
    };
  } catch {
    return null;
  }
};

/** 流式未闭合 JSON 兜底提取操作类型与路径 */
export const extractStreamingApplyPatchMeta = (
  rawArgs: string,
): { opType?: ApplyPatchOpType; filePath?: string } => {
  if (!rawArgs) return {};
  const typeMatch = rawArgs.match(
    /"type"\s*:\s*"(create_file|update_file|delete_file)"/,
  );
  const pathMatch = rawArgs.match(/"(?:path|filePath)"\s*:\s*"([^"]+)"/);
  return {
    ...(typeMatch ? { opType: typeMatch[1] as ApplyPatchOpType } : {}),
    ...(pathMatch ? { filePath: pathMatch[1].replace(/\\+/g, "/") } : {}),
  };
};

/** 剥离 create_file diff 每行可能带有的 V4A '+' 前缀 */
export const decodeCreatePatchContent = (rawDiff: string): string => {
  const normalized = rawDiff.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const nonEmpty = lines.filter((line) => line.length > 0);
  if (nonEmpty.length > 0 && nonEmpty.every((line) => line.startsWith("+"))) {
    return lines
      .map((line) => (line.startsWith("+") ? line.slice(1) : line))
      .join("\n");
  }
  return normalized;
};

/** 将 V4A diff hunk 重建为可供 MiniDiffViewer 高亮渲染的 old/new 文本对 */
export const reconstructV4aDiff = (rawDiff: string): ReconstructedV4aDiff => {
  const normalized = rawDiff.replace(/\r\n/g, "\n");
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let additions = 0;
  let deletions = 0;
  let hunkCount = 0;
  let inHunk = false;

  for (const line of normalized.split("\n")) {
    if (line === "*** End of File" || line.startsWith("*** ")) {
      continue;
    }
    if (line.startsWith("@@")) {
      if (inHunk && (oldLines.length > 0 || newLines.length > 0)) {
        oldLines.push("...");
        newLines.push("...");
      }
      hunkCount += 1;
      inHunk = true;
      continue;
    }
    if (!inHunk && line.length === 0) {
      continue;
    }
    inHunk = true;
    if (line.startsWith(" ")) {
      const rest = line.slice(1);
      oldLines.push(rest);
      newLines.push(rest);
    } else if (line.startsWith("-")) {
      oldLines.push(line.slice(1));
      deletions += 1;
    } else if (line.startsWith("+")) {
      newLines.push(line.slice(1));
      additions += 1;
    } else if (line.length === 0) {
      oldLines.push("");
      newLines.push("");
    } else {
      oldLines.push(line);
      newLines.push(line);
    }
  }

  return {
    oldContent: oldLines.join("\n"),
    newContent: newLines.join("\n"),
    additions,
    deletions,
    hunkCount,
  };
};
