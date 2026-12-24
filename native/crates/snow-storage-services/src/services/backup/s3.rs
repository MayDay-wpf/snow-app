//! 云端备份后端：通过 S3 兼容 API（AWS SigV4 签名）读写备份对象。
//!
//! 支持 Cloudflare R2（path-style）与腾讯云 COS / 阿里云 OSS（virtual-hosted）。
//! 连接配置保存在应用数据库的 system_settings 中，与 API 配置一致由界面
//! 回显并可切换明文查看。所有请求都运行在调用方的 blocking 线程里。

use std::path::PathBuf;
use std::thread;
use std::time::Duration;

use hmac::{Hmac, Mac};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use reqwest::blocking::{Client, Response};
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::store::ObjectStore;
use super::BACKUP_DIR_NAME;

const R2_CONFIG_SETTING_CODE: &str = "backup_r2_config";
const R2_CONFIG_SETTING_NAME: &str = "数据备份 R2 配置";
const COS_CONFIG_SETTING_CODE: &str = "backup_cos_config";
const COS_CONFIG_SETTING_NAME: &str = "数据备份 COS 配置";
const OSS_CONFIG_SETTING_CODE: &str = "backup_oss_config";
const OSS_CONFIG_SETTING_NAME: &str = "数据备份 OSS 配置";
/// R2 只有一个逻辑区域，SigV4 固定使用 `auto`。
const REGION: &str = "auto";
const SERVICE: &str = "s3";
const EMPTY_PAYLOAD_SHA256: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
/// 网络抖动或服务端繁忙时的最大尝试次数。
const MAX_ATTEMPTS: u32 = 3;
/// 数据库快照的本地临时工作区：R2 后端没有本地备份根目录，放到系统临时目录。
const WORK_DIR_NAME: &str = "snow-app-backup-work";

type HmacSha256 = Hmac<Sha256>;

/// 云端备份服务提供方。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Provider {
    R2,
    Cos,
    Oss,
}

impl Provider {
    /// 简短名称：用于配置校验与序列化错误。
    fn short_name(self) -> &'static str {
        match self {
            Provider::R2 => "R2",
            Provider::Cos => "COS",
            Provider::Oss => "OSS",
        }
    }

    /// 展示名称：用于请求与错误信息。
    fn display_name(self) -> &'static str {
        match self {
            Provider::R2 => "Cloudflare R2",
            Provider::Cos => "COS",
            Provider::Oss => "OSS",
        }
    }

    fn setting_code(self) -> &'static str {
        match self {
            Provider::R2 => R2_CONFIG_SETTING_CODE,
            Provider::Cos => COS_CONFIG_SETTING_CODE,
            Provider::Oss => OSS_CONFIG_SETTING_CODE,
        }
    }

    fn setting_name(self) -> &'static str {
        match self {
            Provider::R2 => R2_CONFIG_SETTING_NAME,
            Provider::Cos => COS_CONFIG_SETTING_NAME,
            Provider::Oss => OSS_CONFIG_SETTING_NAME,
        }
    }
}

/// 持久化的 R2 连接配置。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StoredR2Config {
    account_id: String,
    bucket: String,
    access_key_id: String,
    secret_access_key: String,
    prefix: String,
}

/// 持久化的 COS / OSS 连接配置（两者字段一致）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StoredCloudConfig {
    region: String,
    bucket: String,
    access_key_id: String,
    secret_access_key: String,
    prefix: String,
    #[serde(default)]
    endpoint: String,
}

/// 界面读写的 R2 配置。
#[napi(object)]
pub struct BackupR2Config {
    pub account_id: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// 存储桶内的路径前缀（可为空）。
    pub prefix: String,
}

/// 界面读写的 COS 配置。
#[napi(object)]
pub struct BackupCosConfig {
    /// 地域码，如 ap-guangzhou。
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// 存储桶内的路径前缀（可为空）。
    pub prefix: String,
    /// 自定义 Bucket 域名（可为空，留空使用官方默认域名）。
    pub endpoint: String,
}

