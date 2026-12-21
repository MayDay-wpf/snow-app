import { useId, type JSX } from "react";

type StatIconProps = { size?: number };

const SVG_BASE = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.6,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
  focusable: "false" as const,
};

// 液面波形：周期 9（每段 4.5），平移一个周期即可无缝循环
const WAVE_PATH = (() => {
  const points = Array.from({ length: 13 }, (_, index) => -18 + index * 4.5);
  const segments = [`M ${points[0]} 12`];
  segments.push(`Q ${points[0] + 2.25} 10.4 ${points[1]} 12`);
  for (const x of points.slice(2)) segments.push(`T ${x} 12`);
  segments.push("V 24", `H ${points[0]}`, "Z");
  return segments.join(" ");
})();

// 四路折角电路：外端焊盘 -> 核心方块边缘（90° 旋转对称）
const CIRCUIT_ROUTES = [
  { d: "M2.6 6.8 H5.6 V12 H8.5", x: 2.6, y: 6.8 },
  { d: "M17.2 2.6 V5.6 H12 V8.5", x: 17.2, y: 2.6 },
  { d: "M21.4 17.2 H18.4 V12 H15.5", x: 21.4, y: 17.2 },
  { d: "M6.8 21.4 V18.4 H12 V15.5", x: 6.8, y: 21.4 },
];

// 进程：微缩轨道系统，三颗星沿轨道公转
export function TaskManagerProcessIcon({
  size = 22,
}: StatIconProps): JSX.Element {
  return (
    <svg
      className="tm-stat-svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      {...SVG_BASE}
    >
      <circle
        className="tm-stat-orbit-ring"
        cx="12"
        cy="12"
        r="8.4"
        strokeWidth={1.2}
      />
      <circle
        className="tm-stat-core"
        cx="12"
        cy="12"
        r="2.2"
        fill="currentColor"
        stroke="none"
      />
      <g className="tm-stat-orbit">
        <circle
          className="tm-stat-star is-1"
          cx="12"
          cy="3.6"
          r="1.7"
          fill="currentColor"
          stroke="none"
        />
        <circle
          className="tm-stat-star is-2"
          cx="19.27"
          cy="16.2"
          r="1.3"
          fill="currentColor"
          stroke="none"
        />
        <circle
          className="tm-stat-star is-3"
          cx="4.73"
          cy="16.2"
          r="1.3"
          fill="currentColor"
          stroke="none"
        />
      </g>
    </svg>
  );
}

// 内存：圆形蓄水池，双层液面流动、气泡上浮
export function TaskManagerMemoryIcon({
  size = 22,
}: StatIconProps): JSX.Element {
  const clipId = `tm-stat-clip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg
      className="tm-stat-svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      {...SVG_BASE}
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="12" cy="12" r="8.4" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <path
          className="tm-stat-wave is-back"
          d={WAVE_PATH}
          fill="currentColor"
          stroke="none"
        />
        <path
          className="tm-stat-wave is-front"
          d={WAVE_PATH}
          fill="currentColor"
          stroke="none"
        />
        <circle
          className="tm-stat-bubble"
          cx="15"
          cy="16.8"
          r="1.1"
          fill="currentColor"
          stroke="none"
        />
      </g>
      <circle className="tm-stat-tank" cx="12" cy="12" r="8.4" />
    </svg>
  );
}

// CPU：处理器核心块与四路电路，信号光点沿线路汇入核心
export function TaskManagerCpuIcon({ size = 22 }: StatIconProps): JSX.Element {
  return (
    <svg
      className="tm-stat-svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      {...SVG_BASE}
    >
      {CIRCUIT_ROUTES.map(({ d, x, y }, index) => (
        <g key={d}>
          <path className="tm-stat-circuit" d={d} strokeWidth={1.4} />
          <path
            className="tm-stat-signal"
            d={d}
            pathLength={1}
            strokeWidth={1.8}
            strokeDasharray="0.24 0.76"
            style={{ animationDelay: `${(-index * 0.6).toFixed(1)}s` }}
          />
          <circle cx={x} cy={y} r="1.05" fill="currentColor" stroke="none" />
        </g>
      ))}
      <g className="tm-stat-core">
        <rect x="8.5" y="8.5" width="7" height="7" rx="1.6" />
        <rect
          x="10.6"
          y="10.6"
          width="2.8"
          height="2.8"
          rx="0.8"
          fill="currentColor"
          stroke="none"
        />
      </g>
    </svg>
  );
}
