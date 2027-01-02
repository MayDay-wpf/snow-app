//! 每个用例使用独立回环端口，不触碰任务数据库或真实工作流库。
use super::{tests::*, *};
use std::sync::Arc;

#[test]
fn history_controls_require_agent_access_even_when_workbench_can_edit() {
    let graph = isolated_template();
    let paths = isolated_param_map();
    let agent = json!({"seed":{"exposure":"locked"}});
    let local = json!({"profile":{"ui":{"seed":{"editable":true}}}});
    let project = |graph: &Value, paths: &HashMap<String, Vec<String>>, agent: Option<&Value>| {
        let effective = crate::comfyui::effective::resolve(
            graph,
            Some(&isolated_object_info()),
            paths,
            agent,
            Some(&local),
        )
        .unwrap();
        let mut result = json!({});
        receipt::HistoryControls::from_agent(&effective).annotate(
            &mut result,
            2,
            serde_json::Map::new(),
        );
        result
    };
    let open = project(&graph, &paths, None);
    assert_eq!(open["canVarySeed"], true);
    assert_eq!(open["inputImageCount"], 2);
    assert!(open.get("stageValues").is_none());
    assert_eq!(project(&graph, &paths, Some(&agent))["canVarySeed"], false);
    let mut alias = paths.clone();
    alias.insert("private".into(), vec!["5.inputs.seed".into()]);
    assert_eq!(project(&graph, &alias, None)["canVarySeed"], false);
    for target in [
        vec![],
        vec!["8.seed".to_owned()],
        vec!["5.positive".to_owned()],
        vec!["4.width".to_owned()],
    ] {
        let mut remap = paths.clone();
        remap.insert("seed".into(), target);
        assert_eq!(project(&graph, &remap, None)["canVarySeed"], false);
    }
}

#[test]
fn stage_readback_preserves_order_and_large_seeds_without_showing_locked_values() {
    let mut graph = isolated_template();
    graph["8"] = graph["5"].clone();
    graph["5"]["inputs"]["latent_image"] = json!(["8", 0]);
    graph["8"]["inputs"]["seed"] = json!(u64::MAX);
    graph["8"]["inputs"]["cfg"] = json!(2.5);
    graph["8"]["inputs"]["steps"] = json!(33);
    let mut paths = isolated_param_map();
    for key in ["seed", "cfg", "steps"] {
        paths.insert(key.into(), vec![format!("8.{key}"), format!("5.{key}")]);
    }
    let agent = json!({"cfg":{"exposure":"locked"}});
    let effective = crate::comfyui::effective::resolve(
        &graph,
        Some(&isolated_object_info()),
        &paths,
        Some(&agent),
        None,
    )
    .unwrap();
    let projection = receipt::HistoryControls::from_agent(&effective);
    let mut result = json!({});
    projection.annotate(
        &mut result,
        0,
        receipt::stage_values(&graph, &paths, &Default::default()),
    );
    assert_eq!(
        result["stageValues"],
        json!({"seed":[u64::MAX.to_string(), 1],"steps":[33, 20]})
    );
    assert_eq!(result["inputImageCount"], 0);
    graph["8"]["inputs"]["steps"] = json!(20);
    let locked = std::collections::HashSet::from([workflow::normalize_path("5.seed")]);
    let mut result = json!({});
    projection.annotate(
        &mut result,
        0,
        receipt::stage_values(&graph, &paths, &locked),
    );
    assert!(result.get("stageValues").is_none());
}

