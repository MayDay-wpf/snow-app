//! 对规则选中的原文区间做二次校验，不改变匹配范围。

use std::net::IpAddr;
use std::sync::LazyLock;

use chrono::NaiveDate;
use regex::Regex;

pub const NAMES: &[&str] = &[
    "china_id",
    "luhn",
    "public_ip",
    "iban",
    "ssn",
    "mac",
    "date",
    "email",
    "secret_context",
    "not_variable",
    "url_password",
    "china_mobile",
];

pub(super) fn accepts(name: &str, text: &str, start: usize, end: usize) -> bool {
    let Some(value) = text.get(start..end) else {
        return false;
    };
    if value.is_empty() {
        return false;
    }
    let before = &text[..start];
    let after = &text[end..];
    match name {
        "china_id" => digit_boundaries(before, after) && chinese_id(value),
        "luhn" => {
            digit_boundaries(before, after)
                && value.bytes().all(|b| b.is_ascii_digit() || matches!(b, b' ' | b'-'))
                && super::is_valid_payment_card(value)
        }
        "public_ip" => public_ip(value, before, after),
        "iban" => iban(value),
        "ssn" => digit_boundaries(before, after) && ssn(value),
        "mac" => mac(value),
        "date" => digit_boundaries(before, after) && date(value),
        "email" => email(value),
        "secret_context" => SECRET_FIELD.is_match(local_prefix(before)),
        "not_variable" => not_variable(value),
        "url_password" => url_password(value, before, after),
        "china_mobile" => {
            digit_boundaries(before, after)
                && MOBILE.is_match(value)
                && !ORDER_FIELD.is_match(local_prefix(before))
                && !ORDER_SUFFIX.is_match(after)
        }
        _ => false,
    }
}

fn digit_boundaries(before: &str, after: &str) -> bool {
    !before.chars().next_back().is_some_and(char::is_numeric)
        && !after.chars().next().is_some_and(char::is_numeric)
}

fn local_prefix(before: &str) -> &str {
    let mut from = before.len().saturating_sub(128);
    while !before.is_char_boundary(from) {
        from += 1;
    }
    &before[from..]
}

fn chinese_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    let year_end = match bytes.len() {
        15 if bytes.iter().all(u8::is_ascii_digit) => 8,
        18 if bytes[..17].iter().all(u8::is_ascii_digit)
            && matches!(bytes[17], b'0'..=b'9' | b'X' | b'x') => 10,
        _ => return false,
    };
    if !matches!(
        &value[..2],
        "11" | "12" | "13" | "14" | "15" | "21" | "22" | "23" | "31" | "32" | "33"
            | "34" | "35" | "36" | "37" | "41" | "42" | "43" | "44" | "45" | "46"
            | "50" | "51" | "52" | "53" | "54" | "61" | "62" | "63" | "64" | "65"
            | "71" | "81" | "82"
    ) {
        return false;
    }
    let year = value[6..year_end].parse::<i32>().unwrap_or(0)
        + if year_end == 8 { 1900 } else { 0 };
    let month = value[year_end..year_end + 2].parse().unwrap_or(0);
    let day = value[year_end + 2..year_end + 4].parse().unwrap_or(0);
    (1900..=2099).contains(&year)
        && NaiveDate::from_ymd_opt(year, month, day).is_some()
        && super::is_valid_chinese_id(value)
}

static VERSION_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)(?:版本(?:号|信息)?|version(?:[ _-]?(?:no|number|code|name))?|release|build|",
        r"(?:^|[^a-z0-9]|\\[nrt])(?:ver\.?|v))",
        r#"[\\'"` \t]*(?:[:：=为是-][ \t]*)?[\\'"`]*v?\z"#,
    ))
    .unwrap()
});

static VERSION_SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\A[\\'"` \t]*(?:版|(?:version|release|build|ver)(?:[^a-z0-9]|$))"#).unwrap()
});