/// 界面读写的 OSS 配置。
#[napi(object)]
pub struct BackupOssConfig {
    /// 地域 ID，如 cn-hangzhou。
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// 存储桶内的路径前缀（可为空）。
    pub prefix: String,
    /// 自定义 Bucket 域名（可为空，留空使用官方默认域名）。
    pub endpoint: String,
}

/// 读取 system_settings 中某个 code 对应的 JSON 配置；缺失或损坏时返回默认值。
fn load_setting<T: DeserializeOwned + Default>(code: &str) -> Result<T> {
    let database_path = crate::ensure_database_file()?;
    let raw = crate::services::system_settings::get_system_setting_value(&database_path, code)?
        .unwrap_or_default();
    if raw.trim().is_empty() {
        return Ok(T::default());
    }
    Ok(serde_json::from_str(&raw).unwrap_or_default())
}

/// 读取已保存的 R2 配置。
pub fn get_r2_config() -> Result<BackupR2Config> {
    let stored: StoredR2Config = load_setting(R2_CONFIG_SETTING_CODE)?;
    Ok(BackupR2Config {
        account_id: stored.account_id,
        bucket: stored.bucket,
        access_key_id: stored.access_key_id,
        secret_access_key: stored.secret_access_key,
        prefix: stored.prefix,
    })
}

/// 读取已保存的 COS 配置。
pub fn get_cos_config() -> Result<BackupCosConfig> {
    let stored: StoredCloudConfig = load_setting(COS_CONFIG_SETTING_CODE)?;
    Ok(BackupCosConfig {
        region: stored.region,
        bucket: stored.bucket,
        access_key_id: stored.access_key_id,
        secret_access_key: stored.secret_access_key,
        prefix: stored.prefix,
        endpoint: stored.endpoint,
    })
}

/// 读取已保存的 OSS 配置。
pub fn get_oss_config() -> Result<BackupOssConfig> {
    let stored: StoredCloudConfig = load_setting(OSS_CONFIG_SETTING_CODE)?;
    Ok(BackupOssConfig {
        region: stored.region,
        bucket: stored.bucket,
        access_key_id: stored.access_key_id,
        secret_access_key: stored.secret_access_key,
        prefix: stored.prefix,
        endpoint: stored.endpoint,
    })
}

/// 规整并校验界面提交的 R2 配置。
fn resolve_r2_config(input: BackupR2Config) -> Result<StoredR2Config> {
    let config = StoredR2Config {
        account_id: input.account_id.trim().to_string(),
        bucket: input.bucket.trim().to_string(),
        access_key_id: input.access_key_id.trim().to_string(),
        secret_access_key: input.secret_access_key.trim().to_string(),
        prefix: normalize_prefix(&input.prefix, "R2")?,
    };
    validate_r2_config(&config)?;
    Ok(config)
}

/// 规整并校验界面提交的 COS / OSS 配置。
fn resolve_cloud_config(
    provider: Provider,
    region: String,
    bucket: String,
    access_key_id: String,
    secret_access_key: String,
    prefix: &str,
    endpoint: &str,
) -> Result<StoredCloudConfig> {
    let name = provider.short_name();
    let config = StoredCloudConfig {
        region: region.trim().to_string(),
        bucket: bucket.trim().to_string(),
        access_key_id: access_key_id.trim().to_string(),
        secret_access_key: secret_access_key.trim().to_string(),
        prefix: normalize_prefix(prefix, name)?,
        endpoint: normalize_endpoint(endpoint, name)?,
    };
    validate_cloud_config(&config, provider)?;
    Ok(config)
}

