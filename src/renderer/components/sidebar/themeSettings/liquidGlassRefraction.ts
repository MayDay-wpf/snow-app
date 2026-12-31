const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const DEFS_ID = "snow-liquid-glass-defs";

type LensSpec = {
  id: string;
  varName: string;
  width: number;
  height: number;
  radius: number;
  bevel: number;
  blur: number;
  scale: number;
};

const LENS_SPECS: readonly LensSpec[] = [
  {
    id: "snow-lg-menu",
    varName: "--lg-lens-menu",
    width: 256,
    height: 160,
    radius: 18,
    bevel: 15,
    blur: 5,
    scale: 26,
  },
  {
    id: "snow-lg-bar",
    varName: "--lg-lens-bar",
    width: 512,
    height: 64,
    radius: 14,
    bevel: 10,
    blur: 4,
    scale: 20,
  },
  {
    id: "snow-lg-pill",
    varName: "--lg-lens-pill",
    width: 256,
    height: 64,
    radius: 30,
    bevel: 12,
    blur: 4,
    scale: 14,
  },
  {
    id: "snow-lg-control",
    varName: "--lg-lens-control",
    width: 256,
    height: 48,
    radius: 14,
    bevel: 9,
    blur: 3,
    scale: 14,
  },
  {
    id: "snow-lg-card",
    varName: "--lg-lens-card",
    width: 480,
    height: 320,
    radius: 24,
    bevel: 22,
    blur: 5,
    scale: 22,
  },
];

let preparePromise: Promise<boolean> | null = null;
let generation = 0;
let enabledState = false;
let mediaListenersInstalled = false;

function isReducedGlassMode(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return (
    window.matchMedia("(prefers-reduced-transparency: reduce)").matches ||
    window.matchMedia("(prefers-contrast: more)").matches
  );
}

function ensureMediaListeners(): void {
  if (mediaListenersInstalled || typeof window === "undefined") {
    return;
  }
  if (typeof window.matchMedia !== "function") {
    return;
  }
  mediaListenersInstalled = true;
  const onChange = () => applyLiquidGlassRefraction(enabledState);
  for (const query of [
    "(prefers-reduced-transparency: reduce)",
    "(prefers-contrast: more)",
  ]) {
    const mql = window.matchMedia(query);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
    } else if (typeof mql.addListener === "function") {
      mql.addListener(onChange);
    }
  }
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/** 圆角矩形边缘 SDF 生成位移贴图：中心 128 零位移，倒角区沿法线向内取样。 */
function buildLensMapDataUrl(spec: LensSpec): string {
  const { width, height, radius, bevel } = spec;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return "";
  }
  const image = ctx.createImageData(width, height);
  const bx = width / 2 - radius;
  const by = height / 2 - radius;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const qx = Math.abs(x - width / 2) - bx;
      const qy = Math.abs(y - height / 2) - by;
      const distance =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
        Math.min(Math.max(qx, qy), 0) -
        radius;
      const depth = -distance;
      const ratio = Math.max(0, Math.min(1, 1 - depth / bevel));
      const falloff = ratio * ratio * (3 - 2 * ratio);
      const cx = Math.max(-bx, Math.min(bx, x - width / 2));
      const cy = Math.max(-by, Math.min(by, y - height / 2));
      let dx = x - width / 2 - cx;
      let dy = y - height / 2 - cy;
      const length = Math.hypot(dx, dy) || 1;
      dx /= length;
      dy /= length;

      const offset = (y * width + x) * 4;
      image.data[offset] = clampByte(128 - dx * 127 * falloff);
      image.data[offset + 1] = clampByte(128 - dy * 127 * falloff);
      image.data[offset + 2] = 128;
      image.data[offset + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png");
}

function loadImage(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Liquid glass map failed to load"));
    image.src = url;
  });
}

function svgElement(tag: string): SVGElement {
  return document.createElementNS(SVG_NS, tag);
}

