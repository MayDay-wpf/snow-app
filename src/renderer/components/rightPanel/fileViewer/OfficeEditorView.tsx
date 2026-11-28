import { lazy, Suspense } from "react";

import { useThemeAppearance } from "../../../hooks/useThemeAppearance";
import { OfficeEditorLoading } from "./OfficeEditorLoading";
import type { OfficeDocumentKind, OfficeEditorProps } from "./officeEditor";

// 三个编辑器体积都较大（含 WASM 引擎与 Worker），各自按需加载为独立 chunk。
const EDITORS = {
  xlsx: lazy(() => import("./XlsxDocumentEditor")),
  docx: lazy(() => import("./DocxDocumentEditor")),
  pptx: lazy(() => import("./PptxDocumentEditor")),
};

type OfficeEditorViewProps = OfficeEditorProps & {
  kind: OfficeDocumentKind;
};

/**
 * Office 文档编辑区：按类型懒加载 BetterOffice 编辑器，工具栏配色跟随应用主题。
 * docx 编辑器自带深色模式（colorMode）；xlsx / pptx 只有浅色界面，深色主题下由
 * file-office-editor--dark 样式对网格反色并把硬编码的浅色元素映射到主题色。
 */
export function OfficeEditorView({
  kind,
  ...editorProps
}: OfficeEditorViewProps): React.JSX.Element {
  const { isDark } = useThemeAppearance();
  const Editor = EDITORS[kind];
  const darkOverrides = isDark && kind !== "docx";
  return (
    <div
      className={`file-office-editor${
        darkOverrides ? " file-office-editor--dark" : ""
      }`}
    >
      <Suspense fallback={<OfficeEditorLoading />}>
        <Editor {...editorProps} />
      </Suspense>
    </div>
  );
}
