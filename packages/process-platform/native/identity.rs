#[cfg(any(windows, target_os = "linux"))]
use std::path::Path;
// Target-native process and file operations used by the holding device.
use std::{env, io};
#[cfg(windows)]
use std::{
    fs::File,
    io::{Read, Write},
};
#[cfg(target_os = "linux")]
#[path = "linux/identity.rs"]
mod os;
#[cfg(windows)]
#[path = "windows/identity.rs"]
mod os;

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.first().and_then(|s| s.to_str()) {
        #[cfg(unix)]
        Some("--lock-fd") => {
            if unsafe { libc::flock(libc::STDIN_FILENO, libc::LOCK_EX) } < 0 {
                return Err(io::Error::last_os_error().into());
            }
        }
        #[cfg(windows)]
        Some("--lock") if args.len() == 2 => {
            let file = File::options()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&args[1])?;
            file.lock()?;
            io::stdout().write_all(b"1")?;
            io::stdout().flush()?;
            io::stdin().read_to_end(&mut Vec::new())?;
        }
        Some("--boot-id") => println!("{}", rawdesk_tree_proxy::platform::boot_id()?),
        #[cfg(unix)]
        Some("--peer-pid") => {
            use std::os::fd::{AsRawFd, FromRawFd};
            let socket =
                unsafe { std::os::unix::net::UnixStream::from_raw_fd(io::stdin().as_raw_fd()) };
            println!("{}", rawdesk_tree_proxy::platform::peer_pid(&socket)?);
        }
        #[cfg(windows)]
        Some("--peer-pid") => {
            use std::os::windows::io::AsRawHandle;
            let pid = rawdesk_tree_proxy::platform::pipe_peer_pid(io::stdin().as_raw_handle())?;
            println!("{pid}");
        }
        #[cfg(windows)]
        Some("--spawn-proxy") if args.len() >= 2 => {
            use std::{
                os::windows::process::CommandExt,
                process::{Command, Stdio},
            };
            use windows_sys::Win32::System::Threading::{
                CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS,
            };
            Command::new(&args[1])
                .args(&args[2..])
                .stdin(Stdio::null())
                .creation_flags(
                    CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS,
                )
                .spawn()?;
        }
        #[cfg(any(windows, target_os = "linux"))]
        Some("--snapshot") | Some("--usage") => {
            serde_json::to_writer(io::stdout(), &os::snapshot(args[0] == "--usage")?)?
        }
        #[cfg(any(windows, target_os = "linux"))]
        Some("--count") => println!("{}", os::count()?),
        #[cfg(target_os = "linux")]
        Some("--exchange") if args.len() == 3 => {
            os::exchange(Path::new(&args[1]), Path::new(&args[2]))?
        }
        #[cfg(windows)]
        Some("--replace-file") if args.len() == 3 => {
            os::replace_file(Path::new(&args[1]), Path::new(&args[2]))?
        }
        #[cfg(windows)]
        Some("--store") if args.len() == 5 => {
            if let Err(error) = os::store(
                Path::new(&args[1]),
                Path::new(&args[2]),
                Path::new(&args[3]),
                Path::new(&args[4]),
            ) {
                let status = match error {
                    os::StoreError::InvalidSource => 2,
                    os::StoreError::Conflict => 3,
                    os::StoreError::Io(cause) => {
                        eprintln!("{cause}");
                        1
                    }
                };
                std::process::exit(status);
            }
        }
        _ => return Err(io::Error::from(io::ErrorKind::InvalidInput).into()),
    }
    Ok(())
}
