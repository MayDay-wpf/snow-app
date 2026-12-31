// 首帧字体必须在 React 之前应用（CSP 禁止内联脚本，故由模块入口承担）。
import "./bootFont";
import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import { applyThemeCacheToDocument } from "./components/sidebar/themeSettings/themeSettingsUtils";
import {
  AppErrorBoundary,
  isChunkLoadError,
  requestChunkRecoveryReload,
} from "./components/common/AppErrorBoundary";
import { GlobalEditContextMenu } from "./components/common/GlobalEditContextMenu";
import { writeRendererLog } from "./utils/rendererLog";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import "./themes/bundled-fonts.css";
import "./themes/context-menu.css";
import "./themes/tokens.css";
import "./themes/hljs.css";
import "./themes/markdown.css";
import "./themes/tool-cards.css";
import "./themes/data-table.css";
import "./themes/tool-results.css";
import "./themes/theme-settings.css";
import "./themes/preset-cream.css";
import "./themes/preset-google.css";
import "./themes/preset-win95.css";
import "./themes/preset-macos.css";
import "./themes/preset-cyberpunk.css";
import "./themes/preset-notion.css";
import "./themes/preset-compact.css";
import "./themes/preset-wenjie.css";
import "./themes/preset-rococo.css";
import "./themes/layout-layered.css";
import "./themes/layout-flush.css";
import "./themes/tool-card-chips.css";
import "./themes/tool-card-minimal.css";
import "./themes/layout-density.css";
import "./themes/liquid-glass.css";
import { initToolCardStyle } from "./utils/toolCardStyle";
import { initAppTogglePreferences } from "./hooks/useAppTogglePreferences";
import { installImeKeyboardGuard } from "../shared/imeKeyboard";
import { installDragPreviewOffset } from "./utils/dragPreview";

// 输入法守卫必须在 React 与应用监听器之前安装，否则漏判的组件会先收到按键。
installImeKeyboardGuard();
installDragPreviewOffset();

// 在 React 渲染之前同步应用 localStorage 中缓存的主题快照。
// 主题持久化在 Rust 后端，渲染进程启动时需通过 IPC 异步读取，
// 期间 CSS 变量保持默认浅色，会导致深色用户看到短暂白闪。
// 这里同步应用缓存，使首屏即呈现用户上次选择的主题。
applyThemeCacheToDocument();
// 工具卡风格（经典 / chips）同样在首屏同步应用，避免切换闪烁。
initToolCardStyle();
// 启动即载入 PlusMenu 的应用级开关，避免首次打开菜单时开关归位。
initAppTogglePreferences();

const describeRejection = (reason: unknown): string => {
  if (reason instanceof Error) {
    return `${reason.name}: ${reason.message}\n${reason.stack ?? ""}`.slice(
      0,
      4000,
    );
  }
  if (typeof reason === "string") return reason.slice(0, 4000);
  try {
    return (JSON.stringify(reason) ?? String(reason)).slice(0, 4000);
  } catch {
    return String(reason).slice(0, 4000);
  }
};

// 兜底未进入 React 渲染路径的动态导入失败（如 mermaid 的手动 import()）。
// React.lazy 的失败会被 React 内部消费并转成渲染错误，由 AppErrorBoundary
// 捕获；这里的监听只覆盖裸 import() 产生的 unhandledrejection。
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  const isChunk = isChunkLoadError(reason);
  if (isChunk) {
    console.error("Dynamic chunk import failed, attempting recovery reload");
    requestChunkRecoveryReload();
  }
  writeRendererLog("ERROR", {
    module: "renderer/main",
    func: "unhandledrejection",
    message: isChunk
      ? "Dynamic chunk import failed"
      : "Unhandled promise rejection in the renderer",
    error: describeRejection(reason),
  });
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <I18nProvider>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
      <GlobalEditContextMenu />
    </I18nProvider>
  </React.StrictMode>,
);
