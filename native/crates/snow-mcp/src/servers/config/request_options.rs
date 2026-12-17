//! 模型和生图渠道共用的请求配置。

use napi::{Error, Result, Status};
use serde_json::{json, Map, Value};

use super::imagegen_scope::mask_api_key;

const MASK: &str = "****";
pub(super) const GUIDANCE: &str = "requestOptions: {baseUrlMode?: auto|custom (full URL), authType?: auto|none|bearer|x-api-key|api-key|x-goog-api-key, method?: POST|PUT|PATCH|GET, customHeaderSchemeId?: string, headers?: Record<string,string>, paramOverride?: object}. Patches merge options and header names; paramOverride replaces the object. Use null to clear options or a field. Header values and paramOverride are hidden; omit masked fields when writing.";

fn invalid(message: &str) -> Error {
    Error::new(Status::InvalidArg, message.to_owned())
}

pub(super) fn apply(target: &mut Map<String, Value>, patch: &Value) -> Result<()> {
    if patch.is_null() {
        target.remove("requestOptions");
        return Ok(());
    }
    let fields = patch.as_object().ok_or_else(|| invalid("requestOptions must be an object"))?;
    let mut options = target.remove("requestOptions")
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default();
    for (key, value) in fields {
        if value.is_null() {
            options.remove(key);
            continue;
        }
        let valid = match key.as_str() {
            "baseUrlMode" => matches!(value.as_str(), Some("auto" | "custom")),
            "authType" => matches!(value.as_str(), Some(
                "auto" | "none" | "bearer" | "x-api-key" | "api-key" | "x-goog-api-key"
            )),
            "method" => matches!(value.as_str(), Some("POST" | "PUT" | "PATCH" | "GET")),
            "customHeaderSchemeId" => value.is_string(),
            "headers" => {
                let patch = value.as_object().ok_or_else(|| invalid("requestOptions.headers must be an object"))?;
                let mut headers = options.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
                for (name, header) in patch {
                    let text = header.as_str().ok_or_else(|| invalid("Header values must be strings"))?;
                    if text == MASK {
                        if headers.contains_key(name) {
                            continue;
                        }
                        return Err(invalid("Cannot create a header from a masked value"));
                    }
                    headers.retain(|old, _| !old.eq_ignore_ascii_case(name));
                    headers.insert(name.clone(), header.clone());
                }
                options.insert(key.clone(), Value::Object(headers));
                continue;
            }
            "paramOverride" if value.as_str() == Some(MASK) && options.contains_key(key) => continue,
            "paramOverride" => value.is_object(),
            _ => false,
        };
        if !valid {
            return Err(invalid("Invalid requestOptions field or value; see requestOptionsGuidance"));
        }
        options.insert(key.clone(), value.clone());
    }
    target.insert("requestOptions".into(), Value::Object(options));
    Ok(())
}

/// 只处理回显副本；不信任旧库的字段形状。
pub(super) fn masked(mut value: Value) -> Value {
    redact(&mut value);
    value
}

fn redact(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(redact),
        Value::Object(map) => {
            for (key, field) in map {
                match key.as_str() {
                    "headers" => match field {
                        Value::Object(headers) => headers.values_mut().for_each(|v| *v = json!(MASK)),
                        _ => *field = json!(MASK),
                    },
                    "requestOptions" if !field.is_object() && !field.is_null() => *field = json!(MASK),
                    "configJson" | "paramOverride" | "authorization" | "token" | "password" | "secret" => {
                        *field = json!(MASK);
                    }
                    _ if key == "apiKey" || key.ends_with("ApiKey") => {
                        *field = json!(field.as_str().map(mask_api_key).unwrap_or_else(|| MASK.into()));
                    }
                    _ => redact(field),
                }
            }
        }
        _ => {}
    }
}
