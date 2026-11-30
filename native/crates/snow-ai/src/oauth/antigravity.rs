use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use napi::bindgen_prelude::*;
use serde_json::{json, Value};

use super::header_schemes::{
    remove_header, to_header_map, version_from_user_agent, with_default_headers,
};
use super::provider::{now_epoch_secs, OAuthClaims, OAuthTokenSet};
use snow_net::http_client::{build_proxied_client_with_timeout, load_proxy_config_sync};
use snow_storage::system_prompts as system_prompts_service;
use snow_storage_core::models::SystemPromptItemInput;

pub const CLIENT_ID: &str = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
pub const DEFAULT_MODEL: &str = "gemini-3.1-pro-high";
/// 与桌面端一致（LS_CLOUD_CODE_ENDPOINT）：推理走 AICode 通道，正式 cloudcode-pa 只提供元数据。
pub const BACKEND_BASE_URL: &str = "https://daily-cloudcode-pa.googleapis.com";
pub const BACKEND_BASE_URL_MARKER: &str = "cloudcode-pa.googleapis.com";
pub const CALLBACK_PATH: &str = "/oauth-callback";
pub const CALLBACK_PORTS: &[u16] = &[51121];

const CLIENT_SECRET: &str = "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";
const AUTHORIZE_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const USERINFO_URL: &str = "https://www.googleapis.com/oauth2/v1/userinfo?alt=json";
const OAUTH_SCOPE: &str = "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs";
/// 与当前 Antigravity 桌面端保持一致；旧版本服务端会隐藏 Gemini 4 模型族。
pub const CLI_VERSION: &str = "2.35.2";
/// 实测 1.2.0 及以下不下发 gemini-4，1.3.0 起才返回；低于该版本的回退到当前版本。
const MIN_GEMINI4_CLIENT_VERSION: &str = "1.3.0";
const CLI_CLIENT_NAME: &str = "aidev_client";
const API_CLIENT: &str = "google-cloud-sdk vscode_cloudshelleditor/0.1";
const HTTP_TIMEOUT_SECS: u64 = 30;
const MODELS_TIMEOUT_SECS: u64 = 15;

const CODE_ASSIST_HOSTS: &[&str] = &[
    BACKEND_BASE_URL,
    "https://cloudcode-pa.googleapis.com",
    "https://daily-cloudcode-pa.sandbox.googleapis.com",
];

/// 客户端会把 CCPA 地址映射到对应的 AICode 地址；旧档案里的正式地址据此改写。
pub fn aicode_endpoint(base: &str) -> Option<&'static str> {
    match base.trim().trim_end_matches('/') {
        "https://cloudcode-pa.googleapis.com" => Some(BACKEND_BASE_URL),
        "https://cloudcode-pa.sandbox.googleapis.com" => {
            Some("https://autopush-cloudcode-pa.sandbox.googleapis.com")
        }
        _ => None,
    }
}

/// 登录时写入「自定义系统提示词」的预设：默认绑定精简身份，完整版留给用户自选。
pub const IDENTITY_PROMPT_ID: &str = "antigravity:identity";
pub const IDENTITY_FULL_PROMPT_ID: &str = "antigravity:identity-full";

const IDENTITY_PROMPT: &str =
    "You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.";

const IDENTITY_PROMPT_FULL: &str = "You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.\nYou are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\nThe USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";

/// 预设提示词：(prompt_id, 名称, 内容, 排序)。桌面端同款 identity 模板，展开后的静态文本。
fn preset_system_prompts() -> Vec<(&'static str, &'static str, &'static str, i32)> {
    vec![
        (IDENTITY_PROMPT_ID, "Antigravity Identity", IDENTITY_PROMPT, 100),
        (
            IDENTITY_FULL_PROMPT_ID,
            "Antigravity Identity (Full)",
            IDENTITY_PROMPT_FULL,
            101,
        ),
    ]
}

