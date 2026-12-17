import { Loader2, RefreshCw } from "lucide-react";
import { useI18n } from "../../i18n";
import { CustomSelect } from "../common/CustomSelect";
import { DrawingWorkflowFields } from "./DrawingWorkflowFields";
import type { DrawingWorkflow } from "./useDrawingWorkflow";
import { drawingText } from "./drawingWorkbenchText";
import { workflowDefault } from "./comfyContract";
import { WorkflowLayoutButton } from "./WorkflowLayoutButton";

type Props = { workflow: DrawingWorkflow };
export function WorkflowSize({ workflow }: Props) {
  const { t, locale } = useI18n();
  const {
    comfyControls,
    comfySizeOptions,
    comfySize,
    setComfySize,
    sizeLabel,
    profile,
    defaultSize,
    comfyContractLoading,
    refreshComfyContract,
    binding,
  } = workflow;
  const channelDefaultSize = defaultSize
    ? `${defaultSize.width}x${defaultSize.height}`
    : "";
  return (
    <>
      {comfyControls?.sizeWritable && comfySizeOptions.length > 0 ? (
        <label className="ai-drawing-param">
          <span className="ai-drawing-param-label">{sizeLabel}</span>
          <CustomSelect
            value={comfySize}
            options={[
              {
                value: "",
                label: channelDefaultSize
                  ? t("rightPanel.aiDrawing.workflowSizeDefault", {
                      defaultValue: "默认 {{size}}",
                      values: { size: channelDefaultSize },
                    })
                  : t("rightPanel.aiDrawing.workflowTemplateDefault", {
                      defaultValue: "沿用模板",
                    }),
              },
              ...comfySizeOptions.map((size) => ({
                value: size,
                label: size.replace("x", " × "),
              })),
            ]}
            onChange={setComfySize}
            portal
          />
        </label>
      ) : profile && comfyControls?.sizeWritable ? (
        <label className="ai-drawing-param">
          <span className="ai-drawing-param-label">{sizeLabel}</span>
          <input
            className="ai-drawing-seed-input"
            value={comfySize}
            placeholder={channelDefaultSize || "W × H"}
            onChange={(event) =>
              setComfySize(
                event.target.value
                  .toLowerCase()
                  .replace(/×/g, "x")
                  .replace(/\s/g, ""),
              )
            }
          />
        </label>
      ) : null}{" "}
      {/* 契约状态：读取中显示转圈；读不到时点击重试；**就绪后仍保留入口**。
              缓存键只含工作流文件名、不含文件内容，改过工作流后不会自动重读，
              若此时把按钮隐藏就再没有手动重读的地方（只能切模型再切回）。 */}
      {
        <button
          type="button"
          className="ai-drawing-random-count-btn"
          disabled={comfyContractLoading}
          onClick={refreshComfyContract}
          title={
            comfyContractLoading
              ? t("rightPanel.aiDrawing.workflowContractLoading", {
                  defaultValue: "正在读取工作流参数…",
                })
              : binding.blocked
                ? drawingText(locale, "unavailable")
                : comfyControls
                  ? t("rightPanel.aiDrawing.workflowContractReload", {
                      defaultValue:
                        "重新读取工作流参数（改过工作流文件后点这里）",
                    })
                  : t("rightPanel.aiDrawing.workflowContractUnavailable", {
                      defaultValue:
                        "读不到工作流参数（ComfyUI 未启动？），当前只提供提示词；点击重试",
                    })
          }
        >
          {comfyContractLoading ? (
            <Loader2 size={14} strokeWidth={1.8} className="animate-spin" />
          ) : (
            <RefreshCw size={14} strokeWidth={1.8} />
          )}
        </button>
      }
    </>
  );
}
export function WorkflowBasic({ workflow }: Props) {
  const { workflowWarning, comfyBasicScalars, comfyScalarValues, changeField } =
    workflow;
  return (
    <>
      {workflowWarning && (
        <span role="status" className="drawing-workflow-warning">
          {workflowWarning}
        </span>
      )}
      <DrawingWorkflowFields
        controls={comfyBasicScalars}
        values={comfyScalarValues}
        onChange={changeField}
      />
    </>
  );
}
export function WorkflowAdvanced({ workflow }: Props) {
  const { t, locale } = useI18n();
  const {
    comfyAdvancedScalars,
    comfyScalarValues,
    changeField,
    comfyControls,
    profile,
    comfyNegative,
    setComfyNegative,
    comfyLayout,
    comfyLayoutCanvasSize,
    setComfyLayout,
  } = workflow;
  return (
    <>
      <DrawingWorkflowFields
        controls={comfyAdvancedScalars}
        values={comfyScalarValues}
        onChange={changeField}
      />

      {comfyControls?.negativeWritable ? (
        <label className="ai-drawing-param ai-drawing-param-negative">
          <span className="ai-drawing-param-label">
            {profile?.ui?.negative?.label ||
              t("rightPanel.aiDrawing.workflowNegative", {
                defaultValue: "负向词",
              })}
          </span>
          <textarea
            className="ai-drawing-negative-input"
            value={comfyNegative}
            rows={2}
            placeholder={
              workflowDefault(comfyControls.visible.get("negative"), profile)
                .source === "preset"
                ? `${drawingText(locale, "preset")}: ${comfyControls.negativeTemplate}`
                : comfyControls.negativeTemplate
                  ? t("rightPanel.aiDrawing.workflowNegativeTemplate", {
                      defaultValue: "留空沿用模板：{{value}}",
                      values: { value: comfyControls.negativeTemplate },
                    })
                  : t("rightPanel.aiDrawing.workflowTemplateDefault", {
                      defaultValue: "沿用模板",
                    })
            }
            onChange={(event) => setComfyNegative(event.target.value)}
          />
        </label>
      ) : null}
      {/* 结构化布局（MOSS 布局板）：参数栏只放缩略图与入口，
                真正的拖框编辑在大弹窗里 —— 400px 宽的面板没法精确分区。 */}
      {comfyControls?.layout ? (
        <div className="ai-drawing-param">
          <span className="ai-drawing-param-label">
            {profile?.ui?.[comfyControls.layout.name]?.label ||
              t("rightPanel.aiDrawing.layout.field", {
                defaultValue: "布局",
              })}
          </span>
          <div className="ai-drawing-layout-entry">
            <div
              className="ai-drawing-layout-thumb"
              style={{
                aspectRatio: `${comfyLayoutCanvasSize.width} / ${comfyLayoutCanvasSize.height}`,
              }}
              aria-hidden="true"
            >
              {(comfyLayout?.items ?? []).map((item, index) => {
                const [x1, y1, x2, y2] = item.box;
                return (
                  <span
                    key={index}
                    style={{
                      left: `${(x1 / comfyLayoutCanvasSize.width) * 100}%`,
                      top: `${(y1 / comfyLayoutCanvasSize.height) * 100}%`,
                      width: `${((x2 - x1) / comfyLayoutCanvasSize.width) * 100}%`,
                      height: `${((y2 - y1) / comfyLayoutCanvasSize.height) * 100}%`,
                    }}
                  />
                );
              })}
            </div>
            <span className="ai-drawing-layout-entry-state">
              {comfyLayout
                ? t("rightPanel.aiDrawing.layout.stateCustom", {
                    defaultValue: "自定义布局 · {{count}} 个区块",
                    values: { count: comfyLayout.items.length },
                  })
                : t("rightPanel.aiDrawing.layout.stateTemplate", {
                    defaultValue: "使用工作流模板布局",
                  })}
            </span>
            <WorkflowLayoutButton workflow={workflow} />
            {comfyLayout ? (
              <button type="button" onClick={() => setComfyLayout(null)}>
                {t("rightPanel.aiDrawing.layout.useTemplate", {
                  defaultValue: "改用模板",
                })}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
