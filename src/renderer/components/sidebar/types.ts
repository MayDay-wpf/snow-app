import type { MainContentView } from "../mainContent/types";
import type { WorkspaceDirectoryRecord } from "../../../preload";

export type SidebarContentKey = "main" | "settings" | "explorer";

/**
 * 打开 SSH 连接向导的回调参数：取消/失败与成功时分别回调，
 * 用于清理或收尾一次性状态（如合集右键「添加项目」的归属）。
 */
export type SshWizardOptions = {
  onCanceled?: () => void;
  /** 向导添加目录成功后回调，参数为该目录的 directoryId */
  onCompleted?: (directoryId?: string) => void;
};

export type SidebarContentProps = {
  activeMainView: MainContentView;
  activeDirectory?: WorkspaceDirectoryRecord | null;
  onActiveDirectoryChange?: (
    directory: WorkspaceDirectoryRecord | null,
  ) => void;
  onSelectMainView: (view: MainContentView) => void;
  onSwitchContent: (content: SidebarContentKey) => void;
  onSwitchToExplorer?: (directoryId: string) => void;
  /** 打开 SSH 连接向导；onCanceled 在向导取消/失败时回调，onCompleted 在添加成功后回调。 */
  onOpenSshWizard?: (options?: SshWizardOptions) => void;
  /** 打开 SSH 连接向导编辑已有远程目录的连接信息。 */
  onEditSshConnection?: (directory: WorkspaceDirectoryRecord) => void;
  /** 在指定路径打开终端（本地路径或 ssh:// 路径）；不传时使用当前活动目录。 */
  onOpenTerminal?: (cwd?: string) => void;
  onOpenFile?: (
    filePath: string,
    fileName: string,
    isSsh?: boolean,
    sshSessionId?: string | null,
    focusLine?: number,
    sshWorkspaceRoot?: string,
    sshWorkspaceId?: string,
  ) => void;
};