#[test]
fn pending_disappears_between_delete_and_recheck() {
    let outputs = json!({"7":{"images":[{"filename":"completed.png"}]}});
    let finished = json!({"outputs": outputs});
    for (status, history, expected) in [
        (
            200,
            json!({"ours": finished}),
            CleanupOutcome::AlreadyFinished,
        ),
        (
            200,
            json!({"other": finished}),
            CleanupOutcome::RemovedFromQueue,
        ),
        (503, json!({}), CleanupOutcome::Unknown),
        (
            200,
            json!({"ours": {"status":{"completed":false}}}),
            CleanupOutcome::Unknown,
        ),
    ] {
        let mut deleted = false;
        let mock = MockComfy::scripted(json!({}), json!({}), move |method, path, body| {
            Some(match (method, path) {
                ("GET", "/queue") if !deleted => (
                    200,
                    json!({"queue_pending":[[1,"ours",{},{"client_id":"client"}]],"queue_running":[]}),
                ),
                ("POST", "/queue") => {
                    deleted =
                        serde_json::from_str::<Value>(body).unwrap() == json!({"delete":["ours"]});
                    (200, json!({}))
                }
                ("GET", "/queue") => (200, json!({"queue_pending":[],"queue_running":[]})),
                ("GET", "/history/ours") => (status, history.clone()),
                _ => (500, json!({})),
            })
        });
        let mut recovered = None;
        let outcome = test_runtime().block_on(async {
            let client = ComfyUiClient::new(&mock.base_url, Some(10)).await.unwrap();
            cleanup_with_outputs(&client, None, "client", &mut recovered).await
        });
        assert_eq!(outcome, expected);
        assert_eq!(
            recovered.as_ref(),
            (expected == CleanupOutcome::AlreadyFinished).then_some(&outputs)
        );
    }
}

#[test]
fn pending_to_running_cancels_only_the_original_prompt() {
    for (code, accepted, finished, expected) in [
        (200, true, false, CleanupOutcome::Interrupted),
        (200, false, true, CleanupOutcome::AlreadyFinished),
        (200, false, false, CleanupOutcome::Absent),
        (404, false, false, CleanupOutcome::LeftRunning),
        (503, false, false, CleanupOutcome::Failed),
    ] {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&calls);
        let mut deleted = false;
        let mock = MockComfy::scripted(json!({}), json!({}), move |method, path, body| {
            log.lock().unwrap().push(format!("{method} {path}"));
            Some(match (method, path) {
                ("GET", "/queue") if !deleted => (
                    200,
                    json!({
                        "queue_pending":[[1,"ours",{},{"client_id":"client"}]],"queue_running":[]
                    }),
                ),
                ("POST", "/queue") => {
                    deleted =
                        serde_json::from_str::<Value>(body).unwrap() == json!({"delete":["ours"]});
                    (200, json!({}))
                }
                ("GET", "/queue") => (
                    200,
                    json!({
                        "queue_pending":[],"queue_running":[[2,"other",{},{"client_id":"client"}],[1,"ours"]]
                    }),
                ),
                ("POST", "/api/jobs/ours/cancel") => (code, json!({"cancelled":accepted})),
                ("GET", "/history/ours") => {
                    (200, json!({"ours":{"status":{"completed":finished}}}))
                }
                _ => (500, json!({})),
            })
        });
        let outcome = test_runtime().block_on(async {
            let client = ComfyUiClient::new(&mock.base_url, Some(10)).await.unwrap();
            // 提交响应丢失，先按 client_id 找回任务，再锁定该 prompt_id。
            cleanup_comfyui_task(&client, None, "client").await
        });
        assert_eq!(outcome, expected);
        let mut paths = vec![
            "GET /queue",
            "POST /queue",
            "GET /queue",
            "POST /api/jobs/ours/cancel",
        ];
        if code == 200 && !accepted {
            paths.push("GET /history/ours");
        }
        assert_eq!(*calls.lock().unwrap(), paths);
    }
}

