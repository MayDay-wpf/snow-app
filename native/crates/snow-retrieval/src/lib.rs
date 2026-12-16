//! 检索与模型决策：向量嵌入、重排、决策模型与模型健康检查。

pub mod decision_model;
pub mod embedding;
pub mod model_health;
pub mod reranking;

/// 自动补路径时只看路径部分，完整端点保留尾斜线和查询串。
fn resolve_url(base_url: &str, custom: bool, auto: impl FnOnce(&str) -> String) -> String {
    let url = base_url.trim();
    if custom {
        return url.to_string();
    }
    let (base, suffix) = url.split_at(url.find(['?', '#']).unwrap_or(url.len()));
    let normalized = base.trim_end_matches('/');
    let mut endpoint = auto(normalized);
    if endpoint == normalized {
        return url.to_string();
    }
    endpoint.push_str(suffix);
    endpoint
}

pub(crate) mod api {
    pub use crate::{decision_model, embedding, model_health, reranking};
    pub use snow_ai::config;
    pub use snow_ai::usage;
    pub use snow_net::http_client;
    pub use snow_providers::common;
    pub use snow_runtime::ephemeral;
}

pub(crate) mod storage {
    pub use snow_storage_core::models::*;
    pub use snow_storage_services::*;

    pub mod services {
        pub use snow_storage_services::services::*;
    }
}
