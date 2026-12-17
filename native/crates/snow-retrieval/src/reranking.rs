//! Reranking API: reorders codebase search results by relevance to the query.
//!
//! Supports OpenAI-compatible rerank endpoints (e.g. Jina AI). The API
//! receives a query and a list of documents, and returns a relevance score
//! for each document. Results are then sorted by the returned score.
//!
//! This module is fully async and never blocks the Node.js main thread.

use std::time::Duration;

use napi::bindgen_prelude::*;
use serde_json::{json, Value};
use snow_providers::auxiliary::RequestOptions;

use crate::api::model_health::{
    observe_call, request_json, ModelCallReport, ModelKind, ModelRequest, ModelRequestError,
    CONNECTION_TEST_FUNC,
};

/// Timeout of one rerank request.
const REQUEST_TIMEOUT_SECS: u64 = 60;

/// Configuration for the reranking API, derived from codebase settings.
#[derive(Debug, Clone)]
pub struct RerankingConfig {
    pub model_name: String,
    pub base_url: String,
    pub api_key: String,
    pub context_length: usize,
    pub top_n: usize,
    /// 配置级网络代理 id；空值跟随系统启用代理。
    pub proxy_id: String,
    pub request_options: RequestOptions,
}

impl RerankingConfig {
    pub fn from_settings(
        model_name: &str,
        base_url: &str,
        api_key: &str,
        context_length: i32,
        top_n: i32,
        proxy_id: &str,
        request_options: Option<&Value>,
    ) -> Self {
        Self {
            model_name: model_name.to_string(),
            base_url: base_url.trim().to_string(),
            request_options: RequestOptions::parse(request_options),
            api_key: api_key.to_string(),
            context_length: if context_length > 0 {
                context_length as usize
            } else {
                4096
            },
            top_n: if top_n > 0 { top_n as usize } else { 5 },
            proxy_id: proxy_id.to_string(),
        }
    }

    /// Returns true if the reranking config has enough information to make
    /// an API call (model name and base URL are both set).
    pub fn is_configured(&self) -> bool {
        !self.model_name.is_empty() && !self.base_url.is_empty()
    }
}

/// A single document to rerank, paired with its original index so callers
/// can map results back to their source data.
#[derive(Debug, Clone)]
pub struct RerankDocument {
    /// Original index in the input list.
    pub index: usize,
    /// The text content to evaluate.
    pub text: String,
}

/// A reranked result: the original index plus the new relevance score.
#[derive(Debug, Clone)]
pub struct RerankResult {
    /// Original index in the input list.
    pub index: usize,
    /// Relevance score from the reranking model (higher = more relevant).
    pub score: f64,
}

/// Rerank documents by relevance to the query.
///
/// Sends a request to the reranking API with the query and all documents,
/// then returns the results sorted by descending relevance score. The
/// returned Vec contains the original indices in relevance order.
///
/// If the API call fails or the response can't be parsed, an error is
/// returned — the caller should fall back to the original ordering.
pub async fn rerank(
    config: &RerankingConfig,
    query: &str,
    documents: &[RerankDocument],
) -> Result<Vec<RerankResult>> {
    if documents.is_empty() {
        return Ok(Vec::new());
    }

    let endpoint = resolve_rerank_endpoint(config);

    observe_call(
        ModelKind::Reranking,
        "rerank",
        &endpoint,
        &config.model_name,
        request_rerank(config, &endpoint, query, documents),
    )
    .await
    .into_result()
}

/// Connection self-test: one query + one document; the response must carry
/// at least one result.
pub async fn test_connection(config: &RerankingConfig, endpoint: &str) -> ModelCallReport<usize> {
    let documents = vec![RerankDocument {
        index: 0,
        text: "fn connection_test() {}".to_string(),
    }];

    observe_call(
        ModelKind::Reranking,
        CONNECTION_TEST_FUNC,
        endpoint,
        &config.model_name,
        async {
            let (results, status) =
                request_rerank(config, endpoint, "connection test", &documents).await?;
            if results.is_empty() {
                return Err(ModelRequestError::new(
                    Some(status),
                    "Reranking API returned no results",
                ));
            }
            Ok((results.len(), status))
        },
    )
    .await
}

