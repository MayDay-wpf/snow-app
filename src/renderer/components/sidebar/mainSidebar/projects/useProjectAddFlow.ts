import { useEffect, useMemo, useRef, useState } from "react";

import type {
  ProjectCollectionRecord,
  WorkspaceDirectoryInput,
  WorkspaceDirectoryKind,
  WorkspaceDirectoryRecord,
  WorkspaceGitState,
} from "../../../../../preload";
import { useI18n } from "../../../../i18n";
import type { SshWizardOptions } from "../../types";
import { isCloneCanceledError, type CloneTask } from "./cloneTasks";
import {
  findNewlyAddedDirectory,
  NEW_COLLECTION_CHOICE_VALUE,
  type PendingCollectionAssignment,
} from "./collectionChoice";
import {
  createDirectoryId,
  deriveRepoNameFromUrl,
  joinCloneTargetPath,
  toWorkspaceDirectoryInput,
} from "./directoryInputs";

type AddDirectoryMode = "" | WorkspaceDirectoryKind;

/** 合集归属的来源槽位：菜单内的本地目录/新建项目、后台克隆、SSH 向导。 */
type PendingCollectionSource = "menu" | "clone" | "ssh";

type UseProjectAddFlowOptions = {
  workspaceDirectories: WorkspaceDirectoryRecord[];
  setWorkspaceDirectories: (directories: WorkspaceDirectoryRecord[]) => void;
  persistWorkspaceDirectory: (
    item: WorkspaceDirectoryInput,
  ) => Promise<WorkspaceDirectoryRecord[] | null>;
  createCollection: (
    name: string,
    memberDirectoryIds?: string[],
  ) => Promise<boolean>;
  updateCollectionColor: (
    collectionId: string,
    color: string,
  ) => Promise<boolean>;
  renameCollection: (collectionId: string, name: string) => Promise<boolean>;
  /** 把新添加的目录加入指定合集（合集右键「添加项目」流程的目标合集） */
  addProjectToCollection: (
    collectionId: string,
    directoryId: string,
  ) => Promise<boolean>;
  setIsSavingDirectory: (saving: boolean) => void;
  setDirectoryError: (message: string | null) => void;
  /** 打开 SSH 连接向导；取消/失败与成功时分别回调（用于清理或收尾一次性状态） */
  onOpenSshWizard?: (options?: SshWizardOptions) => void;
};

