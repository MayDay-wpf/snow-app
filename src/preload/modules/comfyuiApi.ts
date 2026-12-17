import { ipcRenderer } from "electron";
import { callComfyWorkbench } from "./mcpToolStream";

/** 工作台与本地 ComfyUI 设置。读取模板只接受已保存的绑定标识。 */
export const comfyuiApi = {
  callComfyWorkbench,
  readComfySnapshot: (imageId: string): Promise<string> =>
    ipcRenderer.invoke("comfyui:read-snapshot", imageId),
  readComfySnapshotReferences: (
    imageId: string,
    snapshotId: string,
  ): Promise<string[]> =>
    ipcRenderer.invoke("comfyui:read-snapshot-references", imageId, snapshotId),
  exportComfySnapshot: (
    imageId: string,
  ): Promise<"saved" | "canceled" | "failed"> =>
    ipcRenderer.invoke("comfyui:export-snapshot", imageId),
  readComfyLayoutTemplate: (
    channelId: string,
    model: string,
    workflowHash: string,
  ): Promise<string> =>
    ipcRenderer.invoke(
      "comfyui:read-layout-template",
      channelId,
      model,
      workflowHash,
    ),
  listComfyuiWorkflows: (baseUrl: string): Promise<string> =>
    ipcRenderer.invoke("comfyui:list-workflows", baseUrl),
  /** 只探测服务是否在线：请求 `/system_stats`，不读工作流。 */
  checkComfyuiService: (baseUrl: string): Promise<string> =>
    ipcRenderer.invoke("comfyui:check-service", baseUrl),
  convertComfyuiWorkflow: (baseUrl: string, name: string): Promise<string> =>
    ipcRenderer.invoke("comfyui:convert-workflow", baseUrl, name),
  describeComfyuiWorkflow: (
    path: string,
    baseUrl?: string,
    paramMapJson?: string,
    agentControlsJson?: string,
    taskContractJson?: string,
  ): Promise<string> =>
    ipcRenderer.invoke(
      "comfyui:describe-workflow",
      path,
      baseUrl,
      paramMapJson,
      agentControlsJson,
      taskContractJson,
    ),
};
