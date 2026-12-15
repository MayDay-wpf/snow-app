//! 仅测执行前的范围与角色校验，不连接 ComfyUI。
use super::*;

#[test]
fn execution_rechecks_online_slot_evidence_on_the_selected_graph() {
    let graph = json!({
        "a":{"class_type":"Source","inputs":{"photo":"sample.png"}},
        "b":{"class_type":"Finish","inputs":{"pixels":["a",0]}},
        "c":{"class_type":"LoadImage","inputs":{"image":"unused.png"}},
        "d":{"class_type":"PreviewImage","inputs":{"images":["c",0]}}
    });
    let info = json!({
        "Source":{"input":{"required":{"photo":["STRING",{"image_upload":true}]}},"output":["IMAGE"]},
        "Finish":{"output_node":true,"output":["IMAGE"],"input":{"required":{"pixels":["IMAGE"]}}}
    });
    let mut item = ImageGenModelItem {
        id: "selected".to_owned(),
        task_contract: Some(
            json!({"operation":"process","inputs":{"image":{"role":"base","nodePath":"b.pixels"}},
            "outputs":{"adapter":"image"},"profile":{"label":"test","revision":1,"ui":{},"workflowHash":workflow_hash(&graph)}}),
        ),
        ..Default::default()
    };
    assert!(Execution::resolve(&json!({}), Some(&item), &graph, [1].into_iter()).is_err());
    let exec = Execution::resolve_with_info(
        &json!({}),
        Some(&item),
        &graph,
        [1].into_iter(),
        Some(&info),
    )
    .unwrap();
    assert_eq!(exec.slots["image"], ["a.photo"]);
    assert!(exec.scope(&graph, None).is_err());
    let scope = exec.scope(&graph, Some(&info)).unwrap();
    assert_eq!(scope.output_node_ids, ["b"]);
    assert_eq!(scope.graph.as_object().unwrap().len(), 2);
    scope
        .ensure_image_targets(&exec.slots, Some(&info), false, 1)
        .unwrap();
    let mut stale = info.clone();
    stale["Source"]["output"] = json!(["STRING"]);
    assert!(exec.scope(&graph, Some(&stale)).is_err());
    item.task_contract.as_mut().unwrap()["inputs"]["image"]["nodePath"] = json!("c.image");
    let stale_role = Execution::resolve_with_info(
        &json!({}),
        Some(&item),
        &graph,
        [1].into_iter(),
        Some(&info),
    )
    .and_then(|exec| exec.scope(&graph, Some(&info)));
    assert!(stale_role.is_err());
}
