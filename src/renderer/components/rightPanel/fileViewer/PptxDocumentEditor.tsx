import { PptxEditor, type PptxAsyncEditorApi } from "@betteroffice/pptx-react";
import { zhCN } from "@betteroffice/pptx-i18n/zh-CN";
import { zhTW } from "@betteroffice/pptx-i18n/zh-TW";
import { useCallback, useImperativeHandle, useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { OfficeEditorLoading } from "./OfficeEditorLoading";
import {
  OFFICE_EDITOR_STYLE,
  useOfficeEditorCallbacks,
  type OfficeEditorProps,
} from "./officeEditor";

const LOCALE_STRINGS = { en: undefined, "zh-CN": zhCN, "zh-TW": zhTW };

/**
 * 不额外提供字体：文档用到的字体由编辑器从随包分发的字体包中加载（defaultFonts）。
 * 必须是稳定引用，数组变化会让编辑器重新打开演示文稿。
 */
const NO_HOST_FONTS: readonly [] = [];

/** 演示文稿编辑器：幻灯片画布 + 缩略图栏 + 格式工具栏，引擎在 Worker 中运行。 */
export default function PptxDocumentEditor({
  ref,
  data,
  fileName,
  onChange,
  onSaveRequest,
  onError,
}: OfficeEditorProps): React.JSX.Element {
  const { locale } = useI18n();
  const [file] = useState(data);
  const apiRef = useRef<PptxAsyncEditorApi | null>(null);
  const callbacks = useOfficeEditorCallbacks({
    onChange,
    onSaveRequest,
    onError,
  });

  useImperativeHandle(
    ref,
    () => ({
      save: () => {
        const api = apiRef.current;
        return api
          ? api.save()
          : Promise.reject(new Error("Presentation is not ready"));
      },
    }),
    [],
  );

  const handleReady = useCallback(
    (api: PptxAsyncEditorApi) => {
      apiRef.current = api;
      callbacks.markReady();
      return () => {
        apiRef.current = null;
      };
    },
    [callbacks],
  );

  return (
    <PptxEditor
      file={file}
      fileName={fileName}
      fonts={NO_HOST_FONTS}
      i18n={LOCALE_STRINGS[locale]}
      downloadOnSave={false}
      loadingIndicator={<OfficeEditorLoading />}
      style={OFFICE_EDITOR_STYLE}
      onSaveRequest={callbacks.handleSaveRequest}
      onDocumentChange={callbacks.handleChange}
      onError={callbacks.handleError}
      onReady={handleReady}
    />
  );
}
