//! 辅助模型共用请求配置。未绑定方案时不继承对话全局头。
use std::collections::HashMap;

use napi::{Error, Result};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Method;
use serde::Deserialize;
use serde_json::Value;
use snow_storage_core::bootstrap::ensure_database_file;

#[derive(Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RequestOptions {
    base_url_mode: Option<String>,
    auth_type: Option<String>,
    method: Option<String>,
    custom_header_scheme_id: Option<String>,
    headers: Option<HashMap<String, String>>,
    param_override: Option<Value>,
    #[serde(skip)]
    invalid: bool,
}

impl std::fmt::Debug for RequestOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RequestOptions")
            .field("base_url_mode", &self.base_url_mode)
            .field("auth_type", &self.auth_type)
            .field("method", &self.method)
            .finish_non_exhaustive()
    }
}

impl RequestOptions {
    pub fn parse(raw: Option<&Value>) -> Self {
        let Some(raw) = raw.filter(|v| !v.is_null()) else {
            return Self::default();
        };
        Self::deserialize(raw).unwrap_or_else(|_| Self {
            invalid: true,
            ..Self::default()
        })
    }

    pub fn custom_endpoint(&self) -> bool {
        self.base_url_mode.as_deref() == Some("custom")
    }

    pub fn allows_empty_key(&self) -> bool {
        self.auth_type.as_deref() == Some("none")
    }

    pub fn method(&self) -> Method {
        match self.method.as_deref() {
            Some("GET") => Method::GET,
            Some("PUT") => Method::PUT,
            Some("PATCH") => Method::PATCH,
            _ => Method::POST,
        }
    }

    fn validate(&self) -> Result<()> {
        if self.invalid
            || !matches!(self.base_url_mode.as_deref(), None | Some("auto" | "custom"))
            || self.method.as_deref().is_some_and(|m| m != self.method().as_str())
        {
            return Err(Error::from_reason("Invalid auxiliary request options"));
        }
        Ok(())
    }

    pub fn apply(&self, payload: &mut Value) -> Result<()> {
        self.validate()?;
        if let Some(spec) = &self.param_override {
            crate::param_override::apply_override_spec(payload, spec)
                .map_err(|e| Error::from_reason(format!("Parameter override failed: {e}")))?;
        }
        Ok(())
    }

    pub async fn headers(&self, api_key: &str, default_auth: &str) -> Result<HeaderMap> {
        self.validate()?;
        let mut result = HeaderMap::new();
        let auth = match self.auth_type.as_deref() {
            None | Some("auto") => default_auth,
            Some(auth) => auth,
        };
        match auth {
            "none" => {}
            "bearer" | "x-api-key" | "api-key" | "x-goog-api-key" => {
                if !api_key.is_empty() {
                    if auth == "bearer" {
                        insert(&mut result, "authorization", &format!("Bearer {api_key}"))?;
                    } else {
                        insert(&mut result, auth, api_key)?;
                    }
                }
            }
            _ => return Err(Error::from_reason("Invalid auxiliary authentication type")),
        }

        let id = self.custom_header_scheme_id.as_deref().unwrap_or_default().trim();
        if !id.is_empty() && id != "__DISABLED__" {
            let id = id.to_owned();
            let headers = tokio::task::spawn_blocking(move || -> Result<_> {
                let schemes = snow_storage::custom_header_schemes::list_custom_header_schemes(
                    &ensure_database_file()?,
                )?;
                if !schemes.iter().any(|scheme| scheme.scheme_id == id) {
                    return Err(Error::from_reason("Custom header scheme not found"));
                }
                Ok(snow_ai::config::get_api_config_custom_headers(&schemes, &id))
            })
            .await
            .map_err(|e| Error::from_reason(format!("Failed to load header scheme: {e}")))??;
            extend(&mut result, headers)?;
        }
        if let Some(headers) = &self.headers {
            extend(&mut result, headers.clone())?;
        }
        Ok(result)
    }
}

fn extend(result: &mut HeaderMap, mut headers: HashMap<String, String>) -> Result<()> {
    snow_text::text::expand_custom_header_session_id(&mut headers, "");
    for (key, value) in headers {
        insert(result, &key, &value)?;
    }
    Ok(())
}

fn insert(result: &mut HeaderMap, name: &str, value: &str) -> Result<()> {
    let name = HeaderName::from_bytes(name.trim().as_bytes())
        .map_err(|_| Error::from_reason("Invalid custom header name"))?;
    if matches!(name.as_str(), "host" | "content-length" | "transfer-encoding" | "connection") {
        return Err(Error::from_reason(format!("Reserved HTTP header: {name}")));
    }
    let mut value = HeaderValue::from_str(value)
        .map_err(|_| Error::from_reason(format!("Invalid value for header {name}")))?;
    value.set_sensitive(true);
    result.insert(name, value);
    Ok(())
}