/// Send one rerank request and parse the scored results (plus the HTTP status).
async fn request_rerank(
    config: &RerankingConfig,
    endpoint: &str,
    query: &str,
    documents: &[RerankDocument],
) -> std::result::Result<(Vec<RerankResult>, u16), ModelRequestError> {
    if !config.is_configured() {
        return Err(ModelRequestError::new(
            None,
            "Reranking model name and base URL are required",
        ));
    }

    let (status, response_text) = request_json(
        ModelKind::Reranking,
        endpoint,
        ModelRequest {
            options: &config.request_options,
            api_key: &config.api_key,
            default_auth: "bearer",
            proxy_id: &config.proxy_id,
            headers: Default::default(),
        },
        build_request_body(config, query, documents),
        Duration::from_secs(REQUEST_TIMEOUT_SECS),
    )
    .await?;

    let results = parse_rerank_response(&response_text, documents.len())
        .map_err(|error| ModelRequestError::new(Some(status), error.reason.clone()))?;
    Ok((results, status))
}

pub(crate) fn resolve_rerank_endpoint(config: &RerankingConfig) -> String {
    crate::resolve_url(&config.base_url, config.request_options.custom_endpoint(), |base| {
        if base.is_empty() {
            "https://api.jina.ai/v1/rerank".to_string()
        } else if base.ends_with("/rerank") {
            base.to_string()
        } else if base.ends_with("/v1") || base.ends_with("/v2") {
            format!("{base}/rerank")
        } else {
            format!("{base}/v1/rerank")
        }
    })
}

fn build_request_body(
    config: &RerankingConfig,
    query: &str,
    documents: &[RerankDocument],
) -> Value {
    let doc_texts: Vec<&str> = documents.iter().map(|d| d.text.as_str()).collect();
    json!({
        "model": config.model_name,
        "query": query,
        "documents": doc_texts,
        "top_n": documents.len().min(config.top_n.max(documents.len())),
    })
}

/// Parse the reranking API response.
///
/// Expected format (Jina/Cohere-compatible):
/// ```json
/// {
///   "results": [
///     { "index": 2, "relevance_score": 0.95 },
///     { "index": 0, "relevance_score": 0.82 },
///     ...
///   ]
/// }
/// ```
fn parse_rerank_response(response_text: &str, expected_count: usize) -> Result<Vec<RerankResult>> {
    let response_text = response_text
        .strip_prefix('\u{feff}')
        .unwrap_or(response_text);

    let parsed: Value = serde_json::from_str(response_text).map_err(|error| {
        Error::from_reason(format!(
            "Failed to parse reranking response as JSON: {error}"
        ))
    })?;

    let results = parsed
        .get("results")
        .and_then(Value::as_array)
        .or_else(|| parsed.get("data").and_then(Value::as_array))
        .ok_or_else(|| Error::from_reason("Reranking response missing 'results' or 'data' array"))?;

    let mut collected: Vec<RerankResult> = Vec::with_capacity(results.len());
    for item in results {
        let index = item
            .get("index")
            .and_then(Value::as_u64)
            .map(|i| i as usize)
            .ok_or_else(|| Error::from_reason("Reranking response item missing 'index' field"))?;

        if index >= expected_count {
            return Err(Error::from_reason(format!(
                "Reranking response index {index} out of bounds (expected < {expected_count})"
            )));
        }

        let score = item
            .get("relevance_score")
            .and_then(Value::as_f64)
            .or_else(|| item.get("score").and_then(Value::as_f64))
            .unwrap_or(0.0);

        collected.push(RerankResult { index, score });
    }

    // Sort by descending score
    collected.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    Ok(collected)
}
