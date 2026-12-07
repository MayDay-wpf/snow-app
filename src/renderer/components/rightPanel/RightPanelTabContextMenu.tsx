import {
  ChevronsLeft,
  ChevronsRight,
  CircleAlert,
  Code2,
  Copy,
  CopyX,
  ExternalLink,
  FolderOpen,
  Gauge,
  Globe,
  Loader2,
  MonitorUp,
  Paintbrush,
  Plus,
  Puzzle,
  Terminal,
  Undo2,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { useOpenWithApps } from "../../hooks/useOpenWithApps";
import { ContextMenu, type ContextMenuItem } from "../common/ContextMenu";
import { IdeIcon } from "../icons/ideIcons";

type RightPanelTabContextMenuProps = {
  /** 右键时的鼠标坐标（viewport 坐标）。 */
  x: number;
  y: number;
  /** 该 tab 是否允许关闭（Git 固定 tab 不可关闭）。 */
  isClosable: boolean;
  /** 关闭其他标签页（目标 tab 之外存在其他可关闭 tab 时提供）。 */
  onCloseOthers?: () => void;
  /** 关闭右侧标签页（目标 tab 右侧存在可关闭 tab 时提供）。 */
  onCloseToRight?: () => void;
  /** 关闭左侧标签页（目标 tab 左侧存在可关闭 tab 时提供）。 */
  onCloseToLeft?: () => void;
  /** 关闭所有标签页（tab 栏空白处右键，或存在可关闭 tab 时提供）。 */
  onCloseAllTabs?: () => void;
  /** 在新窗口中打开该 tab（所有类型通用，弹出为独立面板窗口）。 */
  onOpenInNewWindow?: () => void;
  /** 独立面板窗口专属：把该 tab 移回主窗口。 */
  onReturnToMain?: () => void;
  onOpenInLocalBrowser?: () => void;
  localBrowserUrl?: string;
  onNewTerminal: () => void;
  onNewBrowser: () => void;
  onNewDrawing: () => void;
  onNewTasks: () => void;
  /** 已启用插件的声明式面板入口，统一收进“插件”二级菜单。 */
  pluginItems?: ContextMenuItem[];
  /** 文件类 tab 的目标：远程（SSH）路径只提供复制路径，不做系统打开。 */
  fileTarget?: { path: string; isSsh: boolean } | null;
  onCloseTab: () => void;
  onClose: () => void;
};

/**
 * 右侧面板 tab 的右键菜单，按「新建 / 打开方式 / 插件 / 关闭」分四组，
 * 其中新建、插件、关闭收进二级菜单（方向按可用空间自适应，
 * 关闭项仅一个时直接平铺）。文件类 tab 额外提供系统默认应用打开、
 * 在文件管理器中显示与复制路径；「打开方式」二级菜单合并已安装 IDE
 * 以及新窗口 / 本地浏览器入口，主菜单不再出现两个同名分组。
 * 定位在鼠标点击处，越界时自动收进视口；点击外部或按 Esc 关闭。
 */
export function RightPanelTabContextMenu({
  x,
  y,
  isClosable,
  onCloseOthers,
  onCloseToRight,
  onCloseToLeft,
  onCloseAllTabs,
  onOpenInNewWindow,
  onReturnToMain,
  onOpenInLocalBrowser,
  localBrowserUrl,
  onNewTerminal,
  onNewBrowser,
  onNewDrawing,
  onNewTasks,
  pluginItems = [],
  fileTarget,
  onCloseTab,
  onClose,
}: RightPanelTabContextMenuProps): React.JSX.Element {
  const { t } = useI18n();

  // 文件操作复用「打开方式」的共用数据源（IDE 探测在菜单打开时触发一次）。
  const {
    ides,
    isLoadingIdes,
    error: idesError,
    ensureIdesLoaded,
  } = useOpenWithApps();
  const [fileError, setFileError] = useState<string | null>(null);
  const filePath = fileTarget?.path ?? "";
  const canUseSystemOpen = Boolean(filePath) && !fileTarget?.isSsh;

  useEffect(() => {
    if (canUseSystemOpen) {
      ensureIdesLoaded();
    }
  }, [canUseSystemOpen, ensureIdesLoaded]);

  const handleOpenWithSystemApp = (): void => {
    setFileError(null);
    void window.snow
      .openPathWithSystemApp(filePath)
      .then((message) => {
        if (message) {
          setFileError(message);
          return;
        }
        onClose();
      })
      .catch(() => {
        setFileError(
          t("sidebar.openWithSystemAppError", {
            defaultValue: "Failed to open with the system default app",
          }),
        );
      });
  };

  const handleShowInFolder = (): void => {
    onClose();
    void window.snow.showItemInFolder(filePath).catch(() => {
      // 路径已被删除等情况下静默忽略。
    });
  };

  const handleCopyPath = (): void => {
    onClose();
    void window.snow.writeClipboardText(filePath).catch(() => {
      // 剪贴板写入失败时静默忽略。
    });
  };

  const handleOpenInIde = (ideId: string): void => {
    setFileError(null);
    void window.snow
      .openInIde(ideId, filePath)
      .then(() => onClose())
      .catch((cause: unknown) => {
        setFileError(
          cause instanceof Error
            ? cause.message
            : t("sidebar.openInIdeError", {
                defaultValue: "Failed to open in IDE",
              }),
        );
      });
  };

  // 打开方式二级菜单：系统默认应用单列，这里只放已安装 IDE。
  const openWithChildren: ContextMenuItem[] = [];
  if (isLoadingIdes) {
    openWithChildren.push({
      id: "ides-loading",
      label: t("sidebar.openWithLoading", {
        defaultValue: "Detecting installed IDEs...",
      }),
      icon: <Loader2 className="spin" size={13} />,
      disabled: true,
    });
  } else if (ides.length === 0) {
    openWithChildren.push({
      id: "ides-empty",
      label: t("sidebar.openWithEmpty", {
        defaultValue: "No installed IDEs detected",
      }),
      disabled: true,
    });
  } else {
    openWithChildren.push(
      ...ides.map((ide): ContextMenuItem => ({
        id: `ide-${ide.id}`,
        label: ide.name,
        title: ide.executable,
        icon: <IdeIcon ideId={ide.id} size={13} />,
        onClick: () => handleOpenInIde(ide.id),
      })),
    );
  }
  if (idesError) {
    openWithChildren.push({
      id: "ides-error",
      label: idesError,
      disabled: true,
      danger: true,
    });
  }

  // 窗口 / 浏览器类打开动作：本地文件 tab 会并入“打开方式”子菜单，
  // 避免主菜单里出现两个“打开方式”。
  const withGroupLabel = (
    group: ContextMenuItem[],
    label: string,
  ): ContextMenuItem[] =>
    group.map((item, index) =>
      index === 0 ? { ...item, separator: true, separatorLabel: label } : item,
    );

  const windowItems: ContextMenuItem[] = [];
  // 通用：在新窗口中打开（弹出为独立面板窗口；打开成功后原 tab 移出）。
  if (onOpenInNewWindow) {
    windowItems.push({
      id: "open-in-new-window",
      label: t("rightPanel.openInNewWindow", {
        defaultValue: "Open in new window",
      }),
      icon: <ExternalLink size={13} strokeWidth={1.8} />,
      onClick: onOpenInNewWindow,
    });
  }
  // 独立面板窗口专属：把 tab 移回主窗口。
  if (onReturnToMain) {
    windowItems.push({
      id: "return-to-main",
      label: t("rightPanel.returnToMainWindow", {
        defaultValue: "Return to main window",
      }),
      icon: <Undo2 size={13} strokeWidth={1.8} />,
      onClick: onReturnToMain,
    });
  }
  if (onOpenInLocalBrowser) {
    windowItems.push({
      id: "open-in-local-browser",
      label: t("rightPanel.openInLocalBrowser", {
        defaultValue: "Open in local browser",
      }),
      icon: <MonitorUp size={13} strokeWidth={1.8} />,
      disabled: !localBrowserUrl,
      onClick: onOpenInLocalBrowser,
    });
  }

  // “打开方式”：已安装 IDE +（本地文件）窗口 / 本地浏览器，中间以分隔线隔开。
  const mergedOpenWithChildren: ContextMenuItem[] = [
    ...openWithChildren,
    ...windowItems.map((item, index) =>
      index === 0 ? { ...item, separator: true } : item,
    ),
  ];

  // 文件类 tab 的系统操作（与资源管理器文件右键菜单保持一致）。
  const fileItems: ContextMenuItem[] = [];
  if (filePath) {
    if (canUseSystemOpen) {
      fileItems.push({
        id: "file-open-with-system-app",
        label: t("sidebar.explorerOpenWithSystemApp", {
          defaultValue: "Open with System Default App",
        }),
        icon: <ExternalLink size={13} strokeWidth={1.8} />,
        onClick: handleOpenWithSystemApp,
      });
      fileItems.push({
        id: "file-show-in-folder",
        label: t("sidebar.explorerShowInFolder", {
          defaultValue: "Show in System File Manager",
        }),
        icon: <FolderOpen size={13} strokeWidth={1.8} />,
        onClick: handleShowInFolder,
      });
    }
    fileItems.push({
      id: "file-copy-path",
      label: t("sidebar.explorerCopyPath", { defaultValue: "Copy Path" }),
      icon: <Copy size={13} strokeWidth={1.8} />,
      onClick: handleCopyPath,
    });
    if (canUseSystemOpen) {
      fileItems.push({
        id: "file-open-with",
        label: t("sidebar.openWith", { defaultValue: "Open with" }),
        icon: <Code2 size={13} strokeWidth={1.8} />,
        children: mergedOpenWithChildren,
      });
    }
    if (fileError) {
      fileItems.push({
        id: "file-action-error",
        label: fileError,
        icon: <CircleAlert size={13} strokeWidth={1.8} />,
        disabled: true,
        danger: true,
      });
    }
  }

  // 新建类操作收进“新建”二级菜单。
  const newItems: ContextMenuItem[] = [
    {
      id: "new-terminal",
      label: t("rightPanel.tabContextNewTerminal", {
        defaultValue: "New Terminal",
      }),
      icon: <Terminal size={13} strokeWidth={1.8} />,
      onClick: onNewTerminal,
    },
    {
      id: "new-browser",
      label: t("rightPanel.tabContextNewBrowser", {
        defaultValue: "New Browser",
      }),
      icon: <Globe size={13} strokeWidth={1.8} />,
      onClick: onNewBrowser,
    },
    {
      id: "new-drawing",
      label: t("rightPanel.tabContextNewDrawing", {
        defaultValue: "New Drawing",
      }),
      icon: <Paintbrush size={13} strokeWidth={1.8} />,
      onClick: onNewDrawing,
    },
    {
      id: "new-tasks",
      label: t("rightPanel.tabContextNewTasks", {
        defaultValue: "Task manager",
      }),
      icon: <Gauge size={13} strokeWidth={1.8} />,
      onClick: onNewTasks,
    },
  ];

  const baseItems: ContextMenuItem[] = [
    {
      id: "new-submenu",
      label: t("rightPanel.tabContextGroupNew", { defaultValue: "New" }),
      icon: <Plus size={13} strokeWidth={1.8} />,
      children: newItems,
    },
  ];

  // 文件类 tab 的系统操作放在最前，其后以分隔线接新建分组；
  // 本地文件的窗口 / 浏览器动作已并入“打开方式”，不再单独成组。
  const items: ContextMenuItem[] = [
    ...fileItems,
    ...(fileItems.length
      ? baseItems.map((item) => ({ ...item, separator: true }))
      : baseItems),
    ...(canUseSystemOpen
      ? []
      : withGroupLabel(
          windowItems,
          t("rightPanel.tabContextGroupOpen", { defaultValue: "Open in" }),
        )),
  ];

  // 插件声明式面板收进二级菜单，避免入口过多撑长主菜单。
  if (pluginItems.length > 0) {
    items.push({
      id: "open-plugin-panel",
      label: t("rightPanel.tabContextGroupPlugins", {
        defaultValue: "Plugins",
      }),
      icon: <Puzzle size={13} strokeWidth={1.8} />,
      children: pluginItems,
      separator: true,
    });
  }

  // 关闭类操作收进“关闭”二级菜单，按 VS Code 习惯排序：
  // 关闭标签页 → 关闭其他 → 关闭右侧 → 关闭左侧 → 关闭所有。
  const closeItems: ContextMenuItem[] = [];
  if (isClosable) {
    closeItems.push({
      id: "close-tab",
      label: t("rightPanel.closeTab", { defaultValue: "Close tab" }),
      icon: <X size={13} strokeWidth={1.8} />,
      onClick: onCloseTab,
    });
  }
  if (onCloseOthers) {
    closeItems.push({
      id: "close-others",
      label: t("rightPanel.closeOtherTabs", {
        defaultValue: "Close other tabs",
      }),
      icon: <CopyX size={13} strokeWidth={1.8} />,
      onClick: onCloseOthers,
    });
  }
  if (onCloseToRight) {
    closeItems.push({
      id: "close-to-right",
      label: t("rightPanel.closeTabsToRight", {
        defaultValue: "Close tabs to the right",
      }),
      icon: <ChevronsRight size={13} strokeWidth={1.8} />,
      onClick: onCloseToRight,
    });
  }
  if (onCloseToLeft) {
    closeItems.push({
      id: "close-to-left",
      label: t("rightPanel.closeTabsToLeft", {
        defaultValue: "Close tabs to the left",
      }),
      icon: <ChevronsLeft size={13} strokeWidth={1.8} />,
      onClick: onCloseToLeft,
    });
  }
  if (onCloseAllTabs) {
    closeItems.push({
      id: "close-all-tabs",
      label: t("rightPanel.closeAllTabs", { defaultValue: "Close all tabs" }),
      icon: <XCircle size={13} strokeWidth={1.8} />,
      onClick: onCloseAllTabs,
    });
  }

  // 仅一项时直接平铺（如空白处右键只有“关闭所有”），避免多一层无意义子菜单。
  const footerItems: ContextMenuItem[] =
    closeItems.length > 1
      ? [
          {
            id: "close-tabs",
            label: t("rightPanel.tabContextGroupClose", {
              defaultValue: "Close",
            }),
            icon: <X size={13} strokeWidth={1.8} />,
            children: closeItems,
          },
        ]
      : closeItems;

  return (
    <ContextMenu
      x={x}
      y={y}
      items={items}
      footerItems={footerItems}
      onClose={onClose}
    />
  );
}
