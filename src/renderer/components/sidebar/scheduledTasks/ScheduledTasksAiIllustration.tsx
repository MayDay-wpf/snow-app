import type { JSX } from "react";

/** 表盘中心与半径；与 styles.css 里的 transform-origin 对应。 */
const CENTER_X = 176;
const CENTER_Y = 90;
const DIAL_RADIUS = 46;
const ORBIT_RADIUS = 64;

/** 四角星芒，中心在原点，尖角半径 13。 */
const STAR_PATH =
  "M0 -13C1.4 -4.8 4.8 -1.4 13 0C4.8 1.4 1.4 4.8 0 13C-1.4 4.8 -4.8 1.4 -13 0C-4.8 -1.4 -1.4 -4.8 0 -13Z";

const TICKS = Array.from({ length: 12 }, (_, index) => {
  const angle = (index * Math.PI) / 6;
  const outer = DIAL_RADIUS - 1;
  const inner = index % 3 === 0 ? DIAL_RADIUS - 10 : DIAL_RADIUS - 6;
  return {
    key: index,
    major: index % 3 === 0,
    x1: CENTER_X + Math.sin(angle) * outer,
    y1: CENTER_Y - Math.cos(angle) * outer,
    x2: CENTER_X + Math.sin(angle) * inner,
    y2: CENTER_Y - Math.cos(angle) * inner,
  };
});

/** 轨道上的静态节点：10 点与 8 点方向。 */
const ORBIT_NODES = [240, 300].map((degrees) => {
  const angle = (degrees * Math.PI) / 180;
  return {
    key: degrees,
    cx: CENTER_X + Math.sin(angle) * ORBIT_RADIUS,
    cy: CENTER_Y - Math.cos(angle) * ORBIT_RADIUS,
  };
});

export function ScheduledTasksAiIllustration(): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      className="scheduled-tasks-ai-figure"
      fill="none"
      viewBox="85 11 196 155"
    >
      {/* 循环轨道：虚线缓慢流转 */}
      <g className="st-ai-figure-orbit">
        <circle
          cx={CENTER_X}
          cy={CENTER_Y}
          r={ORBIT_RADIUS}
          stroke="var(--border-light)"
          strokeDasharray="3 7"
          strokeLinecap="round"
          strokeWidth="1.2"
        />
      </g>

      {/* 轨道节点：左侧为静态停靠点，右侧到点触发 */}
      {ORBIT_NODES.map((node) => (
        <circle
          key={node.key}
          cx={node.cx}
          cy={node.cy}
          fill="var(--text-muted)"
          opacity="0.45"
          r="2.6"
        />
      ))}
      <circle
        className="st-ai-figure-node-pulse"
        cx={CENTER_X + ORBIT_RADIUS}
        cy={CENTER_Y}
        r="3.6"
        stroke="var(--accent-color)"
        strokeWidth="1.2"
      />
      <circle
        cx={CENTER_X + ORBIT_RADIUS}
        cy={CENTER_Y}
        fill="var(--accent-color)"
        r="3.6"
      />

      {/* 表盘与刻度 */}
      <circle
        cx={CENTER_X}
        cy={CENTER_Y}
        r={DIAL_RADIUS}
        stroke="var(--border-light)"
        strokeWidth="1.5"
      />
      {TICKS.map((tick) => (
        <line
          key={tick.key}
          stroke="var(--text-muted)"
          strokeLinecap="round"
          strokeWidth={tick.major ? 2 : 1.2}
          x1={tick.x1}
          x2={tick.x2}
          y1={tick.y1}
          y2={tick.y2}
        />
      ))}

      {/* 指针：分针与时针缓速转动 */}
      <g className="st-ai-figure-hand st-ai-figure-hand-hour">
        <line
          x1={CENTER_X}
          x2={CENTER_X}
          y1={CENTER_Y}
          y2={CENTER_Y - 21}
          stroke="var(--text-secondary)"
          strokeLinecap="round"
          strokeWidth="2.6"
        />
      </g>
      <g className="st-ai-figure-hand st-ai-figure-hand-minute">
        <line
          x1={CENTER_X}
          x2={CENTER_X}
          y1={CENTER_Y}
          y2={CENTER_Y - 33}
          stroke="var(--text-secondary)"
          strokeLinecap="round"
          strokeWidth="1.8"
        />
      </g>
      <circle
        cx={CENTER_X}
        cy={CENTER_Y}
        fill="var(--text-secondary)"
        r="2.8"
      />

      {/* AI 星芒：主星随生成节奏轻微呼吸，小星作静态点缀 */}
      <g transform="translate(242 38)">
        <path
          className="st-ai-figure-star"
          d={STAR_PATH}
          fill="var(--accent-color)"
        />
      </g>
      <g transform="translate(267 66) scale(0.44)">
        <path d={STAR_PATH} fill="var(--text-muted)" />
      </g>
      <g transform="translate(98 137) scale(0.38)">
        <path d={STAR_PATH} fill="var(--text-muted)" opacity="0.55" />
      </g>
    </svg>
  );
}
