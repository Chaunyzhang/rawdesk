use rawdesk_contracts::{base::InstanceAddress, driver as d, tree as t, AuthenticatedRoundLink};
use serde_json::{to_string, Value};
use std::io::{self, Read};
use std::mem::swap;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let frame: Value = serde_json::from_str(&input)?;
    let local = InstanceAddress {
        device_id: "executor-39".into(),
        instance_id: "dev-copper".into(),
    };
    let peer = InstanceAddress {
        device_id: "engine-17".into(),
        instance_id: "prod-ink".into(),
    };
    let link = AuthenticatedRoundLink {
        local: &local,
        peer: &peer,
        engine_launch_id: "writer-303",
        connection_generation: 11,
    };
    let output = match frame["kind"].as_str() {
        Some("tree.challenge") => {
            let r: t::TreeChallenge = serde_json::from_value(frame)?;
            r.header
                .check_inbound(&link)
                .map_err(|e| format!("{e:?}"))?;
            let mut header = r.header;
            swap(&mut header.sender, &mut header.receiver);
            to_string(&t::TreeIdentityReport {
                kind: t::TreeIdentityReportKind::TreeIdentity,
                header,
                tree: r.tree,
                challenge: r.challenge,
                boot_id: "kernel-boot-41".into(),
                executable_digest: "program-digest".into(),
                proxy: t::ProcessIdentity {
                    pid: 3101,
                    parent_pid: 1,
                    process_group_id: 3101,
                    started_at_unix_micros: 1_789_002_321_654_321,
                },
                agent: Some(t::ProcessIdentity {
                    pid: 3102,
                    parent_pid: 3101,
                    process_group_id: 3101,
                    started_at_unix_micros: 1_789_002_321_654_839,
                }),
                file_descriptor_limit: 4096,
                unconfirmed_bytes: 0,
                active_round: None,
                positions: vec![t::StreamPosition {
                    consumer: t::Consumer::Archive,
                    stream: t::StreamPositionStream::RawOutput,
                    contiguous_through: 4,
                    gaps: vec![t::SequenceGap { first: 5, last: 5 }],
                }],
            })?
        }
        Some("driver.openRound") => {
            let r: d::OpenRound = serde_json::from_value(frame)?;
            r.header
                .check_inbound(&link)
                .map_err(|e| format!("{e:?}"))?;
            let mut header = r.header;
            swap(&mut header.sender, &mut header.receiver);
            let binding = r.permit.binding;
            to_string(&d::RoundOpened {
                kind: d::RoundOpenedKind::DriverRoundOpened,
                header,
                tree: r.tree,
                target: d::VendorRoundRef {
                    round: binding.round,
                    vendor_session_id: "vendor-session-83".into(),
                    vendor_connection_generation: 19,
                    vendor_round_id: Some("vendor-round-71".into()),
                },
                actual_settings_version: binding.settings_version,
                actual_driver_version: binding.driver_version,
                actual_model: binding.model,
                actual_account_ref: binding.account_ref,
                actual_account_config_version: binding.account_config_version,
                workspace_identity: d::ResolvedWorkspace {
                    workspace: r.workspace,
                    volume_id: "volume-92".into(),
                    file_id: "18446744073709551614".into(),
                },
            })?
        }
        Some("driver.approvalAnswer") => {
            let r: d::ApprovalAnswer = serde_json::from_value(frame)?;
            r.header
                .check_inbound(&link)
                .map_err(|e| format!("{e:?}"))?;
            let mut header = r.header;
            swap(&mut header.sender, &mut header.receiver);
            to_string(&d::VendorReply {
                kind: d::VendorReplyKind::DriverVendorReply,
                header,
                target: r.target,
                vendor_request_id: r.vendor_request_id,
                outcome: d::Outcome::Acknowledged,
                source_ref: "answer-evidence-29".into(),
            })?
        }
        _ => return Err("unexpected sample kind".into()),
    };
    println!("{output}");
    Ok(())
}