/// 补入预设提示词；已存在的条目保持原样，避免覆盖用户改动。
pub fn seed_system_prompts(database_path: &Path) -> Result<()> {
    let existing = system_prompts_service::list_system_prompts(database_path)?;
    for (prompt_id, name, content, sort_order) in preset_system_prompts() {
        if existing.iter().any(|item| item.prompt_id == prompt_id) {
            continue;
        }
        system_prompts_service::upsert_system_prompt(
            database_path,
            &SystemPromptItemInput {
                prompt_id: prompt_id.to_string(),
                name: name.to_string(),
                content: content.to_string(),
                is_active: false,
                sort_order,
                scope: Some("global".to_string()),
                project_id: None,
            },
        )?;
    }
    Ok(())
}

/// 新档案默认绑定：精简身份打头，再接当前已启用的全局提示词，用户原有配置不丢。
pub fn default_system_prompt_ids(database_path: &Path) -> Result<String> {
    let mut ids = vec![IDENTITY_PROMPT_ID.to_string()];
    for item in system_prompts_service::list_system_prompts(database_path)? {
        if !item.is_active || item.scope != "global" {
            continue;
        }
        if item.prompt_id == IDENTITY_PROMPT_ID || item.prompt_id == IDENTITY_FULL_PROMPT_ID {
            continue;
        }
        ids.push(item.prompt_id);
    }
    Ok(json!(ids).to_string())
}

pub fn user_agent() -> String {
    user_agent_for(CLI_VERSION)
}

fn user_agent_for(version: &str) -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        other => other,
    };
    format!("antigravity/cli/{version} ({CLI_CLIENT_NAME}; os_type={os}; arch={arch})")
}

fn parse_version(value: &str) -> Option<(u64, u64, u64)> {
    let mut parts = value.trim().split('.');
    Some((
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ))
}

fn version_at_least(value: &str, minimum: &str) -> bool {
    match (parse_version(value), parse_version(minimum)) {
        (Some(current), Some(minimum)) => current >= minimum,
        _ => false,
    }
}

/// 客户端版本取自方案 UA 的 `antigravity/cli/x.y.z`；低于 Gemini 4 下限的旧方案回退到当前版本。
pub fn client_version_from_headers(headers: &HashMap<String, String>) -> String {
    match version_from_user_agent(headers, "antigravity/cli/") {
        Some(version) if version_at_least(&version, MIN_GEMINI4_CLIENT_VERSION) => version,
        _ => CLI_VERSION.to_string(),
    }
}

/// Code Assist 请求头：方案优先，缺失的身份头补默认值，令牌始终以本次凭证为准。
fn code_assist_headers(
    access_token: &str,
    custom_headers: &HashMap<String, String>,
) -> HashMap<String, String> {
    let version = client_version_from_headers(custom_headers);
    // 旧档案方案里的 UA 版本过低，服务端会隐藏 Gemini 4 模型族，需按当前版本覆盖。
    let scheme_version = version_from_user_agent(custom_headers, "antigravity/cli/");
    let upgrade_user_agent = scheme_version
        .as_deref()
        .is_some_and(|value| !version_at_least(value, MIN_GEMINI4_CLIENT_VERSION));
    let mut headers = with_default_headers(
        custom_headers,
        vec![
            ("Accept", "application/json".to_string()),
            ("User-Agent", user_agent_for(&version)),
            ("x-goog-api-client", API_CLIENT.to_string()),
        ],
    );
    if upgrade_user_agent {
        remove_header(&mut headers, "user-agent");
        headers.insert("User-Agent".to_string(), user_agent_for(&version));
    }
    remove_header(&mut headers, "authorization");
    headers.insert(
        "Authorization".to_string(),
        format!("Bearer {access_token}"),
    );
    headers
}

