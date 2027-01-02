import { useThemeAppearance } from "../../hooks/useThemeAppearance";
import { useEmptyChatSkyFrame } from "./emptyChatSky";

type TwinkleStar = {
  x: number;
  y: number;
  size: number;
  duration: number;
  delay: number;
};

// 固定种子生成一次，避免组件重渲染时星点位置跳动。
const TWINKLE_STARS: readonly TwinkleStar[] = (() => {
  let seed = 20270102;
  const rand = (): number => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  return Array.from({ length: 30 }, () => ({
    x: 4 + rand() * 92,
    y: 4 + rand() * 88,
    size: rand() > 0.76 ? 2 : 1.3,
    duration: 2.6 + rand() * 4.4,
    delay: -rand() * 7,
  }));
})();

type MeteorSpec = {
  left: string;
  top: string;
  angle: string;
  duration: string;
  delay: string;
  distance: string;
  length: number;
};

const METEORS: readonly MeteorSpec[] = [
  {
    left: "54%",
    top: "10%",
    angle: "32deg",
    duration: "19s",
    delay: "2s",
    distance: "300px",
    length: 128,
  },
  {
    left: "24%",
    top: "20%",
    angle: "39deg",
    duration: "31s",
    delay: "11s",
    distance: "250px",
    length: 96,
  },
  {
    left: "72%",
    top: "16%",
    angle: "27deg",
    duration: "41s",
    delay: "24s",
    distance: "330px",
    length: 150,
  },
];

export const EmptyChatSkyDecor = (): React.JSX.Element | null => {
  const { presetId, isDark } = useThemeAppearance();
  const isSnow = presetId === "snow";
  const frame = useEmptyChatSkyFrame(isSnow, isDark);

  if (!isSnow) {
    return null;
  }

  const sun = frame.sun;
  const moon = frame.moon;

  return (
    <div className="chat-empty-sky-decor" aria-hidden="true">
      {isDark && frame.nightness > 0.05 ? (
        <div
          className="chat-empty-sky-milkyway"
          style={{ opacity: frame.nightness }}
        />
      ) : null}
      {frame.horizonOpacity > 0.01 ? (
        <div
          className="chat-empty-sky-horizon"
          style={
            {
              "--empty-sky-horizon-color": frame.horizonColor,
              opacity: frame.horizonOpacity,
            } as React.CSSProperties
          }
        />
      ) : null}
      {frame.nightness > 0.02 ? (
        <div
          className="chat-empty-sky-stars"
          style={
            {
              "--empty-sky-star-color": frame.starColor,
              opacity: frame.nightness,
            } as React.CSSProperties
          }
        >
          {TWINKLE_STARS.map((star, index) => (
            <span
              key={index}
              className="chat-empty-sky-twinkle"
              style={{
                left: `${star.x}%`,
                top: `${star.y}%`,
                width: `${star.size}px`,
                height: `${star.size}px`,
                animationDuration: `${star.duration.toFixed(2)}s`,
                animationDelay: `${star.delay.toFixed(2)}s`,
              }}
            />
          ))}
        </div>
      ) : null}
      <div
        className="chat-empty-sky-clouds"
        style={
          {
            "--empty-sky-cloud-color": frame.cloudColor,
            opacity: frame.cloudOpacity,
          } as React.CSSProperties
        }
      >
        <span className="chat-empty-sky-cloud is-one">
          <span className="chat-empty-sky-cloud-puffs" />
        </span>
        <span className="chat-empty-sky-cloud is-two">
          <span className="chat-empty-sky-cloud-puffs" />
        </span>
        <span className="chat-empty-sky-cloud is-three">
          <span className="chat-empty-sky-cloud-puffs" />
        </span>
        <span className="chat-empty-sky-cloud is-four">
          <span className="chat-empty-sky-cloud-puffs" />
        </span>
      </div>
      {sun && sun.opacity > 0.01 ? (
        <span
          className="chat-empty-sky-sun"
          style={{
            left: `${sun.x}%`,
            top: `${sun.y}%`,
            opacity: sun.opacity,
            color: sun.color,
          }}
        />
      ) : null}
      {moon && moon.opacity > 0.01 ? (
        <span
          className="chat-empty-sky-moon"
          style={{
            left: `${moon.x}%`,
            top: `${moon.y}%`,
            opacity: moon.opacity,
          }}
        />
      ) : null}
      {frame.birdsOpacity > 0.02 ? (
        <svg
          className="chat-empty-sky-birds"
          viewBox="0 0 132 40"
          style={{ opacity: frame.birdsOpacity }}
          aria-hidden="true"
        >
          <path d="M6 22 q8 -9 16 0 q8 -9 16 0" />
          <path d="M58 12 q6 -7 12 0 q6 -7 12 0" />
          <path d="M98 28 q5 -6 10 0 q5 -6 10 0" />
        </svg>
      ) : null}
      {isDark && frame.nightness > 0.2 ? (
        <div
          className="chat-empty-sky-meteors"
          style={{ opacity: frame.nightness }}
        >
          {METEORS.map((meteor, index) => (
            <span
              key={index}
              className="chat-empty-sky-meteor"
              style={
                {
                  left: meteor.left,
                  top: meteor.top,
                  "--meteor-angle": meteor.angle,
                  "--meteor-duration": meteor.duration,
                  "--meteor-delay": meteor.delay,
                  "--meteor-distance": meteor.distance,
                  "--meteor-len": `${meteor.length}px`,
                } as React.CSSProperties
              }
            >
              <span className="chat-empty-sky-meteor-streak" />
              <span className="chat-empty-sky-meteor-head" />
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
};
