//! 媒介以内容为准，history 的键名、文件名和 HTTP Content-Type 都不授予图片身份。
use base64::Engine;
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageKind {
    Image,
    Animation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputRole {
    Preview,
    Final,
}

#[derive(Debug)]
pub struct OutputImage {
    pub node: String,
    pub kind: ImageKind,
    pub role: OutputRole,
    pub mime: &'static str,
}

impl OutputImage {
    pub fn decode(bytes: &[u8], node: &str, preview: bool) -> Option<(Self, Value)> {
        let mime = crate::servers::imagegen::reference_image::detect_image_mime(bytes)?;
        let animated = match mime {
            "image/gif" => multiple_gif_frames(bytes),
            "image/webp" => {
                bytes.get(12..16) == Some(b"VP8X")
                    && bytes.get(20).is_some_and(|flags| flags & 2 != 0)
            }
            "image/png" => animated_png(bytes),
            _ => false,
        };
        let output = Self {
            node: node.to_owned(),
            kind: if animated {
                ImageKind::Animation
            } else {
                ImageKind::Image
            },
            role: if preview {
                OutputRole::Preview
            } else {
                OutputRole::Final
            },
            mime,
        };
        Some((
            output,
            json!({
                "type":"image", "mimeType":mime,
                "data":base64::engine::general_purpose::STANDARD.encode(bytes),
            }),
        ))
    }
}

// 只走块头，不搜索压缩数据里的偶然字节，不分配像素缓冲区。
fn animated_png(bytes: &[u8]) -> bool {
    let mut rest = &bytes[8..];
    while rest.len() >= 12 {
        let len = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
        let Some(next) = len.checked_add(12).and_then(|n| rest.get(n..)) else {
            break;
        };
        match &rest[4..8] {
            b"acTL" if len == 8 => return u32::from_be_bytes(rest[8..12].try_into().unwrap()) > 1,
            b"IDAT" | b"IEND" => break,
            _ => rest = next,
        }
    }
    false
}

fn multiple_gif_frames(bytes: &[u8]) -> bool {
    let palette = |flags: u8| {
        if flags & 128 != 0 {
            6usize << (flags & 7)
        } else {
            0
        }
    };
    if bytes.len() < 13 {
        return false;
    }
    let mut pos = 13 + palette(bytes[10]);
    let mut frames = 0;
    while let Some(tag) = bytes.get(pos) {
        match *tag {
            0x21 => pos += 2, // 扩展块
            0x2c if bytes.len() - pos >= 11 => {
                frames += 1;
                if frames > 1 {
                    return true;
                }
                pos += 11 + palette(bytes[pos + 9]); // 描述符、局部色表、LZW 码长
            }
            _ => return false,
        }
        while let Some(&len) = bytes.get(pos) {
            pos += 1 + len as usize;
            if len == 0 {
                break;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_gif_and_moving_gif_are_distinct() {
        let mut gif = b"GIF89a\x01\0\x01\0\0\0\0".to_vec();
        let frame = b",\0\0\0\0\x01\0\x01\0\0\x02\x02\x44\x01\0";
        gif.extend_from_slice(frame);
        assert!(!multiple_gif_frames(&gif));
        gif.extend_from_slice(frame);
        assert!(multiple_gif_frames(&gif));
    }
}