function buildFilter(spec: LensSpec, mapUrl: string): SVGFilterElement {
  const filter = svgElement("filter") as SVGFilterElement;
  for (const [key, value] of Object.entries({
    id: spec.id,
    filterUnits: "objectBoundingBox",
    primitiveUnits: "userSpaceOnUse",
    x: "0",
    y: "0",
    width: "1",
    height: "1",
    "color-interpolation-filters": "sRGB",
  })) {
    filter.setAttribute(key, value);
  }

  // feImage 不写子区域宽高，靠 preserveAspectRatio=none 铺满元素 box。
  const feImage = svgElement("feImage");
  feImage.setAttribute("href", mapUrl);
  feImage.setAttributeNS(XLINK_NS, "xlink:href", mapUrl);
  feImage.setAttribute("preserveAspectRatio", "none");
  feImage.setAttribute("result", "map");

  const blur = svgElement("feGaussianBlur");
  blur.setAttribute("in", "SourceGraphic");
  blur.setAttribute("stdDeviation", String(spec.blur));
  blur.setAttribute("edgeMode", "duplicate");
  blur.setAttribute("result", "soft");

  // 锁 alpha=1 配合 duplicate 边缘，防止位移越界采样出透明黑边。
  const pinAlpha = svgElement("feColorMatrix");
  pinAlpha.setAttribute("in", "soft");
  pinAlpha.setAttribute("type", "matrix");
  pinAlpha.setAttribute("values", "1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 0 1");
  pinAlpha.setAttribute("result", "backdrop");

  const displace = svgElement("feDisplacementMap");
  displace.setAttribute("in", "backdrop");
  displace.setAttribute("in2", "map");
  displace.setAttribute("scale", String(spec.scale));
  displace.setAttribute("edgeMode", "duplicate");
  displace.setAttribute("xChannelSelector", "R");
  displace.setAttribute("yChannelSelector", "G");
  displace.setAttribute("result", "bent");

  const saturate = svgElement("feColorMatrix");
  saturate.setAttribute("in", "bent");
  saturate.setAttribute("type", "saturate");
  saturate.setAttribute("values", "1.5");

  filter.append(feImage, blur, pinAlpha, displace, saturate);
  return filter;
}

function canUseSvgBackdropFilter(): boolean {
  if (typeof navigator === "undefined" || typeof CSS === "undefined") {
    return false;
  }
  const brands = (
    navigator as Navigator & {
      userAgentData?: { brands?: Array<{ brand: string }> };
    }
  ).userAgentData?.brands;
  const isChromium =
    brands && brands.length > 0
      ? brands.some((entry) => /Chromium/i.test(entry.brand))
      : /Chrome\/|Chromium\//.test(navigator.userAgent);
  return (
    isChromium &&
    CSS.supports("backdrop-filter", `url(#${LENS_SPECS[0].id})`)
  );
}

async function prepareFilters(): Promise<boolean> {
  if (preparePromise) {
    return preparePromise;
  }
  preparePromise = (async () => {
    if (!canUseSvgBackdropFilter()) {
      return false;
    }
    if (document.getElementById(DEFS_ID)) {
      return true;
    }
    try {
      const maps = await Promise.all(
        LENS_SPECS.map(async (spec) => {
          const url = buildLensMapDataUrl(spec);
          if (!url) {
            throw new Error("Liquid glass canvas unavailable");
          }
          await loadImage(url);
          return url;
        }),
      );
      const host = svgElement("svg") as SVGSVGElement;
      host.setAttribute("id", DEFS_ID);
      host.setAttribute("width", "0");
      host.setAttribute("height", "0");
      host.setAttribute("aria-hidden", "true");
      host.setAttribute("focusable", "false");
      host.style.cssText =
        "position:fixed;left:0;top:0;width:0;height:0;overflow:hidden;pointer-events:none";
      LENS_SPECS.forEach((spec, index) => {
        host.appendChild(buildFilter(spec, maps[index]));
      });
      (document.body ?? document.documentElement).appendChild(host);
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      return true;
    } catch {
      return false;
    }
  })();
  return preparePromise;
}

function setLensVars(root: HTMLElement): void {
  for (const spec of LENS_SPECS) {
    root.style.setProperty(spec.varName, `url("#${spec.id}")`);
  }
}

function clearLensVars(root: HTMLElement): void {
  for (const spec of LENS_SPECS) {
    root.style.removeProperty(spec.varName);
  }
}

/** 同步根开关；折射贴图就绪前与失败时都使用 CSS blur 回退。 */
export function applyLiquidGlassRefraction(enabled: boolean): void {
  enabledState = enabled;
  if (typeof document === "undefined") {
    return;
  }
  ensureMediaListeners();
  const root = document.documentElement;
  if (!enabled) {
    generation += 1;
    root.removeAttribute("data-liquid-glass");
    clearLensVars(root);
    return;
  }

  root.setAttribute("data-liquid-glass", "true");
  if (isReducedGlassMode()) {
    generation += 1;
    clearLensVars(root);
    return;
  }
  if (root.style.getPropertyValue(LENS_SPECS[0].varName)) {
    return;
  }
  clearLensVars(root);
  const token = ++generation;
  void prepareFilters().then((ready) => {
    if (
      ready &&
      token === generation &&
      !isReducedGlassMode() &&
      root.getAttribute("data-liquid-glass") === "true"
    ) {
      setLensVars(root);
    }
  });
}
