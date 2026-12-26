/**
 * 内置浏览器 Chrome UA Client Hints 生成（主进程请求头与 webview 预加载共用）。
 *
 * 复刻 Chromium embedder_support::GenerateBrandVersionList：GREASE 品牌、
 * 品牌顺序都由主版本号确定，Chrome 的品牌段为 "Google Chrome"。Electron
 * 默认只暴露 Chromium 品牌，且首个文档请求不带 Sec-CH-UA，风控会据此判定
 * 为非 Chrome / 自动化环境。
 */

export type BrowserBrandVersion = {
  brand: string;
  version: string;
};

/** 预加载上报给主进程的高熵 Client Hints 元数据（与实际 JS 值保持一致）。 */
export type BrowserUaClientHintMeta = {
  platformVersion: string;
  architecture: string;
  bitness: string;
  model: string;
  wow64: boolean;
  deviceMemory: number;
};

export const BROWSER_UA_CLIENT_HINT_META_CHANNEL = "browser:ua-ch-meta";

const GREASE_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
const GREASE_VERSIONS = ["8", "99", "24"];
const BRAND_ORDERS_3 = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

/** 生成与真实 Chrome 一致的品牌列表；fullVersion 为 true 时输出版本号全量形式。 */
export const buildChromeBrandVersionList = (
  major: number,
  version: string,
  fullVersion: boolean,
): BrowserBrandVersion[] => {
  const seed = Math.max(0, Math.trunc(major));
  const greaseVersion = GREASE_VERSIONS[seed % GREASE_VERSIONS.length];
  const grease: BrowserBrandVersion = {
    brand: `Not${GREASE_CHARS[seed % GREASE_CHARS.length]}A${
      GREASE_CHARS[(seed + 1) % GREASE_CHARS.length]
    }Brand`,
    version: fullVersion ? `${greaseVersion}.0.0.0` : greaseVersion,
  };
  const list: BrowserBrandVersion[] = [
    grease,
    { brand: "Chromium", version },
    { brand: "Google Chrome", version },
  ];
  const order = BRAND_ORDERS_3[seed % BRAND_ORDERS_3.length];
  const shuffled: BrowserBrandVersion[] = new Array(list.length);
  // 与 Chromium ShuffleBrandList 的逆置换写法一致：result[order[i]] = list[i]。
  for (let index = 0; index < order.length; index += 1) {
    shuffled[order[index]] = list[index];
  }
  return shuffled;
};

export const serializeBrandVersionList = (
  list: BrowserBrandVersion[],
): string => list.map((item) => `"${item.brand}";v="${item.version}"`).join(", ");

/** 从 UA 字符串提取 Chrome 主版本号；无匹配返回 0。 */
export const parseChromeMajorVersion = (userAgent: string): number => {
  const match = /Chrome\/(\d+)/i.exec(userAgent);
  if (!match) {
    return 0;
  }
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) && major > 0 ? major : 0;
};
