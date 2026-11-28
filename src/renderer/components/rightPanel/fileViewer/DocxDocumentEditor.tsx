import { setRemoteFontProvider } from "@betteroffice/docx";
import { DocxEditor, type DocxEditorRef } from "@betteroffice/docx-react";
import "@betteroffice/docx-react/styles.css";
import { zhCN } from "@betteroffice/docx-i18n/zh-CN";
import { zhTW } from "@betteroffice/docx-i18n/zh-TW";
import { useCallback, useImperativeHandle, useRef, useState } from "react";

import { useThemeAppearance } from "../../../hooks/useThemeAppearance";
import { useI18n } from "../../../i18n";
import { OfficeEditorLoading } from "./OfficeEditorLoading";
import {
  OFFICE_EDITOR_STYLE,
  useOfficeEditorCallbacks,
  type OfficeEditorProps,
} from "./officeEditor";

// 文档字体只用随包分发的字体包解析，不向在线字体服务发请求（页面级全局设置）。
setRemoteFontProvider("off");

const LOCALE_STRINGS = { en: undefined, "zh-CN": zhCN, "zh-TW": zhTW };

const renderNoLogo = (): null => null;

/** 文字文档编辑器：分页画布 + 工具栏，支持批注与修订，引擎在 Worker 中运行。 */
export default function DocxDocumentEditor({
  ref,
  data,
  fileName,
  onChange,
  onSaveRequest,
  onError,
}: OfficeEditorProps): React.JSX.Element {
  const { locale } = useI18n();
  const { isDark } = useThemeAppearance();
  const [file] = useState(data);
  const apiRef = useRef<DocxEditorRef | null>(null);
  const callbacks = useOfficeEditorCallbacks({
    onChange,
    onSaveRequest,
    onError,
  });

  useImperativeHandle(
    ref,
    () => ({
      save: async () => {
        const api = apiRef.current;
        if (!api) {
          throw new Error("Document is not ready");
        }
        const buffer = await api.save();
        if (!buffer) {
          throw new Error("Document could not be serialized");
        }
        return new Uint8Array(buffer);
      },
    }),
    [],
  );

  const handleReady = useCallback(
    (api: DocxEditorRef) => {
      apiRef.current = api;
      callbacks.markReady();
    },
    [callbacks],
  );

  const handleError = useCallback(
    (error: Error, info?: { recoverable: boolean }) => {
      callbacks.handleError(error, info?.recoverable ?? false);
    },
    [callbacks],
  );

  return (
    <DocxEditor
      file={file}
      fileName={fileName}
      documentNameEditable={false}
      renderLogo={renderNoLogo}
      colorMode={isDark ? "dark" : "light"}
      i18n={LOCALE_STRINGS[locale]}
      showFileOpen={false}
      showHelpMenu={false}
      downloadOnSave={false}
      loadingIndicator={<OfficeEditorLoading />}
      style={OFFICE_EDITOR_STYLE}
      onSaveRequest={callbacks.handleSaveRequest}
      onDocumentChange={callbacks.handleChange}
      onError={handleError}
      onReady={handleReady}
    />
  );
}
