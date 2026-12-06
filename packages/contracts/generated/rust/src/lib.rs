//! Wire contracts. Each module includes its quicktype output directly.
#[path = "../../base/types.rs"]
pub mod base;
#[path = "../../devices/types.rs"]
pub mod devices;
#[path = "../../update/types.rs"]
pub mod update;
#[path = "../../round/types.rs"]
pub mod round;
#[path = "../../tree/types.rs"]
pub mod tree;
#[path = "../../driver/types.rs"]
pub mod driver;
#[path = "../../owner/types.rs"]
pub mod owner;
#[path = "../../work/types.rs"]
pub mod work;
#[path = "../../original/types.rs"]
pub mod original;
#[path = "../../approval/types.rs"]
pub mod approval;
#[path = "../../intervention/types.rs"]
pub mod intervention;
#[path = "../../organization/types.rs"]
pub mod organization;
#[path = "../../harness/types.rs"]
pub mod harness;
#[path = "../../collaboration/types.rs"]
pub mod collaboration;
#[path = "../../accounting/types.rs"]
pub mod accounting;

/// Both endpoints come from the authenticated link; the engine launch comes from
/// the supervisor registration. Vendor connection generations are independent.
pub struct AuthenticatedRoundLink<'a> {
    pub local: &'a base::InstanceAddress,
    pub peer: &'a base::InstanceAddress,
    pub engine_launch_id: &'a str,
    pub connection_generation: i64,
}

// quicktype emits a module-local copy of each referenced schema definition.
macro_rules! check_headers {
    ($($group:ident),+) => {$(
        impl $group::FrameHeader {
            pub fn check_inbound(&self, link: &AuthenticatedRoundLink<'_>) -> Result<(), base::ErrorCode> {
                if self.request_id.is_empty() {
                    return Err(base::ErrorCode::InvalidArgument);
                }
                if self.protocol_major != 1 {
                    return Err(base::ErrorCode::ProtocolUnsupported);
                }
                if self.sender.device_id != link.peer.device_id
                    || self.sender.instance_id != link.peer.instance_id
                    || self.receiver.device_id != link.local.device_id
                    || self.receiver.instance_id != link.local.instance_id
                {
                    return Err(base::ErrorCode::InstanceMismatch);
                }
                if self.engine_launch_id != link.engine_launch_id
                    || self.connection_generation != link.connection_generation
                {
                    return Err(base::ErrorCode::WriteConflict);
                }
                Ok(())
            }
        }
    )+};
}

check_headers!(round, tree, driver, harness);

#[cfg(test)]
#[path = "../../../test/stage-2/task-6/frames.rs"]
mod harness_frames;

#[cfg(test)]
#[path = "../../../test/stage-3/task-1a/wire.rs"]
mod peer_contracts;

#[cfg(test)]
#[path = "../../../test/stage-3/task-1b/wire.rs"]
mod stage3_task_1b;

#[cfg(test)]
#[path = "../../../test/stage-3/task-i13/settings.rs"]
mod owner_settings;
