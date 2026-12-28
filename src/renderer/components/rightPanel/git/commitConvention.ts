// Conventional Commits 提交信息校验（仅首行，不校验 body）。
const CONVENTIONAL_TYPES =
  "feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert";
const HEADER_PATTERN = new RegExp(
  `^(?:${CONVENTIONAL_TYPES})(\\([^()\\n]+\\))?!?: .+`,
);
const HEADER_MAX_LENGTH = 72;

/**
 * 返回提交信息不符合 Conventional Commits 规范时的中文提示；
 * 空消息或符合规范（且首行不超长）时返回 null。
 */
export function commitConventionHint(message: string): string | null {
  const trimmed = message.trim();
  if (!trimmed) {
    return null;
  }
  const header = trimmed.split(/\r?\n/)[0];
  const hints: string[] = [];
  if (!HEADER_PATTERN.test(header)) {
    hints.push(
      "提交信息不符合 Conventional Commits 规范：应为 type(scope): 描述（type 如 feat/fix/docs）",
    );
  }
  if (header.length > HEADER_MAX_LENGTH) {
    hints.push("首行建议不超过 72 个字符");
  }
  return hints.length > 0 ? hints.join("；") : null;
}
