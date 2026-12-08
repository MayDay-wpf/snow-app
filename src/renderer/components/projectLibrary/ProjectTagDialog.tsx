import { Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { KeyboardEvent } from "react";

import { useI18n } from "../../i18n";
import { Modal } from "../common/Modal";
import {
  MAX_PROJECT_TAG_LENGTH,
  MAX_PROJECT_TAGS,
} from "./projectLibraryUtils";

type ProjectTagDialogProps = {
  open: boolean;
  projectName: string;
  tags: string[];
  onClose: () => void;
  onSave: (tags: string[]) => void;
};

export function ProjectTagDialog({
  open,
  projectName,
  tags,
  onClose,
  onSave,
}: ProjectTagDialogProps): React.JSX.Element {
  const { t } = useI18n();
  const [draftTags, setDraftTags] = useState<string[]>(tags);
  const [inputValue, setInputValue] = useState("");

  useEffect(() => {
    if (!open) {
      return;
    }
    setDraftTags(tags);
    setInputValue("");
  }, [open]);

  const limitReached = draftTags.length >= MAX_PROJECT_TAGS;
  const canAdd = inputValue.trim().length > 0 && !limitReached;

  const addTag = (): void => {
    const value = inputValue.trim().slice(0, MAX_PROJECT_TAG_LENGTH);
    if (!value || limitReached) {
      return;
    }
    setInputValue("");
    if (draftTags.includes(value)) {
      return;
    }
    setDraftTags([...draftTags, value]);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key !== "Enter") {
      return;
    }
    event.preventDefault();
    addTag();
  };

  const removeTag = (tag: string): void => {
    setDraftTags(draftTags.filter((item) => item !== tag));
  };

  return (
    <Modal
      open={open}
      title={t("projectLibrary.tagsTitle")}
      closeLabel={t("common.close", { defaultValue: "Close" })}
      onClose={onClose}
      className="project-library-modal"
      footer={
        <>
          <button
            type="button"
            className="project-library-btn"
            onClick={onClose}
          >
            {t("projectLibrary.tagsCancel")}
          </button>
          <button
            type="button"
            className="project-library-btn project-library-btn-primary"
            onClick={() => onSave(draftTags)}
          >
            {t("projectLibrary.tagsSave")}
          </button>
        </>
      }
    >
      <div className="project-library-dialog-subject" title={projectName}>
        {projectName}
      </div>
      <div className="project-library-tag-input-row">
        <input
          className="project-library-tag-input"
          value={inputValue}
          maxLength={MAX_PROJECT_TAG_LENGTH}
          placeholder={t("projectLibrary.tagsPlaceholder")}
          aria-label={t("projectLibrary.tagsPlaceholder")}
          onChange={(event) =>
            setInputValue(event.target.value.slice(0, MAX_PROJECT_TAG_LENGTH))
          }
          onKeyDown={handleInputKeyDown}
        />
        <button
          type="button"
          className="project-library-btn project-library-btn-primary"
          onClick={addTag}
          disabled={!canAdd}
          title={t("projectLibrary.tagsAdd")}
          aria-label={t("projectLibrary.tagsAdd")}
        >
          <Plus size={13} />
          <span>{t("projectLibrary.tagsAdd")}</span>
        </button>
      </div>
      {draftTags.length > 0 ? (
        <div className="project-library-tag-list">
          {draftTags.map((tag) => (
            <span key={tag} className="project-library-tag-chip">
              <span className="project-library-tag-chip-label" title={tag}>
                {tag}
              </span>
              <button
                type="button"
                className="project-library-tag-remove"
                onClick={() => removeTag(tag)}
                title={t("common.delete")}
                aria-label={`${tag} ${t("common.delete")}`}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      ) : (
        <div className="project-library-tag-empty-state">
          {t("projectLibrary.tagsEmpty")}
        </div>
      )}
      <div className="project-library-tag-count">
        {`${draftTags.length} / ${MAX_PROJECT_TAGS}`}
      </div>
    </Modal>
  );
}
