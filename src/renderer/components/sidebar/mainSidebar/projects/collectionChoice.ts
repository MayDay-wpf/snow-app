import type { WorkspaceDirectoryRecord } from "../../../../../preload";

/**
 * 「添加项目时同时加入合集」的合集选择值。
 *
 * 下拉的取值为：
 * - `""`：不加入任何合集（默认）
 * - `NEW_COLLECTION_CHOICE_VALUE`：就地新建一个合集，并把本次添加的项目放进去
 * - 其它字符串：已有的合集 id
 */
export const NEW_COLLECTION_CHOICE_VALUE = "__new_collection__";

/**
 * 一轮添加的合集归属：在「确认添加」的瞬间定格，等异步流程（后台克隆、SSH
 * 向导）真正产出目录时才消费。定格后与菜单里的选择解耦——克隆进行中重新
 * 打开「+」菜单不会让这次添加丢掉合集归属；不同来源各自持有槽位，互不覆盖。
 */
export type PendingCollectionAssignment = {
  /** 目标合集 id；就地新建合集时为 null */
  collectionId: string | null;
  /** 就地新建合集的名称；加入已有合集时为空字符串 */
  createName: string;
  /** 开始添加时的目录 id 快照，用于识别本次新增的目录 */
  knownIds: Set<string>;
  /**
   * 是否只能靠「目录列表出现新目录」来收尾（SSH 向导在 App 层完成添加，
   * 取消/失败与成功由向导回调通知，未回调时退回列表变化兜底）。本地目录 /
   * 新建项目 / 克隆都有明确的完成回调，必须走显式收尾，否则并发的后台克隆
   * 完成时会被误认成本轮目录。
   */
  awaitListChange: boolean;
  /** 归属来自合集右键「添加项目」的目标锁：消费后一并释放目标锁 */
  fromTarget: boolean;
};

/**
 * 找出本轮新出现的目录。
 *
 * 与开始添加时的 id 快照比对，取最后一个新增项（新目录追加在列表末尾）。
 * 快照缺失时视为没有新增，避免误把旧目录塞进合集；重复添加已有路径时
 * 同样没有任何新增项，返回 undefined（只清理归属，不产生副作用）。
 */
export const findNewlyAddedDirectory = (
  directories: WorkspaceDirectoryRecord[],
  knownIds: Set<string> | null,
): WorkspaceDirectoryRecord | undefined => {
  if (!knownIds) {
    return undefined;
  }
  for (let index = directories.length - 1; index >= 0; index -= 1) {
    const directory = directories[index];
    if (!knownIds.has(directory.directoryId)) {
      return directory;
    }
  }
  return undefined;
};