fn public_ip(value: &str, before: &str, after: &str) -> bool {
    let Ok(ip) = value.parse::<IpAddr>() else {
        return false;
    };
    let before = local_prefix(before);
    if !digit_boundaries(before, after)
        || before.strip_suffix('.').and_then(|s| s.as_bytes().last()).is_some_and(u8::is_ascii_digit)
        || after.strip_prefix('.').and_then(|s| s.as_bytes().first()).is_some_and(u8::is_ascii_digit)
    {
        return false;
    }
    let version_context = before.ends_with("::")
        || before.to_ascii_lowercase().ends_with("::ffff:")
        || VERSION_FIELD.is_match(before)
        || VERSION_SUFFIX.is_match(after);
    if version_context {
        return false;
    }
    match ip {
        IpAddr::V4(addr) => {
            let o = addr.octets();
            !(o[0] == 0
                || o[0] == 10
                || o[0] == 127
                || o[0] >= 224
                || (o[0] == 100 && (64..=127).contains(&o[1]))
                || (o[0] == 169 && o[1] == 254)
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && (o[1] == 0 || o[1] == 2) && o[2] == 0)
                || (o[0] == 192 && o[1] == 88 && o[2] == 99)
                || (o[0] == 192 && o[1] == 168)
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
                || (o[0] == 198 && o[1] == 51 && o[2] == 100)
                || (o[0] == 203 && o[1] == 0 && o[2] == 113))
        }
        IpAddr::V6(addr) => {
            // 仅全局单播 2000::/3，排除协议专用、文档和 6to4 前缀。
            let [a, b, ..] = addr.segments();
            (0x2000..=0x3fff).contains(&a)
                && !(a == 0x2002
                    || (a == 0x2001 && (b <= 0x1ff || b == 0xdb8))
                    || (a == 0x3fff && b <= 0xfff))
        }
    }
}

fn iban(value: &str) -> bool {
    let mut account = [0u8; 34];
    let mut len = 0;
    for b in value.bytes().filter(|&b| b != b' ') {
        if len == account.len() || !b.is_ascii_alphanumeric() {
            return false;
        }
        account[len] = b.to_ascii_uppercase();
        len += 1;
    }
    if len < 15 || !account[..2].iter().all(u8::is_ascii_uppercase)
        || !account[2..4].iter().all(u8::is_ascii_digit)
        || matches!(&account[2..4], b"00" | b"01" | b"99")
    {
        return false;
    }
    let mut rem = 0u32;
    for &b in account[4..len].iter().chain(&account[..4]) {
        rem = if b.is_ascii_digit() {
            (rem * 10 + u32::from(b - b'0')) % 97
        } else {
            (rem * 100 + u32::from(b - b'A' + 10)) % 97
        };
    }
    rem == 1
}

fn ssn(value: &str) -> bool {
    let bytes = value.as_bytes();
    let (area, group, serial) = match bytes.len() {
        9 => (&bytes[..3], &bytes[3..5], &bytes[5..]),
        11 if matches!(bytes[3], b'-' | b' ') && bytes[3] == bytes[6] => {
            (&bytes[..3], &bytes[4..6], &bytes[7..])
        }
        _ => return false,
    };
    area.iter().chain(group).chain(serial).all(u8::is_ascii_digit)
        && area != b"000" && area != b"666" && area[0] != b'9'
        && group != b"00" && serial != b"0000"
}

fn mac(value: &str) -> bool {
    let bytes = value.as_bytes();
    let stride = match bytes.len() {
        17 if matches!(bytes[2], b':' | b'-') => 3,
        14 if bytes[4] == b'.' => 5,
        _ => return false,
    };
    let mut all_zero = true;
    let mut broadcast = true;
    for (i, &b) in bytes.iter().enumerate() {
        if (i + 1) % stride == 0 {
            if b != bytes[stride - 1] {
                return false;
            }
        } else if b.is_ascii_hexdigit() {
            all_zero &= b == b'0';
            broadcast &= b.eq_ignore_ascii_case(&b'f');
        } else {
            return false;
        }
    }
    !all_zero && !broadcast
}

fn date(value: &str) -> bool {
    if !(8..=17).contains(&value.len()) {
        return false;
    }
    let fields = if let Some(ymd) = value.strip_suffix('日') {
        let Some((year, md)) = ymd.split_once('年') else { return false };
        let Some((month, day)) = md.split_once('月') else { return false };
        (year, month, day)
    } else if value.len() == 8 && value.bytes().all(|b| b.is_ascii_digit()) {
        (&value[..4], &value[4..6], &value[6..])
    } else {
        let Some(sep) = value.chars().find(|c| matches!(c, '-' | '/' | '.')) else {
            return false;
        };
        let Some((first, rest)) = value.split_once(sep) else { return false };
        let Some((second, last)) = rest.split_once(sep) else { return false };
        (first, second, last)
    };
    let (first, second, last) = fields;
    let year_first = first.len() == 4;
    let (year, a, b) = if year_first { fields } else { (last, first, second) };
    if year.len() != 4 || a.len() > 2 || b.len() > 2
        || ![year, a, b].iter().all(|s| s.bytes().all(|c| c.is_ascii_digit()))
    {
        return false;
    }
    let year = year.parse().unwrap_or(0);
    let a = a.parse().unwrap_or(0);
    let b = b.parse().unwrap_or(0);
    year > 0 && (NaiveDate::from_ymd_opt(year, a, b).is_some()
        || (!year_first && NaiveDate::from_ymd_opt(year, b, a).is_some()))
}

