import { ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMenuPosition } from "./useMenuPosition";

export type ContextMenuItem = {
  id: string;
  label: string;
  icon?: React.ReactNode;
  /** 无子菜单时的点击处理；带 children 时该项仅负责展开二级菜单。 */
  onClick?: () => void;
  /** 二级菜单内容：存在时该项渲染为子菜单入口（仅支持一层）。 */
  children?: ContextMenuItem[];
  /** 悬停提示（如插件名）。 */
  title?: string;
  /** 置灰禁用（如对已删除文件执行打开操作）。 */
  disabled?: boolean;
  /** 危险操作样式（红色文字，如放弃修改）。 */
  danger?: boolean;
  /** 为 true 时在该项之前插入分隔线。 */
  separator?: boolean;
  /** 分隔线旁显示的分组文字（仅 separator 为 true 时生效）。 */
  separatorLabel?: string;
};

type ContextMenuProps = {
  /** 右键时的鼠标坐标（viewport 坐标）。 */
  x: number;
  y: number;
  /** 主菜单项。 */
  items: ContextMenuItem[];
  /** 分隔线下方的附加菜单项（如“关闭标签页”）。 */
  footerItems?: ContextMenuItem[];
  /** 附加菜单项上方分隔线旁显示的分组文字。 */
  footerLabel?: string;
  onClose: () => void;
  /** Opt-in focus and keyboard navigation; legacy callers retain their behavior. */
  keyboardNavigation?: boolean;
  returnFocusTo?: HTMLElement | null;
  ariaLabel?: string;
};

/** 子菜单收起延时：留出鼠标从触发项移入二级菜单的间隙。 */
const SUBMENU_CLOSE_DELAY = 150;
/**
 * 通用右键菜单：portal 渲染在鼠标点击处，
 * 越界时自动收进视口；点击外部或按 Esc 关闭。
 * 带 children 的项渲染为二级菜单入口，方向按可用空间自动左右翻转。
 */
