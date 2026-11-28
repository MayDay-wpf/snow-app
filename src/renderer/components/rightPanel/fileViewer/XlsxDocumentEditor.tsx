import {
  XlsxEditor,
  defineXlsxPlugin,
  type XlsxAsyncEditorApi,
  type XlsxPluginSelection,
} from "@betteroffice/xlsx-react";
import { zhCN } from "@betteroffice/xlsx-i18n/zh-CN";
import { zhTW } from "@betteroffice/xlsx-i18n/zh-TW";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";

import { useI18n } from "../../../i18n";
import {
  INSERT_SELECTION_TAG_EVENT,
  buildTextSnippetSummary,
  type SelectionTag,
} from "../../mainContent/chatInput/fileTagUtils";
import { OfficeEditorLoading } from "./OfficeEditorLoading";
import {
  OFFICE_EDITOR_STYLE,
  useOfficeEditorCallbacks,
  type OfficeEditorProps,
} from "./officeEditor";

const LOCALE_STRINGS = { en: undefined, "zh-CN": zhCN, "zh-TW": zhTW };

/** 注入到库右键菜单里的菜单项标记，避免重复插入。 */
const ADD_SELECTION_MENU_ATTR = "data-snow-add-to-input";

const ADD_SELECTION_ICON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 8v6"/><path d="M9 11h6"/></svg>';

/** 保存按钮的替换图标（库默认用「下载」样式，容易和导出混淆）。 */
const SAVE_ICON_SVG =
  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"/><path d="M7 3v4a1 1 0 0 0 1 1h7"/></svg>';

const SAVE_BUTTON_LABEL = /保存|儲存|存檔|save/i;

/** 右键菜单项的图标（形状取自 lucide，库的菜单条目不提供图标）。 */
const MENU_ICON_SCISSORS =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/></svg>';
const MENU_ICON_COPY =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const MENU_ICON_PASTE =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/></svg>';
const MENU_ICON_PASTE_TEXT =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/></svg>';
const MENU_ICON_INSERT =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>';
const MENU_ICON_DELETE =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>';
const MENU_ICON_ERASER =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>';
const MENU_ICON_NUMBER_FORMAT =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" x2="20" y1="9" y2="9"/><line x1="4" x2="20" y1="15" y2="15"/><line x1="10" x2="8" y1="3" y2="21"/><line x1="16" x2="14" y1="3" y2="21"/></svg>';

/** 按命令 id 给菜单项挑图标；没有合适图标的保持原样。 */
const resolveMenuIcon = (entry: string): string | null => {
  if (entry.startsWith("pastePlainText")) {
    return MENU_ICON_PASTE_TEXT;
  }
  if (entry.startsWith("paste")) {
    return MENU_ICON_PASTE;
  }
  if (entry.startsWith("cut")) {
    return MENU_ICON_SCISSORS;
  }
  if (entry.startsWith("copy")) {
    return MENU_ICON_COPY;
  }
  if (entry.startsWith("insert")) {
    return MENU_ICON_INSERT;
  }
  if (entry.startsWith("delete")) {
    return MENU_ICON_DELETE;
  }
  if (entry.startsWith("clearContents")) {
    return MENU_ICON_ERASER;
  }
  if (entry.startsWith("numberFormat")) {
    return MENU_ICON_NUMBER_FORMAT;
  }
  return null;
};

/** 给库菜单项补图标（幂等，子菜单展开后再次调用即可）。 */
const decorateMenuIcons = (menu: HTMLElement): void => {
  menu.querySelectorAll<HTMLElement>('[role="menuitem"]').forEach((item) => {
    if (item.querySelector(":scope > .snow-menu-icon")) {
      return;
    }
    const iconSvg = resolveMenuIcon(item.dataset.entry ?? "");
    if (!iconSvg) {
      return;
    }
    const icon = document.createElement("span");
    icon.className = "snow-menu-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.style.cssText =
      "display:inline-flex;flex-shrink:0;width:16px;justify-content:center;";
    icon.innerHTML = iconSvg;
    // 库的菜单项以 16px 的勾选占位开头（普通 menuitem 里恒为空）：图标顶替这个
    // 占位，与「添加到输入框」项的图标、文字左缘对齐。
    const checkSlot = item.firstElementChild;
    if (checkSlot instanceof HTMLElement && checkSlot.tagName === "SPAN") {
      checkSlot.style.display = "none";
    }
    item.insertBefore(icon, item.firstChild);
  });
};

