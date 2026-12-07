import { ChevronRight, Plus } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n";
import { useMenuPosition } from "./useMenuPosition";

/**
 * 「新建」加号按钮 + 下拉菜单（终端 / 浏览器 / 绘图 / 代码库）。
 * 被 TopBar（非 Windows）与 RightPanel 的 tab 操作区（Windows）复用，
 * 自身管理展开状态与点击外部关闭；onOpenChange 供父级同步（如
 * TopBar 需要切换 -webkit-app-region 以免下拉被拖拽区域拦截）。
 */
export type PlusMenuAction =
  "terminal" | "browser" | "drawing" | "codebase" | (string & {});

export type PlusMenuItem = {
  id: PlusMenuAction;
  label: string;
  icon: LucideIcon;
  /** 分组标识：与上一项不同时在下拉菜单中插入分隔线。 */
  section?: string;
  /** 分隔线左侧的分组文字（与右键菜单的带文字分隔线一致）。 */
  sectionLabel?: string;
  /** 自定义图标节点（插件图标等），优先于 icon。 */
  iconNode?: React.ReactNode;
  title?: string;
  /** 子菜单内容：存在时该项渲染为二级菜单入口（仅支持一层）。 */
  children?: PlusMenuItem[];
};

type PlusMenuButtonProps = {
  items: PlusMenuItem[];
  onAction: (actionId: PlusMenuAction) => void;
  onOpenChange?: (open: boolean) => void;
};

/** 下拉菜单最大宽度（与 .top-bar-plus-dropdown 的 max-width 保持一致）。 */
const DROPDOWN_MAX_WIDTH = 240;
/** 子菜单收起延时：留出鼠标从触发项移入二级菜单的间隙。 */
const SUBMENU_CLOSE_DELAY = 150;

export const PlusMenuButton = ({
  items,
  onAction,
  onOpenChange,
}: PlusMenuButtonProps): React.JSX.Element => {
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  // 按钮右侧空间不足以容纳下拉菜单时，改为从左边缘向右展开，避免溢出窗口。
  const [isAlignedStart, setIsAlignedStart] = useState(false);
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuTriggerRef = useRef<HTMLButtonElement>(null);
  const submenuPanelRef = useRef<HTMLDivElement>(null);
  const submenuCloseTimerRef = useRef<number | null>(null);

  const openSubmenuItem = openSubmenuId
    ? (items.find(
        (item) => item.id === openSubmenuId && item.children?.length,
      ) ?? null)
    : null;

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

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target)) return;
      if (submenuPanelRef.current?.contains(target)) return;
      setIsOpen(false);
      setOpenSubmenuId(null);
      onOpenChange?.(false);
    };

    document.addEventListener("pointerdown", handleClickOutside, true);
    return () => {
      document.removeEventListener("pointerdown", handleClickOutside, true);
    };
  }, [isOpen, onOpenChange]);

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

  const toggleOpen = (): void => {
    const next = !isOpen;
    if (next && menuRef.current) {
      const { right } = menuRef.current.getBoundingClientRect();
      setIsAlignedStart(right < DROPDOWN_MAX_WIDTH);
    } else {
      setOpenSubmenuId(null);
    }
    setIsOpen(next);
    onOpenChange?.(next);
  };

  const handleAction = (actionId: PlusMenuAction): void => {
    onAction(actionId);
    setIsOpen(false);
    setOpenSubmenuId(null);
    onOpenChange?.(false);
  };

  const newTabLabel = t("plusMenu.newTab", { defaultValue: "New tab" });

  return (
    <div className="top-bar-plus-menu" ref={menuRef}>
      <button
        className={`icon-btn ghost top-bar-plus-btn${isOpen ? " active" : ""}`}
        type="button"
        aria-label={newTabLabel}
        title={newTabLabel}
        aria-expanded={isOpen}
        onClick={toggleOpen}
      >
        <Plus size={16} strokeWidth={1.8} />
      </button>
      {isOpen && (
        <>
          <div
            className={`top-bar-plus-dropdown${isAlignedStart ? " is-align-start" : ""}`}
          >
            {items.map((item, index) => {
              const ItemIcon = item.icon;
              const previousSection = items[index - 1]?.section;
              const hasSubmenu = Boolean(item.children?.length);
              const isSubmenuOpen = hasSubmenu && openSubmenuId === item.id;
              return (
                <div className="top-bar-plus-dropdown-group" key={item.id}>
                  {index > 0 &&
                    item.section &&
                    item.section !== previousSection &&
                    (item.sectionLabel ? (
                      <div
                        className="top-bar-plus-dropdown-divider labeled"
                        role="separator"
                        aria-label={item.sectionLabel}
                      >
                        <span className="top-bar-plus-dropdown-divider-label">
                          {item.sectionLabel}
                        </span>
                      </div>
                    ) : (
                      <div
                        className="top-bar-plus-dropdown-divider"
                        role="separator"
                      />
                    ))}
                  <button
                    ref={isSubmenuOpen ? submenuTriggerRef : undefined}
                    className={`top-bar-plus-dropdown-item${hasSubmenu ? " has-submenu" : ""}${
                      isSubmenuOpen ? " open" : ""
                    }`}
                    type="button"
                    title={item.title ?? item.label}
                    aria-haspopup={hasSubmenu ? "menu" : undefined}
                    aria-expanded={hasSubmenu ? isSubmenuOpen : undefined}
                    onClick={() => {
                      if (hasSubmenu) {
                        // 悬停已展开时点击保持展开，避免“点一下就收起”的误操作。
                        openSubmenu(item.id);
                        return;
                      }
                      handleAction(item.id);
                    }}
                    onMouseEnter={() => {
                      if (hasSubmenu) {
                        openSubmenu(item.id);
                        return;
                      }
                      cancelSubmenuClose();
                      setOpenSubmenuId(null);
                    }}
                    onMouseLeave={hasSubmenu ? scheduleSubmenuClose : undefined}
                  >
                    {item.iconNode ?? <ItemIcon size={13} strokeWidth={1.8} />}
                    <span>{item.label}</span>
                    {hasSubmenu && (
                      <ChevronRight
                        size={12}
                        strokeWidth={1.8}
                        className="top-bar-plus-dropdown-item-chevron"
                      />
                    )}
                  </button>
                </div>
              );
            })}
          </div>
          {openSubmenuItem &&
            createPortal(
              <div
                ref={submenuPanelRef}
                className="top-bar-plus-submenu"
                role="menu"
                style={{
                  top: submenuPosition?.top ?? 0,
                  left: submenuPosition?.left ?? 0,
                  visibility: submenuPosition ? "visible" : "hidden",
                }}
                onMouseEnter={cancelSubmenuClose}
                onMouseLeave={scheduleSubmenuClose}
              >
                {openSubmenuItem.children?.map((child) => {
                  const ChildIcon = child.icon;
                  return (
                    <button
                      key={child.id}
                      className="top-bar-plus-dropdown-item"
                      type="button"
                      title={child.title ?? child.label}
                      onClick={() => handleAction(child.id)}
                    >
                      {child.iconNode ?? (
                        <ChildIcon size={13} strokeWidth={1.8} />
                      )}
                      <span>{child.label}</span>
                    </button>
                  );
                })}
              </div>,
              document.body,
            )}
        </>
      )}
    </div>
  );
};
