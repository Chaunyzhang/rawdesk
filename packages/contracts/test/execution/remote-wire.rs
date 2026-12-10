use crate::{base, devices, driver, harness, tree, work, AuthenticatedRoundLink};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{from_str, from_value, to_value, Value};

fn round_trip<T: DeserializeOwned + Serialize>(wire: &Value) -> T {
    let decoded: T = from_value(wire.clone()).unwrap();
    assert_eq!(to_value(&decoded).unwrap(), *wire);
    decoded
}

#[test]
fn both_readers_keep_the_original_round_file_version_and_contiguous_position() {
    let samples: Value = from_str(include_str!("remote-wire.json")).unwrap();
    let local = round_trip::<driver::OpenRoundV2>(&samples["localOpen"]);
    assert_eq!(local.permit.binding.execution.instance_id, "studio");
    let remote = round_trip::<harness::RemoteOpenRound>(&samples["remoteOpen"]);
    assert_eq!(remote.launch.tree.launch_id, "launch-3");
    assert_eq!(remote.launch.permit.binding.account_ref, "account-7");
    assert_eq!(remote.launch.permit.binding.round.occupancy_generation, 4);

    let host = base::InstanceAddress { device_id: "desk".into(), instance_id: "studio".into() };
    let executor = base::InstanceAddress { device_id: "worker-box".into(), instance_id: "exec-blue".into() };
    let other = base::InstanceAddress { device_id: "worker-box".into(), instance_id: "exec-green".into() };
    let link = AuthenticatedRoundLink { peer: &host, local: &executor, engine_launch_id: "engine-5", connection_generation: 6 };
    assert!(remote.launch.header.check_inbound(&link).is_ok());
    assert!(matches!(remote.launch.header.check_inbound(&AuthenticatedRoundLink { local: &other, ..link }),
        Err(base::ErrorCode::InstanceMismatch)));

    let write = round_trip::<work::WriteWorkspaceParams>(&samples["write"]["params"]);
    let base = write.base.unwrap();
    assert_eq!(base.identity.file_id, "18446744073709551612");
    assert_eq!(base.version, 7);
    let progress = round_trip::<devices::ChunkProgress>(&samples["chunkProgress"]);
    assert_eq!(progress.missing[0].offset, 3);
    let segment = round_trip::<tree::RemoteStreamSegment>(&samples["segment"]);
    let ack = round_trip::<tree::RemoteArchiveAck>(&samples["archiveAck"]);
    assert_eq!(segment.origin.round.attempt_id, "attempt-8");
    assert_eq!((segment.first, segment.last, ack.contiguous_through, ack.gaps[0].first), (3, 3, 1, 2));
}

#[test]
fn readers_keep_the_open_directory_and_the_receipt_identity_across_reconnect() {
    let samples: Value = from_str(include_str!("remote-wire.json")).unwrap();
    let listing = round_trip::<work::WorkspaceListing>(&samples["listing"]);
    let read = round_trip::<work::WorkspaceFileContents>(&samples["readFile"]);
    assert!(listing.entries.is_empty());
    let revision = listing.revision.unwrap();
    assert_eq!(revision.version, 3);
    assert_eq!(revision.location.holder.instance_id, "exec-blue");
    assert_eq!(revision.commit.unwrap(), "a".repeat(40));
    assert_eq!(listing.directory.file_id, "991");
    assert_eq!(read.parent.file_id, listing.directory.file_id);
    assert_ne!(read.revision.identity.file_id, read.parent.file_id);

    let call = round_trip::<harness::RemoteSessionRpc>(&samples["cliRpc"]);
    let lookup = round_trip::<harness::RemoteSessionRpcLookup>(&samples["rpcLookup"]);
    let missing = round_trip::<harness::RemoteSessionRpcReply>(&samples["missingReply"]);
    assert!(call.token_digest.is_some());
    assert_eq!(call.header.connection_generation, 6);
    assert_eq!(lookup.header.connection_generation, 7);
    assert_eq!(lookup.original_request_id, call.original_request_id);
    assert_eq!(lookup.parameter_digest, call.parameter_digest);
    assert_eq!(missing.header.request_id, lookup.header.request_id);
    assert!(matches!(missing.outcome.state, harness::OutcomeState::NotReceived));
}
