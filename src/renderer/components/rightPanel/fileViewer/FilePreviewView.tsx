import type { FilePreviewResult } from "../../../../preload";
import { DatabasePreview } from "./DatabasePreview";
import { SpreadsheetPreview } from "./SpreadsheetPreview";

type FilePreviewViewProps = {
  preview: FilePreviewResult;
  activeSection: string;
  loadingSection: string | null;
  onSelectSection: (name: string) => void;
};

/** 按预览类型分派到对应的只读预览组件（旧版工作簿 / SQLite）。 */
export function FilePreviewView({
  preview,
  activeSection,
  loadingSection,
  onSelectSection,
}: FilePreviewViewProps): React.JSX.Element | null {
  switch (preview.kind) {
    case "spreadsheet":
      return (
        <SpreadsheetPreview
          preview={preview}
          activeSection={activeSection}
          loadingSection={loadingSection}
          onSelectSection={onSelectSection}
        />
      );
    case "database":
      return (
        <DatabasePreview
          preview={preview}
          activeSection={activeSection}
          loadingSection={loadingSection}
          onSelectSection={onSelectSection}
        />
      );
    default:
      return null;
  }
}
