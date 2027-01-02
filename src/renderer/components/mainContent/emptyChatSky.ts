import {
  useEffect,
  useLayoutEffect,
  useState,
  type RefObject,
} from "react";
import { useThemeAppearance } from "../../hooks/useThemeAppearance";

type Rgb = readonly [number, number, number];

// [分钟, 天光色, 地平光色, 天光峰值%, 地平光峰值%, 星点色, 亮星%, 暗星%, 云量, 飞鸟]
type SkyStop = readonly [
  number,
  string,
  string,
  number,
  number,
  string,
  number,
  number,
  number,
  number,
];

// 全天锚点：深夜 → 破晓 → 日出 → 朝霞 → 上午 → 正午 → 午后 → 斜阳 → 日落 → 暮色 → 入夜。
// 相邻锚点之间按时间平滑插值，任意时刻都有独立的色温、星点亮度与天象元素强度。
const SKY_STOPS: readonly SkyStop[] = [
  [0, "#94add8", "#5f769e", 4.6, 1.6, "#e6efff", 22, 12, 0.05, 0],
  [210, "#89a1cf", "#576e95", 4.4, 1.5, "#e3ecff", 22, 12, 0.05, 0],
  [285, "#a3a0c8", "#7a78a0", 4.8, 1.9, "#eae6f2", 19, 10.5, 0.07, 0.08],
  [330, "#df9c98", "#e0a87e", 5.8, 2.8, "#ffe8d2", 13, 7, 0.15, 0.5],
  [375, "#ef9d6c", "#f2bf78", 6.6, 3.8, "#ffdcb4", 8, 4.3, 0.16, 0.85],
  [430, "#f3c087", "#f5d7a2", 6, 3.2, "#f8e7cc", 7.5, 4, 0.12, 0.4],
  [510, "#efdfc6", "#ead6b8", 5.4, 2.4, "#faf2e4", 8, 4.2, 0.09, 0.05],
  [600, "#dfe9f3", "#ccdae9", 4.8, 2, "#f6f9fc", 9, 4.6, 0.08, 0],
  [740, "#eef4fa", "#d8e4ef", 5.2, 2, "#ffffff", 9, 4.4, 0.08, 0],
  [870, "#ede5d8", "#dcd1bf", 5, 2.1, "#fbf6ee", 10, 5, 0.08, 0],
  [990, "#f2cd98", "#e9b47d", 5.5, 2.8, "#ffe8c8", 11.5, 6, 0.12, 0.15],
  [1060, "#ef9f68", "#e58f80", 6.6, 3.9, "#ffd7ae", 13.5, 7.5, 0.16, 0.85],
  [1120, "#d18a99", "#b4736b", 5.8, 3.3, "#f6e0da", 17, 9.2, 0.12, 0.45],
  [1180, "#8f96c4", "#6d77a4", 5, 2.2, "#e8e9ff", 20, 11, 0.06, 0.05],
  [1260, "#94add8", "#647aa2", 4.7, 1.8, "#e7efff", 22, 12, 0.05, 0],
];

const SKY_VAR_NAMES = [
  "--empty-sky-tint",
  "--empty-sky-tint-2",
  "--empty-sky-glow-pct",
  "--empty-sky-glow-2-pct",
  "--empty-sky-star-tint",
  "--empty-star-strong-pct",
  "--empty-star-soft-pct",
] as const;

type SkyVarName = (typeof SKY_VAR_NAMES)[number];

const SUNRISE_HOUR = 5.4;
const SUNSET_HOUR = 18.9;
const MOONRISE_HOUR = 18.75;
const MOONSET_HOUR = 29.6;

const parseHex = (hex: string): Rgb => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

const lerp = (from: number, to: number, t: number): number =>
  from + (to - from) * t;

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

const smoothStep = (t: number): number => t * t * (3 - 2 * t);

const ramp = (value: number, from: number, to: number): number =>
  smoothStep(clamp01((value - from) / (to - from)));

const mixRgb = (from: Rgb, to: Rgb, t: number): Rgb => [
  Math.round(lerp(from[0], to[0], t)),
  Math.round(lerp(from[1], to[1], t)),
  Math.round(lerp(from[2], to[2], t)),
];

const rgbString = (rgb: Rgb): string => `rgb(${rgb[0]} ${rgb[1]} ${rgb[2]})`;

const mixHex = (from: string, to: string, t: number): string =>
  rgbString(mixRgb(parseHex(from), parseHex(to), t));

const formatPct = (value: number): string => `${value.toFixed(2)}%`;

type SkySample = {
  hour: number;
  tint: Rgb;
  tint2: Rgb;
  star: Rgb;
  glowPct: number;
  glow2Pct: number;
  starStrongPct: number;
  starSoftPct: number;
  cloudOpacity: number;
  birdsOpacity: number;
};

const sampleSkyAtMinute = (minuteOfDay: number): SkySample => {
  let nextIndex = SKY_STOPS.findIndex((stop) => stop[0] > minuteOfDay);
  if (nextIndex === -1) {
    nextIndex = 0;
  }
  const next = SKY_STOPS[nextIndex];
  const prev = SKY_STOPS[(nextIndex - 1 + SKY_STOPS.length) % SKY_STOPS.length];
  const span = (next[0] - prev[0] + 1440) % 1440;
  const elapsed = (minuteOfDay - prev[0] + 1440) % 1440;
  const t = smoothStep(elapsed / span);

  return {
    hour: minuteOfDay / 60,
    tint: mixRgb(parseHex(prev[1]), parseHex(next[1]), t),
    tint2: mixRgb(parseHex(prev[2]), parseHex(next[2]), t),
    star: mixRgb(parseHex(prev[5]), parseHex(next[5]), t),
    glowPct: lerp(prev[3], next[3], t),
    glow2Pct: lerp(prev[4], next[4], t),
    starStrongPct: lerp(prev[6], next[6], t),
    starSoftPct: lerp(prev[7], next[7], t),
    cloudOpacity: lerp(prev[8], next[8], t),
    birdsOpacity: lerp(prev[9], next[9], t),
  };
};