#[test]
fn two_stages_have_independent_controls_and_receipts_over_http() {
    let mock = MockComfy::with_outputs(
        isolated_object_info(),
        json!({"7":{
            "images":[{"filename":"animated.png","type":"temp"},{"filename":"spoof.png","type":"output"}],
            "gifs":[{"filename":"mock.png","type":"output"},{"filename":"video.mp4"}]
        }}),
    );
    let mut graph = isolated_template();
    graph["8"] = graph["4"].take();
    graph["4"] = graph["5"].clone();
    graph["4"]["inputs"]["latent_image"] = json!(["8", 0]);
    graph["5"]["inputs"]["latent_image"] = json!(["4", 0]);
    let aliases = json!({"prompt":"2.text","steps":"4.steps","refineSteps":"5.steps",
        "width":"8.width","height":"8.height","seed":"4.seed"});
    let paths = workflow::parse_param_map(&aliases.to_string()).unwrap();
    let derived = crate::comfyui::convert::semantic_param_map(&graph);
    let agent = json!({"refineSteps":{"exposure":"locked","max":12}});
    let task = json!({"operation":"t2i","outputs":{"nodeIds":["7"]},"profile":{
        "workflowHash":crate::comfyui::profile::workflow_hash(&graph),"label":"two stages","revision":1,
        "ui":{"refineSteps":{"editable":true}}
    }});
    let item = ImageGenModelItem {
        id: "test".into(),
        task_contract: Some(task.clone()),
        ..Default::default()
    };
    let exec =
        profile_runtime::Execution::resolve(&json!({}), Some(&item), &graph, [0].into_iter())
            .unwrap();
    let local = crate::comfyui::effective::workbench_controls_with_info(
        &graph,
        &paths,
        Some(&agent),
        Some(&task),
        Some(&isolated_object_info()),
    )
    .unwrap();
    let mut receipt = RunReceipt::default();
    test_runtime().block_on(async {
        let client = ComfyUiClient::new(&mock.base_url, Some(10)).await.unwrap();
        for (index, (controls, refine, succeeds)) in [
            (&agent, 8, false),
            (&local, 13, false),
            (&local, 8, true),
            (&local, 9, true),
        ]
        .into_iter()
        .enumerate()
        {
            let policy = ControlPolicy::from_json(Some(controls)).unwrap();
            let locked = locked_targets(&policy, &paths, &derived);
            let extra = json!({"steps":25,"refineSteps":refine});
            let prompt = format!("test {index}");
            let seed = (index == 3).then_some(43);
            receipt.request_index = index;
            let result = run_comfyui_request(
                &client,
                "test",
                &graph,
                &paths,
                &prompt,
                None,
                512,
                512,
                seed,
                &[],
                extra.as_object(),
                Some(10),
                None,
                None,
                true,
                false,
                &policy,
                false,
                Some(&exec),
                &mut receipt,
                false,
                &locked,
                None,
                false,
                &paths,
                &extra,
            )
            .await;
            if !succeeds {
                assert_eq!(result.err().unwrap().status, Status::InvalidArg);
                assert_eq!(mock.prompt_count(), 0);
                continue;
            }
            let (blocks, _, summary) = result.unwrap();
            let body = mock.last_prompt_body();
            assert_eq!(body["prompt"]["4"]["inputs"]["steps"], 25);
            assert_eq!(body["prompt"]["5"]["inputs"]["steps"], refine);
            assert_eq!(body["prompt"]["4"]["inputs"]["seed"], seed.unwrap_or(1));
            assert_eq!(body["prompt"]["2"]["inputs"]["text"], prompt);
            assert_eq!(blocks.len(), 2);
            for (output_index, output) in &summary.outputs {
                receipt.record_output(*output_index, output);
            }
        }
    });
    assert_eq!(mock.prompt_count(), 2);
    assert_eq!(receipt.requests.len(), 2);
    assert_eq!(
        receipt.requests[0]["effectiveParams"]["seedSource"],
        "template"
    );
    assert_eq!(receipt.requests[1]["requestedParams"]["seed"], 43);
    assert_eq!(receipt.requests[1]["effectiveParams"]["prompt"], "test 3");
    assert!(receipt.requests[1]["appliedParams"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["name"] == "refineSteps" && p["value"] == 9));
    assert_eq!(receipt.artifacts.len(), 4);
    assert_eq!(receipt.artifacts[0]["kind"], "animation");
    assert_eq!(receipt.artifacts[0]["mimeType"], "image/webp");
    assert_eq!(receipt.artifacts[0]["role"], "preview");
    assert_eq!(receipt.artifacts[1]["kind"], "image");
    assert_eq!(receipt.artifacts[1]["role"], "final");
    assert_eq!(receipt.artifacts[1]["outputIndex"], 2);
    assert_eq!(receipt.artifacts[1]["contentIndex"], 1);
    assert_eq!(receipt.missing_outputs.len(), 2);
    assert_eq!(receipt.missing_outputs[0]["requestIndex"], 2);
    assert_eq!(receipt.missing_outputs[0]["outputIndex"], 1);
    assert_eq!(receipt.artifacts[2]["requestIndex"], 3);
    assert_eq!(receipt.artifacts[2]["outputIndex"], 0);
}

