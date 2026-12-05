// Native Linux and Windows launcher. macOS packages keep their launchd launcher.c.
use std::{
    env,
    fs::{self, File},
    io,
    path::{Path, PathBuf},
    process::{Command, ExitCode},
};
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "INSTANCE_MISMATCH")
}
fn selected(root: &Path) -> io::Result<PathBuf> {
    let pointer = root.join("current");
    #[cfg(windows)]
    let target = PathBuf::from(fs::read_to_string(pointer)?);
    #[cfg(unix)]
    let target = fs::read_link(pointer)?;
    if target.parent() != Some(Path::new("versions")) {
        return Err(invalid());
    }
    let directory = root.join(&target);
    if directory.canonicalize()? != directory {
        return Err(invalid());
    }
    Ok(directory)
}
#[cfg(unix)]
fn run(command: &mut Command, lock: Option<File>) -> io::Result<ExitCode> {
    use std::os::{fd::AsRawFd, unix::process::CommandExt};
    if let Some(ref file) = lock {
        let fd = file.as_raw_fd();
        if unsafe { libc::fcntl(fd, libc::F_SETFD, 0) } < 0 {
            return Err(io::Error::last_os_error());
        }
        command.env("RAWDESK_SUPERVISOR_LOCK_FD", fd.to_string());
        #[cfg(target_os = "linux")]
        command.env(
            "RAWDESK_NOFILE",
            rawdesk_tree_proxy::platform::configure_nofile()?.to_string(),
        );
        #[cfg(not(target_os = "linux"))]
        {
            let mut limit = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } < 0 {
                return Err(io::Error::last_os_error());
            }
            limit.rlim_cur = limit.rlim_max;
            unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) };
            if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } < 0 {
                return Err(io::Error::last_os_error());
            }
            command.env("RAWDESK_NOFILE", limit.rlim_cur.to_string());
        }
    }
    Err(command.exec())
}
#[cfg(windows)]
fn run(command: &mut Command, lock: Option<File>) -> io::Result<ExitCode> {
    if lock.is_some() {
        command.env(
            "RAWDESK_HANDLE_CAPACITY",
            rawdesk_tree_proxy::platform::handle_capacity()?.to_string(),
        );
    }
    // Retain the exclusive instance lock until the actual supervisor exits.
    let status = if lock.is_some() {
        // If the fixed launcher is lost, retire the locked guardian too. Its
        // independent tree proxies are explicitly launched with breakaway.
        let (mut child, _job) = rawdesk_tree_proxy::platform::spawn_in_job(command, true)?;
        child.wait()?
    } else {
        command.status()?
    };
    drop(lock);
    Ok(if status.success() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}
// Only ordinary drive paths below MAX_PATH have the same interpretation
// without the verbatim prefix. Keep UNC, long paths and verbatim-only names intact.
#[cfg(any(windows, test))]
fn child_path_units(path: &[u16], suffix_units: usize) -> &[u16] {
    let prefix = [92, 92, 63, 92];
    let Some(drive) = path.strip_prefix(&prefix[..]) else {
        return path;
    };
    let ordinary = matches!(drive, [65..=90 | 97..=122, 58, 92, ..])
        && drive.len() + suffix_units < 260
        && drive
            .split(|c| *c == 92)
            .all(|part| !matches!(part.last(), Some(32 | 46)));
    if ordinary {
        drive
    } else {
        path
    }
}

#[cfg(windows)]
fn child_path(path: &Path, suffix_units: usize) -> PathBuf {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let units: Vec<_> = path.as_os_str().encode_wide().collect();
    std::ffi::OsString::from_wide(child_path_units(&units, suffix_units)).into()
}

#[test]
fn native_platform_identity_launcher_paths() {
    let child = |path: &str, suffix| {
        String::from_utf16(child_path_units(
            &path.encode_utf16().collect::<Vec<_>>(),
            suffix,
        ))
        .unwrap()
    };
    assert_eq!(child(r"\\?\C:\张 Ye\prod", 0), r"C:\张 Ye\prod");
    for path in [r"\\?\UNC\server\share", r"\\?\D:\verbatim."] {
        assert_eq!(child(path, 0), path);
    }
    let long = format!(r"\\?\C:\{}", "x".repeat(257));
    assert_eq!(child(&long, 0), long);
    for suffix in [
        r"\instance-config.json",
        r"\runtime\node.exe",
        r"\bin\rawdesk-tree-proxy.exe",
    ] {
        let last_short = format!(r"\\?\C:\{}", "x".repeat(256 - suffix.len()));
        let first_long = format!("{last_short}x");
        assert_eq!(child(&last_short, suffix.len()), last_short[4..]);
        assert_eq!(child(&first_long, suffix.len()), first_long);
    }
}
fn main() -> io::Result<ExitCode> {
    let mut args = env::args_os().skip(1);
    let instance = args.next().ok_or_else(invalid)?;
    let id = instance
        .to_str()
        .and_then(|x| x.strip_prefix("--instance="))
        .ok_or_else(invalid)?;
    if id.is_empty()
        || !id.as_bytes()[0].is_ascii_alphanumeric()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(invalid());
    }
    let executable = env::current_exe()?.canonicalize()?;
    let bin = executable.parent().ok_or_else(invalid)?;
    let root = bin.parent().ok_or_else(invalid)?;
    if bin.file_name() != Some("bin".as_ref()) || root.file_name() != Some(id.as_ref()) {
        return Err(invalid());
    }
    for key in ["RAWDESK_INSTANCE", "RAWDESK_INSTANCE_ID"] {
        if env::var_os(key).is_some_and(|v| v != id) {
            return Err(invalid());
        }
    }
    if let Some(stated) = env::var_os("RAWDESK_INSTANCE_ROOT") {
        if Path::new(&stated).canonicalize()? != root {
            return Err(invalid());
        }
    }
    let mode = args.next().ok_or_else(invalid)?;
    let guard = if mode == "supervisor" {
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join("supervisor.lock"))?;
        file.try_lock()?;
        Some(file)
    } else {
        None
    };
    let version = selected(root)?;
    #[cfg(windows)]
    let child_root = child_path(root, r"\instance-config.json".len());
    #[cfg(windows)]
    let version = child_path(&version, r"\bin\rawdesk-tree-proxy.exe".len());
    let mut command = if mode == "desktop" {
        Command::new(version.join(if cfg!(windows) {
            "RawDesk.exe"
        } else {
            "rawdesk"
        }))
    } else if mode == "supervisor" || mode == "cli" {
        let runtime = version.join("runtime");
        let node = if cfg!(windows) {
            runtime.join("node.exe")
        } else {
            runtime.join("bin").join("node")
        };
        let mut cmd = Command::new(node);
        cmd.arg(Path::new("bin").join(if mode == "supervisor" {
            "supervisor.js"
        } else {
            "cli.js"
        }));
        cmd
    } else {
        return Err(invalid());
    };
    command.arg(instance.clone());
    if mode == "desktop" {
        #[cfg(windows)]
        let root = &child_root;
        command.arg(format!("--instance-root={}", root.display()));
    }
    for arg in args {
        if arg.to_str().is_some_and(|v| {
            v == "--instance"
                || v.starts_with("--instance=")
                || v == "--instance-root"
                || v.starts_with("--instance-root=")
        }) {
            return Err(invalid());
        }
        command.arg(arg);
    }
    if guard.is_some() {
        let config: serde_json::Value =
            serde_json::from_reader(File::open(root.join("instance-config.json"))?)?;
        if config["address"]["instanceId"].as_str() != Some(id) {
            return Err(invalid());
        }
        let mode = config["mode"].as_str().ok_or_else(invalid)?;
        if !matches!(mode, "company" | "executor") {
            return Err(invalid());
        }
        command.env("RAWDESK_INSTANCE_MODE", mode);
    }
    #[cfg(windows)]
    let root = child_root;
    command
        .current_dir(version)
        .env("RAWDESK_INSTANCE_ID", id)
        .env("RAWDESK_INSTANCE_ROOT", root)
        .env_remove("RAWDESK_SUPERVISOR_LOCK_FD")
        .env_remove("RAWDESK_HANDLE_CAPACITY");
    run(&mut command, guard)
}