/// 保存 R2 配置。
pub fn set_r2_config(input: BackupR2Config) -> Result<()> {
    let config = resolve_r2_config(input)?;
    let json = serde_json::to_string(&config).map_err(|error| {
        Error::from_reason(format!("Failed to serialize R2 settings: {error}"))
    })?;
    let database_path = crate::ensure_database_file()?;
    crate::services::system_settings::set_system_setting(
        &database_path,
        R2_CONFIG_SETTING_NAME,
        R2_CONFIG_SETTING_CODE,
        &json,
    )
}

/// 用给定配置（未保存的表单值也可）发起一次列举请求，验证凭据与存储桶可用。
pub fn test_r2_config(input: BackupR2Config) -> Result<()> {
    S3Store::new_r2(resolve_r2_config(input)?)?.check()
}

/// 保存 COS 配置。
pub fn set_cos_config(input: BackupCosConfig) -> Result<()> {
    let BackupCosConfig {
        region,
        bucket,
        access_key_id,
        secret_access_key,
        prefix,
        endpoint,
    } = input;
    let config = resolve_cloud_config(
        Provider::Cos,
        region,
        bucket,
        access_key_id,
        secret_access_key,
        &prefix,
        &endpoint,
    )?;
    save_cloud_config(Provider::Cos, &config)
}

/// 用表单中的 COS 配置发起一次列举请求，验证凭据与存储桶可用。
pub fn test_cos_config(input: BackupCosConfig) -> Result<()> {
    let BackupCosConfig {
        region,
        bucket,
        access_key_id,
        secret_access_key,
        prefix,
        endpoint,
    } = input;
    let config = resolve_cloud_config(
        Provider::Cos,
        region,
        bucket,
        access_key_id,
        secret_access_key,
        &prefix,
        &endpoint,
    )?;
    S3Store::new_cloud(Provider::Cos, config)?.check()
}

/// 保存 OSS 配置。
pub fn set_oss_config(input: BackupOssConfig) -> Result<()> {
    let BackupOssConfig {
        region,
        bucket,
        access_key_id,
        secret_access_key,
        prefix,
        endpoint,
    } = input;
    let config = resolve_cloud_config(
        Provider::Oss,
        region,
        bucket,
        access_key_id,
        secret_access_key,
        &prefix,
        &endpoint,
    )?;
    save_cloud_config(Provider::Oss, &config)
}

/// 用表单中的 OSS 配置发起一次列举请求，验证凭据与存储桶可用。
pub fn test_oss_config(input: BackupOssConfig) -> Result<()> {
    let BackupOssConfig {
        region,
        bucket,
        access_key_id,
        secret_access_key,
        prefix,
        endpoint,
    } = input;
    let config = resolve_cloud_config(
        Provider::Oss,
        region,
        bucket,
        access_key_id,
        secret_access_key,
        &prefix,
        &endpoint,
    )?;
    S3Store::new_cloud(Provider::Oss, config)?.check()
}

fn is_valid_bucket(bucket: &str) -> bool {
    (3..=63).contains(&bucket.len())
        && bucket
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && !bucket.starts_with('-')
        && !bucket.ends_with('-')
}

fn validate_r2_config(config: &StoredR2Config) -> Result<()> {
    if config.account_id.is_empty()
        || !config
            .account_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric())
    {
        return Err(Error::from_reason(
            "R2 Account ID is required and may only contain letters and digits",
        ));
    }
    if !is_valid_bucket(&config.bucket) {
        return Err(Error::from_reason(
            "R2 bucket name must be 3-63 characters of lowercase letters, digits and hyphens",
        ));
    }
    if config.access_key_id.is_empty() {
        return Err(Error::from_reason("R2 Access Key ID is required"));
    }
    if config.secret_access_key.is_empty() {
        return Err(Error::from_reason("R2 Secret Access Key is required"));
    }
    Ok(())
}

