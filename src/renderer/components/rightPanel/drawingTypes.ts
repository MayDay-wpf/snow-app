/**
 * 绘图工作台共享类型（单一事实来源）。
 *
 * 工作台的画布、图库历史、灯箱与单张保存链路都传递同一批图片数据，若各子组件
 * 各自声明一份结构相似但字段可选性不同的类型，函数参数的双变检查会互相不兼容
 * （典型的 `string | undefined` 与 `string` 冲突）。因此这里集中定义唯一的
 * 记录 / 画廊项类型，父组件与子组件一律引用本模块。
 */

import type { GeneratedImage } from "../mainContent/chatMessages/toolCalls/imagegenUtils";
import type { ComfyProgress } from "../../utils/comfyProgress";

/** 绑定提交时的工作流和请求数，切换模型或修改表单不影响正在运行的画布。 */
export type DrawingComfyRun = {
  count: number;
  progress?: ComfyProgress;
};

/** 图库历史记录（与 `listImageLibrary` 返回的记录同构）。 */
export type DrawingLibraryRecord = {
  id: string;
  relativePath: string;
  mimeType: string;
  prompt: string;
  createdAt: string;
  width?: number | null;
  height?: number | null;
  model?: string;
  provider?: string;
  snapshotId?: string | null;
  profileLabel?: string | null;
  profileRevision?: number | null;
  hasWorkflowSnapshot?: boolean;
};

/** 计算整数宽高对应的最简宽高比字符串（如 1792x1008 -> 16:9）。 */
export const formatImageAspectRatio = (
  width?: number | null,
  height?: number | null,
): string | null => {
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  const w = Math.round(width);
  const h = Math.round(height);
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(w, h);
  let rw = w / d;
  let rh = h / d;
  // 近似常见比例（如 1792x1008 -> 16:9，1344x768 -> 7:4 / 16:9）
  if (rw > 30 || rh > 30) {
    const ratio = w / h;
    const common: Array<[number, number]> = [
      [1, 1],
      [16, 9],
      [9, 16],
      [4, 3],
      [3, 4],
      [3, 2],
      [2, 3],
      [5, 4],
      [4, 5],
      [21, 9],
      [2, 1],
      [1, 2],
      [4, 1],
      [1, 4],
      [8, 1],
      [1, 8],
    ];
    let best: [number, number] | null = null;
    let bestDiff = 0.04;
    for (const candidate of common) {
      const diff = Math.abs(ratio - candidate[0] / candidate[1]);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = candidate;
      }
    }
    if (best) {
      return `${best[0]}:${best[1]}`;
    }
    return ratio >= 1 ? `${ratio.toFixed(1)}:1` : `1:${(1 / ratio).toFixed(1)}`;
  }
  return `${rw}:${rh}`;
};

/**
 * 画廊 / 灯箱统一展示项：本地图（data / 图库 path）+ 远程 URL。
 * `record` 为图库来源信息（生成结果已落盘时提供），灯箱据此展示提示词与时间。
 */
export type DrawingGalleryItem = {
  key: string;
  src: string;
  /** 本地图片路径（image/... 图库路径、upload/... 或绝对路径）：经 IPC 解析展示。 */
  path?: string;
  image?: GeneratedImage;
  record?: DrawingLibraryRecord;
  remoteUrl?: string;
};

/** 流式预览图项（imagegen `partial_image` chunk）。 */
export type StreamingImageItem = {
  index: number;
  mimeType: string;
  data: string;
};
