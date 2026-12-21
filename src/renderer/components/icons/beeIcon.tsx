import { createLucideIcon } from "lucide-react";

// lucide 无蜜蜂图标，按同规格（24 网格 / 2px 圆头描边）自绘，用于蜂群模式
export const BeeIcon = createLucideIcon("Bee", [
  ["circle", { cx: "12", cy: "5.6", r: "2.2", key: "head" }],
  ["path", { d: "M10.5 4.1C10.2 3.1 9.6 2.4 8.8 2", key: "antenna-left" }],
  ["path", { d: "M13.5 4.1C13.8 3.1 14.4 2.4 15.2 2", key: "antenna-right" }],
  [
    "path",
    {
      d: "M8.6 11.5C7.8 8.2 6.4 5.6 4.4 5.3C2.4 5 1.8 7.2 3 9C4.2 10.8 6.2 11.7 8.4 11.7",
      key: "wing-left",
    },
  ],
  [
    "path",
    {
      d: "M15.4 11.5C16.2 8.2 17.6 5.6 19.6 5.3C21.6 5 22.2 7.2 21 9C19.8 10.8 17.8 11.7 15.6 11.7",
      key: "wing-right",
    },
  ],
  ["ellipse", { cx: "12", cy: "14.6", rx: "4.5", ry: "5.6", key: "body" }],
  [
    "path",
    { d: "M9.4 13.9C10.8 14.8 13.2 14.8 14.6 13.9", key: "stripe-upper" },
  ],
  [
    "path",
    { d: "M9.7 17.2C10.9 17.9 13.1 17.9 14.3 17.2", key: "stripe-lower" },
  ],
  ["path", { d: "M11 20L12 22L13 20", key: "stinger" }],
]);
