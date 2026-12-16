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

pub async fn ordered_tombstones(server: &axum_test::TestServer) {
    let email = "order@example.com";
    crate::storage::register(server, email).await;
    let (_, token) = crate::storage::register_device(server, email, "Laptop").await;
    let (first, second) = (Uuid::now_v7(), Uuid::now_v7());
    let op = |object, seq, kind: &str| {
        let mut value = sample_bookmark_op(Uuid::now_v7(), object, seq, seq);
        value["operationType"] = json!(kind);
        value
    };
    for ops in [
        vec![
            op(first, 1, "create"),
            op(second, 2, "create"),
            op(first, 3, "delete"),
        ],
        vec![
            op(first, 4, "restore"),
            op(first, 5, "delete"),
            op(second, 6, "delete"),
            op(second, 7, "restore"),
        ],
    ] {
        let reply = server
            .post("/api/xenon/v1/sync/operations")
            .add_header("x-protocol-version", "1")
            .authorization_bearer(&token)
            .json(&json!({"operations":ops}))
            .await;
        reply.assert_status_ok();
        assert_eq!(
            reply.json::<serde_json::Value>()["accepted"]
                .as_array()
                .unwrap()
                .len(),
            ops.len()
        );
    }
    let view = server
        .get("/api/xenon/v1/sync/snapshot")
        .authorization_bearer(&token)
        .await
        .json::<serde_json::Value>();
    assert_eq!(
        view["tombstones"],
        json!([{"objectId":first,"objectType":"bookmark"}])
    );
    assert_eq!(view["objects"][0]["objectId"], json!(second));
}

/// Downloads twice so the server records the ack (docs/protocol.md §4.4),
/// like `sync_device` in `compaction_flow.rs`.
pub async fn sync_device(server: &axum_test::TestServer, token: &str) {
    let res = server
        .get("/api/xenon/v1/sync/changes?cursor=0")
        .authorization_bearer(token)
        .await;
    res.assert_status_ok();
    let body: serde_json::Value = res.json();
    let next_cursor = body["nextCursor"].as_i64().unwrap();
    server
        .get(&format!("/api/xenon/v1/sync/changes?cursor={next_cursor}"))
        .authorization_bearer(token)
        .await
        .assert_status_ok();
}