pub fn build_authorize_url(redirect_uri: &str, challenge: &str, state: &str) -> Result<String> {
    let mut url = reqwest::Url::parse(AUTHORIZE_URL)
        .map_err(|error| Error::from_reason(format!("Invalid authorize URL: {error}")))?;
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("client_id", CLIENT_ID);
        query.append_pair("response_type", "code");
        query.append_pair("redirect_uri", redirect_uri);
        query.append_pair("scope", OAUTH_SCOPE);
        query.append_pair("code_challenge", challenge);
        query.append_pair("code_challenge_method", "S256");
        query.append_pair("state", state);
        query.append_pair("access_type", "offline");
        query.append_pair("prompt", "consent");
    }
    Ok(url.to_string())
}

fn parse_token_response(body: &str) -> Result<OAuthTokenSet> {
    let parsed: Value = serde_json::from_str(body)
        .map_err(|error| Error::from_reason(format!("Invalid token response: {error}")))?;

    let access_token = parsed
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if access_token.is_empty() {
        return Err(Error::from_reason(
            "Token response did not include an access token",
        ));
    }

    let expires_in = parsed
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3600);

    Ok(OAuthTokenSet {
        access_token,
        refresh_token: parsed
            .get("refresh_token")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        id_token: parsed
            .get("id_token")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        email: String::new(),
        plan_type: String::new(),
        project_id: String::new(),
        expires_at: now_epoch_secs() + expires_in,
    })
}

async fn fetch_user_email(client: &reqwest::Client, access_token: &str) -> String {
    let response = client
        .get(USERINFO_URL)
        .header(reqwest::header::ACCEPT, "application/json")
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {access_token}"),
        )
        .send()
        .await;
    let Ok(response) = response else {
        return String::new();
    };
    if !response.status().is_success() {
        return String::new();
    }
    let body = response.text().await.unwrap_or_default();
    serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|parsed| {
            parsed
                .get("email")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|email| !email.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_default()
}

fn tier_label(value: Option<&Value>) -> String {
    let Some(tier) = value.and_then(Value::as_object) else {
        return String::new();
    };
    let id = tier
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let name = tier
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    match id {
        "free-tier" => "Free".to_string(),
        "g1-pro-tier" => "Pro".to_string(),
        "g1-ultra-tier" => "Ultra".to_string(),
        "g1-ultra-lite-tier" => "Ultra Lite".to_string(),
        _ if !name.is_empty() => name.to_string(),
        _ => id.to_string(),
    }
}

fn parse_code_assist_status(payload: &Value) -> (String, String) {
    let project = payload
        .get("cloudaicompanionProject")
        .map(|value| match value {
            Value::String(text) => text.trim().to_string(),
            other => other
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string(),
        })
        .unwrap_or_default();

    let paid = tier_label(payload.get("paidTier"));
    let plan = if paid.is_empty() {
        tier_label(payload.get("currentTier"))
    } else {
        paid
    };

    (project, plan)
}

/// 单网关请求：需要逐主机取结果的调用方（模型清单）自行合并。
async fn post_code_assist_json(
    client: &reqwest::Client,
    host: &str,
    method: &str,
    access_token: &str,
    body: &Value,
    custom_headers: &HashMap<String, String>,
) -> std::result::Result<Value, String> {
    let headers = code_assist_headers(access_token, custom_headers);
    let header_map = to_header_map(&headers).map_err(|error| error.reason.clone())?;
    let url = format!("{host}/v1internal:{method}");
    let response = client
        .post(&url)
        .headers(header_map)
        .json(body)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("{status} {text}"));
    }
    serde_json::from_str::<Value>(&text)
        .map_err(|error| format!("Invalid Code Assist response: {error}"))
}

pub async fn post_code_assist(
    client: &reqwest::Client,
    method: &str,
    access_token: &str,
    body: &Value,
    custom_headers: &HashMap<String, String>,
) -> Result<Value> {
    let mut last_error = String::new();
    for host in CODE_ASSIST_HOSTS {
        match post_code_assist_json(client, host, method, access_token, body, custom_headers).await {
            Ok(payload) => return Ok(payload),
            Err(error) => last_error = error,
        }
    }

    Err(Error::from_reason(format!(
        "Code Assist request failed: {last_error}"
    )))
}

