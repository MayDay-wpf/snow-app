//! 执行条件、每次已提交的参数、每个已下载的产物分别记录。不得投影渠道原文或图片数据。
use super::{workflow, CleanupOutcome, ComfyRequestSummary, ImageGenChannel, ImageGenModelItem};
use crate::comfyui::client::{CONNECTION_FAILED, REQUEST_TIMEOUT};
use crate::comfyui::profile::workflow_hash;
use serde_json::{json, Value};
use std::collections::HashMap;

const LOST: &str = "[ComfyUI] Task lost";
const HISTORY: &str = "[ComfyUI] History unavailable";
const TIMEOUT: &str = "[ComfyUI] Generation timed out";
const DOWNLOAD: &str = "[ComfyUI] Image download failed";

pub(super) fn request_failure(error: &napi::Error, before_submission: bool) -> &'static str {
    match error.reason.as_str() {
        CONNECTION_FAILED => CONNECTION_FAILED,
        REQUEST_TIMEOUT => REQUEST_TIMEOUT,
        _ if before_submission => "request failed before submission",
        _ => "ComfyUI request failed",
    }
}

pub(super) fn history_failure(error: &napi::Error) -> &'static str {
    if error.reason.starts_with("ComfyUI lost the task") {
        LOST
    } else if error.reason.starts_with("ComfyUI generation timed out") {
        TIMEOUT
    } else {
        HISTORY
    }
}

pub(super) struct Conditions<'a> {
    pub channel: &'a ImageGenChannel,
    pub endpoint: &'a str,
    pub model: &'a str,
    pub item: Option<&'a ImageGenModelItem>,
    pub default_size: Option<&'a str>,
    pub workflow_hash: &'a str,
    pub controls: Option<&'a Value>,
    pub workbench: bool,
    pub param_map: &'a HashMap<String, Vec<String>>,
    pub overrides: &'a HashMap<String, Vec<String>>,
}

impl Conditions<'_> {
    pub(super) fn fingerprint(&self) -> napi::Result<String> {
        // 规范化对象键顺序，保留多目标及输出顺序。URL 不含用户信息、查询参数或片段。
        let endpoint = url::Url::parse(self.endpoint)
            .map_err(|_| super::profile_runtime::invalid("invalid ComfyUI endpoint"))?;
        let task = self.item.and_then(|m| m.task_contract.as_ref());
        let hash = workflow_hash(&json!({
            "version":1,
            "provider":"comfyui", "channelId":self.channel.id.trim(),
            "endpoint":[endpoint.origin().ascii_serialization(), endpoint.path().trim_end_matches('/')],
            "model":self.item.map_or(self.model, |m| m.model.trim()),
            "profileId":self.item.map(|m| m.id.trim()),
            "defaultSize":self.default_size,
            "supportedRatios":self.item.map(|m| m.supported_ratios.trim()),
            "supportedResolutions":self.item.map(|m| m.supported_resolutions.trim()),
            "workflowHash":self.workflow_hash,
            "workbench":self.workbench,
            "agentControls":self.item.and_then(|m| m.agent_controls.as_ref()),
            "effectiveControls":self.controls,
            "paramMap":self.param_map, "overrides":self.overrides,
            "operation":task.and_then(|t| t.get("operation")),
            "inputs":task.and_then(|t| t.get("inputs")),
            "outputs":task.and_then(|t| t.get("outputs")),
            "defaults":task.and_then(|t| t.pointer("/profile/defaults")),
            "revision":task.and_then(|t| t.pointer("/profile/revision")),
        }));
        Ok(hash)
    }

    pub(super) fn check(&self, args: &Value) -> napi::Result<String> {
        let hash = self.fingerprint()?;
        if args
            .get("executionHash")
            .is_some_and(|v| v.as_str() != Some(hash.as_str()))
        {
            return Err(super::profile_runtime::invalid(
                "stale or invalid executionHash; refresh the workflow contract",
            ));
        }
        Ok(hash)
    }
}

#[derive(Default)]
pub(super) struct RunReceipt {
    pub(super) prompt_ids: Vec<String>,
    pub(super) artifacts: Vec<Value>,
    pub(super) requests: Vec<Value>,
    pub(super) cleanup: CleanupOutcome,
    pub(super) request_index: usize,
    pub(super) missing_outputs: Vec<Value>,
    pub(super) layout_warning: bool,
}

