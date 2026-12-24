import {
  CircleOff,
  Folder,
  FolderPlus,
  GitFork,
  Library,
  Plus,
  Server,
} from "lucide-react";

import type { ProjectCollectionRecord } from "../../../../../../preload";
import { useI18n } from "../../../../../i18n";
import {
  CustomSelect,
  type CustomSelectOption,
} from "../../../../common/CustomSelect";
import { FormDialog } from "../../../../common/FormDialog";
import { NEW_COLLECTION_CHOICE_VALUE } from "../collectionChoice";

type AddDirectoryMenuDialogProps = {
  open: boolean;
  onClose: () => void;
  onCreateProject: () => void;
  onAddLocalDirectory: () => void;
  onCloneRepository: () => void;
  onAddSshDirectory: () => void;
  onCreateCollection: () => void;
  /** 合集右键「添加项目」入口不展示「新建合集」（已处于合集场景） */
  showCreateCollection?: boolean;
  /** 可选的已有合集：添加的项目可以直接落入其中一个 */
  collections?: ProjectCollectionRecord[];
  /** 目标合集：空字符串=不加入，合集 id=已有合集，NEW_COLLECTION_CHOICE_VALUE=新建 */
  collectionChoice?: string;
  onCollectionChoiceChange?: (value: string) => void;
  /** 新建合集时的名称（仅在选择「新建合集…」后展示输入） */
  newCollectionName?: string;
  onNewCollectionNameChange?: (value: string) => void;
  /** 选的「新建合集…」却没填名称时的提示 */
  error?: string | null;
};

