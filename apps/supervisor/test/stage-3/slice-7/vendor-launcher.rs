// A registered Windows account needs an executable for both probes and stdio sessions.
use std::{env, process::{Command, ExitCode}};

fn main() -> ExitCode {
    let script = env::current_exe().unwrap().with_extension("cjs");
    match Command::new(env!("RAWDESK_FIXTURE_NODE")).arg(script).args(env::args_os().skip(1)).status() {
        Ok(status) => ExitCode::from(status.code().unwrap_or(1) as u8),
        Err(error) => { eprintln!("{error}"); ExitCode::FAILURE }
    }
}
