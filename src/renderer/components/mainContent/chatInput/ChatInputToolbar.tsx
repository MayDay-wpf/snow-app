import {
  Command,
  Feather,
  GitBranch,
  ShieldAlert,
  Target,
  Workflow,
} from "lucide-react";
import type { ComponentProps, RefObject } from "react";
import { useI18n } from "../../../i18n";
import { resolveModelParams } from "../../../../shared/modelParamOverrides";
import { Tooltip } from "../../common/Tooltip";
import { BeeIcon } from "../../icons/beeIcon";
import { ChatInputPluginButtons } from "./ChatInputPluginButtons";
import { splitDraftText } from "./fileTagUtils";
import { ModelSelector } from "./ModelSelector";
import { PlusMenu, type PlusMenuSection } from "./PlusMenu";
import { TokenUsageRing } from "./TokenUsageRing";
import { WorktreeSessionSelector } from "./WorktreeSessionSelector";
import { ChatInputActionButtons } from "./ChatInputActionButtons";
import { LspStatusBadge } from "./LspStatusBadge";
import type { ChatInputViewProps } from "./types";

type ChatInputToolbarProps = ComponentProps<typeof ModelSelector> &
  Pick<
    ChatInputViewProps,
    | "projectId"
    | "value"
    | "tokenUsage"
    | "isAborting"
    | "isCompacting"
    | "handleAbort"
    | "handleSend"
    | "sendKeyMode"
    | "setSendKeyMode"
    | "yoloMode"
    | "isUpdatingYoloMode"
    | "onYoloModeChange"
    | "onRefreshYoloMode"
    | "liteMode"
    | "isUpdatingLiteMode"
    | "onLiteModeChange"
    | "onRefreshLiteMode"
    | "goalMode"
    | "isUpdatingGoalMode"
    | "onGoalModeChange"
    | "onRefreshGoalMode"
    | "worktreeMode"
    | "isUpdatingWorktreeMode"
    | "onWorktreeModeChange"
    | "onRefreshWorktreeMode"
    | "workflowMode"
    | "isUpdatingWorkflowMode"
    | "onWorkflowModeChange"
    | "onRefreshWorkflowMode"
    | "swarmMode"
    | "isUpdatingSwarmMode"
    | "onSwarmModeChange"
    | "onRefreshSwarmMode"
    | "isSubAgentConversation"
    | "goalModeTokenBudget"
    | "onGoalModeTokenBudgetChange"
    | "autoFormatEnabled"
    | "onAutoFormatChange"
    | "onRefreshAutoFormat"
    | "toolCorrectionEnabled"
    | "onToolCorrectionChange"
    | "onRefreshToolCorrection"
    | "contextFoldEnabled"
    | "onContextFoldChange"
    | "onRefreshContextFold"
    | "checkpointEnabled"
    | "onCheckpointChange"
    | "onRefreshCheckpoint"
  > & {
    plusMenuSections: PlusMenuSection[];
    commandTriggerRef: RefObject<HTMLButtonElement | null>;
    isCommandOpen: boolean;
    handleToggleCommand: () => void;
    /** 打开输入区 WorkFlow 手动编排器弹窗。 */
    onOpenWorkflowComposer?: () => void;
    sessionKey?: string;
    conversationId?: string | null;
    isVideoUploading?: boolean;
  };