const sampleSky = (now: Date): SkySample =>
  sampleSkyAtMinute(now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60);

// 深色模式固定用深夜锚点：不随钟点出现太阳与飞鸟，月亮、星点、银河常驻。
const NIGHT_SAMPLE: SkySample = sampleSkyAtMinute(0);

const computeEmptyChatSky = (
  now: Date,
  isDark: boolean,
): Record<SkyVarName, string> => {
  const sample = isDark ? NIGHT_SAMPLE : sampleSky(now);

  return {
    "--empty-sky-tint": rgbString(sample.tint),
    "--empty-sky-tint-2": rgbString(sample.tint2),
    "--empty-sky-glow-pct": formatPct(sample.glowPct),
    "--empty-sky-glow-2-pct": formatPct(sample.glow2Pct),
    "--empty-sky-star-tint": rgbString(sample.star),
    "--empty-star-strong-pct": formatPct(sample.starStrongPct),
    "--empty-star-soft-pct": formatPct(sample.starSoftPct),
  };
};

type EmptyChatSkyFrame = {
  sun: { x: number; y: number; opacity: number; color: string } | null;
  moon: { x: number; y: number; opacity: number } | null;
  cloudColor: string;
  cloudOpacity: number;
  birdsOpacity: number;
  nightness: number;
  starColor: string;
  horizonOpacity: number;
  horizonColor: string;
};

const computeEmptyChatSkyFrame = (
  now: Date,
  isDark: boolean,
): EmptyChatSkyFrame => {
  const sample = isDark ? NIGHT_SAMPLE : sampleSky(now);
  const hour = sample.hour;

  let sun: EmptyChatSkyFrame["sun"] = null;
  if (hour >= SUNRISE_HOUR && hour <= SUNSET_HOUR) {
    const progress = (hour - SUNRISE_HOUR) / (SUNSET_HOUR - SUNRISE_HOUR);
    const elevation = Math.sin(Math.PI * progress);
    const opacity = Math.min(
      ramp(hour, SUNRISE_HOUR, SUNRISE_HOUR + 0.75),
      1 - ramp(hour, SUNSET_HOUR - 0.75, SUNSET_HOUR),
    );
    const warmth = 1 - smoothStep(clamp01(elevation / 0.55));
    sun = {
      x: lerp(16, 84, progress),
      y: lerp(66, 10, elevation),
      opacity,
      color: mixHex("#ffca6b", hour < 12 ? "#f59b4c" : "#ef7f42", warmth),
    };
  }

  let moon: EmptyChatSkyFrame["moon"] = null;
  const moonHour = hour < 12 ? hour + 24 : hour;
  if (moonHour >= MOONRISE_HOUR && moonHour <= MOONSET_HOUR) {
    const progress = (moonHour - MOONRISE_HOUR) / (MOONSET_HOUR - MOONRISE_HOUR);
    const elevation = Math.sin(Math.PI * progress);
    moon = {
      x: lerp(82, 18, progress),
      y: lerp(62, 12, elevation),
      opacity: Math.min(
        ramp(moonHour, MOONRISE_HOUR, MOONRISE_HOUR + 0.9),
        1 - ramp(moonHour, MOONSET_HOUR - 0.8, MOONSET_HOUR),
      ),
    };
  }

  const nightness = clamp01((sample.starStrongPct - 11) / 9);
  const morningGlow = ramp(hour, 4.9, 6.0) * (1 - ramp(hour, 6.6, 8.4));
  const eveningGlow = ramp(hour, 16.6, 17.7) * (1 - ramp(hour, 18.6, 19.6));

  return {
    sun,
    moon,
    cloudColor: rgbString(mixRgb(sample.tint, [255, 255, 255], 0.42)),
    cloudOpacity: sample.cloudOpacity,
    birdsOpacity: sample.birdsOpacity,
    nightness,
    starColor: rgbString(sample.star),
    horizonOpacity: Math.max(morningGlow, eveningGlow) * 0.24,
    horizonColor: rgbString(sample.tint),
  };
};

export const useEmptyChatSky = (
  hostRef: RefObject<HTMLElement | null>,
  active: boolean,
): void => {
  const { presetId, isDark } = useThemeAppearance();
  const enabled = active && presetId === "snow";

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!enabled || !host) {
      return;
    }
    const update = (): void => {
      const vars = computeEmptyChatSky(new Date(), isDark);
      for (const name of SKY_VAR_NAMES) {
        host.style.setProperty(name, vars[name]);
      }
    };
    update();
    const timer = window.setInterval(update, 60_000);
    const handleVisibilityChange = (): void => {
      if (!document.hidden) {
        update();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      for (const name of SKY_VAR_NAMES) {
        host.style.removeProperty(name);
      }
    };
  }, [enabled, isDark, hostRef]);
};

export const useEmptyChatSkyFrame = (
  active: boolean,
  isDark: boolean,
): EmptyChatSkyFrame => {
  const [frame, setFrame] = useState<EmptyChatSkyFrame>(() =>
    computeEmptyChatSkyFrame(new Date(), isDark),
  );

  useEffect(() => {
    if (!active) {
      return;
    }
    const update = (): void => {
      setFrame(computeEmptyChatSkyFrame(new Date(), isDark));
    };
    update();
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        update();
      }
    }, 60_000);
    const handleVisibilityChange = (): void => {
      if (!document.hidden) {
        update();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [active, isDark]);

  return frame;
};
