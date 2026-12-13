import { WebContentsView, type BrowserWindow } from "electron";
import { buildRendererPageUrl } from "./rendererPageUrl";

export function attachStartupSplash(win: BrowserWindow, reveal: () => void): void {
  const view = new WebContentsView({
    webPreferences: { sandbox: true, backgroundThrottling: false, spellcheck: false },
  });
  const page = view.webContents;
  const ipc = win.webContents.ipc;
  view.setBackgroundColor("#00000000");
  const resize = (): void => {
    const { width, height } = win.getContentBounds();
    view.setBounds({ x: 0, y: 0, width, height });
  };
  resize();
  win.contentView.addChildView(view);
  win.on("resize", resize);

  let disposed = false;
  let shown = false;
  const showOnce = (): void => {
    if (shown || disposed || win.isDestroyed()) return;
    shown = true;
    reveal();
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearTimeout(deadline);
    ipc.removeListener("startup:painted", fade);
    win.removeListener("resize", resize);
    win.removeListener("closed", dispose);
    if (!win.isDestroyed()) {
      win.contentView.removeChildView(view);
      if (win.isFocused()) win.webContents.focus();
    }
    if (!page.isDestroyed()) page.close();
  };
  const finish = (): void => {
    showOnce();
    dispose();
  };
  const fade = (): void => {
    if (!shown || page.isDestroyed()) return finish();
    void page.executeJavaScript(`(async () => {
      const loader = document.getElementById('boot-loader');
      loader.classList.add('is-leaving');
      await Promise.all(loader.getAnimations().filter(a => a.transitionProperty === 'opacity').map(a => a.finished));
    })()`).then(dispose, dispose);
  };
  const deadline = setTimeout(finish, 20_000);
  win.once("closed", dispose);
  ipc.once("startup:painted", fade);
  page.once("render-process-gone", finish);
  const url = buildRendererPageUrl("index.html", new URLSearchParams({ "startup-splash": "1" }));
  void page.loadURL(url).then(() => {
    if (disposed) return;
    return page.executeJavaScript(`new Promise(resolve => {
      setTimeout(resolve, 100);
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    })`);
  }).then(showOnce, finish);
}
