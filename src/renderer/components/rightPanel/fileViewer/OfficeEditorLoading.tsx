import { Loader2 } from "lucide-react";

/** Office 编辑器代码与文档加载中的占位。 */
export function OfficeEditorLoading(): React.JSX.Element {
  return (
    <div className="file-preview-loading">
      <Loader2 className="spin" size={18} />
    </div>
  );
}
