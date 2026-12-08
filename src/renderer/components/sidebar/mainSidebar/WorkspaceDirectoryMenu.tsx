import {
  BookOpen,
  ChevronRight,
  CircleDot,
  Code2,
  Ellipsis,
  FileSearch,
  FolderMinus,
  FolderSymlink,
  Link2,
  Loader2,
  Pencil,
  ServerCog,
  Terminal,
  Trash2,
  Unlink,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useI18n } from "../../../i18n";
import type {
  IdeInfo,
  WorkspaceDirectoryDeleteOptions,
  WorkspaceDirectoryKind,
} from "../../../../preload";
import { ConfirmDialog } from "../../common/ConfirmDialog";
import { ShortcutHint } from "../../ShortcutHint";
import { FileManagerIcon } from "../../icons/fileManagerIcons";
import { IdeIcon } from "../../icons/ideIcons";
import { requestOpenRepoWiki } from "../../repoWiki/repoWikiNavigation";
import { rightPanelEvents } from "../../rightPanel/rightPanelEvents";
import {
  getFileManagerLabelKey,
  useOpenWithApps,
} from "../../../hooks/useOpenWithApps";
import { useMenuPosition } from "../../common/useMenuPosition";

type WorkspaceDirectoryMenuProps = {
  canDelete?: boolean;
  directoryPath?: string;
  /** 项目 id / 名称：用于打开仓库 Wiki */
  directoryId?: string;
  directoryName?: string;
  disabled?: boolean;
  /** 当前目录是否为活动目录（控制“设为活动目录”菜单项的显隐） */
  isActive?: boolean;
  onActivate?: () => void;
  kind?: WorkspaceDirectoryKind;
  onDelete: (options?: WorkspaceDirectoryDeleteOptions) => void;
  onOpenChange?: (isOpen: boolean) => void;
  /** 与其它目录关联成一个统一项目（非关联成员行入口） */
  onLinkProjects?: () => void;
  /** 关联成员行是否参与关联（true 显示「断连」，false 显示「加入关联」） */
  memberLinked?: boolean;
  /** 切换该成员是否参与关联：断连后仍留在合集里 */
  onToggleMemberLinked?: () => void;
  /** 从合集移出（关联成员行菜单项，非成员行不传） */
  onRemoveFromCollection?: () => void;
  onRename?: () => void;
  /** 编辑远程目录的连接（登录信息 / 端口 / 远程目录），仅 SSH 目录提供 */
  onEditConnection?: () => void;
  onShowDetails?: () => void;
  /** 查看该项目的迁移记录（含撤销入口） */
  onShowRelinkHistory?: () => void;
  /** 右键菜单锚点（光标位置）：非空时菜单以该点定位并保持打开 */
  contextMenuAnchor?: { x: number; y: number } | null;
  /** 右键菜单关闭回调（父组件用于清空锚点） */
  onContextMenuClose?: () => void;
};

const getIdeIcon = (ideId: string): React.JSX.Element => (
  <IdeIcon ideId={ideId} size={13} />
);

