use crate::{devices::PairParams, update::SignedPlatformBuild};
use serde_json::{json, to_value, from_value, Value};

#[test]
fn stage3_pair_and_install_wire_keeps_signed_fields() {
    let instance = json!({"deviceId": "A", "instanceId": "alpha"});
    let company = json!({"deviceId": "A", "instanceId": "alpha", "companyId": "studio"});
    let subject = json!({"peer": {"address": {"deviceId": "B", "instanceId": "beta"},
        "mode": "company", "companyId": "studio", "fingerprint": "a".repeat(64)}, "connectionGeneration": 2});
    for issuer in [json!({"company": company}), json!({"kind": "device", "device": instance})] {
        let mut challenge = json!({"challengeId": "nonce", "controlId": "desk", "expiresAtMs": 90,
            "request": {"operation": "devices.pair", "operationDigest": "c".repeat(64), "targetId": "peer", "targetVersion": 0}});
        challenge.as_object_mut().unwrap().extend(issuer.as_object().unwrap().clone());
        let params = json!({"subject": subject, "pairingId": "session", "proof": {"challenge": challenge, "signature": "fixture"}});
        let decoded: PairParams = from_value(params.clone()).unwrap();
        assert_eq!(to_value(decoded).unwrap(), params);
    }

    let fixture: Value = serde_json::from_str(include_str!("../../../../../fixtures/upgrades/manifest-signatures.json")).unwrap();
    let original = &fixture["build"];
    let decoded: SignedPlatformBuild = from_value(original.clone()).unwrap();
    assert_eq!(to_value(decoded).unwrap(), *original);
    for platform in ["win32", "linux"] {
        let mut candidate = original.clone();
        candidate["manifest"]["platform"] = json!(platform);
        candidate["manifest"]["artifactDigestFormat"] = json!("portable-v2");
        candidate["manifest"]["executablePaths"] = json!(["bin/工具"]);
        let decoded: SignedPlatformBuild = from_value(candidate.clone()).unwrap();
        assert_eq!(to_value(decoded).unwrap(), candidate);
    }
}

#[test]
fn stage3_overlapping_operation_variants_preserve_wire_fields() {
    use crate::devices::{AssignmentReadTarget, DeliverAssignmentParams, MailDeliveryLookup};
    let company = json!({"deviceId": "A", "instanceId": "a", "companyId": "studio"});
    let role = json!({"deviceId": "A", "instanceId": "a", "companyId": "studio", "roleId": "editor"});
    for target in [company.clone(), role] {
        let decoded: AssignmentReadTarget = from_value(target.clone()).unwrap();
        assert_eq!(to_value(decoded).unwrap(), target);
    }
    for lookup in [json!({"commandId": "cmd"}), json!({"conversationId": "chat"}),
        json!({"commandId": "cmd", "source": company, "sourceGeneration": 3})] {
        let decoded: MailDeliveryLookup = from_value(lookup.clone()).unwrap();
        assert_eq!(to_value(decoded).unwrap(), lookup);
    }
    let legacy = json!({"assignmentId": "a", "messageId": "m", "body": "done", "artifacts": []});
    let mut versioned = legacy.clone();
    versioned["stateVersion"] = json!(2);
    for delivery in [legacy, versioned] {
        let decoded: DeliverAssignmentParams = from_value(delivery.clone()).unwrap();
        assert_eq!(to_value(decoded).unwrap(), delivery);
    }
}