/** 单元格范围 → `Sheet1!A1:D4` 形式的可读位置。 */
const buildSelectionLocation = (
  sheetName: string,
  firstA1: string,
  lastA1: string,
): string => {
  if (!firstA1) {
    return sheetName;
  }
  const range =
    lastA1 && lastA1 !== firstA1 ? `${firstA1}:${lastA1}` : firstA1;
  return sheetName ? `${sheetName}!${range}` : range;
};

/** 工作簿编辑器：引擎在 Worker 中运行，字体只用随包分发的字体，不访问网络。 */
export default function XlsxDocumentEditor({
  ref,
  data,
  fileName,
  onChange,
  onSaveRequest,
  onError,
}: OfficeEditorProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [file] = useState(data);
  const apiRef = useRef<XlsxAsyncEditorApi | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // 插件把最后一次选区同步到这里：右键菜单需要「选中了哪些单元格」。
  const selectionRef = useRef<XlsxPluginSelection>(null);
  const callbacks = useOfficeEditorCallbacks({
    onChange,
    onSaveRequest,
    onError,
  });

  // 只读插件：交给库跟踪选区，不在文档里留下任何痕迹。
  const selectionPlugin = useMemo(
    () =>
      defineXlsxPlugin<null>({
        id: "snow-office-selection",
        createState: () => null,
        onEvent: (_context, event) => {
          if (
            event.type === "selection-change" ||
            event.type === "selection-settle"
          ) {
            selectionRef.current = event.selection;
          }
        },
      }),
    [],
  );

  const plugins = useMemo(() => [selectionPlugin], [selectionPlugin]);

  useImperativeHandle(
    ref,
    () => ({
      save: () => {
        const api = apiRef.current;
        return api
          ? api.save()
          : Promise.reject(new Error("Workbook is not ready"));
      },
    }),
    [],
  );

  /**
   * 只换保存按钮的图标：按按钮文案（保存 / 儲存 / 存檔 / Save）定位，
   * 找不到就不动，避免像 CSS 选择器那样误伤其它按钮。
   */
  const decorateSaveButton = useCallback((): void => {
    const root = rootRef.current;
    const toolbar = root?.querySelector<HTMLElement>(
      '[data-testid="xlsx-toolbar"]',
    );
    if (!toolbar) {
      return;
    }
    const button = Array.from(
      toolbar.querySelectorAll<HTMLButtonElement>("button"),
    ).find((candidate) =>
      SAVE_BUTTON_LABEL.test(
        `${candidate.getAttribute("aria-label") ?? ""} ${candidate.title}`.trim(),
      ),
    );
    if (!button) {
      return;
    }
    button.querySelectorAll("svg").forEach((svg) => {
      if (!svg.closest(".snow-save-icon")) {
        svg.style.display = "none";
      }
    });
    if (!button.querySelector(".snow-save-icon")) {
      const icon = document.createElement("span");
      icon.className = "snow-save-icon";
      icon.innerHTML = SAVE_ICON_SVG;
      button.insertBefore(icon, button.firstChild);
    }
  }, []);

  const handleReady = useCallback(
    (api: XlsxAsyncEditorApi) => {
      apiRef.current = api;
      callbacks.markReady();
      requestAnimationFrame(decorateSaveButton);
      return () => {
        apiRef.current = null;
      };
    },
    [callbacks, decorateSaveButton],
  );

  const readSelectionTag = useCallback(async (): Promise<SelectionTag | null> => {
    const api = apiRef.current;
    const selection = selectionRef.current;
    const cells = selection?.cells;
    if (!api || !selection || !cells) {
      return null;
    }
    const top = cells.range?.top ?? Math.min(cells.anchor.row, cells.focus.row);
    const bottom =
      cells.range?.bottom ?? Math.max(cells.anchor.row, cells.focus.row);
    const left = cells.range?.left ?? Math.min(cells.anchor.col, cells.focus.col);
    const right =
      cells.range?.right ?? Math.max(cells.anchor.col, cells.focus.col);
    try {
      const result = await api.readCells({
        ranges: [
          {
            sheetId: selection.sheetId,
            range: {
              kind: "rowCol",
              start: { row: top, col: left },
              end: { row: bottom, col: right },
            },
          },
        ],
      });
      const ranges = "ranges" in result ? result.ranges : null;
      const sheets = "sheets" in result ? result.sheets : [];
      const read = ranges?.[0];
      if (!read) {
        return null;
      }
      const sheetName =
        sheets.find((sheet) => sheet.sheetId === selection.sheetId)?.name ??
        "";
      // 与单元格复制一致：列用制表符、行用换行；去掉尾部空列与空行。
      const content = read.cells
        .map((row) => row.map((cell) => cell.displayText ?? "").join("\t"))
        .map((row) => row.replace(/\t+$/, ""))
        .join("\n")
        .replace(/\n+$/, "");
      if (!content.trim()) {
        return null;
      }
      const firstA1 = read.cells[0]?.[0]?.a1 ?? "";
      const lastRow = read.cells[read.cells.length - 1];
      const lastA1 = lastRow?.[lastRow.length - 1]?.a1 ?? firstA1;
      return {
        fileName,
        location: buildSelectionLocation(sheetName, firstA1, lastA1),
        content,
        summary: buildTextSnippetSummary(content, 40),
        charCount: content.length,
      };
    } catch {
      return null;
    }
  }, [fileName]);

  // 库的单元格右键菜单是内部渲染的，没有扩展点：菜单出现后往里追加一项
  // 「添加到输入框」。菜单被卸载时这一项随之消失，下次打开重新追加。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return;
    }
    let frame = 0;

    const injectMenuItem = (): void => {
      const menu = root.querySelector<HTMLElement>(
        '[data-testid="xlsx-cell-menu"]',
      );
      if (!menu || menu.querySelector(`[${ADD_SELECTION_MENU_ATTR}]`)) {
        return;
      }
      const template = menu.querySelector<HTMLElement>('[role="menuitem"]');
      if (!template) {
        return;
      }
      const item = document.createElement("div");
      item.setAttribute("role", "menuitem");
      item.setAttribute("tabindex", "-1");
      item.setAttribute(ADD_SELECTION_MENU_ATTR, "true");
      item.style.cssText = template.style.cssText;
      const icon = document.createElement("span");
      icon.className = "snow-menu-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.style.cssText =
        "display:inline-flex;flex-shrink:0;width:16px;justify-content:center;";
      icon.innerHTML = ADD_SELECTION_ICON;
      const label = document.createElement("span");
      label.style.cssText = "flex:1;min-width:0;overflow-wrap:anywhere;";
      label.textContent = t("rightPanel.officeAddSelectionToInput", {
        defaultValue: "Add to input",
      });
      item.append(icon, label);
      item.addEventListener("mousedown", (event) => event.preventDefault());
      item.addEventListener("mouseenter", () => {
        item.style.background = "var(--bo-toolbar-hover)";
        // 库只在鼠标进入其它菜单项时收起已展开的子菜单；我们的项是原生 DOM，
        // 借一个普通菜单项派发一次 hover 进出，把子菜单收起来（高亮随即被清掉）。
        const plainItem = Array.from(
          menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ).find(
          (candidate) =>
            candidate !== item &&
            candidate.closest('[role="menu"]') === menu &&
            !candidate.dataset.submenu,
        );
        if (plainItem) {
          plainItem.dispatchEvent(
            new MouseEvent("mouseover", { bubbles: true }),
          );
          plainItem.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        }
      });
      item.addEventListener("mouseleave", () => {
        item.style.background = "transparent";
      });
      item.addEventListener("click", () => {
        // 走库的关闭路径：菜单把 Escape 交给自己的 onKeyDown 处理器。
        menu.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
        void readSelectionTag().then((tag) => {
          if (tag) {
            window.dispatchEvent(
              new CustomEvent<SelectionTag>(INSERT_SELECTION_TAG_EVENT, {
                detail: tag,
              }),
            );
          }
        });
      });
      const separator = document.createElement("div");
      separator.setAttribute("role", "separator");
      separator.style.cssText =
        "height:1px;margin:4px 0;background:var(--bo-toolbar-line);";
      decorateMenuIcons(menu);
      menu.append(separator, item);
      // 子菜单在悬停后才渲染：每次划过菜单时再补一遍（幂等）。
      menu.addEventListener("mouseover", () => decorateMenuIcons(menu));
    };

    const handleContextMenu = (): void => {
      // 工具栏可能因宽度变化被重建：每次右键顺手补一次保存图标。
      decorateSaveButton();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(injectMenuItem);
      });
    };
    root.addEventListener("contextmenu", handleContextMenu);
    return () => {
      cancelAnimationFrame(frame);
      root.removeEventListener("contextmenu", handleContextMenu);
    };
  }, [decorateSaveButton, readSelectionTag, t]);

  return (
    <div
      ref={rootRef}
      style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
    >
      <XlsxEditor
        file={file}
        fileName={fileName}
        i18n={LOCALE_STRINGS[locale]}
        remoteFonts="off"
        showSheetHeaders
        fillHandle
        downloadOnSave={false}
        plugins={plugins}
        loadingIndicator={<OfficeEditorLoading />}
        style={OFFICE_EDITOR_STYLE}
        onSaveRequest={callbacks.handleSaveRequest}
        onDocumentChange={callbacks.handleChange}
        onError={callbacks.handleError}
        onReady={handleReady}
      />
    </div>
  );
}
