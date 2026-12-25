import type { CSSProperties, JSX } from "react";

import { renderPixelArt } from "./pixelArt";
import type { PixelArtMap } from "./pixelArt";

type FestivalVariant = "snow" | "rococo";

type SpringFestivalLayerProps = {
  widthPx: number;
  heightPx: number;
  pixelSize: number;
  variant: FestivalVariant;
  isDark?: boolean;
};

const LANTERN_MAP: PixelArtMap = [
  "..GGG..",
  ".GGGGG.",
  "RRRRRRD",
  "RHRRRRD",
  "RHRRRDD",
  "RRRRRDD",
  "RRRRDDD",
  ".RRRDD.",
  "..RDD..",
  ".GGGGG.",
  "...Y...",
  "..YYY..",
];

const COUPLET_MAP: PixelArtMap = [
  "GGG",
  "RRR",
  "RYR",
  "RRR",
  "RYR",
  "RRR",
  "RGR",
  "RRR",
  "RYR",
  "RRR",
  "RYR",
  "RRR",
  "GGG",
];

const FIRECRACKER_MAP: PixelArtMap = [
  "..Y..",
  "..Y..",
  ".RRR.",
  ".RYR.",
  "..Y..",
  ".RRR.",
  ".RYR.",
  "..Y..",
  ".RRR.",
  ".Y.Y.",
];

const KNOT_MAP: PixelArtMap = [
  "..GGG..",
  "...G...",
  ".RRRRR.",
  "RRRGRRR",
  "RRGGGRR",
  "RRRGRRR",
  ".RRRRR.",
  "...Y...",
  "..YYY..",
];

const CLOUD_MAP: PixelArtMap = [
  "..RRR...RRR",
  ".RRRRR.RRRR",
  "RRGRRRRRRRR",
  ".RRRRGGRRR.",
  "..RRR.RRR..",
];

const FORTUNE_MAP: PixelArtMap = [
  "....R....",
  "...RRR...",
  "..RGGGR..",
  ".RRRGRRR.",
  "RRRGGGRRR",
  ".RRGRGRR.",
  "..RGGGR..",
  "...RRR...",
  "....R....",
];

const COIN_MAP: PixelArtMap = [
  ".GGGGG.",
  "GYGGGGG",
  "GGDDDGG",
  "GGD.DGG",
  "GGDDDGG",
  "GYGGGGG",
  ".GGGGG.",
];

const RED_PACKET_MAP: PixelArtMap = [
  ".RRRR.",
  "RRRRRR",
  "RRGGRR",
  "RRGYRR",
  "RRGGRR",
  "RRRRRR",
  ".RRRR.",
];

const FIREWORK_MAP: PixelArtMap = [
  "Y...Y...Y",
  ".Y.....Y.",
  "..R.Y.R..",
  "...RRR...",
  "YYR.W.RYY",
  "...RRR...",
  "..R.Y.R..",
  ".Y.....Y.",
  "Y...Y...Y",
];

const PALETTE_SNOW: Record<string, string> = {
  R: "#d92b2b",
  D: "#a61b1b",
  H: "#ff8a7a",
  G: "#f2c14e",
  Y: "#ffe6a6",
  W: "#fff8e7",
};

const PALETTE_ROCOCO_LIGHT: Record<string, string> = {
  R: "#c14a5c",
  D: "#962f43",
  H: "#e58c99",
  G: "#c9a25e",
  Y: "#f2e3c2",
  W: "#fffaf4",
};

const PALETTE_ROCOCO_DARK: Record<string, string> = {
  R: "#c94a5c",
  D: "#7d2536",
  H: "#dd8494",
  G: "#d9bd82",
  Y: "#f7ead0",
  W: "#fff6e0",
};

const delayStyle = (seconds: number): CSSProperties => ({
  animationDelay: `${seconds}s`,
});

