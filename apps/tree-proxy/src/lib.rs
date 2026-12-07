//! Stage-1 native pipe owner. The supervisor supplies verified connection bindings;
//! the SDK and the surviving process identity are owned outside the wire codec.
pub mod control;
mod delivery_timing;
pub mod platform;
#[cfg(unix)]
pub mod process;
#[cfg(windows)]
#[path = "process_windows.rs"]
pub mod process;
pub mod spool;

pub use rawdesk_contracts::{base, tree};
use std::io;

fn invalid(reason: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason.into())
}

pub fn same_tree(a: &tree::TreeRef, b: &tree::TreeRef) -> bool {
    a.tree_id == b.tree_id && a.tree_generation == b.tree_generation && a.launch_id == b.launch_id
}

fn slot(consumer: &tree::Consumer) -> usize {
    match consumer {
        tree::Consumer::Engine => 0,
        tree::Consumer::DriverHost => 1,
        tree::Consumer::Archive => 2,
    }
}