#[test]
fn http_rejects_unwritable_prompts_and_reserved_aliases() {
    let mock = MockComfy::start();
    let mut graph = isolated_template();
    graph["5"]["inputs"]["noise_seed"] = json!(4);
    graph["5"]["inputs"]["dangling"] = json!(["99", 0]);
    let derived = crate::comfyui::convert::semantic_param_map(&graph);
    let policy = policy(
        json!({"alias":{"exposure":"advanced"},"sampler_name":{"exposure":"advanced"},"scheduler":{"exposure":"advanced"}}),
    );
    test_runtime().block_on(async {
        let client = ComfyUiClient::new(&mock.base_url, Some(10)).await.unwrap();
        for (target, value) in [
            ("", Value::Null),
            ("2.missing", Value::Null),
            ("5.positive", Value::Null),
            ("5.dangling", Value::Null),
            ("5.noise_seed", json!(77)),
            ("4.width", json!(512)),
            ("5.sampler_name", json!("euler")),
            ("5.scheduler", json!("normal")),
        ] {
            let mut paths = isolated_param_map();
            let mut extra = json!({});
            if value.is_null() {
                paths.remove("prompt");
                if !target.is_empty() {
                    paths.insert("prompt".into(), vec![target.into()]);
                }
            } else {
                paths.insert("alias".into(), vec![target.into()]);
                extra["alias"] = value;
            }
            let locked = locked_targets(&policy, &paths, &derived);
            let result = run_comfyui_request(
                &client,
                "test",
                &graph,
                &paths,
                "explicit",
                None,
                512,
                512,
                None,
                &[],
                extra.as_object(),
                Some(10),
                None,
                None,
                true,
                false,
                &policy,
                false,
                None,
                &mut RunReceipt::default(),
                false,
                &locked,
                None,
                false,
                &paths,
                &extra,
            )
            .await;
            assert_eq!(
                result.err().unwrap().status,
                Status::InvalidArg,
                "target {target}"
            );
        }
    });
    assert_eq!(mock.prompt_count(), 0);
}

#[test]
fn stale_execution_hash_stops_before_runtime_or_prompt_http() {
    let mock = MockComfy::start();
    let channel: ImageGenChannel =
        serde_json::from_value(comfy_channel_json(&mock.base_url)).unwrap();
    let service = ImageGenService::new();
    test_runtime().block_on(async {
        for hash in [json!("stale"), json!(null), json!(123)] {
            let args =
                json!({"provider":"mock-comfy","model":"workflow-open","executionHash":hash});
            let err = service
                .generate_comfyui(
                    &args,
                    &channel,
                    &["explicit"],
                    "workflow-open",
                    &None,
                    &None,
                    &mock.base_url,
                    1,
                    &[&[]],
                    None,
                    Some(10),
                    false,
                    None,
                )
                .await
                .unwrap_err();
            assert_eq!(err.status, Status::InvalidArg);
            assert!(err.reason.contains("executionHash"));
        }
    });
    assert_eq!(mock.prompt_count(), 0);
}

/// 直接走真实的单请求路径；用内存中的相对引用模拟图库成功，不注册 runtime 任务。
async fn isolated_outputs(
    mock: &MockComfy,
    graph: &Value,
    item: Option<&ImageGenModelItem>,
    cancel: Option<&CancellationToken>,
    receipt: &mut RunReceipt,
    content: &mut Vec<Value>,
) -> napi::Result<()> {
    let client = ComfyUiClient::new(&mock.base_url, Some(10)).await.unwrap();
    let paths = isolated_param_map();
    let info = cached_object_info_text(&client)
        .await
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let exec = profile_runtime::Execution::resolve_with_info(
        &json!({}),
        item,
        graph,
        [0].into_iter(),
        info.as_ref(),
    )?;
    let policy = ControlPolicy::from_json(item.and_then(|m| m.agent_controls.as_ref())).unwrap();
    let locked = locked_targets(
        &policy,
        &paths,
        &crate::comfyui::convert::semantic_param_map(graph),
    );
    let (mut blocks, _, summary) = run_comfyui_request(
        &client,
        "isolated",
        graph,
        &paths,
        "isolated prompt",
        None,
        512,
        512,
        None,
        &[],
        None,
        Some(10),
        None,
        cancel,
        false,
        false,
        &policy,
        false,
        Some(&exec),
        receipt,
        false,
        &locked,
        None,
        false,
        &paths,
        &json!({}),
    )
    .await?;
    for (i, block) in blocks.iter_mut().enumerate() {
        assert!(block["data"].is_string());
        block["path"] = json!(format!("image/request-{}-{i}.png", receipt.request_index));
        block["absolutePath"] = json!("C:/private/img.png");
    }
    receipt.append_stored(content, blocks, &summary.outputs);
    Ok(())
}

