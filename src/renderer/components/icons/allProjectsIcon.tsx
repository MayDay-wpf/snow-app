type AllProjectsIconProps = {
  size?: number;
};

/** 全部项目九点阵图标：三阶蓝沿对角线渐变，色阶由 CSS 变量按主题提供 */
export const AllProjectsIcon = ({
  size = 16,
}: AllProjectsIconProps): React.JSX.Element => (
  <svg
    aria-hidden="true"
    className="all-projects-icon"
    height={size}
    viewBox="0 0 24 24"
    width={size}
    xmlns="http://www.w3.org/2000/svg"
  >
    <g fill="var(--ap-light)">
      <rect x="3.2" y="3.2" width="5" height="5" rx="1.6" />
      <rect x="9.5" y="3.2" width="5" height="5" rx="1.6" />
      <rect x="3.2" y="9.5" width="5" height="5" rx="1.6" />
    </g>
    <g fill="var(--ap-main)">
      <rect x="15.8" y="3.2" width="5" height="5" rx="1.6" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="1.6" />
      <rect x="3.2" y="15.8" width="5" height="5" rx="1.6" />
    </g>
    <g fill="var(--ap-deep)">
      <rect x="15.8" y="9.5" width="5" height="5" rx="1.6" />
      <rect x="9.5" y="15.8" width="5" height="5" rx="1.6" />
      <rect x="15.8" y="15.8" width="5" height="5" rx="1.6" />
    </g>
  </svg>
);
