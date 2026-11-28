import { useMemo, useRef, type CSSProperties, type Ref } from "react";

/** 由 BetterOffice 编辑器打开并可写回的 OOXML 文档类型。 */
export type OfficeDocumentKind = "xlsx" | "docx" | "pptx";

export const isOfficeDocumentKind = (kind: string): kind is OfficeDocumentKind =>
  kind === "xlsx" || kind === "docx" || kind === "pptx";

/** 编辑器根节点铺满宿主容器（BetterOffice 编辑器要求容器给定高度）。 */
export const OFFICE_EDITOR_STYLE: CSSProperties = { height: "100%" };

export type OfficeEditorHandle = {
  /** 提交未完成的输入后序列化整个文档。 */
  save: () => Promise<Uint8Array>;
};

export type OfficeEditorProps = {
  ref?: Ref<OfficeEditorHandle>;
  /** 文档字节，只在编辑器挂载时读取；宿主通过 key 重新挂载来打开新内容。 */
  data: Uint8Array;
  fileName: string;
  /** 已提交的用户编辑改变了文档。 */
  onChange: () => void;
  /** 编辑器内的保存入口（工具栏按钮 / Ctrl/Cmd+S），由宿主负责写盘。 */
  onSaveRequest: () => void;
  /** fatal 为 true 表示文档未能打开，其余为编辑过程中的错误。 */
  onError: (error: Error, fatal: boolean) => void;
};

type OfficeEditorCallbacks = Pick<
  OfficeEditorProps,
  "onChange" | "onSaveRequest" | "onError"
>;

/**
 * 把宿主回调桥接为引用稳定的编辑器回调：编辑器内部可能按回调引用重建会话，
 * 宿主每次渲染传入的新函数不能触发文档重新打开。
 * 文档就绪前的变更通知（打开过程中的呈现）不计为用户编辑，就绪前的错误视为打开失败。
 */
export const useOfficeEditorCallbacks = (callbacks: OfficeEditorCallbacks) => {
  const latestRef = useRef(callbacks);
  latestRef.current = callbacks;
  const readyRef = useRef(false);

  return useMemo(
    () => ({
      markReady: (): void => {
        readyRef.current = true;
      },
      handleChange: (): void => {
        if (readyRef.current) latestRef.current.onChange();
      },
      /** 返回 false：取消编辑器内置的保存（下载），改由宿主写盘。 */
      handleSaveRequest: (): false => {
        latestRef.current.onSaveRequest();
        return false;
      },
      handleError: (error: Error, recoverable = false): void => {
        latestRef.current.onError(error, !readyRef.current && !recoverable);
      },
    }),
    [],
  );
};
