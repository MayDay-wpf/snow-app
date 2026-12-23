import { useI18n } from "../../../i18n";
import type { ThemeDensity } from "./types";

type ThemeDensitySelectorProps = {
  density: ThemeDensity;
  disabled?: boolean;
  onChange: (density: ThemeDensity) => void;
};

const DENSITY_OPTIONS: {
  value: ThemeDensity;
  labelKey: string;
  defaultLabel: string;
}[] = [
  {
    value: "default",
    labelKey: "settings.themeDensityDefault",
    defaultLabel: "Default",
  },
  {
    value: "compact",
    labelKey: "settings.themeDensityCompact",
    defaultLabel: "Compact",
  },
];

/** 默认密度：宽侧栏 + 松弛的行距与留白。 */
function DefaultDensityThumbnail(): React.JSX.Element {
  return (
    <svg
      width="48"
      height="32"
      viewBox="0 0 48 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect
        x="0.5"
        y="0.5"
        width="47"
        height="31"
        rx="3.5"
        fill="var(--app-bg)"
        stroke="var(--border-color)"
      />
      <rect
        x="4"
        y="5"
        width="12"
        height="22"
        rx="2"
        fill="var(--bg-secondary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <rect
        x="18.5"
        y="5"
        width="25.5"
        height="22"
        rx="2"
        fill="var(--bg-primary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <path
        d="M22.5 10h14M22.5 14h18M22.5 18h15M22.5 22h10"
        stroke="var(--text-muted)"
        strokeWidth="1.2"
        strokeLinecap="round"
        opacity="0.6"
      />
    </svg>
  );
}

/** 紧凑密度：窄侧栏 + 更密的行距，一屏容纳更多条目。 */
function CompactDensityThumbnail(): React.JSX.Element {
  return (
    <svg
      width="48"
      height="32"
      viewBox="0 0 48 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect
        x="0.5"
        y="0.5"
        width="47"
        height="31"
        rx="3.5"
        fill="var(--app-bg)"
        stroke="var(--border-color)"
      />
      <rect
        x="4"
        y="4.5"
        width="9"
        height="23"
        rx="2"
        fill="var(--bg-secondary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <rect
        x="15.5"
        y="4.5"
        width="28.5"
        height="23"
        rx="2"
        fill="var(--bg-primary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <path
        d="M19 8.5h15M19 11.5h20M19 14.5h16M19 17.5h21M19 20.5h13M19 23.5h17"
        stroke="var(--text-muted)"
        strokeWidth="1.2"
        strokeLinecap="round"
        opacity="0.6"
      />
    </svg>
  );
}

const THUMBNAILS: Record<ThemeDensity, () => React.JSX.Element> = {
  default: DefaultDensityThumbnail,
  compact: CompactDensityThumbnail,
};

export function ThemeDensitySelector({
  density,
  disabled,
  onChange,
}: ThemeDensitySelectorProps): React.JSX.Element {
  const { t } = useI18n();

  return (
    <div
      className="theme-mode-selector theme-mode-selector-even"
      role="radiogroup"
    >
      {DENSITY_OPTIONS.map((option) => {
        const isActive = density === option.value;
        const Thumbnail = THUMBNAILS[option.value];
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={isActive}
            className={`theme-mode-option ${isActive ? "active" : ""}`}
            onClick={() => onChange(option.value)}
            disabled={disabled}
          >
            <Thumbnail />
            <span className="theme-mode-option-label">
              {t(option.labelKey, { defaultValue: option.defaultLabel })}
            </span>
          </button>
        );
      })}
    </div>
  );
}
