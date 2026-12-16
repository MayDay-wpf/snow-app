//! 只使用内联 API 图和合成 object_info，不访问服务、配置或工作流库。
use crate::comfyui::{
    contract, effective, policy::ControlPolicy, profile::WorkflowScope, workflow,
};
use serde_json::{json, Value};
use std::collections::HashMap;

fn field<'a>(contract: &'a contract::WorkflowContract, name: &str) -> &'a contract::ContractInput {
    contract.inputs.iter().find(|i| i.name == name).unwrap()
}

#[test]
fn selected_roots_are_not_all_discovered_outputs() {
    let graph = json!({
        "1":{"class_type":"Text","inputs":{"text":"x"}},
        "2":{"class_type":"KSampler","inputs":{"positive":["1",0],"seed":41,"steps":20}},
        "3":{"class_type":"SaveImage","inputs":{"images":["2",0]}},
        "4":{"class_type":"LoadImage","inputs":{"image":"unused.png"}},
        "5":{"class_type":"PreviewImage","inputs":{"images":["4",0]}},
        "6":{"class_type":"SaveImage","inputs":{"images":["2",0]}}
    });
    let mut task = json!({"operation":"t2i","profile":{"ui":{}}});
    let live = effective::resolve(&graph, None, &HashMap::new(), None, Some(&task)).unwrap();
    assert_eq!(live.scope.output_nodes.len(), 3);
    assert_eq!(live.scope.output_node_ids, ["3", "6"]);
    assert_eq!(live.scope.graph.as_object().unwrap().len(), 4);
    assert!(live.scope.graph.get("4").is_none() && live.scope.graph.get("5").is_none());
    assert!(live.slot_error.is_none());
    assert_eq!(live.contract.workflow_hash, super::workflow_hash(&graph));
    assert_eq!(
        field(&live.contract, "seed").template_value,
        Some(json!(41))
    );
    task["outputs"] = json!({"nodeIds":["5"]});
    let scope = WorkflowScope::new(&graph, None, Some(&task));
    assert_eq!(scope.output_node_ids, ["5"]);
    assert_eq!(scope.graph.as_object().unwrap().len(), 2);
    assert!(
        scope.image_slots.is_err(),
        "selected LoadImage now needs a role"
    );
    for ids in [
        json!([]),
        json!(["3", "missing"]),
        json!(["3", "3"]),
        json!(["2"]),
        json!([3]),
    ] {
        task["outputs"]["nodeIds"] = ids;
        assert!(effective::resolve(&graph, None, &HashMap::new(), None, Some(&task)).is_err());
    }
}

#[test]
fn profile_never_falls_back_to_fragment_dangling_link_or_cycle() {
    let task = json!({"outputs":{"adapter":"image"},"profile":{"ui":{}}});
    let fragment = json!({"7":{"class_type":"KSampler","inputs":{"steps":7}}});
    let legacy = effective::resolve(&fragment, None, &HashMap::new(), None, None).unwrap();
    assert!(field(&legacy.contract, "steps").exposed);
    for graph in [
        fragment,
        json!({"1":{"class_type":"PreviewImage","inputs":{}}}),
        json!({"1":{"class_type":"NotSaveImage","inputs":{}}}),
        json!({"1":{"class_type":"SaveImage","inputs":{"images":["404",0]}}}),
        json!({"1":{"class_type":"SaveImage","inputs":{"images":["1",0]}}}),
    ] {
        assert!(effective::workbench_controls(&graph, &HashMap::new(), None, Some(&task)).is_err());
        let scope = WorkflowScope::new(&graph, None, Some(&task));
        assert!(scope.ensure_valid().is_err());
        assert!(scope.graph.as_object().unwrap().is_empty());
    }
    let graph = json!({"1":{"class_type":"SaveImage","inputs":{}}});
    let info = json!({"SaveImage":{"output_node":false}});
    assert!(WorkflowScope::new(&graph, Some(&info), Some(&task))
        .ensure_valid()
        .is_err());
}

