/** file:// URI → 本地路径；非 file 协议返回 null。 */
const fromFileUri = (value: string): string | null => {
  if (!/^file:\/\//i.test(value)) {
    return null;
  }
  try {
    const url = new URL(value);
    const decoded = decodeURIComponent(url.pathname);
    // Windows：file:///C:/... → C:/...
    return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return null;
  }
};

const isAbsoluteLocalPath = (value: string): boolean =>
  value.startsWith("/") ||
  value.startsWith("\\\\") ||
  /^[A-Za-z]:[\\/]/.test(value);

/** OSC 8 链接文本 → 本地路径；http(s) 等其他链接返回 null。 */
export const resolveTerminalLinkPath = (text: string): string | null => {
  const value = text.trim();
  if (!value) {
    return null;
  }
  const filePath = fromFileUri(value);
  if (filePath !== null) {
    return filePath;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return null;
  }
  return isAbsoluteLocalPath(value) ? value : null;
};
