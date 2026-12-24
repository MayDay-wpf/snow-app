import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Check, ChevronDown } from "lucide-react";
import { createPortal } from "react-dom";

export type CustomSelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
};

type CustomSelectBaseProps = {
  options: CustomSelectOption[];
  disabled?: boolean;
  title?: string;
  /** 触发按钮的无障碍名称；不给时退化为可见的选中项文本。 */
  ariaLabel?: string;
  /**
   * Force the dropdown to be rendered into `document.body` via a portal and
   * positioned below the trigger button, so it escapes containers that would
   * clip it (e.g. inside a Modal with `overflow: hidden`).
   *
   * Defaults to `false`, which enables auto-detection instead: when a
   * clipping ancestor (`overflow` other than `visible`, e.g. a Modal body)
   * is found, the dropdown is portal-rendered automatically so it can
   * overflow the container.
   */
  portal?: boolean;
  /**
   * Minimum width (px) of the portal dropdown. By default the dropdown is
   * exactly as wide as its trigger; pass a larger value so long option
   * labels are not ellipsized when the trigger sits in a narrow container
   * (e.g. a compact toolbar button).
   */
  dropdownMinWidth?: number;
  /**
   * Optional custom renderer for each dropdown item (e.g. an icon or a
   * small diagram next to the label). Falls back to the plain label when
   * omitted.
   */
  renderOption?: (option: CustomSelectOption) => React.ReactNode;
  /**
   * Optional custom renderer for the trigger label in single-select mode
   * (e.g. icon + text next to the selected item). Falls back to the plain
   * label when omitted or when no matching option exists.
   */
  renderLabel?: (option: CustomSelectOption) => React.ReactNode;
  /**
   * Optional secondary action per dropdown item (e.g. an edit shortcut).
   * When `render` returns a node, the item is laid out with a sibling action
   * button on its right; that button never selects the option and closes the
   * dropdown before `onTrigger` runs. Returning null hides it for that option.
   */
  optionAction?: {
    render: (option: CustomSelectOption) => React.ReactNode;
    label: (option: CustomSelectOption) => string;
    onTrigger: (option: CustomSelectOption) => void;
  };
  /**
   * 悬停选项时展开的二级菜单：`has` 标出带二级菜单的选项，`render` 返回面板内容，
   * `close` 用于二级菜单内操作后关闭整个下拉。
   */
  optionSubmenu?: {
    has: (option: CustomSelectOption) => boolean;
    render: (option: CustomSelectOption, close: () => void) => React.ReactNode;
    /** 二级菜单宽度（px），默认 220 */
    width?: number;
  };
  /**
   * When true, a filter input is shown at the top of the dropdown; typing
   * narrows the visible options by label/value (case-insensitive). The
   * filter resets every time the dropdown opens.
   */
  filterable?: boolean;
  /** Placeholder for the filter input (only used when `filterable`). */
  filterPlaceholder?: string;
  /** Empty-state text shown when the filter matches no options. */
  noMatchText?: string;
  /** Trigger label when `multiple` is set and nothing is selected yet. */
  multipleEmptyLabel?: string;
  /**
   * Trigger label for the selected count in `multiple` mode, e.g.
   * `(count) => \`${count} selected\``. Ignored when `multiple` is unset.
   */
  multipleCountLabel?: (count: number) => string;
  /** 下拉展开/收起时回调（供调用方在菜单打开期间保持外层悬停态）。 */
  onOpenChange?: (open: boolean) => void;
};

export type CustomSelectProps =
  | (CustomSelectBaseProps & {
      multiple?: false;
      value: string;
      onChange: (value: string) => void;
    })
  | (CustomSelectBaseProps & {
      multiple: true;
      value: string[];
      onChange: (values: string[]) => void;
    });

type DropdownRect = {
  top?: number;
  bottom?: number;
  maxHeight: number;
  left: number;
  width: number;
  up: boolean;
};

const MAX_DROPDOWN_HEIGHT = 240;
const DROPDOWN_GAP = 4;
const VIEWPORT_MARGIN = 8;
const SUBMENU_GAP = 4;
const SUBMENU_MAX_HEIGHT = 320;
const SUBMENU_WIDTH = 220;
const SUBMENU_CLOSE_DELAY = 160;