fn validate_cloud_config(config: &StoredCloudConfig, provider: Provider) -> Result<()> {
    let name = provider.short_name();
    let region_valid = !config.region.is_empty()
        && config.region.len() <= 64
        && config
            .region
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    if !region_valid {
        return Err(Error::from_reason(format!(
            "{name} region is required and may only contain lowercase letters, digits and hyphens"
        )));
    }
    if !is_valid_bucket(&config.bucket) {
        return Err(Error::from_reason(format!(
            "{name} bucket name must be 3-63 characters of lowercase letters, digits and hyphens"
        )));
    }
    if config.access_key_id.is_empty() {
        return Err(Error::from_reason(format!(
            "{name} Access Key ID is required"
        )));
    }
    if config.secret_access_key.is_empty() {
        return Err(Error::from_reason(format!(
            "{name} Secret Access Key is required"
        )));
    }
    Ok(())
}

fn save_cloud_config(provider: Provider, config: &StoredCloudConfig) -> Result<()> {
    let json = serde_json::to_string(config).map_err(|error| {
        Error::from_reason(format!(
            "Failed to serialize {} settings: {error}",
            provider.short_name()
        ))
    })?;
    let database_path = crate::ensure_database_file()?;
    crate::services::system_settings::set_system_setting(
        &database_path,
        provider.setting_name(),
        provider.setting_code(),
        &json,
    )
}

/// 规整存储桶内的路径前缀：去掉首尾斜杠，只允许安全字符且禁止 `..`。
fn normalize_prefix(raw: &str, provider: &str) -> Result<String> {
    let trimmed = raw.trim().trim_matches('/');
    let valid = trimmed.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'/')
    }) && !trimmed.split('/').any(|part| part.is_empty() || part == "..");
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if !valid {
        return Err(Error::from_reason(format!(
            "{provider} path prefix may only contain letters, digits, '-', '_', '.' and '/'"
        )));
    }
    Ok(trimmed.to_string())
}

/// 规范化自定义 endpoint：只允许 host[:port]，可带 http/https，不允许路径与查询。
fn normalize_endpoint(raw: &str, provider: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let lower = trimmed.to_ascii_lowercase();
    let (scheme, host) = if let Some(rest) = lower.strip_prefix("https://") {
        ("https", rest)
    } else if let Some(rest) = lower.strip_prefix("http://") {
        ("http", rest)
    } else {
        ("https", lower.as_str())
    };
    if !is_valid_endpoint_host(host) {
        return Err(Error::from_reason(format!(
            "{provider} endpoint must be a host name with optional port, without path or query"
        )));
    }
    // 显式写默认端口时剥离，避免签名 host 与实际 Host 头不一致。
    let host = match scheme {
        "https" => host.strip_suffix(":443").unwrap_or(host),
        _ => host.strip_suffix(":80").unwrap_or(host),
    };
    Ok(format!("{scheme}://{host}"))
}

fn is_valid_endpoint_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    let (name, port) = match host.split_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (host, None),
    };
    if name.is_empty()
        || name.starts_with('.')
        || name.ends_with('.')
        || name.starts_with('-')
        || name.ends_with('-')
        || name.contains("..")
    {
        return false;
    }
    if !name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
    {
        return false;
    }
    match port {
        Some(port) => {
            !port.is_empty()
                && port.bytes().all(|byte| byte.is_ascii_digit())
                && matches!(port.parse::<u16>(), Ok(value) if value > 0)
        }
        None => true,
    }
}

/// S3 兼容后端：R2 用 path-style，COS / OSS 用 virtual-hosted style。
pub(crate) struct S3Store {
    client: Client,
    provider: Provider,
    bucket: String,
    access_key_id: String,
    secret_access_key: String,
    region: String,
    scheme: String,
    /// 实际请求的 host[:port]，同时参与签名。
    host: String,
    /// 对象 key 的统一前缀（以 `/` 结尾）。
    root: String,
}

