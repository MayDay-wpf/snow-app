//! DeepSeek 官方 API 余额（GET /user/balance）。

use std::collections::HashMap;

use napi::bindgen_prelude::*;
use serde_json::Value;
use snow_storage_core::models::ApiConfigRecord;
use url::Url;

use super::{first_value, get_json, json_text, now_ms, QuotaBalance, QuotaSnapshot};

const API_HOST: &str = "api.deepseek.com";
const BALANCE_PATH: &str = "/user/balance";

/// 仅在官方主机上返回 origin，兼容 /v1 等路径前缀。
pub fn official_origin(base_url: &str) -> Option<String> {
    let url = Url::parse(base_url.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if host != API_HOST {
        return None;
    }
    Some(match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

pub async fn fetch_snapshot(config: &ApiConfigRecord, origin: &str) -> Result<QuotaSnapshot> {
    let api_key = config.api_key.trim();
    if api_key.is_empty() {
        return Err(Error::from_reason("DeepSeek API key is missing"));
    }
    let url = format!("{origin}{BALANCE_PATH}");
    let payload = get_json(&url, api_key, &HashMap::new()).await?;
    let balances = parse_balances(&payload);
    if balances.is_empty() {
        return Err(Error::from_reason(
            "DeepSeek balance response has no balance info",
        ));
    }
    Ok(QuotaSnapshot {
        provider: "deepseek".to_string(),
        plan: None,
        groups: Vec::new(),
        balances,
        available: payload.get("is_available").and_then(Value::as_bool),
        fetched_at_ms: now_ms(),
    })
}

fn parse_balances(payload: &Value) -> Vec<QuotaBalance> {
    let Some(items) =
        first_value(payload, &["balance_infos", "balanceInfos"]).and_then(Value::as_array)
    else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let currency = json_text(first_value(item, &["currency"]))?.to_uppercase();
            let total = amount_text(first_value(item, &["total_balance", "totalBalance"]));
            let granted = amount_text(first_value(item, &["granted_balance", "grantedBalance"]));
            let topped_up =
                amount_text(first_value(item, &["topped_up_balance", "toppedUpBalance"]));
            if total.is_none() && granted.is_none() && topped_up.is_none() {
                return None;
            }
            Some(QuotaBalance {
                currency,
                total,
                granted,
                topped_up,
            })
        })
        .collect()
}

fn amount_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => {
            let trimmed = text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}