type SubmenuState = {
  option: CustomSelectOption;
  anchor: HTMLElement;
};

type SubmenuRect = {
  left: number;
  top: number;
  maxHeight: number;
};

const isSameDropdownRect = (
  previous: DropdownRect | null,
  next: DropdownRect,
): boolean =>
  previous !== null &&
  previous.top === next.top &&
  previous.bottom === next.bottom &&
  previous.maxHeight === next.maxHeight &&
  previous.left === next.left &&
  previous.width === next.width &&
  previous.up === next.up;

export function CustomSelect({
  value,
  options,
  onChange,
  multiple = false,
  disabled = false,
  title,
  ariaLabel,
  portal = false,
  dropdownMinWidth,
  renderOption,
  renderLabel,
  optionAction,
  optionSubmenu,
  filterable = false,
  filterPlaceholder = "Filter...",
  noMatchText = "No matching options",
  multipleEmptyLabel = "",
  multipleCountLabel,
  onOpenChange,
}: CustomSelectProps): React.JSX.Element {
  const [isOpen, setIsOpen] = useState(false);
  const changeOpen = useCallback(
    (next: boolean): void => {
      setIsOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const [filterText, setFilterText] = useState("");
  const [dropdownRect, setDropdownRect] = useState<DropdownRect | null>(null);
  // Auto-detect clipping ancestors (e.g. Modal bodies with `overflow: hidden`
  // or `overflow: auto`): when one is found, render the dropdown through a
  // portal so it can overflow the container instead of being clipped by it.
  const [autoPortal, setAutoPortal] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const lastContentHeightRef = useRef(0);
  const [submenu, setSubmenu] = useState<SubmenuState | null>(null);
  const [submenuRect, setSubmenuRect] = useState<SubmenuRect | null>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const submenuCloseTimerRef = useRef<number | null>(null);
  const submenuWidth = optionSubmenu?.width ?? SUBMENU_WIDTH;

  useEffect(() => {
    if (portal) return;
    let node = containerRef.current?.parentElement;
    while (node && node !== document.body) {
      const style = window.getComputedStyle(node);
      if (style.overflowX !== "visible" || style.overflowY !== "visible") {
        setAutoPortal(true);
        return;
      }
      node = node.parentElement;
    }
    setAutoPortal(false);
  }, [portal]);

  const usePortal = portal || autoPortal;

  const clearSubmenuCloseTimer = useCallback((): void => {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  }, []);

  const resetSubmenu = useCallback((): void => {
    clearSubmenuCloseTimer();
    setSubmenu(null);
    setSubmenuRect(null);
  }, [clearSubmenuCloseTimer]);

  const scheduleSubmenuClose = useCallback((): void => {
    clearSubmenuCloseTimer();
    submenuCloseTimerRef.current = window.setTimeout(() => {
      submenuCloseTimerRef.current = null;
      setSubmenu(null);
      setSubmenuRect(null);
    }, SUBMENU_CLOSE_DELAY);
  }, [clearSubmenuCloseTimer]);

  useEffect(() => {
    if (!isOpen) {
      resetSubmenu();
    }
  }, [isOpen, resetSubmenu]);

  useEffect(
    () => () => {
      clearSubmenuCloseTimer();
    },
    [clearSubmenuCloseTimer],
  );

  // Reset the filter and focus the input every time the dropdown opens.
  useEffect(() => {
    if (!isOpen || !filterable) return;
    setFilterText("");
    filterInputRef.current?.focus();
  }, [filterable, isOpen]);

  useEffect(() => {
    resetSubmenu();
  }, [filterText, resetSubmenu]);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current?.contains(target) ||
        dropdownRef.current?.contains(target) ||
        submenuRef.current?.contains(target)
      ) {
        return;
      }
      changeOpen(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen, changeOpen]);

  const measureSubmenuRect = useCallback(
    (anchor: HTMLElement, contentHeight?: number): SubmenuRect => {
      const anchorRect = anchor.getBoundingClientRect();
      const dropdownRect = dropdownRef.current?.getBoundingClientRect();
      const height = Math.min(
        contentHeight && contentHeight > 0 ? contentHeight : SUBMENU_MAX_HEIGHT,
        SUBMENU_MAX_HEIGHT,
      );
      const rightEdge = Math.max(
        anchorRect.right,
        dropdownRect?.right ?? anchorRect.right,
      );
      let left = rightEdge + SUBMENU_GAP;
      if (left + submenuWidth > window.innerWidth - VIEWPORT_MARGIN) {
        const leftEdge = Math.min(
          anchorRect.left,
          dropdownRect?.left ?? anchorRect.left,
        );
        left = Math.max(VIEWPORT_MARGIN, leftEdge - SUBMENU_GAP - submenuWidth);
      }
      let top = anchorRect.top;
      if (top + height > window.innerHeight - VIEWPORT_MARGIN) {
        top = Math.max(
          VIEWPORT_MARGIN,
          window.innerHeight - VIEWPORT_MARGIN - height,
        );
      }
      const maxHeight = Math.max(
        96,
        Math.min(
          SUBMENU_MAX_HEIGHT,
          window.innerHeight - top - VIEWPORT_MARGIN,
        ),
      );
      return { left, top, maxHeight };
    },
    [submenuWidth],
  );

  // 面板挂载后按真实高度校正纵向位置，避免贴底时被裁切。
  useLayoutEffect(() => {
    if (!isOpen || !submenu) return;
    const height = submenuRef.current?.scrollHeight ?? 0;
    if (height <= 0) return;
    const next = measureSubmenuRect(submenu.anchor, height);
    setSubmenuRect((previous) =>
      previous &&
      previous.left === next.left &&
      previous.top === next.top &&
      previous.maxHeight === next.maxHeight
        ? previous
        : next,
    );
  }, [isOpen, submenu, measureSubmenuRect]);

  useEffect(() => {
    if (!isOpen || !submenu || !optionSubmenu) return;
    const update = (): void => {
      const height = submenuRef.current?.scrollHeight;
      setSubmenuRect(measureSubmenuRect(submenu.anchor, height || undefined));
    };
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [isOpen, submenu, measureSubmenuRect, optionSubmenu]);

  const handleItemMouseEnter = useCallback(
    (anchor: HTMLElement, option: CustomSelectOption): void => {
      if (!optionSubmenu) return;
      if (option.disabled || !optionSubmenu.has(option)) {
        resetSubmenu();
        return;
      }
      clearSubmenuCloseTimer();
      setSubmenu({ option, anchor });
      setSubmenuRect(measureSubmenuRect(anchor));
    },
    [clearSubmenuCloseTimer, measureSubmenuRect, optionSubmenu, resetSubmenu],
  );

  const handleItemMouseLeave = useCallback(
    (option: CustomSelectOption): void => {
      if (optionSubmenu?.has(option)) {
        scheduleSubmenuClose();
      }
    },
    [optionSubmenu, scheduleSubmenuClose],
  );

  const closeFromSubmenu = useCallback((): void => {
    resetSubmenu();
    changeOpen(false);
  }, [changeOpen, resetSubmenu]);

  // 按视口边界测量下拉位置：下方放不下时优先向上展开，并按可用空间限制高度。
  const measureDropdownRect = useCallback(
    (contentHeight?: number): DropdownRect | null => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return null;
      const width = Math.min(
        Math.max(rect.width, dropdownMinWidth ?? 0),
        Math.max(0, window.innerWidth - VIEWPORT_MARGIN * 2),
      );
      const maxLeft = Math.max(
        VIEWPORT_MARGIN,
        window.innerWidth - width - VIEWPORT_MARGIN,
      );
      const above = Math.max(0, rect.top - DROPDOWN_GAP - VIEWPORT_MARGIN);
      const below = Math.max(
        0,
        window.innerHeight - rect.bottom - DROPDOWN_GAP - VIEWPORT_MARGIN,
      );
      const desired = Math.min(
        MAX_DROPDOWN_HEIGHT,
        contentHeight && contentHeight > 0
          ? contentHeight
          : MAX_DROPDOWN_HEIGHT,
      );
      const fitsBelow = below >= desired;
      const fitsAbove = above >= desired;
      const up = !fitsBelow && (fitsAbove || above > below);
      const available = up ? above : below;
      return {
        up,
        top: up ? undefined : rect.bottom + DROPDOWN_GAP,
        bottom: up ? window.innerHeight - rect.top + DROPDOWN_GAP : undefined,
        left: Math.min(Math.max(VIEWPORT_MARGIN, rect.left), maxLeft),
        width,
        maxHeight: Math.max(0, Math.min(MAX_DROPDOWN_HEIGHT, available)),
      };
    },
    [dropdownMinWidth],
  );

  // 悬停/滚动/窗口尺寸变化时重新判断展开方向与可用高度。
  useEffect(() => {
    if (!isOpen) return;
    const update = (): void => {
      const height =
        dropdownRef.current?.scrollHeight || lastContentHeightRef.current;
      const next = measureDropdownRect(height || undefined);
      if (!next) return;
      setDropdownRect((previous) =>
        isSameDropdownRect(previous, next) ? previous : next,
      );
    };
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [isOpen, measureDropdownRect]);

  // 打开时立即测量一次；portal 首帧尚未挂载菜单，内容高度就绪后再校正方向。
  useLayoutEffect(() => {
    if (!isOpen) {
      lastContentHeightRef.current = 0;
      return;
    }
    const mountedHeight = dropdownRef.current?.scrollHeight ?? 0;
    lastContentHeightRef.current = mountedHeight;
    const next = measureDropdownRect(mountedHeight || undefined);
    if (!next) return;
    setDropdownRect(next);
  }, [isOpen, usePortal, measureDropdownRect]);

  useLayoutEffect(() => {
    if (!isOpen || !dropdownRect) return;
    const height = dropdownRef.current?.scrollHeight ?? 0;
    if (height <= 0 || height === lastContentHeightRef.current) return;
    lastContentHeightRef.current = height;
    const next = measureDropdownRect(height);
    if (!next) return;
    setDropdownRect((previous) =>
      isSameDropdownRect(previous, next) ? previous : next,
    );
  }, [isOpen, dropdownRect, measureDropdownRect]);

  const selectedValues = multiple ? (Array.isArray(value) ? value : []) : null;
  const selectedOption = multiple
    ? null
    : options.find((opt) => opt.value === value);
  const displayLabel: string = multiple
    ? (selectedValues?.length ?? 0) > 0
      ? (multipleCountLabel?.(selectedValues?.length ?? 0) ??
        `${selectedValues?.length ?? 0} selected`)
      : multipleEmptyLabel
    : (selectedOption?.label ?? String(value));

  const handleSelect = useCallback(
    (event: React.SyntheticEvent, option: CustomSelectOption) => {
      event.preventDefault();
      event.stopPropagation();
      if (option.disabled) return;
      if (multiple) {
        if (option.value === "") return;
        const current = Array.isArray(value) ? value : [];
        const next = current.includes(option.value)
          ? current.filter((item) => item !== option.value)
          : [...current, option.value];
        (onChange as (values: string[]) => void)(next);
      } else {
        changeOpen(false);
        (onChange as (value: string) => void)(option.value);
      }
    },
    [multiple, onChange, value, changeOpen],
  );

  const handleTriggerClick = (): void => {
    if (disabled) return;
    changeOpen(!isOpen);
  };

  const normalizedFilter = filterText.trim().toLowerCase();
  const visibleOptions =
    filterable && normalizedFilter
      ? options.filter(
          (opt) =>
            opt.label.toLowerCase().includes(normalizedFilter) ||
            opt.value.toLowerCase().includes(normalizedFilter),
        )
      : options;

  const renderItemBody = (opt: CustomSelectOption): React.ReactNode => (
    <>
      <span>{renderOption ? renderOption(opt) : opt.label}</span>
      {(multiple
        ? selectedValues?.includes(opt.value)
        : opt.value === value) && (
        <Check size={14} className="custom-select-check" />
      )}
    </>
  );

  const handleItemKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
    opt: CustomSelectOption,
  ): void => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handleSelect(event, opt);
    }
  };

  const dropdownItems = (
    <>
      {filterable ? (
        <input
          ref={filterInputRef}
          className="custom-select-filter"
          onChange={(event) => setFilterText(event.target.value)}
          placeholder={filterPlaceholder}
          value={filterText}
        />
      ) : null}
      {visibleOptions.map((opt) => {
        const actionContent = optionAction?.render(opt);
        const itemClassName = `custom-select-item${opt.disabled ? " disabled" : ""}${
          submenu?.option.value === opt.value ? " submenu-open" : ""
        }`;
        if (!optionAction || !actionContent) {
          return (
            <button
              key={opt.value}
              type="button"
              className={itemClassName}
              onClick={(event) => handleSelect(event, opt)}
              onMouseEnter={(event) =>
                handleItemMouseEnter(event.currentTarget, opt)
              }
              onMouseLeave={() => handleItemMouseLeave(opt)}
              disabled={opt.disabled}
            >
              {renderItemBody(opt)}
            </button>
          );
        }
        return (
          <div
            key={opt.value}
            role="button"
            tabIndex={opt.disabled ? -1 : 0}
            aria-disabled={opt.disabled || undefined}
            className={itemClassName}
            onClick={(event) => handleSelect(event, opt)}
            onKeyDown={(event) => handleItemKeyDown(event, opt)}
            onMouseEnter={(event) =>
              handleItemMouseEnter(event.currentTarget, opt)
            }
            onMouseLeave={() => handleItemMouseLeave(opt)}
          >
            {renderItemBody(opt)}
            <button
              type="button"
              aria-label={optionAction.label(opt)}
              className="custom-select-item-action"
              onClick={(event) => {
                event.stopPropagation();
                changeOpen(false);
                optionAction.onTrigger(opt);
              }}
              title={optionAction.label(opt)}
            >
              {actionContent}
            </button>
          </div>
        );
      })}
      {visibleOptions.length === 0 ? (
        <div className="custom-select-empty">{noMatchText}</div>
      ) : null}
    </>
  );

  const inlineDropdownStyle: React.CSSProperties | undefined =
    dropdownRect && isOpen
      ? {
          maxHeight: dropdownRect.maxHeight,
          ...(dropdownRect.up
            ? { top: "auto", bottom: `calc(100% + ${DROPDOWN_GAP}px)` }
            : null),
        }
      : undefined;

  return (
    <div className="custom-select" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className="custom-select-trigger"
        onClick={handleTriggerClick}
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
      >
        <span className="custom-select-label" title={displayLabel}>
          {selectedOption && renderLabel
            ? renderLabel(selectedOption)
            : displayLabel}
        </span>
        <ChevronDown size={14} />
      </button>
      {usePortal
        ? isOpen &&
          dropdownRect &&
          createPortal(
            <div
              className="custom-select-dropdown-portal"
              style={{
                position: "fixed",
                top: dropdownRect.top,
                bottom: dropdownRect.bottom,
                left: dropdownRect.left,
                width: dropdownRect.width,
                zIndex: 100000,
              }}
            >
              <div
                className="custom-select-dropdown"
                ref={dropdownRef}
                style={{ maxHeight: dropdownRect.maxHeight }}
                onScroll={() => {
                  if (submenu) resetSubmenu();
                }}
              >
                {dropdownItems}
              </div>
            </div>,
            document.body,
          )
        : isOpen && (
            <div
              className="custom-select-dropdown"
              ref={dropdownRef}
              style={inlineDropdownStyle}
              onScroll={() => {
                if (submenu) resetSubmenu();
              }}
            >
              {dropdownItems}
            </div>
          )}
      {isOpen && submenu && submenuRect && optionSubmenu
        ? createPortal(
            <div
              className="custom-select-submenu"
              ref={submenuRef}
              style={{
                position: "fixed",
                top: submenuRect.top,
                left: submenuRect.left,
                width: submenuWidth,
                maxHeight: submenuRect.maxHeight,
                zIndex: 100001,
              }}
              onMouseEnter={clearSubmenuCloseTimer}
              onMouseLeave={scheduleSubmenuClose}
            >
              {optionSubmenu.render(submenu.option, closeFromSubmenu)}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
