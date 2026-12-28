export type PatchLine = {
  type: " " | "+" | "-";
  content: string;
  /** true 表示 `\ No newline at end of file` 标记行，不对应实际行 */
  noNewline?: boolean;
};

export type PatchHunk = {
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
  lines: PatchLine[];
};

export type ParsedPatch = {
  headerLines: string[];
  hunks: PatchHunk[];
};

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const NO_NEWLINE_ISSUE = "所选行会把无尾换行的内容与后续新增行拼接，请调整选择";

/** 解析单文件 unified diff（git diff 输出）。 */
export function parseUnifiedPatch(patch: string): ParsedPatch {
  if (!patch || patch.trim() === "") {
    return { headerLines: [], hunks: [] };
  }
  const rawLines = patch.split("\n");
  // 去掉末尾换行产生的空串
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const headerLines: string[] = [];
  const hunks: PatchHunk[] = [];
  let current: PatchHunk | null = null;

  for (const rawLine of rawLines) {
    if (rawLine.startsWith("@@")) {
      const match = HUNK_HEADER_RE.exec(rawLine);
      if (match) {
        current = {
          oldStart: Number(match[1]),
          oldCount: match[2] !== undefined ? Number(match[2]) : 1,
          newStart: Number(match[3]),
          newCount: match[4] !== undefined ? Number(match[4]) : 1,
          lines: [],
        };
        hunks.push(current);
        continue;
      }
    }
    if (!current) {
      headerLines.push(rawLine);
      continue;
    }
    if (rawLine === "") {
      // 兼容极简工具输出的空上下文行
      current.lines.push({ type: " ", content: "" });
      continue;
    }
    const prefix = rawLine.charAt(0);
    if (prefix === " " || prefix === "+" || prefix === "-") {
      current.lines.push({ type: prefix, content: rawLine.slice(1) });
    } else if (prefix === "\\") {
      current.lines.push({ type: " ", content: rawLine, noNewline: true });
    }
    // 其它异常行忽略
  }

  return { headerLines, hunks };
}

function stripCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** 转换 a/、b/ 前缀（兼容 git 引号路径），失败返回 null。 */
function swapPathPrefix(
  value: string,
  from: "a" | "b",
  to: "a" | "b",
): string | null {
  const raw = stripCr(value);
  const tabIndex = raw.indexOf("\t");
  const pathPart = tabIndex >= 0 ? raw.slice(0, tabIndex) : raw;
  if (
    pathPart.length >= 2 &&
    pathPart.startsWith('"') &&
    pathPart.endsWith('"')
  ) {
    const inner = pathPart.slice(1, -1);
    if (!inner.startsWith(from + "/")) {
      return null;
    }
    return `"${to}/${inner.slice(from.length + 1)}"`;
  }
  if (!pathPart.startsWith(from + "/")) {
    return null;
  }
  return to + "/" + pathPart.slice(from.length + 1);
}

function replaceHeaderPath(
  headerLines: string[],
  prefix: "--- " | "+++ ",
  nextPath: string,
): string[] {
  const result: string[] = [];
  for (const line of headerLines) {
    const clean = stripCr(line);
    if (clean.startsWith(prefix)) {
      result.push(prefix + nextPath + (line.endsWith("\r") ? "\r" : ""));
    } else {
      result.push(line);
    }
  }
  return result;
}

function dropHeaderLine(headerLines: string[], start: string): string[] {
  return headerLines.filter((line) => !stripCr(line).startsWith(start));
}

/**
 * 部分选择时修正与 hunk 矛盾的文件级 header：
 * - 删除文件正向部分选择：去掉 deleted file mode，+++ /dev/null -> +++ b/<path>
 * - 新增文件反向部分选择：去掉 new file mode，--- /dev/null -> --- a/<path>
 */
function adjustFileHeader(
  headerLines: string[],
  reverse: boolean,
  allMinusSelected: boolean,
  allPlusSelected: boolean,
): string[] {
  if (headerLines.length === 0) {
    return headerLines;
  }
  const clean = headerLines.map(stripCr);
  const hasDeleted = clean.some((line) =>
    line.startsWith("deleted file mode "),
  );
  const hasNew = clean.some((line) => line.startsWith("new file mode "));
  const minusLine = clean.find((line) => line.startsWith("--- "));
  const plusLine = clean.find((line) => line.startsWith("+++ "));
  const minusValue = minusLine ? minusLine.slice(4) : "";
  const plusValue = plusLine ? plusLine.slice(4) : "";

  if (
    !reverse &&
    hasDeleted &&
    plusValue === "/dev/null" &&
    !allMinusSelected
  ) {
    const newPath = swapPathPrefix(minusValue, "a", "b");
    if (newPath) {
      const next = dropHeaderLine(headerLines, "deleted file mode ");
      return replaceHeaderPath(next, "+++ ", newPath);
    }
  }

  if (reverse && hasNew && minusValue === "/dev/null" && !allPlusSelected) {
    const oldPath = swapPathPrefix(plusValue, "b", "a");
    if (oldPath) {
      const next = dropHeaderLine(headerLines, "new file mode ");
      return replaceHeaderPath(next, "--- ", oldPath);
    }
  }

  return headerLines;
}