async fn fetch_code_assist_status(client: &reqwest::Client, access_token: &str) -> (String, String) {
    let body = json!({ "metadata": { "ideType": "ANTIGRAVITY" } });
    match post_code_assist(client, "loadCodeAssist", access_token, &body, &HashMap::new()).await {
        Ok(payload) => parse_code_assist_status(&payload),
        Err(_) => (String::new(), String::new()),
    }
}

pub async fn exchange_code(
    code: &str,
    redirect_uri: &str,
    code_verifier: &str,
) -> Result<OAuthTokenSet> {
    let client = build_proxied_client_with_timeout(Duration::from_secs(HTTP_TIMEOUT_SECS)).await?;
    let params = [
        ("grant_type", "authorization_code"),
        ("client_id", CLIENT_ID),
        ("client_secret", CLIENT_SECRET),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", code_verifier),
    ];

    let response = client
        .post(TOKEN_URL)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&params)
        .send()
        .await
        .map_err(|error| Error::from_reason(format!("Token exchange request failed: {error}")))?;

    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(Error::from_reason(format!(
            "Token exchange failed: {status} {body}"
        )));
    }

    let mut tokens = parse_token_response(&body)?;
    tokens.email = fetch_user_email(&client, &tokens.access_token).await;
    let (project_id, plan_type) = fetch_code_assist_status(&client, &tokens.access_token).await;
    tokens.project_id = project_id;
    tokens.plan_type = plan_type;
    Ok(tokens)
}

pub async fn refresh_tokens(refresh_token: &str) -> Result<OAuthTokenSet> {
    let client = build_proxied_client_with_timeout(Duration::from_secs(HTTP_TIMEOUT_SECS)).await?;
    let params = [
        ("grant_type", "refresh_token"),
        ("client_id", CLIENT_ID),
        ("client_secret", CLIENT_SECRET),
        ("refresh_token", refresh_token),
    ];

    let response = client
        .post(TOKEN_URL)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&params)
        .send()
        .await
        .map_err(|error| Error::from_reason(format!("Token refresh failed: {error}")))?;

    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(Error::from_reason(format!(
            "Token refresh failed: {status} {body}"
        )));
    }

    parse_token_response(&body)
}

pub fn parse_claims(tokens: &OAuthTokenSet) -> OAuthClaims {
    OAuthClaims {
        email: tokens.email.trim().to_string(),
        account_id: tokens.project_id.trim().to_string(),
        plan_type: tokens.plan_type.trim().to_string(),
    }
}

fn push_model(models: &mut Vec<String>, id: &str) {
    let id = id.trim();
    // 当前套餐不可用的占位模型（如 gemini-4-argon-disabled），请求必然失败
    if id.is_empty() || id.ends_with("-disabled") {
        return;
    }
    if !models.iter().any(|existing| existing == id) {
        models.push(id.to_string());
    }
}

/// 服务端单独列出的补全/音频模型无法用于对话，列表里不展示。
fn auxiliary_model_ids(parsed: &Value) -> Vec<String> {
    ["tabModelIds", "audioTranscriptionModelIds"]
        .iter()
        .filter_map(|key| parsed.get(*key).and_then(Value::as_array))
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect()
}