#[test]
fn implicit_profile_roots_prune_preview_but_legacy_graph_is_unchanged() {
    let mut graph = isolated_template();
    graph["8"] = json!({"class_type":"PreviewImage","inputs":{"images":["6",0]}});
    let mut info = isolated_object_info();
    info["PreviewImage"] =
        json!({"input":{"required":{"images":["IMAGE",{}]}},"output":[],"output_node":true});
    let mock = MockComfy::with_outputs(
        info,
        json!({
            "7":{"images":[{"filename":"saved.png"}]},
            "8":{"images":[{"filename":"preview.png","type":"temp"}]}
        }),
    );
    let profile = ImageGenModelItem {
        id: "test".into(),
        task_contract: Some(json!({"operation":"t2i","profile":{
            "label":"test", "revision":1, "ui":{},
            "workflowHash":crate::comfyui::profile::workflow_hash(&graph)
        }})),
        ..Default::default()
    };
    let selected = ImageGenModelItem {
        task_contract: Some(json!({"outputs":{"nodeIds":["8"]}})),
        ..Default::default()
    };
    test_runtime().block_on(async {
        for (item, saved, preview) in [
            (Some(&profile), true, false),
            (None, true, true),
            (Some(&selected), false, true),
        ] {
            let mut receipt = RunReceipt::default();
            let mut content = Vec::new();
            isolated_outputs(&mock, &graph, item, None, &mut receipt, &mut content)
                .await
                .unwrap();
            let body = mock.last_prompt_body();
            assert_eq!(body["prompt"].get("7").is_some(), saved);
            assert_eq!(body["prompt"].get("8").is_some(), preview);
            assert_eq!(
                receipt.artifacts[0]["nodeId"],
                if saved { "7" } else { "8" }
            );
            assert!(receipt.missing_outputs.is_empty());
            assert_eq!(body["prompt"]["5"]["inputs"]["seed"], 1);
            assert_eq!(body["prompt"]["4"]["inputs"]["width"], 512);
        }
    });
    assert_eq!(mock.prompt_count(), 3);
}

#[test]
fn online_output_controls_keep_their_declared_widget_and_agent_boundary() {
    let mut graph = isolated_template();
    graph["7"]["inputs"]["strength"] = json!(0.75);
    let mut info = isolated_object_info();
    info["SaveImage"]["output_node"] = json!(true);
    info["SaveImage"]["input"]["required"]["strength"] = json!(["FLOAT",{"min":0,"max":1}]);
    let paths = HashMap::from([("gain".into(), vec!["7.strength".into()])]);
    let agent = json!({"gain":{"exposure":"locked","max":0.8}});
    let task = json!({"profile":{"ui":{"gain":{"editable":true}}}});
    let controls = crate::comfyui::effective::workbench_controls_with_info(
        &graph,
        &paths,
        Some(&agent),
        Some(&task),
        Some(&info),
    )
    .unwrap();
    assert_eq!(controls["gain"]["exposure"], "advanced");
    assert_eq!(controls["gain"]["max"], 0.8);
    assert_eq!(agent["gain"]["exposure"], "locked");
}