type BuildOutcome = { patch: string; issue: string | null };

/**
 * 生成补丁核心：
 * - reverse=false（stage）：未选 '-' 转上下文，未选 '+' 丢弃
 * - reverse=true（unstage / discard-unstaged，git apply --reverse）：未选 '+' 转上下文，未选 '-' 丢弃
 */
function buildPatch(
  parsed: ParsedPatch,
  lineSelection: boolean[][],
  reverse: boolean,
): BuildOutcome {
  if (parsed.hunks.length === 0) {
    return { patch: "", issue: null };
  }

  let allMinusSelected = true;
  let allPlusSelected = true;
  for (let h = 0; h < parsed.hunks.length; h++) {
    const lines = parsed.hunks[h].lines;
    const sel = lineSelection[h] ?? [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.noNewline) {
        continue;
      }
      if (line.type === "-" && sel[i] !== true) {
        allMinusSelected = false;
      }
      if (line.type === "+" && sel[i] !== true) {
        allPlusSelected = false;
      }
    }
  }

  const out: string[] = [];

  for (let hunkIndex = 0; hunkIndex < parsed.hunks.length; hunkIndex++) {
    const hunk = parsed.hunks[hunkIndex];
    const selection = lineSelection[hunkIndex] ?? [];
    const body: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    let selectedChanges = 0;
    let prevKept = false;
    let prevSign: " " | "+" | "-" | null = null;
    let prevMarkerEmitted = false;
    let oldEnded = false;
    let newEnded = false;
    let invalidNoNewline = false;

    const emit = (sign: " " | "+" | "-", content: string): void => {
      // 无尾换行标记后，对应 side 不能再出现任何行
      if (sign === " ") {
        if (oldEnded || newEnded) {
          invalidNoNewline = true;
          return;
        }
        oldCount++;
        newCount++;
      } else if (sign === "-") {
        if (oldEnded) {
          invalidNoNewline = true;
          selectedChanges++;
          return;
        }
        oldCount++;
        selectedChanges++;
      } else {
        if (newEnded) {
          invalidNoNewline = true;
          selectedChanges++;
          return;
        }
        newCount++;
        selectedChanges++;
      }
      body.push(sign + content);
      prevKept = true;
      prevSign = sign;
      prevMarkerEmitted = false;
    };

    for (let i = 0; i < hunk.lines.length; i++) {
      const line = hunk.lines[i];
      if (line.noNewline) {
        // 仅当前一行保留时保留换行标记，并按标记所在 side 记录结束
        if (prevKept && prevSign && !prevMarkerEmitted) {
          if (prevSign === " ") {
            oldEnded = true;
            newEnded = true;
          } else if (prevSign === "-") {
            oldEnded = true;
          } else {
            newEnded = true;
          }
          body.push(line.content);
          prevMarkerEmitted = true;
        }
        continue;
      }
      const picked = selection[i] === true;
      if (line.type === " ") {
        emit(" ", line.content);
        continue;
      }
      if (line.type === "+") {
        if (reverse) {
          // 反向模式：未选 '+' 转为上下文
          emit(picked ? "+" : " ", line.content);
        } else if (picked) {
          emit("+", line.content);
        } else {
          prevKept = false;
        }
        continue;
      }
      // '-' 行
      if (reverse) {
        if (picked) {
          emit("-", line.content);
        } else {
          prevKept = false;
        }
      } else {
        // 正向模式：未选 '-' 转为上下文
        emit(picked ? "-" : " ", line.content);
      }
    }

    // 仅选中上下文时不输出该块，避免空补丁
    if (selectedChanges === 0) {
      continue;
    }
    if (invalidNoNewline) {
      return { patch: "", issue: NO_NEWLINE_ISSUE };
    }

    const oldStart = oldCount > 0 && hunk.oldStart === 0 ? 1 : hunk.oldStart;
    const newStart = newCount > 0 && hunk.newStart === 0 ? 1 : hunk.newStart;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  if (out.length === 0) {
    return { patch: "", issue: null };
  }

  const headerLines = adjustFileHeader(
    parsed.headerLines,
    reverse,
    allMinusSelected,
    allPlusSelected,
  );
  const result: string[] = [];
  if (headerLines.length > 0) {
    result.push(...headerLines);
  }
  result.push(...out);
  return { patch: result.join("\n") + "\n", issue: null };
}

/**
 * 按行选择重建单文件补丁。
 * reverse=false（stage）：未选 '-' 转上下文，未选 '+' 丢弃；
 * reverse=true（unstage / discard-unstaged）：未选 '+' 转上下文，未选 '-' 丢弃；
 * 上下文恒保留。无选中变更行的 hunk 输出时跳过；全部跳过或选择非法返回 ""。
 */
export function buildSelectedPatch(
  parsed: ParsedPatch,
  lineSelection: boolean[][],
  reverse: boolean = false,
): string {
  return buildPatch(parsed, lineSelection, reverse).patch;
}

/** 返回选择导致的非法原因（目前仅无尾换行拼接场景），合法返回 null。 */
export function selectionIssue(
  parsed: ParsedPatch,
  lineSelection: boolean[][],
  reverse: boolean = false,
): string | null {
  return buildPatch(parsed, lineSelection, reverse).issue;
}