fn email(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    if value.len() > 254 || local.is_empty() || local.len() > 64
        || local.starts_with('.') || local.ends_with('.') || local.contains("..")
        || !local.bytes().all(|b| b.is_ascii_alphanumeric() || b".!#$%&'*+-/=?^_`{|}~".contains(&b))
    {
        return false;
    }
    let Some((_, tld)) = domain.rsplit_once('.') else { return false };
    tld.len() >= 2
        && (tld.bytes().all(|b| b.is_ascii_alphabetic()) || tld.starts_with("xn--"))
        && domain.split('.').all(|label| {
            (1..=63).contains(&label.len()) && !label.starts_with('-') && !label.ends_with('-')
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

static SECRET_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)(?:(?:^|[^a-z0-9]|\\[nrt])",
        r"(?:wallet|signer|signing|secret|priv(?:ate)?)(?:[ _-]?(?:priv(?:ate)?|secret))?(?:[ _-]?key)?|",
        r"私钥|私鑰|私匙|密钥|密鑰|秘钥|签名(?:者|私钥|密钥)?|钱包(?:私钥|密钥)?)",
        r#"(?:[ \t]*[\\'"`”’]*[ \t]*(?:[:=：]|=>|为|是|\()[ \t]*|[ \t]+)[\\'"`“‘]*(?:0x)?\z"#,
    ))
    .unwrap()
});

static VARIABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\A(?:undefined|null|true|false|none|\*+|\[(?:redacted|masked|hidden|secret)[^\]]*\]|",
        r"\$[a-z_][a-z0-9_.]*|\$?\{[^\r\n]+\}|\$\(.+\)|%[a-z_][a-z0-9_]*%|<[^>]+>|",
        r"(?:process\.env|import\.meta\.env|env|config|settings|secrets?|os\.environ|this|self)[.\[].+|",
        r"[a-z_][a-z0-9_.]*\s*\(.*|new|return|await|this|self|super|function|async)\z",
    ))
    .unwrap()
});

fn not_variable(value: &str) -> bool {
    let value = value.trim();
    !value.is_empty() && !value.starts_with("${") && !value.starts_with("{{")
        && !VARIABLE.is_match(value)
}

fn url_password(value: &str, before: &str, after: &str) -> bool {
    let literal = |password: &str| {
        let decoded = percent_encoding::percent_decode_str(password).decode_utf8_lossy();
        not_variable(&decoded)
    };
    if value.contains("://") {
        return url::Url::parse(value).is_ok_and(|url| {
            url.password().is_some_and(|password| {
                password != url.username() && literal(password)
            })
        });
    }
    before.ends_with(':')
        && after.starts_with('@')
        && !value.contains(['/', '?', '#', '@'])
        && !value.chars().any(char::is_whitespace)
        && literal(value)
}

static MOBILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?:(?:\+86|0086)[ -]?)?1[3-9][0-9][ -]?[0-9]{4}[ -]?[0-9]{4}\z").unwrap()
});

static ORDER_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)(?:(?:订单|交易|支付|流水|快递|运单|物流|工单|发票|合同|商品|单据|序列)(?:编?号|编码|id)?|单号|编号|",
        r"(?:^|[^a-z0-9]|\\[nrt])(?:order|transaction|tracking|invoice|serial|shipment|receipt|trade)(?:[ _-]?(?:id|no\.?|num(?:ber)?|code))?)",
        r#"[\\'"` \t]*(?:[:：=#为是-][ \t]*)?[\\'"`]*\z"#,
    ))
    .unwrap()
});

static ORDER_SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\A(?:订单号|流水号|交易号|运单号|order[ _-]?(?:id|no|number)\b)").unwrap()
});