#[test]
fn selected_nodes_and_failed_requests_do_not_renumber_survivors() {
    let mut graph = isolated_template();
    graph["8"] = graph["7"].clone();
    graph["9"] = graph["7"].clone();
    let item = ImageGenModelItem {
        task_contract: Some(json!({"outputs":{"nodeIds":["9","8","7"]}})),
        ..Default::default()
    };
    let mut number = 0;
    let mock = MockComfy::scripted(isolated_object_info(), json!({}), move |_, path, _| {
        if path == "/prompt" {
            number += 1;
            return Some((200, json!({"prompt_id":format!("p{number}")})));
        }
        let id = path.strip_prefix("/history/")?;
        let entry = if number == 1 {
            json!({"status":{"status_str":"error","messages":["private"]}})
        } else {
            json!({"outputs":{
                "7":{"images":[{"filename":"ok.png"}]},
                "9":{"images":[{"filename":"spoof.png"},{"filename":"ok.png"}]},
                "other":{"images":[{"filename":"private.png"}]}
            }})
        };
        Some((200, json!({(id):entry})))
    });
    let mut receipt = RunReceipt::default();
    let mut content = Vec::new();
    test_runtime().block_on(async {
        assert!(
            isolated_outputs(&mock, &graph, Some(&item), None, &mut receipt, &mut content)
                .await
                .is_err()
        );
        receipt.request_failed("request failed");
        receipt.request_index = 1;
        isolated_outputs(&mock, &graph, Some(&item), None, &mut receipt, &mut content)
            .await
            .unwrap();
    });
    let mut result = json!({"content":content});
    receipt.finish(&mut result, content.len(), false);
    assert_eq!(mock.prompt_count(), 2);
    assert_eq!(result["promptIds"], json!(["p1", "p2"]));
    assert_eq!(result["partial"], true);
    assert_ne!(result["isError"], true);
    assert_eq!(result["missingOutputCount"], 5);
    assert_eq!(result["missingOutputs"][3]["nodeId"], "8");
    assert!(result["missingOutputs"][3].get("outputIndex").is_none());
    assert_eq!(result["missingOutputs"][4]["outputIndex"], 0);
    assert_eq!(result["artifacts"][0]["nodeId"], "9");
    assert_eq!(result["artifacts"][1]["nodeId"], "7");
    for i in 0..2 {
        assert_eq!(result["artifacts"][i]["requestIndex"], 1);
        assert_eq!(result["artifacts"][i]["contentIndex"], i);
        assert_eq!(result["artifacts"][i]["outputIndex"], i + 1);
        assert_eq!(result["artifacts"][i]["promptId"], "p2");
    }
    assert!(!result.to_string().contains("private"));
}

#[test]
fn cancellation_racing_completed_history_recovers_only_the_confirmed_prompt() {
    let token = CancellationToken::new();
    let stop = token.clone();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&calls);
    let mock = MockComfy::scripted(
        isolated_object_info(),
        json!({"7":{"images":[{"filename":"completed.png"}]}}),
        move |_, path, _| {
            if path == "/prompt" {
                stop.cancel();
            }
            if path != "/object_info" {
                log.lock()
                    .unwrap()
                    .push(path.split('?').next().unwrap().to_owned());
            }
            if path == "/queue" {
                return Some((
                    200,
                    json!({"queue_running":[[2,"other"]],"queue_pending":[]}),
                ));
            }
            None
        },
    );
    let mut receipt = RunReceipt::default();
    let mut content = Vec::new();
    test_runtime()
        .block_on(isolated_outputs(
            &mock,
            &isolated_template(),
            None,
            Some(&token),
            &mut receipt,
            &mut content,
        ))
        .unwrap();
    assert_eq!(
        *calls.lock().unwrap(),
        ["/prompt", "/queue", "/history/mock-prompt-1", "/view"]
    );
    assert_eq!(receipt.cleanup, CleanupOutcome::AlreadyFinished);
    assert_eq!(content.len(), 1);
    assert!(receipt.missing_outputs.is_empty());
    assert_eq!(receipt.artifacts[0]["promptId"], "mock-prompt-1");
}