impl S3Store {
    /// 读取已保存的配置并创建后端。
    pub(crate) fn open(provider: Provider) -> Result<Self> {
        match provider {
            Provider::R2 => {
                let config: StoredR2Config = load_setting(R2_CONFIG_SETTING_CODE)?;
                if config.account_id.is_empty() || config.bucket.is_empty() {
                    return Err(Error::from_reason(
                        "Cloudflare R2 is not configured yet; fill in the R2 settings first",
                    ));
                }
                validate_r2_config(&config)?;
                Self::new_r2(config)
            }
            Provider::Cos | Provider::Oss => {
                let mut config: StoredCloudConfig = load_setting(provider.setting_code())?;
                if config.region.is_empty()
                    || config.bucket.is_empty()
                    || config.access_key_id.is_empty()
                    || config.secret_access_key.is_empty()
                {
                    return Err(Error::from_reason(format!(
                        "{} is not configured yet; fill in the {} settings first",
                        provider.display_name(),
                        provider.display_name()
                    )));
                }
                config.endpoint = normalize_endpoint(&config.endpoint, provider.short_name())?;
                validate_cloud_config(&config, provider)?;
                Self::new_cloud(provider, config)
            }
        }
    }

    fn new_r2(config: StoredR2Config) -> Result<Self> {
        let host = format!("{}.r2.cloudflarestorage.com", config.account_id);
        Ok(Self {
            client: build_client()?,
            provider: Provider::R2,
            root: backup_root(&config.prefix),
            bucket: config.bucket,
            access_key_id: config.access_key_id,
            secret_access_key: config.secret_access_key,
            region: REGION.to_string(),
            scheme: "https".to_string(),
            host,
        })
    }

    fn new_cloud(provider: Provider, config: StoredCloudConfig) -> Result<Self> {
        let (scheme, host) = if config.endpoint.is_empty() {
            let host = match provider {
                Provider::Cos => format!("{}.cos.{}.myqcloud.com", config.bucket, config.region),
                Provider::Oss => format!(
                    "{}.s3.oss-{}.aliyuncs.com",
                    config.bucket, config.region
                ),
                Provider::R2 => return Err(Error::from_reason("Invalid cloud storage provider")),
            };
            ("https".to_string(), host)
        } else {
            let (scheme, host) = config.endpoint.split_once("://").ok_or_else(|| {
                Error::from_reason(format!(
                    "{} endpoint is invalid; start with http:// or https://",
                    provider.short_name()
                ))
            })?;
            (scheme.to_string(), host.to_string())
        };
        Ok(Self {
            client: build_client()?,
            provider,
            root: backup_root(&config.prefix),
            bucket: config.bucket,
            access_key_id: config.access_key_id,
            secret_access_key: config.secret_access_key,
            region: config.region,
            scheme,
            host,
        })
    }

    /// 发起一次最小的列举请求，确认凭据与存储桶可用。
    fn check(&self) -> Result<()> {
        let query = match self.provider {
            Provider::R2 => vec![
                ("list-type".to_string(), "2".to_string()),
                ("max-keys".to_string(), "1".to_string()),
                ("prefix".to_string(), self.root.clone()),
            ],
            Provider::Cos => vec![
                ("prefix".to_string(), self.root.clone()),
                ("max-keys".to_string(), "1".to_string()),
            ],
            Provider::Oss => vec![
                ("list-type".to_string(), "2".to_string()),
                ("max-keys".to_string(), "1".to_string()),
                ("prefix".to_string(), self.root.clone()),
            ],
        };
        let action = if self.provider == Provider::R2 {
            "test the R2 connection"
        } else {
            "test the connection"
        };
        let response = self.send(Method::GET, "", &query, Vec::new())?;
        self.ensure_success(response, action).map(|_| ())
    }

    fn object_key(&self, key: &str) -> String {
        format!("{}{key}", self.root)
    }

