use serde_json::json;
use uuid::Uuid;
pub fn sample_bookmark_op(
    op_id: Uuid,
    object_id: Uuid,
    seq: i64,
    lamport: i64,
) -> serde_json::Value {
    json!({
        "operationId": op_id,
        "deviceSequence": seq,
        "lamportTimestamp": lamport,
        "objectType": "bookmark",
        "objectId": object_id,
        "operationType": "create",
        "encryptionVersion": 0,
        "payload": { "title": "Example", "url": "https://example.com", "parent": null, "position": "a0" }
    })
}

pub fn assert_quota_decision(a: axum_test::TestResponse, b: axum_test::TestResponse) {
    a.assert_status_ok();
    b.assert_status_ok();
    let mut outcomes = [a.json::<serde_json::Value>(), b.json()];
    outcomes.sort_by_key(|body| body["accepted"].as_array().unwrap().len());
    assert_eq!(
        outcomes[0]["rejected"][0]["reason"], "storage_quota_exceeded",
        "{outcomes:?}"
    );
    assert_eq!(outcomes[1]["accepted"].as_array().unwrap().len(), 1);
    for body in outcomes {
        assert_eq!(body["serverCursor"], 1);
    }
}
