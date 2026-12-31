import {
  Ellipsis,
  Pin,
  PinOff,
  Pencil,
  Trash2,
  Share,
  ChevronRight,
  ChevronLeft,
  ListChecks,
  Archive,
  GitFork,
  Copy,
  ExternalLink,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useI18n } from "../../../i18n";
import { getFileTypeIcon } from "../../../utils/fileIcons";
import { ChatDeleteConfirmDialog } from "./ChatDeleteConfirmDialog";
import { useMenuPosition } from "../../common/useMenuPosition";

export type ExportFormat = "markdown" | "html" | "json" | "csv";

type ChatItemMenuProps = {
  conversationId: string;
  isPinned: boolean;
  onPin: () => void;
  onRename: () => void;
  /** 确认删除；deleteImages=true 同时级联删除图库图片，deleteMemories=true 同时删除该会话保存的项目记忆 */
  onDelete: (deleteImages: boolean, deleteMemories: boolean) => void;
  /** 删除进行中：确认框保持打开并显示 loading */
  isDeleting?: boolean;
  onExport: (format: ExportFormat) => void;
  /** 创建分支会话（复制整个会话到新的分支） */
  onFork?: () => void;
  /** 在新窗口中打开会话（仅对空闲会话展示菜单，运行中的会话不提供） */
  onOpenInNewWindow?: () => void;
  /** 归档会话（置顶会话不提供归档入口，由父组件控制不传入） */
  onArchive?: () => void;
  onEnterMultiSelect?: () => void;
  onOpenChange?: (isOpen: boolean) => void;
  /** 右键菜单锚点（光标位置）：非空时菜单以该点定位并保持打开 */
  contextMenuAnchor?: { x: number; y: number } | null;
  /** 右键菜单关闭回调（父组件用于清空锚点） */
  onContextMenuClose?: () => void;
};