    /// 签名并发送请求；网络错误、429 与 5xx 会退避后重试。
    fn send(
        &self,
        method: Method,
        object_key: &str,
        query: &[(String, String)],
        body: Vec<u8>,
    ) -> Result<Response> {
        let path = if self.provider == Provider::R2 {
            if object_key.is_empty() {
                format!("/{}", self.bucket)
            } else {
                format!("/{}/{object_key}", self.bucket)
            }
        } else if object_key.is_empty() {
            "/".to_string()
        } else {
            format!("/{object_key}")
        };
        let canonical_uri = encode_path(&path);
        let canonical_query = canonical_query(query);
        let payload_hash = if body.is_empty() {
            EMPTY_PAYLOAD_SHA256.to_string()
        } else {
            hex(&Sha256::digest(&body))
        };
        let url = if canonical_query.is_empty() {
            format!("{}://{}{canonical_uri}", self.scheme, self.host)
        } else {
            format!(
                "{}://{}{canonical_uri}?{canonical_query}",
                self.scheme, self.host
            )
        };

        let is_put = method == Method::PUT;

        let mut attempt = 0;
        loop {
            attempt += 1;
            let now = chrono::Utc::now();
            let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
            let authorization = self.authorization(
                method.as_str(),
                &canonical_uri,
                &canonical_query,
                &payload_hash,
                &amz_date,
            )?;

            let mut request = self
                .client
                .request(method.clone(), &url)
                .header("x-amz-date", &amz_date)
                .header("x-amz-content-sha256", &payload_hash)
                .header("authorization", authorization);
            // COS / OSS 的 PUT 必须带 Content-Type；该头不参与签名。
            if is_put && self.provider != Provider::R2 {
                request = request.header("content-type", "application/octet-stream");
            }
            if is_put || !body.is_empty() {
                request = request.body(body.clone());
            }

            let retryable = match request.send() {
                Ok(response) => {
                    let status = response.status();
                    if attempt < MAX_ATTEMPTS
                        && (status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS)
                    {
                        format!("HTTP {}", status.as_u16())
                    } else {
                        return Ok(response);
                    }
                }
                Err(error) => {
                    if attempt >= MAX_ATTEMPTS {
                        return Err(Error::from_reason(format!(
                            "{} request failed: {error}",
                            self.provider.display_name()
                        )));
                    }
                    error.to_string()
                }
            };
            eprintln!(
                "{} request retry {attempt}/{MAX_ATTEMPTS}: {retryable}",
                self.provider.display_name()
            );
            thread::sleep(Duration::from_millis(500 * u64::from(attempt)));
        }
    }

    /// 计算 AWS SigV4 Authorization 头。
    fn authorization(
        &self,
        method: &str,
        canonical_uri: &str,
        canonical_query: &str,
        payload_hash: &str,
        amz_date: &str,
    ) -> Result<String> {
        let date = &amz_date[..8];
        let signed_headers = "host;x-amz-content-sha256;x-amz-date";
        let canonical_request = format!(
            "{method}\n{canonical_uri}\n{canonical_query}\nhost:{}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n\n{signed_headers}\n{payload_hash}",
            self.host
        );
        let scope = format!("{date}/{}/{SERVICE}/aws4_request", self.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            hex(&Sha256::digest(canonical_request.as_bytes()))
        );

        let secret = format!("AWS4{}", self.secret_access_key);
        let date_key = hmac_sha256(secret.as_bytes(), date, self.provider)?;
        let region_key = hmac_sha256(&date_key, &self.region, self.provider)?;
        let service_key = hmac_sha256(&region_key, SERVICE, self.provider)?;
        let signing_key = hmac_sha256(&service_key, "aws4_request", self.provider)?;
        let signature = hex(&hmac_sha256(&signing_key, &string_to_sign, self.provider)?);

        Ok(format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            self.access_key_id
        ))
    }

    /// 按状态码与错误码拼装带 provider 名称的错误。
    fn build_error(
        &self,
        status: StatusCode,
        code: Option<String>,
        message: Option<String>,
        action: &str,
    ) -> Error {
        let detail = match (code, message) {
            (Some(code), Some(message)) => format!("{code}: {message}"),
            (Some(code), None) => code,
            (None, Some(message)) => message,
            (None, None) => format!("HTTP {}", status.as_u16()),
        };
        Error::from_reason(format!(
            "Failed to {action} on {} ({detail})",
            self.provider.display_name()
        ))
    }

    /// 非 2xx 响应转成带 provider 名称的错误信息。
    fn ensure_success(&self, response: Response, action: &str) -> Result<Response> {
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let body = response.text().unwrap_or_default();
        let code = xml_values(&body, "Code").into_iter().next();
        let message = xml_values(&body, "Message").into_iter().next();
        Err(self.build_error(status, code, message, action))
    }

    /// 404 响应区分对象不存在与 NoSuchBucket 等真实错误；空 Code 保留旧 R2 兼容。
    fn ensure_missing_object(&self, response: Response, action: &str) -> Result<()> {
        let status = response.status();
        let body = response.text().unwrap_or_default();
        let code = xml_values(&body, "Code").into_iter().next();
        if matches!(code.as_deref(), None | Some("NoSuchKey")) {
            return Ok(());
        }
        let message = xml_values(&body, "Message").into_iter().next();
        Err(self.build_error(status, code, message, action))
    }
}