export function useProjectAddFlow({
  workspaceDirectories,
  setWorkspaceDirectories,
  persistWorkspaceDirectory,
  createCollection,
  updateCollectionColor,
  renameCollection,
  addProjectToCollection,
  setIsSavingDirectory,
  setDirectoryError,
  onOpenSshWizard,
}: UseProjectAddFlowOptions) {
  const { t } = useI18n();
  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false);
  const [addDirectoryMode, setAddDirectoryMode] =
    useState<AddDirectoryMode>("");
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const [projectNameInput, setProjectNameInput] = useState("");
  const [isAddLocalDialogOpen, setIsAddLocalDialogOpen] = useState(false);
  const [selectedLocalPath, setSelectedLocalPath] = useState("");
  // 选中目录后的 Git 探测结果：未安装 Git 或已是仓库时不展示初始化提示。
  const [gitState, setGitState] = useState<WorkspaceGitState | null>(null);
  const [shouldInitGit, setShouldInitGit] = useState(false);
  const [isDraggingLocalDirectory, setIsDraggingLocalDirectory] =
    useState(false);
  const [isCloneRepoOpen, setIsCloneRepoOpen] = useState(false);
  const [cloneRepoUrl, setCloneRepoUrl] = useState("");
  const [cloneParentPath, setCloneParentPath] = useState("");
  // 克隆任务：弹窗关闭后克隆仍在后台进行，占位条目在侧边栏项目区
  // 展示进度与取消入口，因此任务列表独立于弹窗的开关状态。
  const [cloneTasks, setCloneTasks] = useState<CloneTask[]>([]);
  const [activeCloneStreamId, setActiveCloneStreamId] = useState<string | null>(
    null,
  );
  const [isCloneSubmitting, setIsCloneSubmitting] = useState(false);
  const [isCloneAborting, setIsCloneAborting] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  // 克隆失败时判断错误该落在弹窗还是占位条目：克隆期间用户可能已经
  // 关闭弹窗，异步回调读不到最新 state，故镜像到 ref。
  const isCloneRepoOpenRef = useRef(false);
  isCloneRepoOpenRef.current = isCloneRepoOpen;
  const [isCreateCollectionOpen, setIsCreateCollectionOpen] = useState(false);
  const [createCollectionName, setCreateCollectionName] = useState("");
  const [isRenameCollectionOpen, setIsRenameCollectionOpen] = useState(false);
  const [renameCollectionName, setRenameCollectionName] = useState("");
  const [renameCollectionColor, setRenameCollectionColor] = useState("");
  const [editingCollection, setEditingCollection] =
    useState<ProjectCollectionRecord | null>(null);
  // 关联项目：以某个目录为锚点，勾选其它目录组成关联项目组（创建即关联）。
  const [isLinkProjectsOpen, setIsLinkProjectsOpen] = useState(false);
  const [linkProjectsSource, setLinkProjectsSource] =
    useState<WorkspaceDirectoryRecord | null>(null);
  const [linkProjectsSelection, setLinkProjectsSelection] = useState<
    Set<string>
  >(() => new Set());
  const [linkProjectsName, setLinkProjectsName] = useState("");

  // 合集右键「添加项目」：目标合集 id，以及异步回调读取用的 ref 镜像
  // （回调闭包读不到最新 state）。
  const [collectionAddTargetId, setCollectionAddTargetId] = useState<
    string | null
  >(null);
  const collectionAddTargetIdRef = useRef<string | null>(null);
  collectionAddTargetIdRef.current = collectionAddTargetId;
  // 目标锁当前被哪个来源槽位认领：克隆失败/中止时只释放自己认领的锁，
  // 避免误清期间另一合集右键「添加项目」新建立的目标锁。
  const collectionAddTargetSourceRef = useRef<PendingCollectionSource | null>(
    null,
  );

  // 「添加项目时同时加入合集」的菜单选择：空字符串=不加入，合集 id=加入该合集，
  // NEW_COLLECTION_CHOICE_VALUE=就地新建合集。名称仅在新建时使用。
  const [collectionChoice, setCollectionChoiceState] = useState("");
  const [newCollectionName, setNewCollectionNameState] = useState("");
  const collectionChoiceRef = useRef("");
  const newCollectionNameRef = useRef("");

  // 已定格的合集归属按来源分槽位：后台克隆、SSH 向导与菜单内的
  // 本地目录/新建项目可以并行，彼此不能覆盖或误消费对方的归属。
  const pendingCollectionRef = useRef<
    Record<PendingCollectionSource, PendingCollectionAssignment | null>
  >({
    menu: null,
    clone: null,
    ssh: null,
  });

  // 选中文件夹后探测 Git 环境：仅当已安装 Git 且目录尚未初始化时提示。
  useEffect(() => {
    const targetPath = isAddLocalDialogOpen ? selectedLocalPath.trim() : "";
    setGitState(null);
    setShouldInitGit(false);
    if (!targetPath) {
      return;
    }

    let cancelled = false;
    void window.snow
      .getWorkspaceGitState(targetPath)
      .then((state) => {
        if (cancelled) {
          return;
        }
        setGitState(state);
      })
      .catch(() => {
        // 探测失败不阻塞添加，按无 Git 环境处理。
        if (!cancelled) {
          setGitState(null);
          setShouldInitGit(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isAddLocalDialogOpen, selectedLocalPath]);

  // 克隆的最终目录预览：所选保存位置 + 从仓库地址推导出的项目名。
  const cloneTargetPreview = useMemo(() => {
    const parentPath = cloneParentPath.trim();
    const repoName = deriveRepoNameFromUrl(cloneRepoUrl);
    if (!parentPath || !repoName) {
      return "";
    }
    return joinCloneTargetPath(parentPath, repoName);
  }, [cloneParentPath, cloneRepoUrl]);

  // 弹窗展示的进度：来自弹窗发起的那次克隆任务（关闭弹窗后任务仍在
  // 占位条目里继续，这里只是保持同一份数据源）。
  const activeCloneTask = useMemo(
    () =>
      cloneTasks.find((task) => task.streamId === activeCloneStreamId) ?? null,
    [activeCloneStreamId, cloneTasks],
  );

  /** 清掉「合集右键入口」锁定的目标合集（与已定格的归属互不影响）。 */
  const clearCollectionTarget = (): void => {
    collectionAddTargetIdRef.current = null;
    collectionAddTargetSourceRef.current = null;
    setCollectionAddTargetId(null);
  };

  /** 仅当目标锁仍由该来源认领时才释放，避免并行流程互相误清。 */
  const releaseCollectionTargetForSource = (
    source: PendingCollectionSource,
  ): void => {
    if (collectionAddTargetSourceRef.current !== source) {
      return;
    }
    clearCollectionTarget();
  };

  /**
   * 清掉某个来源已定格的归属；不传来源时清掉菜单与 SSH 的归属，
   * 但保留后台克隆的归属（克隆仍在跑，落地时要认它）。
   */
  const clearPendingCollection = (source?: PendingCollectionSource): void => {
    if (source) {
      pendingCollectionRef.current[source] = null;
      return;
    }
    pendingCollectionRef.current.menu = null;
    pendingCollectionRef.current.ssh = null;
  };

  /** 合集选择的写入同时更新 ref：异步收尾回调读不到最新的 state；校验错误随之作废。 */
  const setCollectionChoice = (value: string): void => {
    collectionChoiceRef.current = value;
    setCollectionChoiceState(value);
    setDirectoryError(null);
  };

  const setNewCollectionName = (value: string): void => {
    newCollectionNameRef.current = value;
    setNewCollectionNameState(value);
    setDirectoryError(null);
  };

  /** 清空菜单里的合集选择（不影响已定格的归属）。 */
  const resetCollectionChoice = (): void => {
    collectionChoiceRef.current = "";
    setCollectionChoiceState("");
    newCollectionNameRef.current = "";
    setNewCollectionNameState("");
  };

  /**
   * 在「确认添加」时定格本轮归属：此后即使菜单被重新打开、选择被清空，
   * 异步流程结束时仍能落到正确的合集里。没有选择时只清本来源槽位，表示
   * 不加入——不能抹掉并行来源（后台克隆 / SSH 向导）的归属。
   * awaitListChange=true 表示未收到完成回调时只能等目录列表变化来收尾（SSH 向导）。
   */
  const captureCollectionAssignment = (
    source: PendingCollectionSource,
    awaitListChange = false,
  ): void => {
    const knownIds = new Set(
      workspaceDirectories.map((directory) => directory.directoryId),
    );
    const targetCollectionId = collectionAddTargetIdRef.current;
    if (targetCollectionId) {
      pendingCollectionRef.current[source] = {
        collectionId: targetCollectionId,
        createName: "",
        knownIds,
        awaitListChange,
        fromTarget: true,
      };
      collectionAddTargetSourceRef.current = source;
      return;
    }
    const choice = collectionChoiceRef.current;
    if (!choice) {
      pendingCollectionRef.current[source] = null;
      return;
    }
    pendingCollectionRef.current[source] = {
      collectionId: choice === NEW_COLLECTION_CHOICE_VALUE ? null : choice,
      createName:
        choice === NEW_COLLECTION_CHOICE_VALUE
          ? newCollectionNameRef.current.trim()
          : "",
      knownIds,
      awaitListChange,
      fromTarget: false,
    };
  };

  /**
   * 选中「新建合集…」却没填名字时不放行：此时继续添加会得到「选了合集却没进合集」
   * 的结果。返回 true 表示校验通过。
   */
  const validateCollectionChoice = (): boolean => {
    if (
      collectionChoiceRef.current !== NEW_COLLECTION_CHOICE_VALUE ||
      newCollectionNameRef.current.trim()
    ) {
      return true;
    }
    setDirectoryError(
      t("sidebar.addProjectNewCollectionNameRequired", {
        defaultValue: "Enter a name for the new collection first.",
      }),
    );
    return false;
  };

  /** 合集右键「添加项目」：记录目标合集，本轮新添加的目录自动加入该合集。 */
  const handleCollectionAddProjectOpen = (
    collection: ProjectCollectionRecord,
  ): void => {
    setDirectoryError(null);
    setAddDirectoryMode("");
    resetCollectionChoice();
    // 只清菜单本轮未消费的归属；后台克隆/SSH 的归属归各自的来源槽位。
    clearPendingCollection("menu");
    collectionAddTargetIdRef.current = collection.collectionId;
    collectionAddTargetSourceRef.current = null;
    setCollectionAddTargetId(collection.collectionId);
    setIsAddMenuOpen(true);
  };

  /**
   * 一轮添加的收尾：把该来源已定格的合集归属落到本轮产出的目录上。
   * `addedDirectoryId` 由能直接算出目标 id 的入口（本地目录、克隆、SSH）给出；
   * 拿不到时（新建项目）退回按快照识别。
   * 目录未新增（如重复添加已有路径）时只清理归属，不产生副作用。
   */
  const finalizeCollectionAddProject = (
    source: PendingCollectionSource,
    directories: WorkspaceDirectoryRecord[],
    addedDirectoryId?: string,
  ): void => {
    const pending = pendingCollectionRef.current[source];
    if (!pending) {
      return;
    }
    pendingCollectionRef.current[source] = null;
    if (pending.fromTarget) {
      clearCollectionTarget();
    }

    let targetDirectoryId: string | undefined;
    if (addedDirectoryId) {
      // 目标 id 已在开始添加前存在（如重复添加已有路径）：按「没有新增」处理，
      // 不把旧项目加进合集。
      if (pending.knownIds.has(addedDirectoryId)) {
        return;
      }
      targetDirectoryId = addedDirectoryId;
    } else {
      targetDirectoryId = findNewlyAddedDirectory(
        directories,
        pending.knownIds,
      )?.directoryId;
    }
    if (!targetDirectoryId) {
      return;
    }

    if (pending.collectionId) {
      void addProjectToCollection(pending.collectionId, targetDirectoryId);
      return;
    }

    if (pending.createName) {
      void createCollection(pending.createName, [targetDirectoryId]);
    }
  };

  const resetAddMenu = (): void => {
    setAddDirectoryMode("");
    setIsAddMenuOpen(false);
  };

  const openAddMenu = (): void => {
    setDirectoryError(null);
    setAddDirectoryMode("");
    // 重新打开菜单等于开始新一轮：清掉上一个入口的目标锁与未消费归属。
    // 后台克隆的归属在 clone 槽位，不受菜单开关影响。
    clearCollectionTarget();
    clearPendingCollection();
    resetCollectionChoice();
    setIsAddMenuOpen(true);
  };

  const closeAddMenu = (): void => {
    setIsAddMenuOpen(false);
    setAddDirectoryMode("");
    setDirectoryError(null);
    // 关闭菜单 = 放弃本轮：目标锁与菜单/SSH 归属一并丢弃，避免误加后续目录。
    // 后台克隆的归属不丢（任务仍在跑，落地时要认它）。
    clearCollectionTarget();
    clearPendingCollection();
    resetCollectionChoice();
  };

  const returnToAddMenu = (): void => {
    setDirectoryError(null);
    setIsAddMenuOpen(true);
  };

  // SSH 向导通常经 onCompleted 回调显式收尾；未拿到目录 id 时退回
  // 「列表出现新 SSH 目录」兜底。只认新增的 SSH 目录，避免并发的后台克隆
  //（本地目录）被误认成本轮新增；其它添加方式走各自的显式收尾。
  useEffect(() => {
    const pending = pendingCollectionRef.current.ssh;
    if (!pending?.awaitListChange) {
      return;
    }
    let addedSshDirectoryId: string | undefined;
    for (let index = workspaceDirectories.length - 1; index >= 0; index -= 1) {
      const directory = workspaceDirectories[index];
      if (
        directory.kind === "ssh" &&
        !pending.knownIds.has(directory.directoryId)
      ) {
        addedSshDirectoryId = directory.directoryId;
        break;
      }
    }
    if (!addedSshDirectoryId) {
      return;
    }
    finalizeCollectionAddProject(
      "ssh",
      workspaceDirectories,
      addedSshDirectoryId,
    );
  }, [workspaceDirectories]);

  const handleAddDirectoryModeSelect = (mode: WorkspaceDirectoryKind): void => {
    if (!validateCollectionChoice()) {
      return;
    }
    // 没有可打开的 SSH 向导时直接放弃：不产生流程，也不定格归属。
    if (mode === "ssh" && !onOpenSshWizard) {
      return;
    }
    // 选定添加方式 = 确认这一轮要加项目：此刻定格合集归属。
    captureCollectionAssignment(mode === "ssh" ? "ssh" : "menu", mode === "ssh");
    setAddDirectoryMode(mode);
    setDirectoryError(null);
    setIsAddMenuOpen(false);

    if (mode === "ssh") {
      onOpenSshWizard?.({
        onCanceled: () => {
          clearPendingCollection("ssh");
          clearCollectionTarget();
        },
        onCompleted: (directoryId) => {
          // 成功时由 App 直接给出目录 id：不必等目录列表刷新，也不怕
          // 已有同名 ssh 目录时列表没有新增。
          if (directoryId) {
            finalizeCollectionAddProject("ssh", [], directoryId);
          }
        },
      });
      return;
    }

    setSelectedLocalPath("");
    setIsAddLocalDialogOpen(true);
  };

  const handleSelectLocalDirectory = async (): Promise<void> => {
    setDirectoryError(null);
    try {
      const selectedPath = await window.snow.selectWorkspaceDirectory(
        t("sidebar.selectLocalDirectoryTitle", {
          defaultValue: "Select local workspace directory",
        }),
      );
      if (selectedPath) setSelectedLocalPath(selectedPath);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.selectLocalDirectoryError", {
              defaultValue: "Failed to select local directory",
            }),
      );
    }
  };

  const handleAddLocalDirectoryCancel = (): void => {
    // 取消时返回上一级（选择添加方式），而不是直接关闭整个模态框。
    // 本轮已定格的菜单归属随之作废；合集右键入口的目标锁保留，回到菜单后
    // 仍锁定原合集，用户可重新选择添加方式。
    clearPendingCollection("menu");
    setIsAddLocalDialogOpen(false);
    setSelectedLocalPath("");
    setIsDraggingLocalDirectory(false);
    returnToAddMenu();
  };

  const handleLocalDirectoryDrop = async (files: File[]): Promise<void> => {
    setDirectoryError(null);

    if (files.length !== 1) {
      setDirectoryError(
        t("sidebar.localDirectoryDropSingleError", {
          defaultValue: "Drop exactly one folder.",
        }),
      );
      return;
    }

    try {
      const entries = await window.snow.resolveDroppedFiles(files);
      const entry = entries[0];
      if (!entry?.isDirectory) {
        setDirectoryError(
          t("sidebar.localDirectoryDropTypeError", {
            defaultValue: "Only folders can be added here.",
          }),
        );
        return;
      }
      setSelectedLocalPath(entry.path);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.selectLocalDirectoryError", {
              defaultValue: "Failed to select local directory",
            }),
      );
    }
  };

  const handleAddLocalDirectoryConfirm = async (): Promise<void> => {
    const selectedPath = selectedLocalPath.trim();
    if (!selectedPath) return;

    // 勾选初始化且探测结果仍有效时先执行 git init；失败则留在弹窗内提示。
    if (shouldInitGit && gitState?.gitAvailable && !gitState.isRepository) {
      setIsSavingDirectory(true);
      setDirectoryError(null);
      try {
        await window.snow.initWorkspaceGitRepository(selectedPath);
        setGitState({ gitAvailable: true, isRepository: true });
      } catch (error) {
        setDirectoryError(
          error instanceof Error
            ? error.message
            : t("sidebar.initGitRepositoryError", {
                defaultValue: "Failed to initialize Git repository",
              }),
        );
        setIsSavingDirectory(false);
        return;
      }
    }

    const directories = await persistWorkspaceDirectory(
      toWorkspaceDirectoryInput(
        selectedPath,
        "local",
        workspaceDirectories.length,
      ),
    );
    if (directories) {
      setIsAddLocalDialogOpen(false);
      setSelectedLocalPath("");
      resetAddMenu();
      // 目标 id 是确定的（kind:path），不必靠「列表里多了谁」猜。
      finalizeCollectionAddProject(
        "menu",
        directories,
        createDirectoryId("local", selectedPath),
      );
    }
  };

  const handleCreateProjectModeOpen = (): void => {
    if (!validateCollectionChoice()) {
      return;
    }
    // 进入某个添加方式 = 确认这一轮要加项目：定格合集归属，等创建完成消费。
    captureCollectionAssignment("menu");
    resetAddMenu();
    setDirectoryError(null);
    setProjectNameInput("");
    setIsCreateProjectOpen(true);
  };

  const handleCreateProjectCancel = (): void => {
    // 取消时返回上一级（选择添加方式），而不是直接关闭整个模态框。
    // 同本地目录：只作废本轮菜单归属，合集右键入口的目标锁保留。
    clearPendingCollection("menu");
    setIsCreateProjectOpen(false);
    setProjectNameInput("");
    returnToAddMenu();
  };

  // 创建项目：先让用户选择保存目录（父目录），再交由主进程/Rust 创建文件夹
  // 并作为活动项目写入工作区目录列表。
  const handleCreateProjectConfirm = async (): Promise<void> => {
    const projectName = projectNameInput.trim();
    if (!projectName) {
      return;
    }

    setIsSavingDirectory(true);
    setDirectoryError(null);

    try {
      const parentPath = await window.snow.selectWorkspaceDirectory(
        t("sidebar.selectCreateProjectParentTitle", {
          defaultValue: "Choose a folder to save the new project",
        }),
      );

      if (!parentPath) {
        return;
      }

      const directories = await window.snow.createWorkspaceProject(
        parentPath,
        projectName,
      );
      setWorkspaceDirectories(directories);
      setIsCreateProjectOpen(false);
      setProjectNameInput("");
      // 项目路径由主进程/Rust 拼接，这里不重复推导：按快照识别本轮新增目录。
      finalizeCollectionAddProject("menu", directories);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.createProjectError", {
              defaultValue: "Failed to create project",
            }),
      );
    } finally {
      setIsSavingDirectory(false);
    }
  };

  const removeCloneTask = (streamId: string): void => {
    if (!streamId) {
      return;
    }
    setCloneTasks((prev) => prev.filter((task) => task.streamId !== streamId));
  };

  const handleCloneRepoModeOpen = (): void => {
    if (!validateCollectionChoice()) {
      return;
    }
    // 克隆在后台继续时重复进入本入口只是在看进度：归属已定格过，不重复覆盖。
    if (!isCloneSubmitting) {
      captureCollectionAssignment("clone");
    }
    resetAddMenu();
    setDirectoryError(null);
    setCloneError(null);
    // 已有克隆在跑时保留地址与保存位置：重新打开弹窗等于查看该任务状态。
    if (!isCloneSubmitting) {
      setCloneRepoUrl("");
      setCloneParentPath("");
    }
    setIsCloneRepoOpen(true);
  };

  /**
   * 关闭克隆弹窗：空闲时=取消（回到添加方式菜单）；克隆中=让克隆在后台
   * 继续（不中断 git 进程，进度改由侧边栏项目区的占位条目承载）。
   */
  const handleCloneRepoCancel = (): void => {
    setIsCloneRepoOpen(false);
    setCloneError(null);
    setDirectoryError(null);

    if (isCloneSubmitting) {
      return;
    }

    // 空闲时取消=本轮克隆作废：只丢弃克隆来源的归属，保留合集右键入口的
    // 目标锁（返回菜单后仍锁定原合集）。
    clearPendingCollection("clone");
    setCloneRepoUrl("");
    setCloneParentPath("");
    returnToAddMenu();
  };

  const handleSelectCloneDirectory = async (): Promise<void> => {
    setDirectoryError(null);
    try {
      const selectedPath = await window.snow.selectWorkspaceDirectory(
        t("sidebar.selectCloneDirectoryTitle", {
          defaultValue: "Choose a folder to save the repository",
        }),
      );
      if (selectedPath) setCloneParentPath(selectedPath);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.selectLocalDirectoryError", {
              defaultValue: "Failed to select local directory",
            }),
      );
    }
  };

  /**
   * 克隆结束后（失败或中止）的收尾：中止是用户主动行为，不提示错误、
   * 直接移除占位条目；失败则保留占位条目（带原因 + 移除按钮），弹窗
   * 还开着时同时在弹窗内提示。
   */
  const handleCloneFailure = (streamId: string, error: unknown): void => {
    const message = error instanceof Error ? error.message : "";
    if (isCloneCanceledError(message)) {
      const pendingClone = pendingCollectionRef.current.clone;
      removeCloneTask(streamId);
      // 中止是用户主动结束本轮克隆：释放克隆归属与本次克隆认领的目标锁；
      // 若目标锁已被新的合集入口重设，则保留不误清。
      clearPendingCollection("clone");
      if (pendingClone?.fromTarget) {
        releaseCollectionTargetForSource("clone");
      }
      return;
    }

    const failureMessage =
      message ||
      t("sidebar.cloneRepositoryError", {
        defaultValue: "Failed to clone repository",
      });

    setCloneTasks((prev) =>
      prev.map((task) =>
        task.streamId === streamId
          ? { ...task, status: "failed", error: failureMessage }
          : task,
      ),
    );

    // 失败后仅释放本次克隆认领的目标锁，不误清期间其它合集入口建立的锁；
    // 弹窗仍开着时保留克隆归属，便于在弹窗内重试时仍落到原合集；弹窗已关则整轮作废。
    if (pendingCollectionRef.current.clone?.fromTarget) {
      releaseCollectionTargetForSource("clone");
    }
    if (!isCloneRepoOpenRef.current) {
      clearPendingCollection("clone");
    }

    if (isCloneRepoOpenRef.current) {
      setCloneError(failureMessage);
    }
  };

  // 克隆仓库：URL 与保存位置就绪后，由 Rust 后端以异步子进程执行
  // git clone（不阻塞主进程、不锁侧边栏），按 git 惯例在所选目录下以
  // 项目名新建子目录，进度实时上报。克隆过程中弹窗可以关闭，克隆继续
  // 在后台进行（占位条目展示进度与取消入口）；成功后主进程才把实际
  // 克隆目录登记为活动本地工作区目录并返回最新目录列表。
  const handleCloneRepoConfirm = async (): Promise<void> => {
    const repoUrl = cloneRepoUrl.trim();
    const parentPath = cloneParentPath.trim();
    if (!repoUrl || !parentPath || isCloneSubmitting) {
      return;
    }

    const repoName = deriveRepoNameFromUrl(repoUrl) || repoUrl;
    const targetPath = joinCloneTargetPath(parentPath, repoName);
    let streamId = "";

    setIsCloneSubmitting(true);
    setCloneError(null);
    setDirectoryError(null);
    // 上一轮失败留下的占位条目：开新一轮克隆时清掉，避免堆积。
    setCloneTasks((prev) => prev.filter((task) => task.status !== "failed"));

    try {
      const directories = await window.snow.cloneWorkspaceRepository(
        repoUrl,
        parentPath,
        (chunk) => {
          if (!streamId) {
            return;
          }
          setCloneTasks((prev) =>
            prev.map((task) =>
              task.streamId === streamId ? { ...task, progress: chunk } : task,
            ),
          );
        },
        (nextStreamId) => {
          streamId = nextStreamId;
          setActiveCloneStreamId(nextStreamId);
          setCloneTasks((prev) => [
            ...prev,
            {
              streamId: nextStreamId,
              repoName,
              targetPath,
              progress: null,
              status: "cloning",
              error: null,
            },
          ]);
        },
      );
      setWorkspaceDirectories(directories);
      setIsCloneRepoOpen(false);
      setCloneRepoUrl("");
      setCloneParentPath("");
      removeCloneTask(streamId);
      // 克隆目录 = 父目录 + 仓库名，id 可直接推导。
      finalizeCollectionAddProject(
        "clone",
        directories,
        createDirectoryId("local", targetPath),
      );
    } catch (error) {
      handleCloneFailure(streamId, error);
    } finally {
      setIsCloneSubmitting(false);
      setIsCloneAborting(false);
      setActiveCloneStreamId(null);
    }
  };

  /** 中止克隆任务：Rust 侧杀掉整棵 git 进程树并清理半成品目标目录。 */
  const handleAbortCloneTask = async (streamId: string): Promise<void> => {
    if (!streamId || isCloneAborting) {
      return;
    }

    setIsCloneAborting(true);
    setCloneTasks((prev) =>
      prev.map((task) =>
        task.streamId === streamId ? { ...task, status: "aborting" } : task,
      ),
    );

    try {
      const didCancel =
        await window.snow.cancelCloneWorkspaceRepository(streamId);
      if (!didCancel) {
        // 任务已经结束（完成/失败/已中止）：克隆自身的收尾逻辑会更新
        // 占位条目，这里只恢复按钮状态。
        setIsCloneAborting(false);
      }
    } catch (error) {
      setIsCloneAborting(false);
      setCloneTasks((prev) =>
        prev.map((task) =>
          task.streamId === streamId ? { ...task, status: "cloning" } : task,
        ),
      );
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.cloneAbortError", {
              defaultValue: "Failed to abort the clone",
            }),
      );
    }
  };

  /** 中止弹窗当前这次克隆（弹窗内的「中止克隆」按钮）。 */
  const handleAbortActiveClone = (): void => {
    if (!activeCloneStreamId) {
      return;
    }
    void handleAbortCloneTask(activeCloneStreamId);
  };

  // ===== Project collections（项目合集） =====

  const handleCreateCollectionModeOpen = (): void => {
    // 「新建合集」是一条独立路径（只建空合集），与「添加时同时加入合集」
    // 的选择互斥：先清掉选择与菜单未消费的归属，避免旧归属在下一轮添加里生效。
    clearCollectionTarget();
    clearPendingCollection();
    resetCollectionChoice();
    resetAddMenu();
    setDirectoryError(null);
    setCreateCollectionName("");
    setIsCreateCollectionOpen(true);
  };

  const handleCreateCollectionCancel = (): void => {
    setIsCreateCollectionOpen(false);
    setCreateCollectionName("");
    returnToAddMenu();
  };

  const handleCreateCollectionConfirm = async (): Promise<void> => {
    const didCreate = await createCollection(createCollectionName);
    if (didCreate) {
      setIsCreateCollectionOpen(false);
      setCreateCollectionName("");
    }
  };

  const handleRenameCollectionOpen = (
    collection: ProjectCollectionRecord,
  ): void => {
    setDirectoryError(null);
    setEditingCollection(collection);
    setRenameCollectionName(collection.name);
    setRenameCollectionColor(collection.color);
    setIsRenameCollectionOpen(true);
  };

  const handleRenameCollectionCancel = (): void => {
    setIsRenameCollectionOpen(false);
    setEditingCollection(null);
    setRenameCollectionName("");
    setRenameCollectionColor("");
    setDirectoryError(null);
  };

  const handleRenameCollectionConfirm = async (): Promise<void> => {
    if (!editingCollection) {
      return;
    }

    const didRename = await renameCollection(
      editingCollection.collectionId,
      renameCollectionName,
    );
    if (!didRename) {
      return;
    }

    // 颜色与名称一起编辑：只有颜色变化时才写一次颜色。
    if (renameCollectionColor !== editingCollection.color) {
      const didUpdateColor = await updateCollectionColor(
        editingCollection.collectionId,
        renameCollectionColor,
      );
      if (!didUpdateColor) {
        return;
      }
    }

    setIsRenameCollectionOpen(false);
    setEditingCollection(null);
    setRenameCollectionName("");
    setRenameCollectionColor("");
  };

  // ===== Link projects（关联项目组） =====

  /** 打开「关联项目…」弹窗：源目录固定参与，勾选其它目录一起组成关联组。 */
  const handleLinkProjectsOpen = (
    directory: WorkspaceDirectoryRecord,
  ): void => {
    setDirectoryError(null);
    setLinkProjectsSource(directory);
    setLinkProjectsSelection(new Set());
    setLinkProjectsName(directory.name);
    setIsLinkProjectsOpen(true);
  };

  const handleLinkProjectsCancel = (): void => {
    setIsLinkProjectsOpen(false);
    setLinkProjectsSource(null);
    setLinkProjectsSelection(new Set());
    setLinkProjectsName("");
    setDirectoryError(null);
  };

  const handleLinkProjectsToggle = (directoryId: string): void => {
    setLinkProjectsSelection((prev) => {
      const next = new Set(prev);
      if (next.has(directoryId)) {
        next.delete(directoryId);
      } else {
        next.add(directoryId);
      }
      return next;
    });
  };

  const handleLinkProjectsConfirm = async (): Promise<void> => {
    const source = linkProjectsSource;
    if (!source || linkProjectsSelection.size === 0) {
      return;
    }
    const memberDirectoryIds = [source.directoryId, ...linkProjectsSelection];
    const didCreate = await createCollection(
      linkProjectsName,
      memberDirectoryIds,
    );
    if (didCreate) {
      setIsLinkProjectsOpen(false);
      setLinkProjectsSource(null);
      setLinkProjectsSelection(new Set());
      setLinkProjectsName("");
    }
  };

  return {
    isAddMenuOpen,
    openAddMenu,
    closeAddMenu,
    collectionAddTargetId,
    handleCollectionAddProjectOpen,
    collectionChoice,
    setCollectionChoice,
    newCollectionName,
    setNewCollectionName,
    handleAddDirectoryModeSelect,
    isCreateProjectOpen,
    projectNameInput,
    setProjectNameInput,
    handleCreateProjectModeOpen,
    handleCreateProjectCancel,
    handleCreateProjectConfirm,
    isAddLocalDialogOpen,
    selectedLocalPath,
    gitState,
    shouldInitGit,
    setShouldInitGit,
    isDraggingLocalDirectory,
    setIsDraggingLocalDirectory,
    handleSelectLocalDirectory,
    handleAddLocalDirectoryCancel,
    handleLocalDirectoryDrop,
    handleAddLocalDirectoryConfirm,
    isCloneRepoOpen,
    cloneRepoUrl,
    setCloneRepoUrl,
    cloneParentPath,
    cloneTargetPreview,
    cloneTasks,
    cloneProgress: activeCloneTask?.progress ?? null,
    cloneError,
    isCloneSubmitting,
    isCloneAborting,
    handleCloneRepoModeOpen,
    handleCloneRepoCancel,
    handleSelectCloneDirectory,
    handleCloneRepoConfirm,
    handleAbortActiveClone,
    handleAbortCloneTask,
    handleRemoveCloneTask: removeCloneTask,
    isCreateCollectionOpen,
    createCollectionName,
    setCreateCollectionName,
    handleCreateCollectionModeOpen,
    handleCreateCollectionCancel,
    handleCreateCollectionConfirm,
    isRenameCollectionOpen,
    renameCollectionName,
    setRenameCollectionName,
    renameCollectionColor,
    setRenameCollectionColor,
    handleRenameCollectionOpen,
    handleRenameCollectionCancel,
    handleRenameCollectionConfirm,
    isLinkProjectsOpen,
    linkProjectsSource,
    linkProjectsSelection,
    linkProjectsName,
    setLinkProjectsName,
    handleLinkProjectsOpen,
    handleLinkProjectsCancel,
    handleLinkProjectsToggle,
    handleLinkProjectsConfirm,
  };
}