export const ChatInputToolbar = ({
  projectId,
  sessionKey,
  conversationId,
  plusMenuSections,
  commandTriggerRef,
  isCommandOpen,
  handleToggleCommand,
  onOpenWorkflowComposer,
  value,
  tokenUsage,
  isAborting,
  isCompacting,
  handleAbort,
  handleSend,
  isVideoUploading = false,
  isSubAgentConversation,
  sendKeyMode,
  setSendKeyMode,
  ...modelSelectorProps
}: ChatInputToolbarProps): React.JSX.Element => {
  const { t } = useI18n();
  const {
    yoloMode,
    isUpdatingYoloMode,
    onYoloModeChange,
    onRefreshYoloMode,
    liteMode,
    isUpdatingLiteMode,
    onLiteModeChange,
    onRefreshLiteMode,
    goalMode,
    isUpdatingGoalMode,
    onGoalModeChange,
    onRefreshGoalMode,
    worktreeMode,
    isUpdatingWorktreeMode,
    onWorktreeModeChange,
    onRefreshWorktreeMode,
    workflowMode,
    isUpdatingWorkflowMode,
    onWorkflowModeChange,
    onRefreshWorkflowMode,
    swarmMode,
    isUpdatingSwarmMode,
    onSwarmModeChange,
    onRefreshSwarmMode,
    goalModeTokenBudget,
    onGoalModeTokenBudgetChange,
    autoFormatEnabled,
    onAutoFormatChange,
    onRefreshAutoFormat,
    toolCorrectionEnabled,
    onToolCorrectionChange,
    onRefreshToolCorrection,
    contextFoldEnabled,
    onContextFoldChange,
    onRefreshContextFold,
    checkpointEnabled,
    onCheckpointChange,
    onRefreshCheckpoint,
    isStreaming,
    runtimeApiConfig,
    isLoadingApiConfig,
  } = modelSelectorProps;

  const isSessionRunning = isStreaming || isAborting || isCompacting;
  // Token 用量环按当前所选模型的生效窗口计算：档案内的模型覆盖优先。
  const effectiveMaxContextTokens = runtimeApiConfig
    ? resolveModelParams(runtimeApiConfig, modelSelectorProps.selectedModel)
        .maxContextTokens
    : null;

  return (
    <div className="input-toolbar">
      <div className="toolbar-left">
        <LspStatusBadge
          projectId={projectId}
          onOpenSettings={
            modelSelectorProps.onNavigateToView
              ? () => modelSelectorProps.onNavigateToView?.("lsp-settings")
              : undefined
          }
        />
        <PlusMenu
          sections={plusMenuSections}
          modesLocked={isSessionRunning}
          yoloMode={yoloMode}
          isUpdatingYoloMode={isUpdatingYoloMode}
          onYoloModeChange={onYoloModeChange}
          onRefreshYoloMode={onRefreshYoloMode}
          liteMode={liteMode}
          isUpdatingLiteMode={isUpdatingLiteMode}
          onLiteModeChange={onLiteModeChange}
          onRefreshLiteMode={onRefreshLiteMode}
          goalMode={goalMode}
          isUpdatingGoalMode={isUpdatingGoalMode}
          onGoalModeChange={
            isSubAgentConversation ? undefined : onGoalModeChange
          }
          onRefreshGoalMode={onRefreshGoalMode}
          worktreeMode={worktreeMode}
          isUpdatingWorktreeMode={isUpdatingWorktreeMode}
          onWorktreeModeChange={
            isSubAgentConversation ? undefined : onWorktreeModeChange
          }
          onRefreshWorktreeMode={onRefreshWorktreeMode}
          workflowMode={workflowMode}
          isUpdatingWorkflowMode={isUpdatingWorkflowMode}
          onWorkflowModeChange={
            isSubAgentConversation ? undefined : onWorkflowModeChange
          }
          onRefreshWorkflowMode={onRefreshWorkflowMode}
          swarmMode={swarmMode}
          isUpdatingSwarmMode={isUpdatingSwarmMode}
          onSwarmModeChange={
            isSubAgentConversation ? undefined : onSwarmModeChange
          }
          onRefreshSwarmMode={onRefreshSwarmMode}
          goalModeTokenBudget={goalModeTokenBudget}
          onGoalModeTokenBudgetChange={
            isSubAgentConversation ? undefined : onGoalModeTokenBudgetChange
          }
          autoFormatEnabled={autoFormatEnabled}
          onAutoFormatChange={onAutoFormatChange}
          onRefreshAutoFormat={onRefreshAutoFormat}
          toolCorrectionEnabled={toolCorrectionEnabled}
          onToolCorrectionChange={onToolCorrectionChange}
          onRefreshToolCorrection={onRefreshToolCorrection}
          contextFoldEnabled={contextFoldEnabled}
          onContextFoldChange={onContextFoldChange}
          onRefreshContextFold={onRefreshContextFold}
          checkpointEnabled={checkpointEnabled}
          onCheckpointChange={onCheckpointChange}
          onRefreshCheckpoint={onRefreshCheckpoint}
        />
        <WorktreeSessionSelector />
        <button
          ref={commandTriggerRef}
          className={`toolbar-btn command-trigger${
            isCommandOpen ? " is-active" : ""
          }`}
          aria-label={t("chatCommand.trigger")}
          aria-expanded={isCommandOpen}
          onClick={handleToggleCommand}
          type="button"
          title={t("chatCommand.trigger")}
        >
          <Command size={15} />
        </button>
        {(goalMode ||
          worktreeMode ||
          yoloMode ||
          liteMode ||
          workflowMode ||
          swarmMode) && <span className="toolbar-divider" aria-hidden="true" />}
        {goalMode && (
          <Tooltip content={t("plusMenu.goalModeDescription")}>
            <span
              className="mode-badge"
              aria-label={t("plusMenu.goalModeDescription")}
            >
              <Target size={14} />
            </span>
          </Tooltip>
        )}
        {worktreeMode && (
          <Tooltip content={t("plusMenu.worktreeModeDescription")}>
            <span
              className="mode-badge"
              aria-label={t("plusMenu.worktreeModeDescription")}
            >
              <GitBranch size={14} />
            </span>
          </Tooltip>
        )}
        {/* WorkFlow 模式开启时才提供手动编排入口：复用原 WorkFlow 模式徽标的位置，
            按钮本身即模式指示（原静态徽标已移除）。 */}
        {workflowMode && (
          <Tooltip content={t("workflowComposer.tooltip")}>
            <button
              className="toolbar-btn workflow-composer-trigger"
              aria-label={t("workflowComposer.tooltip")}
              disabled={isSubAgentConversation}
              onClick={onOpenWorkflowComposer}
              type="button"
            >
              <Workflow size={15} />
            </button>
          </Tooltip>
        )}
        {swarmMode && (
          <Tooltip content={t("plusMenu.swarmModeActive")}>
            <span
              className="mode-badge"
              aria-label={t("plusMenu.swarmModeActive")}
            >
              <BeeIcon size={14} />
            </span>
          </Tooltip>
        )}
        {yoloMode && (
          <Tooltip content={t("plusMenu.yoloModeActive")}>
            <span
              className="mode-badge yolo-mode-badge"
              aria-label={t("plusMenu.yoloModeActive")}
            >
              <ShieldAlert size={14} />
            </span>
          </Tooltip>
        )}
        {liteMode && (
          <Tooltip content={t("plusMenu.liteModeActive")}>
            <span
              className="mode-badge lite-mode-badge"
              aria-label={t("plusMenu.liteModeActive")}
            >
              <Feather size={14} />
            </span>
          </Tooltip>
        )}
      </div>
      <div className="toolbar-right">
        <ChatInputPluginButtons
          sessionKey={sessionKey}
          conversationId={conversationId}
          parametersKey={JSON.stringify([
            modelSelectorProps.selectedApiProfile,
            modelSelectorProps.selectedModel,
            modelSelectorProps.thinkingValue,
            modelSelectorProps.responsesFastMode,
          ])}
          apiConfigIdentity={runtimeApiConfig}
          disabled={
            isLoadingApiConfig ||
            !runtimeApiConfig ||
            modelSelectorProps.apiConfigs.length === 0 ||
            !splitDraftText(value).text.trim()
          }
        />
        <ModelSelector {...modelSelectorProps} />
        <TokenUsageRing
          tokenUsage={tokenUsage}
          maxContextTokens={effectiveMaxContextTokens}
          isLoading={isLoadingApiConfig}
        />
        <ChatInputActionButtons
          sessionKey={sessionKey ?? ""}
          value={value}
          isStreaming={isStreaming}
          isAborting={isAborting}
          apiConfigs={modelSelectorProps.apiConfigs}
          runtimeApiConfig={runtimeApiConfig}
          handleAbort={handleAbort}
          handleSend={handleSend}
          isVideoUploading={isVideoUploading}
          sendKeyMode={sendKeyMode}
          setSendKeyMode={setSendKeyMode}
        />
      </div>
    </div>
  );
};