impl ObjectStore for S3Store {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>> {
        let response = self.send(Method::GET, &self.object_key(key), &[], Vec::new())?;
        if response.status() == StatusCode::NOT_FOUND {
            self.ensure_missing_object(response, "download a backup object")?;
            return Ok(None);
        }
        let response = self.ensure_success(response, "download a backup object")?;
        let bytes = response.bytes().map_err(|error| {
            Error::from_reason(format!("Failed to download backup object '{key}': {error}"))
        })?;
        Ok(Some(bytes.to_vec()))
    }

    fn put(&self, key: &str, bytes: &[u8]) -> Result<()> {
        let response = self.send(Method::PUT, &self.object_key(key), &[], bytes.to_vec())?;
        self.ensure_success(response, "upload a backup object")
            .map(|_| ())
    }

    fn delete(&self, key: &str) -> Result<()> {
        let response = self.send(Method::DELETE, &self.object_key(key), &[], Vec::new())?;
        if response.status() == StatusCode::NOT_FOUND {
            self.ensure_missing_object(response, "delete a backup object")?;
            return Ok(());
        }
        self.ensure_success(response, "delete a backup object")
            .map(|_| ())
    }

    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        let full_prefix = self.object_key(prefix);
        let mut keys = Vec::new();

        // COS 只有 ListObjects v1：用 marker 翻页。
        if self.provider == Provider::Cos {
            let mut marker: Option<String> = None;
            loop {
                let mut query = vec![
                    ("prefix".to_string(), full_prefix.clone()),
                    ("max-keys".to_string(), "1000".to_string()),
                ];
                if let Some(value) = &marker {
                    query.push(("marker".to_string(), value.clone()));
                }
                let response = self.send(Method::GET, "", &query, Vec::new())?;
                let response = self.ensure_success(response, "list backup objects")?;
                let xml = response.text().map_err(|error| {
                    Error::from_reason(format!("Failed to read COS listing: {error}"))
                })?;

                let page_keys = xml_values(&xml, "Key");
                let last_key = page_keys.last().cloned();
                for key in &page_keys {
                    if let Some(relative) = key.strip_prefix(self.root.as_str()) {
                        keys.push(relative.to_string());
                    }
                }

                let truncated = xml_values(&xml, "IsTruncated")
                    .first()
                    .is_some_and(|value| value.eq_ignore_ascii_case("true"));
                if !truncated {
                    break;
                }
                // NextMarker 缺失或为空时用本页最后一个 key 作为下一页起点。
                let next = xml_values(&xml, "NextMarker")
                    .into_iter()
                    .find(|value| !value.is_empty())
                    .or(last_key);
                match next {
                    Some(value) if marker.as_deref() != Some(value.as_str()) => {
                        marker = Some(value);
                    }
                    _ => break,
                }
            }
            return Ok(keys);
        }

