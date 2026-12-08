export type ProjectTabLabelInput = {
  projectName: string;
  sessionTitle: string;
  projectTabCount: number;
};

export type ProjectTabLabel = {
  projectLabel: string;
  sessionLabel: string;
  showSession: boolean;
  fullTitle: string;
};

export function resolveProjectTabLabel(
  input: ProjectTabLabelInput,
  newChatLabel: string,
): ProjectTabLabel {
  const projectLabel = input.projectName.trim();
  const sessionLabel = input.sessionTitle.trim() || newChatLabel;
  const showSession = input.projectTabCount > 1;
  return {
    projectLabel,
    sessionLabel,
    showSession,
    fullTitle: `${projectLabel} · ${sessionLabel}`,
  };
}