export function ChatItemMenu({
  conversationId,
  isPinned,
  onPin,
  onRename,
  onDelete,
  onExport,
  onFork,
  onOpenInNewWindow,
  onArchive,
  isDeleting = false,
  onEnterMultiSelect,
  onOpenChange,
  contextMenuAnchor = null,
  onContextMenuClose,
}: ChatItemMenuProps): React.JSX.Element {
  const { t } = useI18n();
  const [isButtonOpen, setIsButtonOpen] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [showExport, setShowExport] = useState(false);
  // 删除会话确认：该会话引用的图库图片数（null = 未查询），
  // 以及用户是否选择级联删除图片
  const [imagesCount, setImagesCount] = useState<number | null>(null);
  const [deleteImages, setDeleteImages] = useState(false);
  // 该会话保存的项目记忆数（null = 未查询），以及用户是否选择连带删除
  // 记忆（默认不勾选 = 保留记忆）
  const [memoriesCount, setMemoriesCount] = useState<number | null>(null);
  const [deleteMemories, setDeleteMemories] = useState(false);
  // 已点击确认删除：确认框保持打开，删除完成（isDeleting 回到 false）后自动关闭
  const [hasConfirmed, setHasConfirmed] = useState(false);
  // 右键锚点存在时菜单即为打开状态
  const isOpen = isButtonOpen || contextMenuAnchor !== null;
  const containerRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const exportPanelRef = useRef<HTMLDivElement>(null);
  const exportTriggerRef = useRef<HTMLButtonElement>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onContextMenuCloseRef = useRef(onContextMenuClose);
  onContextMenuCloseRef.current = onContextMenuClose;

  const showExportRef = useRef(showExport);
  showExportRef.current = showExport;

  const { position: menuPosition } = useMenuPosition({
    isOpen,
    placement: "auto-up-down",
    triggerRef,
    panelRef: menuRef,
    anchorPoint: contextMenuAnchor,
    onReposition: () => {
      if (showExportRef.current) {
        updateExportPositionRef.current?.();
      }
    },
  });

  const { position: exportPosition, updatePosition: updateExportPosition } =
    useMenuPosition({
      isOpen: isOpen && showExport,
      placement: "auto-left-right",
      triggerRef: exportTriggerRef,
      panelRef: exportPanelRef,
      observeRefs: [menuRef],
    });

  const updateExportPositionRef = useRef(updateExportPosition);
  updateExportPositionRef.current = updateExportPosition;

  // 导出二级菜单悬停展开：离开触发器或面板后延迟收起，留出跨过间隙移入面板的时间
  const exportCloseTimerRef = useRef<number | null>(null);

  const clearExportCloseTimer = (): void => {
    if (exportCloseTimerRef.current !== null) {
      window.clearTimeout(exportCloseTimerRef.current);
      exportCloseTimerRef.current = null;
    }
  };

  const handleExportEnter = (): void => {
    clearExportCloseTimer();
    setShowConfirm(false);
    setShowExport(true);
  };

  const handleExportLeave = (): void => {
    clearExportCloseTimer();
    exportCloseTimerRef.current = window.setTimeout(() => {
      exportCloseTimerRef.current = null;
      setShowExport(false);
    }, 150);
  };

  useEffect(
    () => () => {
      if (exportCloseTimerRef.current !== null) {
        window.clearTimeout(exportCloseTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    onOpenChangeRef.current?.(isOpen);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    // 关闭菜单：清空按钮态与右键锚点态
    const closeMenu = (): void => {
      clearExportCloseTimer();
      setIsButtonOpen(false);
      onContextMenuCloseRef.current?.();
      setShowConfirm(false);
      setShowExport(false);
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
        (exportPanelRef.current && exportPanelRef.current.contains(target))
      ) {
        return;
      }

      closeMenu();
    };

    // 其它区域右键时关闭本菜单（目标行会自行打开自己的菜单）。
    // 注意：右键发生在同一会话行内任意位置（而非仅三点按钮）时，
    // 需要让本行自行重新定位菜单，因此用 closest(".chat-item") 比较
    // 所在行，而不能只用 containerRef（它只包裹三点按钮）。
    const handleGlobalContextMenu = (event: MouseEvent): void => {
      const target = event.target as Node;

      const isSameChatItem =
        target instanceof Element &&
        containerRef.current instanceof Element &&
        containerRef.current.closest(".chat-item") !== null &&
        containerRef.current.closest(".chat-item") ===
          target.closest(".chat-item");

      if (
        (containerRef.current && containerRef.current.contains(target)) ||
        (menuRef.current && menuRef.current.contains(target)) ||
        (exportPanelRef.current && exportPanelRef.current.contains(target)) ||
        isSameChatItem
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
    setShowExport(false);
  };

  const handlePin = (): void => {
    onPin();
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
  };

  const handleRename = (): void => {
    onRename();
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
  };

  const handleCopyConversationId = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(conversationId);
    } catch {
      // Clipboard permissions can be unavailable in sandboxed/remote windows.
    } finally {
      setIsButtonOpen(false);
      onContextMenuCloseRef.current?.();
    }
  };

  const handleMultiSelect = (): void => {
    onEnterMultiSelect?.();
    setIsButtonOpen(false);
  };

  const handleArchive = (): void => {
    onArchive?.();
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
  };

  const handleDeleteClick = (): void => {
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowConfirm(true);
    setShowExport(false);
    // 打开确认框时查询该会话引用的图库图片数
    setImagesCount(null);
    setDeleteImages(false);
    void window.snow
      .countConversationImages([conversationId])
      .then((count) => setImagesCount(count))
      .catch(() => setImagesCount(0));
    // 同时查询该会话保存的项目记忆数（>0 才显示「同时删除记忆」选项）
    setMemoriesCount(null);
    setDeleteMemories(false);
    void window.snow
      .countProjectMemoriesByConversations([conversationId])
      .then((count) => setMemoriesCount(count))
      .catch(() => setMemoriesCount(0));
  };

  const handleDeleteConfirm = (): void => {
    onDelete(deleteImages, deleteMemories);
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    // 确认框保持打开：删除期间显示 loading，完成（isDeleting 回到 false）后由 effect 关闭
    setHasConfirmed(true);
  };

  const handleDeleteCancel = (): void => {
    setHasConfirmed(false);
    setShowConfirm(false);
  };

  // 已确认删除且删除流程结束后自动关闭确认框
  useEffect(() => {
    if (hasConfirmed && !isDeleting) {
      setHasConfirmed(false);
      setShowConfirm(false);
    }
  }, [hasConfirmed, isDeleting]);

  const handleFork = (): void => {
    onFork?.();
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
  };

  const handleOpenInNewWindow = (): void => {
    onOpenInNewWindow?.();
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
  };

  const handleExportSelect = (format: ExportFormat): void => {
    onExport(format);
    setIsButtonOpen(false);
    onContextMenuCloseRef.current?.();
    setShowExport(false);
  };

  return (
    <>
      <span className="chat-item-actions-wrapper" ref={containerRef}>
        <span
          ref={triggerRef}
          className="chat-item-actions"
          role="button"
          tabIndex={0}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          onClick={handleToggle}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              handleToggle(event);
            }
          }}
        >
          <Ellipsis size={14} />
        </span>
        {isOpen
          ? createPortal(
              <div
                ref={menuRef}
                className="chat-item-menu"
                data-snow-conversation-id={conversationId}
                style={
                  menuPosition
                    ? { top: menuPosition.top, left: menuPosition.left }
                    : undefined
                }
                role="menu"
              >
                <>
                  <button
                    type="button"
                    className="chat-item-menu-item"
                    onClick={handlePin}
                    role="menuitem"
                  >
                    {isPinned ? <PinOff size={13} /> : <Pin size={13} />}
                    <span>
                      {isPinned
                        ? t("sidebar.chatActionUnpin", {
                            defaultValue: "Unpin",
                          })
                        : t("sidebar.chatActionPin", { defaultValue: "Pin" })}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="chat-item-menu-item"
                    onClick={handleRename}
                    role="menuitem"
                  >
                    <Pencil size={13} />
                    <span>
                      {t("sidebar.chatActionRename", {
                        defaultValue: "Rename",
                      })}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="chat-item-menu-item"
                    onClick={() => void handleCopyConversationId()}
                    role="menuitem"
                  >
                    <Copy size={13} />
                    <span>
                      {t("sidebar.chatActionCopyConversationId", {
                        defaultValue: "Copy conversation ID",
                      })}
                    </span>
                  </button>
                  {onFork ? (
                    <button
                      type="button"
                      className="chat-item-menu-item"
                      onClick={handleFork}
                      role="menuitem"
                    >
                      <GitFork size={13} />
                      <span>
                        {t("chat.forkConversation", { defaultValue: "Fork" })}
                      </span>
                    </button>
                  ) : null}
                  {onOpenInNewWindow ? (
                    <button
                      type="button"
                      className="chat-item-menu-item"
                      onClick={handleOpenInNewWindow}
                      role="menuitem"
                    >
                      <ExternalLink size={13} />
                      <span>
                        {t("rightPanel.openInNewWindow", {
                          defaultValue: "Open in new window",
                        })}
                      </span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    ref={exportTriggerRef}
                    className={`chat-item-menu-item${
                      showExport ? " active" : ""
                    }`}
                    onMouseEnter={handleExportEnter}
                    onMouseLeave={handleExportLeave}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setShowConfirm(false);
                        setShowExport((prev) => !prev);
                      }
                    }}
                    role="menuitem"
                    aria-expanded={showExport}
                    aria-haspopup="menu"
                  >
                    <Share size={13} />
                    <span>
                      {t("sidebar.chatActionExport", {
                        defaultValue: "Export",
                      })}
                    </span>
                    <ChevronRight
                      size={11}
                      className="chat-item-menu-sub-arrow"
                    />
                  </button>
                  {onArchive ? (
                    <button
                      type="button"
                      className="chat-item-menu-item"
                      onClick={handleArchive}
                      role="menuitem"
                    >
                      <Archive size={13} />
                      <span>
                        {t("sidebar.chatActionArchive", {
                          defaultValue: "Archive",
                        })}
                      </span>
                    </button>
                  ) : null}
                  {onEnterMultiSelect ? (
                    <button
                      type="button"
                      className="chat-item-menu-item"
                      onClick={handleMultiSelect}
                      role="menuitem"
                    >
                      <ListChecks size={13} />
                      <span>
                        {t("sidebar.chatActionMultiSelect", {
                          defaultValue: "Multi-select",
                        })}
                      </span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="chat-item-menu-item danger"
                    onClick={handleDeleteClick}
                    role="menuitem"
                  >
                    <Trash2 size={13} />
                    <span>
                      {t("sidebar.chatActionDelete", {
                        defaultValue: "Delete",
                      })}
                    </span>
                  </button>
                </>
              </div>,
              document.body,
            )
          : null}
        {isOpen && showExport
          ? createPortal(
              <div
                ref={exportPanelRef}
                className="chat-item-menu chat-item-export-panel"
                onMouseEnter={handleExportEnter}
                onMouseLeave={handleExportLeave}
                style={
                  exportPosition
                    ? { top: exportPosition.top, left: exportPosition.left }
                    : undefined
                }
                role="menu"
              >
                <div className="chat-item-export-panel-header">
                  <ChevronLeft
                    size={11}
                    className="chat-item-export-back-icon"
                  />
                  <span>
                    {t("sidebar.chatActionExport", {
                      defaultValue: "Export",
                    })}
                  </span>
                </div>
                {(
                  [
                    {
                      format: "markdown" as const,
                      label: "Markdown",
                      fileName: "export.md",
                    },
                    {
                      format: "html" as const,
                      label: "HTML",
                      fileName: "export.html",
                    },
                    {
                      format: "json" as const,
                      label: "JSON",
                      fileName: "export.json",
                    },
                    {
                      format: "csv" as const,
                      label: "CSV",
                      fileName: "export.csv",
                    },
                  ] satisfies Array<{
                    format: ExportFormat;
                    label: string;
                    fileName: string;
                  }>
                ).map(({ format, label, fileName }) => (
                  <button
                    key={format}
                    type="button"
                    className="chat-item-menu-item"
                    onClick={() => handleExportSelect(format)}
                    role="menuitem"
                  >
                    {getFileTypeIcon(fileName, false, false, {
                      size: 13,
                      "aria-hidden": true,
                    })}
                    <span className="chat-item-export-format-label">
                      {label}
                    </span>
                  </button>
                ))}
              </div>,
              document.body,
            )
          : null}
      </span>
      <ChatDeleteConfirmDialog
        conversationCount={1}
        deleteImages={deleteImages}
        deleteMemories={deleteMemories}
        imagesCount={imagesCount}
        memoriesCount={memoriesCount}
        isBatch={false}
        isConfirming={isDeleting}
        onCancel={handleDeleteCancel}
        onConfirm={handleDeleteConfirm}
        onDeleteImagesChange={setDeleteImages}
        onDeleteMemoriesChange={setDeleteMemories}
        open={showConfirm}
      />
    </>
  );
}
