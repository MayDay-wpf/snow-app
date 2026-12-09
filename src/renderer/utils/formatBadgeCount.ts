/** 徽章计数文本：超过上限显示 99+，避免数字无限变长 */
export const formatBadgeCount = (value: number, max = 99): string =>
  value > max ? `${max}+` : `${value}`;
