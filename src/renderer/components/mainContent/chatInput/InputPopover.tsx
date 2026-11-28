import { createContext, useContext, useState } from "react";
import type { ReactNode, ReactPortal } from "react";
import { createPortal } from "react-dom";

/**
 * 输入框内嵌弹层的挂载容器。
 * 弹层经 portal 渲染进 `.input-popover-layer`，成为输入框顶部的一块：
 * 打开时把输入内容往下推，不再浮在文本上方遮挡内容。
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
