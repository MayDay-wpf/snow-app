import type { GitFileStatus } from "../../../../preload";

/** 冲突判定：porcelain 原字符含 U，或 AA / DD（status 字段有损，不能用）。 */
export function isConflictFile(f: {
  indexStatus: string;
  workdirStatus: string;
}): boolean {
  const index = (f.indexStatus ?? "").trim();
  const workdir = (f.workdirStatus ?? "").trim();
  if (index.includes("U") || workdir.includes("U")) {
    return true;
  }
  return (
    (index === "A" && workdir === "A") || (index === "D" && workdir === "D")
  );
}

/** 过滤出所有冲突文件，保持原顺序。 */
export function getConflictedFiles(files: GitFileStatus[]): GitFileStatus[] {
  return files.filter((file) => isConflictFile(file));
}
