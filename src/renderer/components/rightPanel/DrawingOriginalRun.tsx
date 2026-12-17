import { useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import { drawingText } from "./drawingWorkbenchText";
import "./drawingHistoryRun.css";

/** 只读原运行，不依赖当前模型或仍然存在的预设。 */
export function DrawingOriginalRun({
  text,
  onClose,
}: {
  text: string;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      className="drawing-original-run"
      ref={ref}
      onCancel={onClose}
      aria-label={drawingText(locale, "originalRun")}
    >
      <header>
        <strong>{drawingText(locale, "originalRun")}</strong>
        <button type="button" onClick={onClose}>
          {drawingText(locale, "closeRun")}
        </button>
      </header>
      <pre tabIndex={0}>{text}</pre>
    </dialog>
  );
}
