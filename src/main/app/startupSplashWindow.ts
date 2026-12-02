import { BrowserWindow, screen } from "electron";
import { snowLog } from "../../utils/snowLogger";
import { APP_ICON_PATH } from "./constants";
import { buildRendererPageUrl } from "./rendererPageUrl";
import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  isStatePositionVisible,
  loadWindowState,
} from "./windowState";

/**
 * 启动 splash 窗口。
 *
 * Windows 上无边框窗口在首帧之前不会被 backgroundColor 填充，直接显示主窗口
 * 会露出透明空窗。这里先立一个加载同一份 index.html 的轻量窗口：它只执行
 * 内联启动画面（boot-splash 按 query 跳过主应用加载），首帧绘制完成后再显示，
 * 窗口一出现就是完整的 loading。主窗口在后台加载应用，首屏挂载后再接管。
 */

let splashWindow: BrowserWindow | null = null;

export const createStartupSplashWindow = (backgroundColor: string): void => {
  const saved = loadWindowState();
  const bounds: {
    width: number;
    height: number;
    x?: number;
    y?: number;
  } = {
    width: saved?.width ?? DEFAULT_WINDOW_WIDTH,
    height: saved?.height ?? DEFAULT_WINDOW_HEIGHT,
  };
  if (saved && isStatePositionVisible(saved)) {
    bounds.x = saved.x;
    bounds.y = saved.y;
  }
  // 上次退出时是最大化：splash 直接铺满目标显示器工作区，切换主窗口时无尺寸跳变。
  if (saved?.isMaximized) {
    const area = screen.getDisplayMatching({
      x: bounds.x ?? 0,
      y: bounds.y ?? 0,
      width: bounds.width,
      height: bounds.height,
    }).workArea;
    bounds.x = area.x;
    bounds.y = area.y;
    bounds.width = area.width;
    bounds.height = area.height;
  }

  const window = new BrowserWindow({
    ...bounds,
    minWidth: 360,
    minHeight: 600,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    backgroundColor,
    icon: APP_ICON_PATH,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  window.setMenu(null);
  window.setMenuBarVisibility(false);
  window.setAutoHideMenuBar(true);

  window
    .loadURL(
      buildRendererPageUrl(
        "index.html",
        new URLSearchParams({ "startup-splash": "1" }),
      ),
    )
    .catch((error) => {
      snowLog.warn({
        module: "app/startupSplashWindow",
        func: "loadURL",
        message: "Failed to load startup splash page",
        error: error instanceof Error ? error.message : String(error),
      });
    });

  // 首帧绘制完成后再显示：窗口出现的第一帧就是 loading，没有透明空窗。
  window.once("ready-to-show", () => {
    if (!window.isDestroyed()) {
      // 不激活、不抢焦点，主窗口就绪后直接接管。
      window.showInactive();
    }
  });

  splashWindow = window;
};

/** 主窗口首屏就绪后关闭启动 splash 窗口。 */
export const destroyStartupSplashWindow = (): void => {
  const window = splashWindow;
  splashWindow = null;
  if (window && !window.isDestroyed()) {
    window.destroy();
  }
};