fn safe_id(id: &str) -> Option<&str> {
    (!id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')))
    .then_some(id)
}

impl RunReceipt {
    pub(super) fn submitted(&mut self, prompt_id: &str, summary: &ComfyRequestSummary) {
        let prompt_id = safe_id(prompt_id);
        if let Some(id) = prompt_id {
            self.prompt_ids.push(id.to_owned());
        }
        self.requests.push(json!({
            "requestIndex":self.request_index, "promptId":prompt_id,
            "requestedParams":summary.requested, "effectiveParams":summary.effective,
            "appliedParams":summary.applied, "paramDiff":summary.diff,
            "referenceSlots":summary.reference_slots,
        }));
    }

    // 未提交的请求不能继承上一条 promptId。错误文本仅使用本地常量，绝不带 URL、路径或响应体。
    pub(super) fn missing(
        &mut self,
        node: Option<&str>,
        index: Option<usize>,
        reason: &'static str,
    ) {
        let prompt = self
            .requests
            .last()
            .filter(|r| r["requestIndex"] == self.request_index);
        let mut item = json!({
            "requestIndex":self.request_index, "promptId":prompt.map(|r| &r["promptId"]),
            "nodeId":node.and_then(safe_id), "reason":reason,
        });
        if let Some(index) = index {
            item["outputIndex"] = json!(index);
        }
        self.missing_outputs.push(item);
    }

    pub(super) fn request_failed(&mut self, reason: &'static str) {
        if !self
            .missing_outputs
            .last()
            .is_some_and(|r| r["requestIndex"] == self.request_index)
        {
            self.missing(None, None, reason);
        }
    }

    pub(super) fn record_output(&mut self, output_index: usize, output: &workflow::OutputImage) {
        self.artifacts.push(json!({
            "requestIndex":self.request_index, "outputIndex":output_index,
            "contentIndex":self.artifacts.len(), "promptId":self.requests.last().map(|r| &r["promptId"]),
            "nodeId":safe_id(&output.node), "mimeType":output.mime,
            "kind":output.kind, "role":output.role,
        }));
    }

    /// 图库有可能只改写一部分块；只收相对路径，保留行号到快照关联完成。
    pub(super) fn append_stored(
        &mut self,
        content: &mut Vec<Value>,
        blocks: Vec<Value>,
        outputs: &[(usize, workflow::OutputImage)],
    ) {
        for (mut block, (index, output)) in blocks.into_iter().zip(outputs) {
            if !block["path"].as_str().is_some_and(|path| {
                path.starts_with("image/")
                    && !path.contains("..")
                    && !path.contains(['\\', ':', '\0'])
            }) {
                self.missing(
                    Some(&output.node),
                    Some(*index),
                    "image library write failed",
                );
                continue;
            }
            if let Some(fields) = block.as_object_mut() {
                fields.remove("absolutePath");
                fields.remove("data");
            }
            self.record_output(*index, output);
            content.push(block);
        }
    }

    /// runtime 只根据 cancelled / isError 归档；部分成功不新增终态，也不建议重提整批。
    pub(super) fn finish(self, result: &mut Value, generated: usize, cancelled: bool) {
        let missing = self.missing_outputs.len();
        let partial = generated > 0 && missing > 0;
        let mut message = if cancelled {
            result["status"] = json!("cancelled");
            result["cleanupOutcome"] = json!(self.cleanup.code());
            format!(
                "Image generation cancelled after {generated} image(s). {}.",
                self.cleanup.as_str()
            )
        } else if generated == 0 {
            result["status"] = json!("failed");
            result["isError"] = json!(true);
            result["errorCode"] = json!("generation_failed");
            // 纯文本转发也必须保留类别；仅失败终态以首个已知原因开头。
            let category = self.missing_outputs.iter().find_map(|item| {
                use super::outputs::{DOWNLOAD_FAILED, DOWNLOAD_TIMEOUT, INVALID_IMAGE};
                match item["reason"].as_str()? {
                    DOWNLOAD_FAILED | DOWNLOAD_TIMEOUT | INVALID_IMAGE => Some(DOWNLOAD),
                    reason @ (CONNECTION_FAILED | REQUEST_TIMEOUT | LOST | HISTORY | TIMEOUT) => {
                        Some(reason)
                    }
                    _ => None,
                }
            });
            format!("{}.", category.unwrap_or("ComfyUI generation returned no images"))
        } else if partial {
            format!("Partial success: saved {generated} image(s).")
        } else {
            format!("Success: generated {generated} image(s) with ComfyUI.")
        };
        if missing > 0 {
            let reasons: std::collections::BTreeSet<_> = self
                .missing_outputs
                .iter()
                .filter_map(|m| m["reason"].as_str())
                .collect();
            let details = reasons
                .into_iter()
                .filter(|reason| !message.starts_with(*reason))
                .collect::<Vec<_>>();
            message.push_str(&format!(" {missing} missing output(s)"));
            if !details.is_empty() {
                message.push_str(": ");
                message.push_str(&details.join("; "));
            }
            message.push_str(". Do not resubmit the batch.");
        }
        if generated > 0 {
            message.push_str(" Images are displayed in the built-in UI; do not repeat paths or render them again. To continue editing or inspecting a saved image, pass its image/ path to images[].path or image-describe.");
            result["requestSummaries"] = Value::Array(self.requests);
        } else {
            // 无成功产物时只保留定位执行所需的信息，不回传请求参数、模板或原始错误。
            result["requestSummaries"] = Value::Array(
                self.requests
                    .iter()
                    .map(|r| {
                        json!({
                            "requestIndex":r["requestIndex"], "promptId":r["promptId"]
                        })
                    })
                    .collect(),
            );
            if !cancelled {
                result["error"] = json!(message);
                result["content"] = json!([{"type":"text","text":message}]);
            }
        }
        result["contentPreview"] = json!(message);
        // 布局降级和缺图是两种不同结果；没有图片时仍只保留原有错误信息。
        if generated > 0 && self.layout_warning {
            result["layoutWarning"] = json!(true);
        }
        result["partial"] = json!(partial);
        result["missingOutputCount"] = json!(missing);
        result["missingOutputs"] = Value::Array(self.missing_outputs);
        result["promptIds"] = json!(self.prompt_ids);
        result["artifacts"] = Value::Array(self.artifacts);
    }
}

/// 结果动作使用 Agent 契约，不得把工作台专属的 editable 授权当成工具权限。
#[derive(Default)]
pub(super) struct HistoryControls {
    can_vary_seed: bool,
    visible: std::collections::HashSet<String>,
}

impl HistoryControls {
    pub(super) fn from_agent(effective: &crate::comfyui::effective::Effective<'_>) -> Self {
        let mut controls = Self::default();
        let derived = crate::comfyui::convert::scoped_param_map(&effective.scope);
        for field in &effective.contract.inputs {
            if !field.agent_writable || field.maps_to.is_empty() {
                continue;
            }
            if field.name == "seed" {
                // 显式 seed 必须能写入所有目标；不以某个模板值存在作为可写证据。
                controls.can_vary_seed = field.maps_to.iter().all(|path| {
                    workflow::read_path(&effective.scope.graph, path)
                        .is_some_and(|v| v.is_i64() || v.is_u64())
                        && super::write_guard::check_target(
                            Some("seed"),
                            path,
                            &effective.param_map,
                            &derived,
                        )
                        .is_ok()
                });
            }
            if !field.redact_values {
                controls.visible.insert(field.name.clone());
            }
        }
        controls
    }

    pub(super) fn annotate(
        &self,
        result: &mut Value,
        input_count: usize,
        mut stages: serde_json::Map<String, Value>,
    ) {
        result["canVarySeed"] = json!(self.can_vary_seed);
        result["inputImageCount"] = json!(input_count);
        stages.retain(|name, _| self.visible.contains(name));
        if !stages.is_empty() {
            result["stageValues"] = Value::Object(stages);
        }
    }
}

/// 只读提交图，整组过滤，不能单独丢掉中间某个锁定目标导致后续阶段错位。
pub(super) fn stage_values(
    graph: &Value,
    paths: &HashMap<String, Vec<String>>,
    locked: &std::collections::HashSet<String>,
) -> serde_json::Map<String, Value> {
    let mut stages = serde_json::Map::new();
    for name in ["seed", "width", "height", "steps", "cfg"] {
        let Some(targets) = paths.get(name).filter(|p| p.len() > 1) else {
            continue;
        };
        let values: Option<Vec<_>> = targets
            .iter()
            .map(|path| {
                if locked.contains(&workflow::normalize_path(path).to_ascii_lowercase()) {
                    return None;
                }
                let value = workflow::read_path(graph, path)?;
                if name == "seed" {
                    value
                        .as_u64()
                        .or_else(|| value.as_str()?.parse::<u64>().ok())
                        .map(js_seed)
                } else {
                    value.is_number().then(|| value.clone())
                }
            })
            .collect();
        if let Some(values) = values {
            if values.windows(2).any(|pair| {
                if name == "cfg" {
                    pair[0].as_f64() != pair[1].as_f64()
                } else {
                    pair[0] != pair[1]
                }
            }) {
                stages.insert(name.to_owned(), Value::Array(values));
            }
        }
    }
    stages
}

pub(super) fn js_seed(value: u64) -> Value {
    if value > 9_007_199_254_740_991 {
        json!(value.to_string())
    } else {
        json!(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_categories_do_not_copy_engine_details_or_change_terminal_states() {
        use super::super::outputs::{DOWNLOAD_FAILED, DOWNLOAD_TIMEOUT, INVALID_IMAGE};
        let history = |message: &str| history_failure(&napi::Error::from_reason(message.to_owned()));
        assert_eq!(history("ComfyUI lost the task (private)"), LOST);
        assert_eq!(history("ComfyUI generation timed out after 60s (private)"), TIMEOUT);
        assert_eq!(history(REQUEST_TIMEOUT), HISTORY);
        assert_eq!(history("private: ComfyUI generation timed out"), HISTORY);
        let other = napi::Error::from_reason("private: connection timeout");
        assert_eq!(request_failure(&other, true), "request failed before submission");
        assert_eq!(request_failure(&other, false), "ComfyUI request failed");
        for reason in [CONNECTION_FAILED, REQUEST_TIMEOUT] {
            assert_eq!(request_failure(&napi::Error::from_reason(reason), false), reason);
        }
        for (reason, category) in [
            (CONNECTION_FAILED, CONNECTION_FAILED),
            (REQUEST_TIMEOUT, REQUEST_TIMEOUT),
            (LOST, LOST),
            (HISTORY, HISTORY),
            (TIMEOUT, TIMEOUT),
            (DOWNLOAD_FAILED, DOWNLOAD),
            (DOWNLOAD_TIMEOUT, DOWNLOAD),
            (INVALID_IMAGE, DOWNLOAD),
        ] {
            let mut receipt = RunReceipt::default();
            receipt.request_failed(reason);
            receipt.request_failed("ComfyUI request failed");
            let mut result = json!({});
            receipt.finish(&mut result, 0, false);
            assert_eq!(result["errorCode"], "generation_failed");
            assert!(result["error"].as_str().unwrap().starts_with(category));
            assert_eq!(result["error"], result["contentPreview"]);
            assert_eq!(result["error"], result["content"][0]["text"]);
            assert_eq!(result["missingOutputCount"], 1);
        }
    }

    #[test]
    fn stage_dimensions_require_complete_distinct_numeric_targets() {
        let graph = json!({
            "1":{"inputs":{"width":640,"height":480,"cfg":2}},
            "2":{"inputs":{"width":800,"height":480,"cfg":2.0}},
            "3":{"inputs":{"width":800,"height":640,"cfg":3.0}}
        });
        let paths = workflow::parse_param_map(
            r#"{
            "width":["1.width","2.width","3.width"],"height":["3.height","2.height","1.height"],
            "steps":["1.width","2.missing","3.width"],"cfg":["1.cfg","2.cfg"]
        }"#,
        )
        .unwrap();
        let stages = stage_values(&graph, &paths, &Default::default());
        assert_eq!(
            Value::Object(stages),
            json!({"width":[640,800,800],"height":[640,480,480]})
        );
    }

    #[test]
    fn layout_warning_is_not_a_missing_image() {
        let receipt = RunReceipt {
            layout_warning: true,
            ..Default::default()
        };
        let mut result = json!({});
        receipt.finish(&mut result, 1, false);
        assert_eq!(result["layoutWarning"], true);
        assert_eq!(result["partial"], false);
        assert_eq!(result["missingOutputCount"], 0);
    }

    #[test]
    fn failure_keeps_route_and_safe_ids_but_never_the_request_or_paths() {
        let mut receipt = RunReceipt::default();
        receipt.prompt_ids.push("ours".into());
        receipt.requests.push(
            json!({"requestIndex":0,"promptId":"ours","requestedParams":{"prompt":"private"}}),
        );
        receipt.missing(Some("C:/private"), Some(0), "invalid image");
        receipt.request_failed("duplicate");
        let mut result =
            json!({"provider":"comfyui","channelId":"local","model":"test","imageCount":0});
        receipt.finish(&mut result, 0, false);
        assert_eq!(result["status"], "failed");
        assert_eq!(result["isError"], true);
        assert_eq!(result["model"], "test");
        assert_eq!(result["channelId"], "local");
        assert_eq!(result["promptIds"], json!(["ours"]));
        assert_eq!(result["partial"], false);
        assert_eq!(result["missingOutputCount"], 1);
        assert!(result["missingOutputs"][0]["nodeId"].is_null());
        assert_eq!(result["missingOutputs"][0]["promptId"], "ours");
        assert!(!result.to_string().contains("private"));
        assert!(!result.to_string().contains("Success:"));
    }

    #[test]
    fn partial_library_write_retains_original_indices_and_only_relative_references() {
        let mut receipt = RunReceipt::default();
        receipt.request_failed("request failed before submission");
        receipt.request_index = 1;
        receipt
            .requests
            .push(json!({"requestIndex":1,"promptId":"p2"}));
        receipt.prompt_ids.push("p2".into());
        let outputs = [0, 2, 3].map(|i| {
            (
                i,
                workflow::OutputImage::decode(b"\x89PNG\r\n\x1a\n", "9", false)
                    .unwrap()
                    .0,
            )
        });
        let mut content = Vec::new();
        receipt.missing(Some("9"), Some(1), "invalid image");
        receipt.append_stored(
            &mut content,
            vec![
                json!({"path":"image/a.png","absolutePath":"C:/private.png"}),
                json!({"data":"private-bytes"}),
                json!({"path":"image/c.png"}),
            ],
            &outputs,
        );
        receipt.request_index = 2;
        receipt.missing(None, None, "cancelled before submission");
        let mut result = json!({"content":content});
        receipt.finish(&mut result, content.len(), true);
        assert_eq!(result["partial"], true);
        assert_eq!(result["status"], "cancelled");
        assert_eq!(result["missingOutputCount"], 4);
        assert_eq!(result["missingOutputs"][2]["outputIndex"], 2);
        assert!(result["missingOutputs"][3]["promptId"].is_null());
        assert_eq!(result["content"][1]["path"], "image/c.png");
        assert_eq!(result["artifacts"][1]["outputIndex"], 3);
        assert_eq!(result["artifacts"][1]["requestIndex"], 1);
        assert_eq!(result["artifacts"][1]["contentIndex"], 1);
        assert!(!result.to_string().contains("private"));
    }

    #[test]
    fn conditions_are_canonical_and_exclude_channel_credentials() {
        let mut channel = ImageGenChannel {
            id: "local".into(),
            api_key: "unused".into(),
            ..Default::default()
        };
        let mut item = ImageGenModelItem {
            id: "entry".into(),
            model: "m".into(),
            ..Default::default()
        };
        let map = HashMap::from([("steps".to_owned(), vec!["4.steps".to_owned()])]);
        let hash = |channel: &ImageGenChannel,
                    item: &ImageGenModelItem,
                    graph: &str,
                    size: &str,
                    args: &Value| {
            Conditions {
                channel,
                item: Some(item),
                endpoint: "http://localhost:8188",
                model: "m",
                default_size: Some(size),
                workflow_hash: graph,
                workbench: false,
                controls: item.agent_controls.as_ref(),
                param_map: &map,
                overrides: &map,
            }
            .check(args)
        };
        let expected = hash(&channel, &item, "graph", "512x512", &json!({})).unwrap();
        assert_eq!(expected.len(), 64);
        let pin = json!({"executionHash":expected});
        channel.api_key = "different".into();
        assert_eq!(
            hash(&channel, &item, "graph", "512x512", &pin).unwrap(),
            expected
        );
        assert!(hash(&channel, &item, "graph", "768x512", &pin).is_err());
        assert!(hash(&channel, &item, "changed", "512x512", &pin).is_err());
        for field in ["channel", "model", "ratios", "pixels", "controls", "output"] {
            let mut c = channel.clone();
            let mut m = item.clone();
            match field {
                "channel" => c.id = "another".into(),
                "model" => m.model = "another".into(),
                "ratios" => m.supported_ratios = "1:1".into(),
                "pixels" => m.supported_resolutions = "512x512".into(),
                "controls" => m.agent_controls = Some(json!({"steps":{"max":12}})),
                _ => m.task_contract = Some(json!({"outputs":{"nodeIds":["6"]}})),
            }
            assert_eq!(
                hash(&c, &m, "graph", "512x512", &pin).unwrap_err().status,
                napi::Status::InvalidArg
            );
        }
        item.task_contract = Some(json!({"outputs":{"nodeIds":["7"],"adapter":"image"}}));
        let a = hash(&channel, &item, "graph", "512x512", &json!({})).unwrap();
        item.task_contract = Some(json!({"outputs":{"adapter":"image","nodeIds":["7"]}}));
        assert_eq!(
            hash(&channel, &item, "graph", "512x512", &json!({})).unwrap(),
            a
        );
    }
}
