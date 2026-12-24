import { createLucideIcon } from "lucide-react";

// lucide-lab · bee（MIT），用于蜂群模式
export const BeeIcon = createLucideIcon("Bee", [
  ["path", { d: "m8 2 1.88 1.88", key: "antenna-left" }],
  ["path", { d: "M14.12 3.88 16 2", key: "antenna-right" }],
  ["path", { d: "M9 7V6a3 3 0 1 1 6 0v1", key: "head" }],
  [
    "path",
    {
      d: "M5 7a3 3 0 1 0 2.2 5.1C9.1 10 12 7 12 7s2.9 3 4.8 5.1A3 3 0 1 0 19 7Z",
      key: "wings",
    },
  ],
  ["path", { d: "M7.56 12h8.87", key: "stripe-upper" }],
  ["path", { d: "M7.5 17h9", key: "stripe-lower" }],
  [
    "path",
    {
      d: "M15.5 10.7c.9.9 1.4 2.1 1.5 3.3 0 5.8-5 8-5 8s-5-2.2-5-8c.1-1.2.6-2.4 1.5-3.3",
      key: "body",
    },
  ],
]);