export const SpringFestivalLayer = ({
  widthPx,
  heightPx,
  pixelSize,
  variant,
  isDark = false,
}: SpringFestivalLayerProps): JSX.Element => {
  const palette =
    variant === "snow"
      ? PALETTE_SNOW
      : isDark
        ? PALETTE_ROCOCO_DARK
        : PALETTE_ROCOCO_LIGHT;

  const cell = pixelSize * 0.28;
  const fuCell = pixelSize * 0.34;

  const lanternW = LANTERN_MAP[0].length * cell;
  const lanternH = LANTERN_MAP.length * cell;
  const lanternY = -pixelSize * 0.4;
  const leftLanternX = -lanternW - pixelSize * 0.7;
  const rightLanternX = widthPx + pixelSize * 0.7;
  const stringWidth = pixelSize * 0.16;
  const stringTop = lanternY - pixelSize * 1.2;
  const stringHeight = lanternY - stringTop;
  const leftStringX = leftLanternX + (lanternW - stringWidth) / 2;
  const rightStringX = rightLanternX + (lanternW - stringWidth) / 2;

  const coupletW = COUPLET_MAP[0].length * cell;
  const coupletH = COUPLET_MAP.length * cell;
  const coupletY = (heightPx - coupletH) / 2;
  const leftCoupletX = leftLanternX - coupletW - pixelSize * 0.9;
  const rightCoupletX = rightLanternX + lanternW + pixelSize * 0.9;

  const firecrackerW = FIRECRACKER_MAP[0].length * cell;
  const firecrackerX = leftLanternX + (lanternW - firecrackerW) / 2;
  const firecrackerY = lanternY + lanternH + pixelSize * 0.25;
  const knotW = KNOT_MAP[0].length * cell;
  const knotX = rightLanternX + (lanternW - knotW) / 2;
  const knotY = lanternY + lanternH + pixelSize * 0.25;

  const cloudW = CLOUD_MAP[0].length * cell;
  const cloudY = coupletY + coupletH + pixelSize * 0.25;
  const leftCloudX = leftCoupletX + (coupletW - cloudW) / 2;
  const rightCloudX = rightCoupletX + (coupletW - cloudW) / 2;

  const fuW = FORTUNE_MAP[0].length * fuCell;
  const fuH = FORTUNE_MAP.length * fuCell;
  const fuX = (widthPx - fuW) / 2;
  const fuY = -pixelSize * 0.4 - fuH;
  const fuMidY = fuY + fuH / 2;

  const coinW = COIN_MAP[0].length * cell;
  const coinH = COIN_MAP.length * cell;
  const coinX = fuX - coinW - pixelSize * 1.5;
  const coinY = fuMidY - coinH / 2;
  const packetW = RED_PACKET_MAP[0].length * cell;
  const packetH = RED_PACKET_MAP.length * cell;
  const packetX = fuX + fuW + pixelSize * 1.5;
  const packetY = fuMidY - packetH / 2;

  const fireworkCell = pixelSize * 0.22;
  const fireworkW = FIREWORK_MAP[0].length * fireworkCell;
  const fireworkH = FIREWORK_MAP.length * fireworkCell;
  const fireworkY = fuMidY - fireworkH / 2;
  const leftFireworkX = widthPx * 0.18 - fireworkW / 2;
  const rightFireworkX = widthPx * 0.82 - fireworkW / 2;

  return (
    <g aria-hidden="true" className="pixel-logo-festival">
      <g className="pixel-logo-festival-sway" style={delayStyle(0)}>
        <rect
          x={leftStringX}
          y={stringTop}
          width={stringWidth}
          height={stringHeight}
          fill={palette.G}
        />
        {renderPixelArt(
          LANTERN_MAP,
          palette,
          leftLanternX,
          lanternY,
          cell,
          "lantern-left",
        )}
      </g>
      <g className="pixel-logo-festival-sway" style={delayStyle(-2.1)}>
        <rect
          x={rightStringX}
          y={stringTop}
          width={stringWidth}
          height={stringHeight}
          fill={palette.G}
        />
        {renderPixelArt(
          LANTERN_MAP,
          palette,
          rightLanternX,
          lanternY,
          cell,
          "lantern-right",
        )}
      </g>
      {renderPixelArt(
        COUPLET_MAP,
        palette,
        leftCoupletX,
        coupletY,
        cell,
        "couplet-left",
      )}
      {renderPixelArt(
        COUPLET_MAP,
        palette,
        rightCoupletX,
        coupletY,
        cell,
        "couplet-right",
      )}
      <g className="pixel-logo-festival-sway" style={delayStyle(-1.3)}>
        {renderPixelArt(
          FIRECRACKER_MAP,
          palette,
          firecrackerX,
          firecrackerY,
          cell,
          "firecracker",
        )}
      </g>
      <g className="pixel-logo-festival-sway" style={delayStyle(-2.9)}>
        {renderPixelArt(KNOT_MAP, palette, knotX, knotY, cell, "knot")}
      </g>
      <g className="pixel-logo-festival-drift" style={delayStyle(0)}>
        {renderPixelArt(
          CLOUD_MAP,
          palette,
          leftCloudX,
          cloudY,
          cell,
          "cloud-left",
        )}
      </g>
      <g className="pixel-logo-festival-drift" style={delayStyle(-3.4)}>
        {renderPixelArt(
          CLOUD_MAP,
          palette,
          rightCloudX,
          cloudY,
          cell,
          "cloud-right",
        )}
      </g>
      <g className="pixel-logo-festival-float" style={delayStyle(-0.6)}>
        {renderPixelArt(FORTUNE_MAP, palette, fuX, fuY, fuCell, "fortune")}
      </g>
      <g className="pixel-logo-festival-float" style={delayStyle(-1.9)}>
        {renderPixelArt(COIN_MAP, palette, coinX, coinY, cell, "coin")}
      </g>
      <g className="pixel-logo-festival-float" style={delayStyle(-3.2)}>
        {renderPixelArt(
          RED_PACKET_MAP,
          palette,
          packetX,
          packetY,
          cell,
          "red-packet",
        )}
      </g>
      <g
        className="pixel-logo-festival-bloom"
        style={{ animationDelay: "0s", animationDuration: "3.2s" }}
      >
        {renderPixelArt(
          FIREWORK_MAP,
          palette,
          leftFireworkX,
          fireworkY,
          fireworkCell,
          "firework-left",
        )}
      </g>
      <g
        className="pixel-logo-festival-bloom"
        style={{ animationDelay: "-1.7s", animationDuration: "3.8s" }}
      >
        {renderPixelArt(
          FIREWORK_MAP,
          palette,
          rightFireworkX,
          fireworkY,
          fireworkCell,
          "firework-right",
        )}
      </g>
    </g>
  );
};