export function AddDirectoryMenuDialog({
  open,
  onClose,
  onCreateProject,
  onAddLocalDirectory,
  onCloneRepository,
  onAddSshDirectory,
  onCreateCollection,
  showCreateCollection = true,
  collections = [],
  collectionChoice = "",
  onCollectionChoiceChange,
  newCollectionName = "",
  onNewCollectionNameChange,
  error = null,
}: AddDirectoryMenuDialogProps): React.JSX.Element {
  const { t } = useI18n();
  // 合集右键入口已锁定目标合集，不再展示合集选择。
  const showCollectionPicker = showCreateCollection;
  const isCreatingCollection = collectionChoice === NEW_COLLECTION_CHOICE_VALUE;

  const collectionOptions = [
    {
      value: "",
      label: t("sidebar.addProjectCollectionNone", {
        defaultValue: "Do not add to a collection",
      }),
    },
    ...collections.map((collection) => ({
      value: collection.collectionId,
      label: collection.name,
    })),
    {
      value: NEW_COLLECTION_CHOICE_VALUE,
      label: t("sidebar.addProjectCollectionNew", {
        defaultValue: "New collection…",
      }),
    },
  ];

  const renderCollectionChoice = (
    option: CustomSelectOption,
  ): React.ReactNode => {
    if (option.value === "") {
      return (
        <span className="project-action-collection-option">
          <CircleOff
            aria-hidden="true"
            className="project-action-collection-option-icon is-none"
            size={13}
          />
          <span>{option.label}</span>
        </span>
      );
    }
    if (option.value === NEW_COLLECTION_CHOICE_VALUE) {
      return (
        <span className="project-action-collection-option">
          <Plus
            aria-hidden="true"
            className="project-action-collection-option-icon is-new"
            size={13}
          />
          <span>{option.label}</span>
        </span>
      );
    }
    const collection = collections.find(
      (item) => item.collectionId === option.value,
    );
    return (
      <span className="project-action-collection-option">
        <Library
          aria-hidden="true"
          className="project-action-collection-option-icon"
          size={13}
          style={{ color: collection?.color || "var(--text-tertiary)" }}
        />
        <span>{option.label}</span>
      </span>
    );
  };

  return (
    <FormDialog
      closeLabel={t("sidebar.close", { defaultValue: "Close" })}
      onCancel={onClose}
      open={open}
      showFooter={false}
      title={t("sidebar.chooseDirectoryScheme", {
        defaultValue: "Choose add method",
      })}
    >
      <div className="project-action-grid">
        <button
          className="project-action-card"
          onClick={onCreateProject}
          type="button"
        >
          <span className="project-action-card-icon">
            <FolderPlus size={16} />
          </span>
          <span className="project-action-card-content">
            <strong>
              {t("sidebar.createProject", { defaultValue: "Create project" })}
            </strong>
            <span>
              {t("sidebar.createProjectDescription", {
                defaultValue: "Create a new local project folder",
              })}
            </span>
          </span>
        </button>
        <button
          className="project-action-card"
          onClick={onAddLocalDirectory}
          type="button"
        >
          <span className="project-action-card-icon">
            <Folder size={16} />
          </span>
          <span className="project-action-card-content">
            <strong>
              {t("sidebar.addLocalDirectory", {
                defaultValue: "Add local directory",
              })}
            </strong>
            <span>
              {t("sidebar.addLocalDirectoryActionDescription", {
                defaultValue: "Select or drop an existing local folder",
              })}
            </span>
          </span>
        </button>
        <button
          className="project-action-card"
          onClick={onCloneRepository}
          type="button"
        >
          <span className="project-action-card-icon">
            <GitFork size={16} />
          </span>
          <span className="project-action-card-content">
            <strong>
              {t("sidebar.cloneGitRepository", {
                defaultValue: "Clone git repository",
              })}
            </strong>
            <span>
              {t("sidebar.cloneGitRepositoryDescription", {
                defaultValue: "Clone a remote repository into a local folder",
              })}
            </span>
          </span>
        </button>
        <button
          className="project-action-card"
          onClick={onAddSshDirectory}
          type="button"
        >
          <span className="project-action-card-icon">
            <Server size={16} />
          </span>
          <span className="project-action-card-content">
            <strong>
              {t("sidebar.addSshDirectory", {
                defaultValue: "Add SSH directory",
              })}
            </strong>
            <span>
              {t("sidebar.addSshDirectoryActionDescription", {
                defaultValue: "Connect and add a remote server directory",
              })}
            </span>
          </span>
        </button>
        {showCreateCollection ? (
          <>
            <div className="project-action-separator" role="separator" />
            <button
              className="project-action-card"
              onClick={onCreateCollection}
              type="button"
            >
              <span className="project-action-card-icon">
                <Library size={16} />
              </span>
              <span className="project-action-card-content">
                <strong>
                  {t("sidebar.createCollection", {
                    defaultValue: "Create collection",
                  })}
                </strong>
                <span>
                  {t("sidebar.createCollectionDescription", {
                    defaultValue:
                      "Create a collection to organize projects — members are linked by default (accessible to AI) and can be unlinked from the right-click menu",
                  })}
                </span>
              </span>
            </button>
          </>
        ) : null}
        {showCollectionPicker && onCollectionChoiceChange ? (
          <div className="project-action-collection-picker">
            <div className="project-action-separator" role="separator" />
            <div className="project-action-collection-field">
              <span className="project-action-collection-label">
                {t("sidebar.addProjectCollectionLabel", {
                  defaultValue: "Add to collection",
                })}
              </span>
              <CustomSelect
                ariaLabel={t("sidebar.addProjectCollectionLabel", {
                  defaultValue: "Add to collection",
                })}
                onChange={onCollectionChoiceChange}
                options={collectionOptions}
                renderLabel={renderCollectionChoice}
                renderOption={renderCollectionChoice}
                value={collectionChoice}
              />
            </div>
            {isCreatingCollection ? (
              <div className="project-action-collection-field">
                <span className="project-action-collection-label">
                  {t("sidebar.addProjectNewCollectionNameLabel", {
                    defaultValue: "New collection name",
                  })}
                </span>
                <input
                  autoFocus
                  className="form-dialog-input"
                  maxLength={60}
                  onChange={(event) =>
                    onNewCollectionNameChange?.(event.target.value)
                  }
                  placeholder={t("sidebar.createCollectionNamePlaceholder", {
                    defaultValue: "Collection name",
                  })}
                  value={newCollectionName}
                />
              </div>
            ) : null}
            {isCreatingCollection && error ? (
              <span className="form-dialog-error">{error}</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </FormDialog>
  );
}
