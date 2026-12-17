export type DrawingAnimation = "WebP" | "GIF";

/** RIFF 块长不含头和对齐字节，不能在像素或 EXIF 里搜索 ANIM 字串。 */
function webpAnimated(bytes: string): boolean {
  const u32 = (i: number) =>
    (bytes.charCodeAt(i) |
      (bytes.charCodeAt(i + 1) << 8) |
      (bytes.charCodeAt(i + 2) << 16) |
      (bytes.charCodeAt(i + 3) << 24)) >>>
    0;
  if (
    bytes.slice(0, 4) !== "RIFF" ||
    u32(4) + 8 !== bytes.length ||
    bytes.slice(8, 16) !== "WEBPVP8X" ||
    u32(16) !== 10 ||
    !(bytes.charCodeAt(20) & 2)
  )
    return false;

  let animation = false;
  let frames = 0;
  let pos = 30;
  while (pos + 8 <= bytes.length) {
    const tag = bytes.slice(pos, pos + 4);
    const length = u32(pos + 4);
    const start = pos + 8;
    const end = start + length;
    if (end > bytes.length) return false;
    if (tag === "ANIM") {
      if (animation || length !== 6) return false;
      animation = true;
    } else if (tag === "ANMF") {
      if (!animation || length < 25) return false;
      // 跳过 16 字节帧头和可选的透明度块，要求实际存在帧数据。
      let image = start + 16;
      if (bytes.startsWith("ALPH", image)) {
        const alpha = u32(image + 4);
        image += 8 + alpha + (alpha & 1);
      }
      if (
        image + 8 > end ||
        !(bytes.startsWith("VP8 ", image) || bytes.startsWith("VP8L", image))
      )
        return false;
      const payload = u32(image + 4);
      if (!payload || image + 8 + payload + (payload & 1) > end) return false;
      frames++;
    } else if (tag === "VP8 " || tag === "VP8L") {
      return false;
    }
    pos = end + (length & 1);
  }
  return pos === bytes.length && frames >= 2;
}

/** 跳过色表、扩展块和 LZW 数据子块，只统计完整图像描述符。 */
function gifAnimated(bytes: string): boolean {
  if (!bytes.startsWith("GIF89a") && !bytes.startsWith("GIF87a")) return false;
  const colorTable = (packed: number) =>
    packed & 0x80 ? 6 << (packed & 7) : 0;
  let pos = 13 + colorTable(bytes.charCodeAt(10));
  let frames = 0;
  while (pos < bytes.length) {
    const tag = bytes.charCodeAt(pos++);
    if (tag === 0x3b) return frames >= 2;
    if (tag === 0x2c) {
      if (
        pos + 10 > bytes.length ||
        !(bytes.charCodeAt(pos + 4) || bytes.charCodeAt(pos + 5)) ||
        !(bytes.charCodeAt(pos + 6) || bytes.charCodeAt(pos + 7))
      )
        return false;
      pos += 9 + colorTable(bytes.charCodeAt(pos + 8));
      const codeSize = bytes.charCodeAt(pos++);
      if (codeSize < 2 || codeSize > 8 || !bytes.charCodeAt(pos)) return false;
      frames++;
    } else if (tag === 0x21) {
      pos++; // 扩展类型
    } else {
      return false;
    }
    while (pos < bytes.length) {
      const length = bytes.charCodeAt(pos++);
      if (!length) break;
      pos += length;
    }
  }
  return false;
}

/** 仅解析内联字节；没有字节、损坏或过大时不标。常规 PNG/JPEG 不解码。 */
export function drawingAnimation(source: string): DrawingAnimation | null {
  const data = source.replace(/^data:[^,]*;base64,/i, "");
  if (
    data.length > 32 * 1024 * 1024 ||
    !(data.startsWith("R0lG") || data.startsWith("UklG"))
  )
    return null;
  try {
    const bytes = atob(data);
    if (bytes.startsWith("GIF")) return gifAnimated(bytes) ? "GIF" : null;
    return webpAnimated(bytes) ? "WebP" : null;
  } catch {
    return null;
  }
}