#[test]
fn cancellation_during_view_keeps_downloaded_images_and_skips_remaining_views() {
    let token = CancellationToken::new();
    let stop = token.clone();
    let seen = Arc::new(Mutex::new(0));
    let views = Arc::clone(&seen);
    let mock = MockComfy::scripted(
        isolated_object_info(),
        json!({"7":{"images":[{"filename":"a.png"},{"filename":"b.png"},{"filename":"c.png"}]}}),
        move |_, path, _| {
            if path.starts_with("/view") {
                *views.lock().unwrap() += 1;
                if path.contains("b.png") {
                    stop.cancel();
                }
            }
            None
        },
    );
    let mut receipt = RunReceipt::default();
    let mut content = Vec::new();
    test_runtime()
        .block_on(isolated_outputs(
            &mock,
            &isolated_template(),
            None,
            Some(&token),
            &mut receipt,
            &mut content,
        ))
        .unwrap();
    let mut result = json!({"content":content});
    receipt.finish(&mut result, content.len(), token.is_cancelled());
    assert_eq!(*seen.lock().unwrap(), 2);
    assert_eq!(mock.prompt_count(), 1);
    assert_eq!(content.len(), 2);
    assert_eq!(result["status"], "cancelled");
    assert_eq!(result["cleanupOutcome"], "alreadyFinished");
    assert_eq!(result["partial"], true);
    assert_eq!(result["missingOutputCount"], 1);
    assert_eq!(result["missingOutputs"][0]["outputIndex"], 2);
}

#[test]
fn failed_view_retries_only_that_file_and_keeps_survivors_in_order() {
    let views = Arc::new(Mutex::new(Vec::<String>::new()));
    let log = Arc::clone(&views);
    let mock = MockComfy::scripted(
        isolated_object_info(),
        json!({"7":{"images":[{"filename":"first.png"},{"filename":"private-fail.png"},
            {"filename":"truncated.png"},{"filename":"retry.png"},{"filename":"last.png"}]}}),
        move |_, path, _| {
            let name = path.strip_prefix("/view?filename=")?.split('&').next()?;
            let mut requests = log.lock().unwrap();
            let retry = name == "retry.png" && !requests.iter().any(|v| v == name);
            requests.push(name.to_owned());
            (retry || name == "private-fail.png")
                .then(|| (503, json!({"error":"C:/private-fail.png"})))
        },
    );
    let mut receipt = RunReceipt::default();
    let mut content = Vec::new();
    test_runtime()
        .block_on(isolated_outputs(
            &mock,
            &isolated_template(),
            None,
            None,
            &mut receipt,
            &mut content,
        ))
        .unwrap();
    assert_eq!(content.len(), 3);
    let mut result = json!({"content":content});
    receipt.finish(&mut result, content.len(), false);
    assert_eq!(result["partial"], true);
    assert_eq!(result["missingOutputCount"], 2);
    assert_eq!(
        result["missingOutputs"][0],
        json!({
            "requestIndex":0, "outputIndex":1, "promptId":"mock-prompt-1",
            "nodeId":"7", "reason":"ComfyUI /view download failed"
        })
    );
    assert_eq!(result["missingOutputs"][1]["outputIndex"], 2);
    assert!(!result.to_string().contains("private"));
    assert!(!result.to_string().contains("absolutePath"));
    assert!(result["content"][0].get("data").is_none());
    assert_eq!(result["artifacts"][0]["outputIndex"], 0);
    assert_eq!(result["artifacts"][1]["outputIndex"], 3);
    assert_eq!(result["artifacts"][2]["outputIndex"], 4);
    assert_eq!(
        *views.lock().unwrap(),
        [
            "first.png",
            "private-fail.png",
            "private-fail.png",
            "truncated.png",
            "retry.png",
            "retry.png",
            "last.png"
        ]
    );
    assert_eq!(mock.prompt_count(), 1);
}

#[test]
fn http_does_not_accept_video_bytes_with_png_metadata() {
    let mock = MockComfy::with_outputs(
        isolated_object_info(),
        json!({"7":{"images":[{"filename":"spoof.png"}]}}),
    );
    let result = test_runtime().block_on(run_isolated_request(
        &mock.base_url,
        &ControlPolicy::default(),
        None,
    ));
    assert!(result
        .err()
        .unwrap()
        .reason
        .contains("no recognized image data"));
    assert_eq!(mock.prompt_count(), 1);
}
