import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode, ReactPortal } from "react";
import { createPortal } from "react-dom";

/**
 * 输入框弹层的挂载容器。
 * 弹层经 portal 渲染进 `.input-popover-layer`：常规输入时贴在输入框上方，
 * 与输入框共用外轮廓；大屏输入时在框内顶部展开。
 */
const InputPopoverHostContext = createContext<HTMLElement | null>(null);

export const useInputPopoverHost = (): HTMLElement | null =>
  useContext(InputPopoverHostContext);

/** 在输入框顶部渲染弹层挂载位，并把宿主节点提供给下层弹层。 */
export const InputPopoverHost = ({
  children,
}: {
  children: ReactNode;
}): React.JSX.Element => {
  const [host, setHost] = useState<HTMLDivElement | null>(null);

  // 实测挂载层高度写到 .input-box 变量，供输入框光环向上拉长包住整个弹层
  useEffect(() => {
    if (!host) {
      return;
    }
    const inputBox = host.parentElement;
    if (!inputBox) {
      return;
    }
    const syncHeight = (): void => {
      const height =
        host.childElementCount > 0 ? host.getBoundingClientRect().height : 0;
      if (height > 0) {
        inputBox.style.setProperty("--input-popover-height", `${height}px`);
      } else {
        inputBox.style.removeProperty("--input-popover-height");
      }
    };
    syncHeight();
    const resizeObserver = new ResizeObserver(syncHeight);
    resizeObserver.observe(host);
    const mutationObserver = new MutationObserver(syncHeight);
    mutationObserver.observe(host, { childList: true });
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      inputBox.style.removeProperty("--input-popover-height");
    };
  }, [host]);

  return (
    <InputPopoverHostContext.Provider value={host}>
      <div className="input-popover-layer" ref={setHost} />
      {children}
    </InputPopoverHostContext.Provider>
  );
};

/** 把弹层内容送入输入框内的挂载位；挂载位就绪前不渲染。 */
export const InputPopover = ({
  children,
}: {
  children: ReactNode;
}): ReactPortal | null => {
  const host = useInputPopoverHost();
  return host ? createPortal(children, host) : null;
};