#[test]
fn custom_terminal_uses_one_online_binding_with_separate_grants() {
    let graph = json!({
        "1":{"class_type":"Params","inputs":{"strength":1}},
        "2":{"class_type":"Render","inputs":{"params":["1",0], "prompt":"scene", "gain":1, "steps":8,
            "filename_prefix":"result", "file_path":"x", "endpoint":"x", "api_key":"x", "options":"{}",
            "undeclared":7, "forced":3, "wrong":"1", "hidden":9, "sampler_name":"euler", "scheduler":"normal"}}
    });
    let info = json!({"Params":{"input":{"optional":{"strength":["FLOAT",{}]}}},
        "Render":{"output_node":true,"output":["IMAGE"],"input":{
            "required":{"prompt":["STRING",{}],"gain":["FLOAT",{"min":0,"max":4}],"steps":["INT",{}],
                "filename_prefix":["STRING"],"file_path":["STRING"],"endpoint":["STRING"],"api_key":["STRING"],
                "options":["STRING"],"forced":["INT",{"forceInput":true}],"wrong":["INT"]},
            "optional":{"sampler_name":[["euler","dpm"]],"scheduler":[["normal","karras"]]},
            "hidden":{"hidden":["INT"]}}}});
    let map = workflow::parse_param_map(r#"{"prompt":"2.prompt","gain":"2.inputs.gain","steps":"2.steps","strength":"1.strength","bad":"2.file_path","scheduler":"2.scheduler","sampler_name":"2.sampler_name"}"#).unwrap();
    let agent = json!({"gain":{"exposure":"locked","max":2},"bad":{"exposure":"advanced"},"scheduler":{"exposure":"advanced"}});
    let task = json!({"outputs":{"nodeIds":["2"]},"profile":{"ui":{"gain":{"editable":true},"strength":{"editable":true},"bad":{"editable":true},"sampler_name":{"editable":true}}}});
    let live = effective::resolve(&graph, Some(&info), &map, Some(&agent), Some(&task)).unwrap();
    let paths: Vec<_> = live.candidates.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(
        paths,
        ["1.strength", "2.gain", "2.prompt", "2.scheduler", "2.steps"]
    );
    let gain = field(&live.contract, "gain");
    assert!(gain.workbench_editable && !gain.exposed && !gain.agent_writable);
    assert_eq!(gain.value_type, "number");
    assert_eq!(gain.schema.as_ref().unwrap()["maximum"], 2.0);
    for name in ["prompt", "steps", "scheduler"] {
        assert!(field(&live.contract, name).exposed);
    }
    for name in ["bad", "sampler_name"] {
        assert!(!field(&live.contract, name).workbench_editable);
    }
    let controls = effective::workbench_controls_with_info(
        &graph,
        &map,
        Some(&agent),
        Some(&task),
        Some(&info),
    )
    .unwrap();
    let policy = ControlPolicy::from_json(Some(&controls)).unwrap();
    let runtime = contract::derive_scoped_contract(
        &graph,
        &live.scope,
        Some(&info),
        Some(&map),
        Some(&policy),
    );
    for i in &live.contract.inputs {
        assert_eq!(
            i.workbench_editable,
            field(&runtime, &i.name).exposed,
            "{}",
            i.name
        );
    }
    assert!(policy.check_value("gain", &json!(3)).is_some());
    assert!(effective::workbench_controls(&graph, &map, Some(&agent), Some(&task)).is_err());
}

fn upload_case() -> (Value, Value, Value) {
    let graph = json!({"1":{"class_type":"ImportPixels","inputs":{"source":"private.png","caption":"x"}},
        "2":{"class_type":"SaveImage","inputs":{"images":["1",0]}}});
    let info = json!({"ImportPixels":{"output":["IMAGE","MASK"],"input":{"optional":{
        "source":[["local.png"],{"image_upload":true}],"caption":["STRING",{}]}}}});
    let task = json!({"operation":"process","inputs":{"image":{"nodePath":"1.source","role":"base"}},"profile":{"ui":{}}});
    (graph, info, task)
}

#[test]
fn confirmed_custom_upload_is_typed_not_exposed_as_a_filename() {
    let (graph, info, mut task) = upload_case();
    for path in ["1.source", "1.inputs.source", "2.images"] {
        task["inputs"]["image"]["nodePath"] = json!(path);
        let live =
            effective::resolve(&graph, Some(&info), &HashMap::new(), None, Some(&task)).unwrap();
        assert!(live.slot_error.is_none());
        let image = field(&live.contract, "image");
        assert!(image.agent_required && image.exposed && image.workbench_editable);
        assert_eq!(image.role.as_deref(), Some("base"));
        assert_eq!(image.value_type, "image");
        assert_eq!(
            workflow::normalize_path(&image.maps_to[0]),
            "1.inputs.source"
        );
        assert!(image.template_value.is_none() && image.schema.is_none());
        assert!(!json!(live.contract).to_string().contains(".png"));
        live.scope
            .ensure_image_targets(&live.param_map, Some(&info), false, 1)
            .unwrap();
        assert!(live
            .scope
            .ensure_image_targets(&live.param_map, None, true, 1)
            .is_err());
        let mut injected = live.scope.graph.into_owned();
        assert_eq!(
            workflow::set_value(
                &mut injected,
                live.param_map.get("image"),
                json!("new.png"),
                "image",
                &mut vec![]
            )
            .len(),
            1
        );
        assert_eq!(injected["1"]["inputs"]["source"], "new.png");
        assert_eq!(injected["2"]["inputs"]["images"], json!(["1", 0]));
    }
    let bounds = workflow::input_bounds(Some(&info), &graph, "1.source").unwrap();
    assert!(workflow::check_input_bounds(&bounds, &json!("uploaded.png"), "image", true).is_none());
    assert!(workflow::check_input_bounds(&bounds, &json!(42), "image", true).is_some());
    assert!(workflow::invalid_option_values(&graph, &info).is_empty());
}

#[test]
fn image_role_is_not_inferred_from_a_string_or_an_overridden_mapping() {
    let (graph, info, mut task) = upload_case();
    let map = workflow::parse_param_map(r#"{"image":"1.source"}"#).unwrap();
    let live = effective::resolve(&graph, Some(&info), &map, None, None).unwrap();
    assert_eq!(live.recommended_operation, "process");
    assert!(live
        .candidates
        .iter()
        .any(|c| c.path == "1.source" && c.value_type == "image"));
    assert!(!field(&live.contract, "image").exposed);
    assert!(live
        .scope
        .ensure_image_targets(&map, Some(&info), true, 1)
        .is_err());
    let bad = workflow::parse_param_map(r#"{"image":"1.caption"}"#).unwrap();
    assert!(live
        .scope
        .ensure_image_targets(&bad, Some(&info), true, 1)
        .is_err());
    let inputs = &task["inputs"];
    assert!(workflow::declared_image_slot_map(Some(inputs), &graph).is_err());
    let mut wrong_index = graph.clone();
    wrong_index["2"]["inputs"]["images"] = json!(["1", 1]);
    let linked = json!({"image":{"role":"base","nodePath":"2.images"}});
    assert!(
        workflow::declared_image_slot_map_with_info(Some(&linked), &wrong_index, Some(&info))
            .is_err()
    );
    for declaration in [
        json!(["STRING"]),
        json!(["INT",{"image_upload":true}]),
        json!(["STRING",{"image_upload":"true"}]),
        json!(["STRING",{"image_upload":true,"forceInput":true}]),
    ] {
        let mut bad_info = info.clone();
        bad_info["ImportPixels"]["input"]["optional"]["source"] = declaration;
        assert!(
            workflow::declared_image_slot_map_with_info(Some(inputs), &graph, Some(&bad_info))
                .is_err()
        );
    }
    let mut bad_info = info.clone();
    bad_info["ImportPixels"]["output"] = json!(["STRING"]);
    assert!(
        workflow::declared_image_slot_map_with_info(Some(inputs), &graph, Some(&bad_info)).is_err()
    );
    task["inputs"]["image"]["role"] = json!(" ");
    assert!(
        effective::workbench_controls_with_info(&graph, &map, None, Some(&task), Some(&info))
            .is_err()
    );
    let spoof = json!({"1":{"class_type":"FakeLoadImage","inputs":{"image":"x"}}});
    assert!(workflow::image_input_paths(&spoof, None).is_empty());
}

#[test]
fn upload_roles_reject_duplicate_targets_missing_slots_and_aliases() {
    let (mut graph, mut info, mut task) = upload_case();
    task["inputs"]["image2"] = json!({"nodePath":"2.images","role":"reference"});
    assert!(workflow::task_image_slots(&graph, Some(&info), Some(&task)).is_err());
    graph["1"]["inputs"]["second"] = json!("aux.png");
    info["ImportPixels"]["input"]["optional"]["second"] =
        json!(["COMBO",{"options":[],"image_upload":true}]);
    // 两个上传控件时，不能猜该连线对应哪一个。
    assert!(workflow::task_image_slots(&graph, Some(&info), Some(&task)).is_err());
    task["inputs"].as_object_mut().unwrap().remove("image2");
    assert!(WorkflowScope::new(&graph, Some(&info), Some(&task))
        .image_slots
        .is_err());
    task["inputs"]["image2"] = json!({"nodePath":"1.second","role":"reference"});
    let map = workflow::parse_param_map(r#"{"alias":"1.source","image2":[]}"#).unwrap();
    let agent = json!({"alias":{"exposure":"advanced"}});
    let live = effective::resolve(&graph, Some(&info), &map, Some(&agent), Some(&task)).unwrap();
    assert!(!field(&live.contract, "alias").exposed);
    assert!(!field(&live.contract, "image2").exposed);
    assert!(live
        .scope
        .ensure_image_targets(&live.param_map, Some(&info), true, 2)
        .is_err());
    let mut paths = live.scope.image_slots.as_ref().unwrap().clone();
    live.scope
        .ensure_image_targets(&paths, Some(&info), false, 2)
        .unwrap();
    paths.insert("image2".into(), vec!["1.inputs.source".into()]);
    assert!(live
        .scope
        .ensure_image_targets(&paths, Some(&info), true, 2)
        .is_err());
}