export function ContextMenu({
  x,
  y,
  items,
  footerItems,
  footerLabel,
  onClose,
  keyboardNavigation = false,
  returnFocusTo,
  ariaLabel,
}: ContextMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [top, setTop] = useState(y);
  const [measuredLeft, setMeasuredLeft] = useState(x);
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null);
  const submenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const submenuPanelRef = useRef<HTMLDivElement | null>(null);
  const submenuCloseTimerRef = useRef<number | null>(null);

  const menuItems = footerItems?.length ? [...items, ...footerItems] : items;
  const openSubmenuItem =
    menuItems.find(
      (item) => item.id === openSubmenuId && item.children?.length,
    ) ?? null;

  const { position: submenuPosition, updatePosition: updateSubmenuPosition } =
    useMenuPosition({
      isOpen: openSubmenuItem !== null,
      placement: "auto-left-right",
      triggerRef: submenuTriggerRef,
      panelRef: submenuPanelRef,
    });

  // 切换到另一个子菜单时重新测量位置（isOpen 未变化，钩子不会重跑）。
  useLayoutEffect(() => {
    if (!openSubmenuId) return;
    updateSubmenuPosition();
  }, [openSubmenuId, updateSubmenuPosition]);

  useEffect(
    () => () => {
      if (submenuCloseTimerRef.current !== null) {
        window.clearTimeout(submenuCloseTimerRef.current);
      }
    },
    [],
  );

  // 首次定位与内容尺寸变化（如异步加载的菜单项）后都重新夹进视口。
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const place = (): void => {
      const rect = menu.getBoundingClientRect();
      // 以锚点为基准：下方放不下时整体上移，绝不溢出窗口底部。
      setTop(
        y + rect.height > window.innerHeight - 8
          ? Math.max(8, window.innerHeight - rect.height - 8)
          : Math.max(8, y),
      );
      // 按实测宽度夹住横向位置：菜单可能远宽于最小宽度，不能只按 150px 估算。
      setMeasuredLeft(
        Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)),
      );
    };
    place();
    if (keyboardNavigation) {
      menu
        .querySelector<HTMLButtonElement>(
          'button[role="menuitem"]:not(:disabled)',
        )
        ?.focus({ preventScroll: true });
    }
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [keyboardNavigation, x, y]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target)) return;
      if (submenuPanelRef.current?.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        if (keyboardNavigation) {
          event.preventDefault();
          event.stopPropagation();
          // Only explicit Escape restores focus, never cleanup or outside clicks.
          if (
            menuRef.current?.contains(document.activeElement) &&
            returnFocusTo?.isConnected
          )
            returnFocusTo.focus({ preventScroll: true });
        }
        onClose();
      }
    };
    // 焦点进入二级菜单同样视为仍在菜单内部。
    const handleFocusIn = (event: FocusEvent): void => {
      if (!(event.target instanceof Node)) return;
      if (menuRef.current?.contains(event.target)) return;
      if (submenuPanelRef.current?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, keyboardNavigation);
    if (keyboardNavigation) window.addEventListener("focusin", handleFocusIn);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, keyboardNavigation);
      if (keyboardNavigation)
        window.removeEventListener("focusin", handleFocusIn);
    };
  }, [onClose, keyboardNavigation, returnFocusTo]);

  const left = measuredLeft;

  const cancelSubmenuClose = (): void => {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  };

  const scheduleSubmenuClose = (): void => {
    cancelSubmenuClose();
    submenuCloseTimerRef.current = window.setTimeout(() => {
      submenuCloseTimerRef.current = null;
      setOpenSubmenuId(null);
    }, SUBMENU_CLOSE_DELAY);
  };

  const openSubmenu = (itemId: string): void => {
    cancelSubmenuClose();
    setOpenSubmenuId(itemId);
  };

  const renderSeparator = (label?: string): React.JSX.Element =>
    label ? (
      <div
        className="context-menu-separator labeled"
        role="separator"
        aria-label={label}
      >
        <span className="context-menu-separator-label">{label}</span>
      </div>
    ) : (
      <div className="context-menu-separator" role="separator" />
    );

  const renderItem = (
    item: ContextMenuItem,
    isSubmenuChild = false,
  ): React.JSX.Element => {
    const hasSubmenu = !isSubmenuChild && Boolean(item.children?.length);
    const isSubmenuOpen = hasSubmenu && openSubmenuId === item.id;
    return (
      <div key={item.id}>
        {item.separator && renderSeparator(item.separatorLabel)}
        <button
          ref={isSubmenuOpen ? submenuTriggerRef : undefined}
          type="button"
          className={`context-menu-item${item.disabled ? " disabled" : ""}${
            item.danger ? " danger" : ""
          }${hasSubmenu ? " has-submenu" : ""}${isSubmenuOpen ? " open" : ""}`}
          role="menuitem"
          title={item.title}
          disabled={item.disabled}
          aria-haspopup={hasSubmenu ? "menu" : undefined}
          aria-expanded={hasSubmenu ? isSubmenuOpen : undefined}
          onClick={() => {
            if (hasSubmenu) {
              // 悬停已展开时点击保持展开，避免“点一下就收起”的误操作。
              openSubmenu(item.id);
              return;
            }
            item.onClick?.();
          }}
          onMouseEnter={() => {
            if (hasSubmenu) {
              openSubmenu(item.id);
              return;
            }
            cancelSubmenuClose();
            // 二级菜单内部项不应关闭当前子菜单。
            if (!isSubmenuChild) setOpenSubmenuId(null);
          }}
          onMouseLeave={hasSubmenu ? scheduleSubmenuClose : undefined}
        >
          {item.icon}
          <span>{item.label}</span>
          {hasSubmenu && (
            <ChevronRight
              size={12}
              strokeWidth={1.8}
              className="context-menu-item-chevron"
            />
          )}
        </button>
      </div>
    );
  };

  return createPortal(
    <>
      <div
        ref={menuRef}
        className="context-menu"
        role="menu"
        aria-label={ariaLabel}
        onKeyDown={
          keyboardNavigation
            ? (event) => {
                if (event.key === "Tab") {
                  onClose();
                  return;
                }
                if (
                  !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
                )
                  return;
                event.preventDefault();
                event.stopPropagation();
                const buttons = Array.from(
                  menuRef.current?.querySelectorAll<HTMLButtonElement>(
                    'button[role="menuitem"]:not(:disabled)',
                  ) ?? [],
                );
                if (!buttons.length) return;
                const index = buttons.indexOf(
                  document.activeElement as HTMLButtonElement,
                );
                const next =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? buttons.length - 1
                      : event.key === "ArrowDown"
                        ? (index + 1) % buttons.length
                        : (index - 1 + buttons.length) % buttons.length;
                buttons[next].focus({ preventScroll: true });
              }
            : undefined
        }
        style={{
          left: Math.max(8, left),
          top: Math.max(8, top),
          ...(keyboardNavigation
            ? {
                maxWidth: "calc(100vw - 16px)",
                maxHeight: "calc(100vh - 16px)",
                overflow: "auto",
              }
            : {}),
        }}
      >
        {items.map((item) => renderItem(item))}
        {footerItems && footerItems.length > 0 && (
          <>
            {renderSeparator(footerLabel)}
            {footerItems.map((item) => renderItem(item))}
          </>
        )}
      </div>
      {openSubmenuItem &&
        createPortal(
          <div
            ref={submenuPanelRef}
            className="context-menu context-menu-submenu"
            role="menu"
            style={{
              top: submenuPosition?.top ?? 0,
              left: submenuPosition?.left ?? 0,
              visibility: submenuPosition ? "visible" : "hidden",
            }}
            onMouseEnter={cancelSubmenuClose}
            onMouseLeave={scheduleSubmenuClose}
          >
            {openSubmenuItem.children?.map((child) => renderItem(child, true))}
          </div>,
          document.body,
        )}
    </>,
    document.body,
  );
}
