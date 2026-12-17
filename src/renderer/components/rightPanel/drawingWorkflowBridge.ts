type Tool = Window["snow"]["callMcpTool"];
// 旧 preload 没有这些入口时，本地生成必须失败，绝不改走通用 MCP。
type WorkbenchBridge = {
  callComfyWorkbench?: Tool;
  readComfyLayoutTemplate?: (
    channelId: string,
    model: string,
    workflowHash: string,
  ) => Promise<string>;
  readComfySnapshot?: (imageId: string) => Promise<string>;
  readComfySnapshotReferences?: (
    imageId: string,
    snapshotId: string,
  ) => Promise<string[]>;
  exportComfySnapshot?: (
    imageId: string,
  ) => Promise<"saved" | "canceled" | "failed">;
};
export const drawingBridge = () =>
  window.snow as Window["snow"] & WorkbenchBridge;

/** 与 native check_workbench_route 一致；ComfyUI 未配置 URL 时默认使用回环地址。 */
export function localWorkflow(channel?: {
  provider: string;
  baseUrl?: string;
}): boolean {
  if (channel?.provider !== "comfyui") return false;
  if (!channel.baseUrl?.trim()) return true;
  try {
    const { protocol, hostname } = new URL(channel.baseUrl);
    return (
      (protocol === "http:" || protocol === "https:") &&
      (hostname === "localhost" ||
        hostname === "[::1]" ||
        /^127(?:\.\d+){3}$/.test(hostname))
    );
  } catch {
    return false;
  }
}

export function drawingSubmitter(
  local: boolean,
  bridge: WorkbenchBridge & { callMcpTool: Tool },
): Tool | undefined {
  return local ? bridge.callComfyWorkbench : bridge.callMcpTool;
}