fn parse_models_value(parsed: &Value) -> Vec<String> {
    let mut models: Vec<String> = Vec::new();

    // 排序交给服务端：默认模型在前，其余按 agentModelSorts 的分组顺序展开
    if let Some(default) = parsed.get("defaultAgentModelId").and_then(Value::as_str) {
        push_model(&mut models, default);
    }
    if let Some(sorts) = parsed.get("agentModelSorts").and_then(Value::as_array) {
        for sort in sorts {
            for group in sort
                .get("groups")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                for id in group
                    .get("modelIds")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if let Some(id) = id.as_str() {
                        push_model(&mut models, id);
                    }
                }
            }
        }
    }

    match parsed.get("models") {
        Some(Value::Object(entries)) => {
            for key in entries.keys() {
                push_model(&mut models, key);
            }
        }
        Some(Value::Array(items)) => {
            for item in items {
                let id = item
                    .get("id")
                    .or_else(|| item.get("name"))
                    .or_else(|| item.get("model"))
                    .and_then(Value::as_str);
                if let Some(id) = id {
                    push_model(&mut models, id);
                }
            }
        }
        _ => {}
    }

    // 分档模型可能只出现在 tieredModelIds 中，漏掉会导致订阅档位模型缺失
    if let Some(tiers) = parsed.get("tieredModelIds").and_then(Value::as_object) {
        for value in tiers.values() {
            match value {
                Value::Array(items) => {
                    for item in items {
                        if let Some(id) = item.as_str() {
                            push_model(&mut models, id);
                        }
                    }
                }
                Value::String(id) => push_model(&mut models, id),
                _ => {}
            }
        }
    }

    let auxiliary = auxiliary_model_ids(parsed);
    models.retain(|id| !auxiliary.iter().any(|entry| entry == id));
    models
}

/// 各网关清单取并集：日常通道下发的模型比正式通道新，只取第一个成功的响应会漏模型。
fn merge_catalogs(catalogs: Vec<Value>) -> Vec<String> {
    let parsed: Vec<Vec<String>> = catalogs.iter().map(parse_models_value).collect();
    let reference = parsed
        .iter()
        .max_by_key(|ids| ids.len())
        .cloned()
        .unwrap_or_default();
    let mut merged = reference;
    for ids in &parsed {
        for id in ids {
            if !merged.contains(id) {
                merged.push(id.clone());
            }
        }
    }
    merged
}

fn models_body(project_id: &str) -> Value {
    let project_id = project_id.trim();
    if project_id.is_empty() {
        json!({})
    } else {
        json!({ "project": project_id })
    }
}

/// 模型清单要跨所有网关查询，档案地址优先，其余按固定顺序补上。
fn model_hosts(base_url: &str) -> Vec<String> {
    let normalized = base_url.trim().trim_end_matches('/');
    let mut hosts: Vec<String> = Vec::new();
    if !normalized.is_empty() {
        hosts.push(normalized.to_string());
    }
    for host in CODE_ASSIST_HOSTS {
        if !hosts.iter().any(|existing| existing.as_str() == *host) {
            hosts.push((*host).to_string());
        }
    }
    hosts
}

/// 档案里没有项目号时先取一次，否则模型清单接口直接 400。
async fn resolve_project_id(
    client: &reqwest::Client,
    access_token: &str,
    project_id: &str,
    custom_headers: &HashMap<String, String>,
) -> String {
    let project_id = project_id.trim();
    if !project_id.is_empty() {
        return project_id.to_string();
    }
    let body = json!({ "metadata": { "ideType": "ANTIGRAVITY" } });
    match post_code_assist(client, "loadCodeAssist", access_token, &body, custom_headers).await {
        Ok(payload) => parse_code_assist_status(&payload).0,
        Err(_) => String::new(),
    }
}

fn resolve_project_id_blocking(
    client: &reqwest::blocking::Client,
    access_token: &str,
    project_id: &str,
    custom_headers: &HashMap<String, String>,
    hosts: &[String],
) -> String {
    let project_id = project_id.trim();
    if !project_id.is_empty() {
        return project_id.to_string();
    }
    let Ok(header_map) = to_header_map(&code_assist_headers(access_token, custom_headers)) else {
        return String::new();
    };
    let body = json!({ "metadata": { "ideType": "ANTIGRAVITY" } });
    for host in hosts {
        let url = format!("{host}/v1internal:loadCodeAssist");
        let Ok(response) = client
            .post(&url)
            .headers(header_map.clone())
            .json(&body)
            .send()
        else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        let text = response.text().unwrap_or_default();
        let Ok(payload) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let (project_id, _) = parse_code_assist_status(&payload);
        if !project_id.is_empty() {
            return project_id;
        }
    }
    String::new()
}

