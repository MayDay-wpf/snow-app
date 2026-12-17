//! 只使用内联图，baseUrl 为 None，不访问节点服务。
use super::describe_comfyui_workflow;
use serde_json::{json, Value};

#[test]
fn execution_plan_distinguishes_automatic_roots_from_available_outputs() {
    let graph = json!({
        "1":{"class_type":"KSampler","inputs":{"steps":25,"seed":0}},
        "2":{"class_type":"SaveImage","inputs":{"images":["1",0]}},
        "3":{"class_type":"PreviewImage","inputs":{"images":["4",0]}},
        "4":{"class_type":"KSampler","inputs":{"steps":8}},
        "5":{"class_type":"KSampler","inputs":{"steps":9}}
    });
    for (outputs, expected) in [(json!({}), "2"), (json!({"nodeIds":["3"]}), "3")] {
        let task = json!({"profile":{"ui":{}},"outputs":outputs});
        let text = futures::executor::block_on(describe_comfyui_workflow(
            graph.to_string(),
            None,
            None,
            None,
            Some(task.to_string()),
        ))
        .unwrap();
        let payload: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            payload["executionPlan"],
            json!({"activeNodeCount":2,"totalNodeCount":5,"outputNodeIds":[expected]})
        );
        assert_eq!(payload["outputNodes"].as_array().unwrap().len(), 2);
        assert_eq!(payload["nodeCount"], 5);
        assert_eq!(
            payload["workflowHash"],
            snow_mcp::comfyui::profile::workflow_hash(&graph)
        );
    }
}