export function WorkspaceDirectoryMenu({
  canDelete = true,
  directoryPath,
  directoryId,
  directoryName,
  disabled,
  isActive = false,
  onActivate,
  kind,
  onDelete,
  onLinkProjects,
  memberLinked = false,
  onToggleMemberLinked,
  onOpenChange,
  onRemoveFromCollection,
  onRename,
  onEditConnection,
  onShowDetails,
  onShowRelinkHistory,
  contextMenuAnchor = null,
  onContextMenuClose,
}: WorkspaceDirectoryMenuProps): React.JSX.Element {
  const { t } = useI18n();
  const [isButtonOpen, setIsButtonOpen] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  // 删除本地目录是破坏性操作：默认不勾选，勾选后必须输入确认词才能提交。
  const [deleteLocalFiles, setDeleteLocalFiles] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const deleteConfirmKeyword = t("sidebar.deleteDirectoryLocalFilesKeyword", {
    defaultValue: "delete permanently",
  });
  const deleteConfirmMatched =
    !deleteLocalFiles ||
    deleteConfirmText.trim().toLocaleLowerCase() ===
      deleteConfirmKeyword.trim().toLocaleLowerCase();
  // 右键锚点存在时菜单即为打开状态
  const isOpen = isButtonOpen || contextMenuAnchor !== null;
  const [isOpenWithOpen, setIsOpenWithOpen] = useState(false);
  // 打开方式（系统文件管理器 / IDE）的共用数据源与错误通道。
  const {
    ides: installedIdes,
    isLoadingIdes,
    error: ideError,
    setError: setIdeError,
    ensureIdesLoaded,
  } = useOpenWithApps();
  const containerRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openWithItemRef = useRef<HTMLButtonElement>(null);
  const openWithPanelRef = useRef<HTMLDivElement>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onContextMenuCloseRef = useRef(onContextMenuClose);
  onContextMenuCloseRef.current = onContextMenuClose;
  const openWithCloseTimerRef = useRef<number | null>(null);

  // 鼠标从触发项移到二级菜单之间存在间隙，直接关闭会导致菜单闪烁。
  // 用短暂延时确认用户确实离开后再收起。
  const scheduleOpenWithClose = (): void => {
    if (openWithCloseTimerRef.current !== null) {
      window.clearTimeout(openWithCloseTimerRef.current);
    }
    openWithCloseTimerRef.current = window.setTimeout(() => {
      openWithCloseTimerRef.current = null;
      setIsOpenWithOpen(false);
    }, 150);
  };

  const cancelOpenWithClose = (): void => {
    if (openWithCloseTimerRef.current !== null) {
      window.clearTimeout(openWithCloseTimerRef.current);
      openWithCloseTimerRef.current = null;
    }
  };

  useEffect(
    () => () => {
      if (openWithCloseTimerRef.current !== null) {
        window.clearTimeout(openWithCloseTimerRef.current);
      }
    },
    [],
  );

  const { position: menuPosition } = useMenuPosition({
    isOpen,
    placement: "auto-up-down",
    triggerRef,
    panelRef: menuRef,
    anchorPoint: contextMenuAnchor,
  });

  const { position: openWithPosition } = useMenuPosition({
    isOpen: isOpenWithOpen,
    placement: "auto-left-right",
    triggerRef: openWithItemRef,
    panelRef: openWithPanelRef,
  });

  useEffect(() => {
    onOpenChangeRef.current?.(isOpen);
  }, [isOpen]);

  const canOpenWith = kind !== "ssh" && Boolean(directoryPath);
  // 只有本地目录才有可清理的磁盘目录；内置默认目录由 Rust 端拒绝。
  const canDeleteLocalFiles = kind !== "ssh" && Boolean(directoryPath);
  // SSH 目录不参与关联项目组：关联解析只聚合本地根目录。
  const canLinkProjects = kind !== "ssh" && Boolean(onLinkProjects);

  useEffect(() => {
    if (!isOpen || !canOpenWith) {
      return;
    }
    ensureIdesLoaded();
  }, [isOpen, canOpenWith, ensureIdesLoaded]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    // 关闭菜单：清空按钮态、右键锚点态与二级菜单态
    const closeMenu = (): void => {
      setIsButtonOpen(false);
      onContextMenuCloseRef.current?.();
      setShowConfirm(false);
      setIsOpenWithOpen(false);
    };

    const handleClickOutside = (event: MouseEvent): void => {
      // 右键按下不立即关闭：由 document 级 contextmenu 监听统一处理，
      // 允许在同一行上连续右键时直接重新定位菜单，避免闪烁。
      if (event.button === 2) {
        return;
      }

      const target = event.target as Node;

      if (
        (containerRef.current && containerRef.current.contains(target)) ||
        (menuRef.current && menuRef.current.contains(target)) ||
        // 二级菜单是独立 portal，不在外层菜单内部，需单独纳入内部判定，
        // 否则点击 IDE 项时 mousedown 会先关闭整个菜单导致点击失效
        (openWithPanelRef.current && openWithPanelRef.current.contains(target))
      ) {
        return;
      }

      closeMenu();
    };

    // 其它区域右键时关闭本菜单（目标行会自行打开自己的菜单）。
    // 注意：右键发生在同一目录行内任意位置（而非仅三点按钮）时，
    // 需要让本行自行重新定位菜单，因此用 closest(".workspace-directory-row")
    // 比较所在行，而不能只用 containerRef（它只包裹三点按钮）。
    const handleGlobalContextMenu = (event: MouseEvent): void => {
      const target = event.target as Node;

      const isSameRow =
        target instanceof Element &&
        containerRef.current instanceof Element &&
        containerRef.current.closest(".workspace-directory-row") !== null &&
        containerRef.current.closest(".workspace-directory-row") ===
          target.closest(".workspace-directory-row");

      if (
        (containerRef.current && containerRef.current.contains(target)) ||
        (menuRef.current && menuRef.current.contains(target)) ||
        isSameRow
      ) {
        return;
      }

      closeMenu();
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        closeMenu();
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("contextmenu", handleGlobalContextMenu);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("contextmenu", handleGlobalContextMenu);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  const handleToggle = (event: React.SyntheticEvent): void => {
    event.stopPropagation();
    event.preventDefault();
    // 点击 … 按钮切换按钮菜单；若右键菜单正打开则先清空锚点
    setIsButtonOpen((prev) => !prev);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setIsOpenWithOpen(false);
  };

  const handleActivateClick = (): void => {
    onActivate?.();
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
  };

  const handleShowRelinkHistoryClick = (): void => {
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setIsOpenWithOpen(false);
    onShowRelinkHistory?.();
  };

  const handleRenameClick = (): void => {
    onRename?.();
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
  };

  const handleEditConnectionClick = (): void => {
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setIsOpenWithOpen(false);
    onEditConnection?.();
  };

  const handleDeleteClick = (): void => {
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setDeleteLocalFiles(false);
    setDeleteConfirmText("");
    setShowConfirm(true);
    setIsOpenWithOpen(false);
  };

  const handleShowDetailsClick = (): void => {
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setIsOpenWithOpen(false);
    onShowDetails?.();
  };

  const handleOpenTerminalClick = (): void => {
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setIsOpenWithOpen(false);
    if (!directoryPath) {
      return;
    }
    // 空命令只新建终端 tab；SSH 目录的 ssh:// 路径由 ptyManager 解析
    rightPanelEvents.emit("open-terminal-command", {
      cwd: directoryPath,
      command: "",
    });
  };

  const handleOpenWikiClick = (): void => {
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setIsOpenWithOpen(false);
    if (!directoryPath) {
      return;
    }
    requestOpenRepoWiki({
      directoryId: directoryId ?? "",
      path: directoryPath,
      name:
        directoryName?.trim() ||
        directoryPath.split(/[\\/]/).filter(Boolean).pop() ||
        directoryPath,
    });
  };

  // 删除回调只在确认词匹配后触发，避免勾选本地目录后误删。
  const finishDelete = (options?: WorkspaceDirectoryDeleteOptions): void => {
    onDelete(options);
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setDeleteLocalFiles(false);
    setDeleteConfirmText("");
    setIsOpenWithOpen(false);
  };

  const handleDeleteConfirm = (): void => {
    if (deleteLocalFiles && canDeleteLocalFiles) {
      if (!deleteConfirmMatched) {
        return;
      }
      finishDelete({ deleteLocalFiles: true });
      return;
    }
    finishDelete();
  };

  const handleDeleteConfirmKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ): void => {
    // 中文输入法回车用于选词，不能当作提交。
    if (event.nativeEvent.isComposing || event.key !== "Enter") {
      return;
    }
    event.preventDefault();
    handleDeleteConfirm();
  };

  const handleDeleteCancel = (): void => {
    setShowConfirm(false);
    setDeleteLocalFiles(false);
    setDeleteConfirmText("");
  };

  const handleOpenWithToggle = (event: React.SyntheticEvent): void => {
    event.stopPropagation();
    event.preventDefault();
    setIsOpenWithOpen((prev) => !prev);
  };

  const handleOpenInIde = (ide: IdeInfo): void => {
    if (!directoryPath) {
      return;
    }
    void window.snow.openInIde(ide.id, directoryPath).catch((error) => {
      // 打开失败时重新展开二级菜单，让用户能看到具体错误
      setIdeError(
        error instanceof Error
          ? error.message
          : t("sidebar.openInIdeError", {
              defaultValue: "Failed to open project in IDE",
            }),
      );
      setIsOpenWithOpen(true);
    });
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setIsOpenWithOpen(false);
  };

  // macOS 显示“访达”，Windows 显示“资源管理器”，其余平台显示“文件管理器”
  const fileManagerLabelKey = getFileManagerLabelKey();

  const handleOpenInFileManager = (): void => {
    if (!directoryPath) {
      return;
    }
    void window.snow.showItemInFolder(directoryPath).catch((error) => {
      setIdeError(
        error instanceof Error
          ? error.message
          : t("sidebar.openInFileManagerError", {
              defaultValue: "Failed to open in file manager",
            }),
      );
      setIsOpenWithOpen(true);
    });
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(false);
    setIsOpenWithOpen(false);
  };

  const renderOpenWithItems = (): React.JSX.Element => (
    <>
      <button
        type="button"
        className="workspace-directory-menu-item"
        onClick={handleOpenInFileManager}
        role="menuitem"
      >
        <FileManagerIcon size={13} />
        <span>
          {t(fileManagerLabelKey, {
            defaultValue: "Open in Explorer",
          })}
        </span>
      </button>
      {isLoadingIdes ? (
        <div className="workspace-directory-menu-submenu-status">
          <Loader2 className="spin" size={12} />
          <span>
            {t("sidebar.openWithLoading", {
              defaultValue: "Detecting installed IDEs...",
            })}
          </span>
        </div>
      ) : installedIdes.length === 0 ? (
        <div className="workspace-directory-menu-submenu-status">
          <span>
            {t("sidebar.openWithEmpty", {
              defaultValue: "No installed IDEs detected",
            })}
          </span>
        </div>
      ) : (
        installedIdes.map((ide) => (
          <button
            key={ide.id}
            type="button"
            className="workspace-directory-menu-item"
            onClick={() => handleOpenInIde(ide)}
            role="menuitem"
            title={ide.executable}
          >
            {getIdeIcon(ide.id)}
            <span>{ide.name}</span>
          </button>
        ))
      )}
      {ideError ? (
        <div className="workspace-directory-menu-submenu-status error">
          <span>{ideError}</span>
        </div>
      ) : null}
    </>
  );

  return (
    <>
      <span className="workspace-directory-actions-wrapper" ref={containerRef}>
        <span
          aria-expanded={isOpen}
          aria-haspopup="menu"
          className="workspace-directory-actions"
          onClick={handleToggle}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              handleToggle(event);
            }
          }}
          ref={triggerRef}
          role="button"
          tabIndex={0}
        >
          <Ellipsis size={14} />
        </span>
        {isOpen
          ? createPortal(
              <div
                ref={menuRef}
                className="workspace-directory-menu"
                style={
                  menuPosition
                    ? { top: menuPosition.top, left: menuPosition.left }
                    : undefined
                }
                role="menu"
              >
                {!isActive ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={handleActivateClick}
                    role="menuitem"
                  >
                    <CircleDot size={13} />
                    <span>
                      {t("sidebar.directoryActionActivate", {
                        defaultValue: "Set as active",
                      })}
                    </span>
                  </button>
                ) : null}
                {canOpenWith ? (
                  <span
                    className="workspace-directory-menu-submenu-trigger"
                    onMouseEnter={() => {
                      cancelOpenWithClose();
                      setIsOpenWithOpen(true);
                    }}
                    onMouseLeave={scheduleOpenWithClose}
                  >
                    <button
                      ref={openWithItemRef}
                      type="button"
                      className="workspace-directory-menu-item"
                      aria-expanded={isOpenWithOpen}
                      aria-haspopup="menu"
                      onClick={handleOpenWithToggle}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          handleOpenWithToggle(event);
                        }
                      }}
                      role="menuitem"
                    >
                      <Code2 size={13} />
                      <span>
                        {t("sidebar.openWith", {
                          defaultValue: "Open with",
                        })}
                      </span>
                      <ChevronRight
                        size={12}
                        className="workspace-directory-menu-item-chevron"
                      />
                    </button>
                    {isOpenWithOpen
                      ? createPortal(
                          <div
                            ref={openWithPanelRef}
                            className="workspace-directory-menu workspace-directory-menu-submenu"
                            style={
                              openWithPosition
                                ? {
                                    top: openWithPosition.top,
                                    left: openWithPosition.left,
                                  }
                                : undefined
                            }
                            role="menu"
                            onMouseEnter={() => {
                              cancelOpenWithClose();
                              setIsOpenWithOpen(true);
                            }}
                            onMouseLeave={scheduleOpenWithClose}
                          >
                            {renderOpenWithItems()}
                          </div>,
                          document.body,
                        )
                      : null}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="workspace-directory-menu-item"
                  onClick={handleShowDetailsClick}
                  role="menuitem"
                >
                  <FileSearch size={13} />
                  <span>
                    {t("sidebar.directoryDetails", {
                      defaultValue: "Browse files",
                    })}
                  </span>
                  <ShortcutHint action="openProjectExplorer" />
                </button>
                {directoryPath ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={handleOpenTerminalClick}
                    role="menuitem"
                  >
                    <Terminal size={13} />
                    <span>
                      {t("sidebar.explorerOpenInTerminal", {
                        defaultValue: "Open in Terminal",
                      })}
                    </span>
                  </button>
                ) : null}
                {canOpenWith ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={handleOpenWikiClick}
                    role="menuitem"
                  >
                    <BookOpen size={13} />
                    <span>
                      {t("sidebar.repoWiki", {
                        defaultValue: "Repo Wiki",
                      })}
                    </span>
                  </button>
                ) : null}
                {onShowRelinkHistory ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={handleShowRelinkHistoryClick}
                    role="menuitem"
                  >
                    <FolderSymlink size={13} />
                    <span>
                      {t("sidebar.directoryMigrate", {
                        defaultValue: "Migrate",
                      })}
                    </span>
                  </button>
                ) : null}
                {onRename ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={handleRenameClick}
                    role="menuitem"
                  >
                    <Pencil size={13} />
                    <span>
                      {t("sidebar.directoryActionRename", {
                        defaultValue: "Rename",
                      })}
                    </span>
                  </button>
                ) : null}
                {kind === "ssh" && onEditConnection ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={handleEditConnectionClick}
                    role="menuitem"
                  >
                    <ServerCog size={13} />
                    <span>
                      {t("sidebar.directoryActionEditConnection", {
                        defaultValue: "Edit connection",
                      })}
                    </span>
                  </button>
                ) : null}
                {canLinkProjects ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={() => {
                      setIsButtonOpen(false);
                      onContextMenuCloseRef.current?.();
                      setShowConfirm(false);
                      setIsOpenWithOpen(false);
                      onLinkProjects?.();
                    }}
                    role="menuitem"
                  >
                    <Link2 size={13} />
                    <span>
                      {t("sidebar.linkProjects", {
                        defaultValue: "Link projects…",
                      })}
                    </span>
                  </button>
                ) : null}
                {onToggleMemberLinked ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={() => {
                      setIsButtonOpen(false);
                      onContextMenuCloseRef.current?.();
                      setShowConfirm(false);
                      setIsOpenWithOpen(false);
                      onToggleMemberLinked();
                    }}
                    role="menuitem"
                  >
                    {memberLinked ? <Unlink size={13} /> : <Link2 size={13} />}
                    <span>
                      {memberLinked
                        ? t("sidebar.memberUnlink", {
                            defaultValue: "Unlink (keep in collection)",
                          })
                        : t("sidebar.memberLink", {
                            defaultValue: "Link to the project group",
                          })}
                    </span>
                  </button>
                ) : null}
                {onRemoveFromCollection ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item"
                    onClick={() => {
                      setIsButtonOpen(false);
                      onContextMenuCloseRef.current?.();
                      setShowConfirm(false);
                      setIsOpenWithOpen(false);
                      onRemoveFromCollection();
                    }}
                    role="menuitem"
                  >
                    <FolderMinus size={13} />
                    <span>
                      {t("sidebar.removeFromCollection", {
                        defaultValue: "Remove from collection",
                      })}
                    </span>
                  </button>
                ) : null}
                {canDelete ? (
                  <button
                    type="button"
                    className="workspace-directory-menu-item danger"
                    disabled={disabled}
                    onClick={handleDeleteClick}
                    role="menuitem"
                  >
                    <Trash2 size={13} />
                    <span>
                      {t("sidebar.deleteDirectory", {
                        defaultValue: "Delete",
                      })}
                    </span>
                  </button>
                ) : null}
              </div>,
              document.body,
            )
          : null}
      </span>
      <ConfirmDialog
        cancelLabel={t("common.cancel", { defaultValue: "Cancel" })}
        confirmDisabled={
          deleteLocalFiles && canDeleteLocalFiles && !deleteConfirmMatched
        }
        confirmLabel={
          deleteLocalFiles && canDeleteLocalFiles
            ? t("sidebar.deleteDirectoryLocalFilesConfirm", {
                defaultValue: "Delete permanently",
              })
            : t("sidebar.deleteDirectory", { defaultValue: "Delete" })
        }
        message={t("sidebar.directoryDeleteConfirm", {
          defaultValue: "Are you sure you want to delete this directory?",
        })}
        onCancel={handleDeleteCancel}
        onConfirm={handleDeleteConfirm}
        open={showConfirm}
        title={t("sidebar.deleteDirectoryTitle", {
          defaultValue: "Delete directory",
        })}
        variant="danger"
      >
        {canDeleteLocalFiles ? (
          <>
            <label className="confirm-dialog-check danger">
              <input
                checked={deleteLocalFiles}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setDeleteLocalFiles(checked);
                  if (!checked) {
                    setDeleteConfirmText("");
                  }
                }}
                type="checkbox"
              />
              <span>
                {t("sidebar.deleteDirectoryLocalFiles", {
                  defaultValue: "Also delete the local folder",
                })}
                <span className="confirm-dialog-check-hint">
                  {t("sidebar.deleteDirectoryLocalFilesHint", {
                    defaultValue:
                      "Deletes the project files on disk. This cannot be undone.",
                  })}
                </span>
              </span>
            </label>
            {deleteLocalFiles ? (
              <div className="confirm-dialog-confirm-input">
                <p>
                  {t("sidebar.deleteDirectoryLocalFilesMessage", {
                    defaultValue:
                      "This permanently deletes {{path}} and everything inside it, and cannot be undone.",
                    values: { path: directoryPath ?? "" },
                  })}
                </p>
                <input
                  autoFocus
                  onChange={(event) => setDeleteConfirmText(event.target.value)}
                  onKeyDown={handleDeleteConfirmKeyDown}
                  placeholder={deleteConfirmKeyword}
                  spellCheck={false}
                  type="text"
                  value={deleteConfirmText}
                />
                <span className="confirm-dialog-check-hint">
                  {t("sidebar.deleteDirectoryLocalFilesInputHint", {
                    defaultValue:
                      'Type "{{keyword}}" to confirm permanent deletion',
                    values: { keyword: deleteConfirmKeyword },
                  })}
                </span>
              </div>
            ) : null}
          </>
        ) : null}
      </ConfirmDialog>
    </>
  );
}
