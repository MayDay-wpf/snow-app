export const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, `'"'"'`)}'`;

// SFTP 保留 /E:/；仅在执行命令的远端 Shell 中选择挂载前缀。
export const quoteRemoteShellPath = (path: string): string => {
  const match = /^\/?([A-Za-z]):(?=[/\\]|$)/.exec(path);
  if (!match) return shellQuote(path);

  const drive = match[1].toLowerCase();
  const suffix = path.slice(match[0].length).replace(/\\/g, "/");
  const prefix = [
    'case "${OSTYPE:-$(uname -s 2>/dev/null)}" in',
    `(msys*|mingw*|MSYS*|MINGW*) printf '/${drive}' ;;`,
    // Git Bash 也可能报告 cygwin，按远端实际挂载的盘符选择前缀。
    `(cygwin*|CYGWIN*)`,
    `if [ -d /${drive} ] && [ ! -d /cygdrive/${drive} ]; then`,
    `printf '/${drive}';`,
    `else printf '/cygdrive/${drive}'; fi ;;`,
    `(*) printf %s ${shellQuote(match[0])} ;;`,
    "esac",
  ].join(" ");
  return `"$(${prefix})"${shellQuote(suffix)}`;
};