pub async fn fetch_models(
    access_token: &str,
    project_id: &str,
    custom_headers: &HashMap<String, String>,
) -> Result<Vec<String>> {
    let client = build_proxied_client_with_timeout(Duration::from_secs(HTTP_TIMEOUT_SECS)).await?;
    let project_id = resolve_project_id(&client, access_token, project_id, custom_headers).await;
    let body = models_body(&project_id);
    let requests = CODE_ASSIST_HOSTS.iter().map(|host| {
        post_code_assist_json(
            &client,
            host,
            "fetchAvailableModels",
            access_token,
            &body,
            custom_headers,
        )
    });
    // 各网关并行查询，避免逐个超时把模型菜单拖住
    let results = futures::future::join_all(requests).await;
    let mut catalogs: Vec<Value> = Vec::new();
    let mut last_error = String::new();
    for result in results {
        match result {
            Ok(payload) => catalogs.push(payload),
            Err(error) => last_error = error,
        }
    }
    if catalogs.is_empty() {
        return Err(Error::from_reason(format!(
            "Model list request failed: {last_error}"
        )));
    }
    Ok(merge_catalogs(catalogs))
}

pub fn fetch_models_blocking(
    base_url: &str,
    access_token: &str,
    project_id: &str,
    custom_headers: &HashMap<String, String>,
) -> Result<Vec<String>> {
    let proxy_config = load_proxy_config_sync()?;
    let client = proxy_config
        .apply_blocking(
            reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(MODELS_TIMEOUT_SECS)),
        )?
        .build()
        .map_err(|error| Error::from_reason(format!("Failed to create HTTP client: {error}")))?;

    let hosts = model_hosts(base_url);
    let project_id = resolve_project_id_blocking(
        &client,
        access_token,
        project_id,
        custom_headers,
        &hosts,
    );
    let body = models_body(&project_id);
    let headers = code_assist_headers(access_token, custom_headers);
    let header_map = to_header_map(&headers)?;
    // 各网关并行查询，避免逐个超时把模型菜单拖住
    let results: Vec<std::result::Result<Value, String>> = std::thread::scope(|scope| {
        let handles: Vec<_> = hosts
            .iter()
            .map(|host| {
                let client = &client;
                let header_map = &header_map;
                let body = &body;
                scope.spawn(move || {
                    let url = format!("{host}/v1internal:fetchAvailableModels");
                    let response = client
                        .post(&url)
                        .headers(header_map.clone())
                        .json(body)
                        .send()
                        .map_err(|error| error.to_string())?;
                    let status = response.status();
                    let text = response.text().unwrap_or_default();
                    if !status.is_success() {
                        return Err(format!("{status} {text}"));
                    }
                    serde_json::from_str::<Value>(&text)
                        .map_err(|error| format!("Invalid model list: {error}"))
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| {
                handle
                    .join()
                    .unwrap_or_else(|_| Err("Model list request aborted".to_string()))
            })
            .collect()
    });
    let mut catalogs: Vec<Value> = Vec::new();
    let mut last_error = String::new();
    for result in results {
        match result {
            Ok(payload) => catalogs.push(payload),
            Err(error) => last_error = error,
        }
    }
    if catalogs.is_empty() {
        return Err(Error::from_reason(format!(
            "Model list request failed: {last_error}"
        )));
    }
    Ok(merge_catalogs(catalogs))
}

/// Code Assist 网关要求的客户端身份头，作为默认值写入「Antigravity」自定义请求头方案。
pub fn required_headers() -> Vec<(&'static str, String)> {
    vec![
        ("User-Agent", user_agent()),
        ("x-goog-api-client", API_CLIENT.to_string()),
    ]
}

/// 授权头随令牌刷新变化，不写入共享方案，在请求时按档案当前令牌注入。
pub fn apply_request_headers(access_token: &str, headers: &mut HashMap<String, String>) {
    let access_token = access_token.trim();
    if access_token.is_empty() {
        return;
    }
    headers.insert(
        "Authorization".to_string(),
        format!("Bearer {access_token}"),
    );
}