        // R2 / OSS：ListObjectsV2，continuation-token 翻页。
        let mut continuation: Option<String> = None;
        let mut last_token: Option<String> = None;
        loop {
            let mut query = vec![
                ("list-type".to_string(), "2".to_string()),
                ("prefix".to_string(), full_prefix.clone()),
            ];
            // OSS 默认只返回 100 条，需显式指定 1000。
            if self.provider == Provider::Oss {
                query.push(("max-keys".to_string(), "1000".to_string()));
            }
            if let Some(token) = &continuation {
                query.push(("continuation-token".to_string(), token.clone()));
            }
            let response = self.send(Method::GET, "", &query, Vec::new())?;
            let response = self.ensure_success(response, "list backup objects")?;
            let xml = response.text().map_err(|error| {
                Error::from_reason(format!(
                    "Failed to read {} listing: {error}",
                    self.provider.short_name()
                ))
            })?;

            for key in xml_values(&xml, "Key") {
                if let Some(relative) = key.strip_prefix(&self.root) {
                    keys.push(relative.to_string());
                }
            }

            let truncated = xml_values(&xml, "IsTruncated")
                .first()
                .is_some_and(|value| value.eq_ignore_ascii_case("true"));
            continuation = xml_values(&xml, "NextContinuationToken")
                .into_iter()
                .find(|value| !value.is_empty());
            if !truncated || continuation.is_none() || continuation == last_token {
                break;
            }
            last_token = continuation.clone();
        }

        Ok(keys)
    }

    fn work_root(&self) -> PathBuf {
        std::env::temp_dir().join(WORK_DIR_NAME)
    }
}

fn build_client() -> Result<Client> {
    let proxy = snow_net::http_client::load_proxy_config_sync().unwrap_or_default();
    let builder = Client::builder()
        .user_agent(snow_net::http_client::app_user_agent())
        .connect_timeout(Duration::from_secs(20))
        // 单个请求最多携带一个 8 MB 的块，慢速网络下也留足上传时间。
        .timeout(Duration::from_secs(300));
    proxy
        .apply_blocking(builder)?
        .build()
        .map_err(|error| Error::from_reason(format!("Failed to create HTTP client: {error}")))
}

/// 对象 key 的统一前缀：`<prefix>/snow-app-backup/` 或 `snow-app-backup/`。
fn backup_root(prefix: &str) -> String {
    if prefix.is_empty() {
        format!("{BACKUP_DIR_NAME}/")
    } else {
        format!("{prefix}/{BACKUP_DIR_NAME}/")
    }
}

fn hmac_sha256(key: &[u8], data: &str, provider: Provider) -> Result<Vec<u8>> {
    let mut mac = HmacSha256::new_from_slice(key).map_err(|error| {
        Error::from_reason(format!(
            "Failed to sign {} request: {error}",
            provider.short_name()
        ))
    })?;
    mac.update(data.as_bytes());
    Ok(mac.finalize().into_bytes().to_vec())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// SigV4 的 URI 编码：只保留 RFC 3986 非保留字符。
fn uri_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn encode_path(path: &str) -> String {
    path.split('/').map(uri_encode).collect::<Vec<_>>().join("/")
}

/// 规范化查询串：键值分别编码后按键排序。
fn canonical_query(query: &[(String, String)]) -> String {
    let mut pairs: Vec<(String, String)> = query
        .iter()
        .map(|(key, value)| (uri_encode(key), uri_encode(value)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// 从 S3 XML 响应中取出指定标签的全部文本值（已反转义）。
fn xml_values(xml: &str, tag: &str) -> Vec<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut values = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find(&open) {
        let after = &rest[start + open.len()..];
        let Some(end) = after.find(&close) else { break };
        values.push(xml_unescape(&after[..end]));
        rest = &after[end + close.len()..];
    }
    values
}

fn xml_unescape(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}
