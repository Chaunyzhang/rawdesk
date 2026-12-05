#[path = "../../../packages/process-platform/native/samples.rs"]
pub mod samples;
use std::{io, path::Path};
#[cfg(windows)]
#[path = "platform_windows.rs"]
mod windows;
#[cfg(unix)]
use std::os::fd::AsRawFd;
#[cfg(unix)]
pub use std::os::unix::net::{UnixListener as LocalListener, UnixStream as LocalStream};
#[cfg(windows)]
pub use windows::*;
#[cfg(unix)]
pub type ExitHandle = std::os::fd::OwnedFd;

#[cfg(target_os = "macos")]
pub fn peer_pid(socket: &LocalStream) -> io::Result<i32> {
    let mut pid: libc::pid_t = 0;
    let mut len = size_of_val(&pid) as libc::socklen_t;
    let status = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    if status != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(pid)
}

#[cfg(target_os = "macos")]
pub fn watch_exit(pid: i32) -> io::Result<std::os::fd::OwnedFd> {
    use std::os::fd::{FromRawFd, OwnedFd};
    let fd = unsafe { libc::kqueue() };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let queue = unsafe { OwnedFd::from_raw_fd(fd) };
    let event = libc::kevent {
        ident: pid as _,
        filter: libc::EVFILT_PROC,
        flags: libc::EV_ADD | libc::EV_ONESHOT,
        fflags: libc::NOTE_EXIT,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    if unsafe { libc::kevent(fd, &event, 1, std::ptr::null_mut(), 0, std::ptr::null()) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(queue)
}

#[cfg(unix)]
pub fn exited(exit: &std::os::fd::OwnedFd, timeout: i32) -> io::Result<bool> {
    let mut poll = libc::pollfd {
        fd: exit.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        let count = unsafe { libc::poll(&mut poll, 1, timeout) };
        if count >= 0 {
            return Ok(count > 0);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(target_os = "linux")]
pub fn peer_pid(socket: &LocalStream) -> io::Result<i32> {
    let mut cred = unsafe { std::mem::zeroed::<libc::ucred>() };
    let mut len = size_of_val(&cred) as libc::socklen_t;
    let status = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if status < 0 {
        return Err(io::Error::last_os_error());
    }
    if cred.uid != unsafe { libc::geteuid() } || cred.pid <= 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(cred.pid)
}

#[cfg(target_os = "linux")]
pub fn watch_exit(pid: i32) -> io::Result<ExitHandle> {
    use std::os::fd::FromRawFd;
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { ExitHandle::from_raw_fd(fd as i32) })
}

#[cfg(unix)]
pub fn terminate(_pid: i32, _handle: &ExitHandle) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::kill(_pid, libc::SIGTERM) };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            _handle.as_raw_fd(),
            libc::SIGTERM,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if result < 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ESRCH) {
            return Err(err);
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn configure_nofile() -> io::Result<i64> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let target = samples::linux_nofile_target(limit.rlim_max);
    if limit.rlim_cur != target {
        limit.rlim_cur = target;
        unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) };
        if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    // If raising the limit was refused, report only the effective value.
    if limit.rlim_cur > (1_u64 << 53) - 1 {
        return Err(io::Error::other("nofile not representable"));
    }
    Ok(limit.rlim_cur as i64)
}

#[cfg(target_os = "linux")]
pub fn boot_id() -> io::Result<String> {
    Ok(std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?
        .trim()
        .to_owned())
}
#[cfg(target_os = "macos")]
pub fn boot_id() -> io::Result<String> {
    let out = std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "kern.bootsessionuuid"])
        .output()?;
    if !out.status.success() {
        return Err(io::Error::other("boot identity unavailable"));
    }
    Ok(String::from_utf8(out.stdout)
        .map_err(io::Error::other)?
        .trim()
        .into())
}

#[path = "sha256.rs"]
mod sha256;
pub use sha256::digest as file_digest;
pub fn executable_digest(file: &Path) -> io::Result<String> {
    sha256::digest(std::fs::File::open(file)?)
}

pub fn announce_proxy() -> io::Result<()> {
    use std::io::Write;
    if std::env::var_os("RAWDESK_REPORT_PROXY_PID").is_some() {
        writeln!(io::stdout().lock(), "{}", std::process::id())?;
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn pipe_name(path: &Path) -> io::Result<String> {
    // The on-disk namespace also holds the ready marker. Only transport names
    // are translated. services/s.sock and e-*.sock follow platformLayout.
    let mut parts: Vec<&str> = Vec::new();
    for part in path.iter().rev() {
        let part = part.to_str().ok_or(io::ErrorKind::InvalidInput)?;
        if let Some(id) = part.strip_prefix("rd-S-") {
            if parts.is_empty() {
                break;
            }
            parts.reverse();
            let name = if parts.len() == 1 {
                parts[0]
                    .strip_suffix(".sock")
                    .unwrap_or(parts[0])
                    .to_owned()
            } else {
                parts.join("!")
            };
            return Ok(format!(r"\\.\pipe\rawdesk-S-{id}-{name}"));
        }
        if !part
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        {
            break;
        }
        parts.push(part);
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "missing instance pipe namespace",
    ))
}

// A competing client can take an available pipe between wait and open.
// All attempts share one deadline, including spurious availability notifications.
#[cfg(any(windows, test))]
fn connect_when_available<T>(
    mut open: impl FnMut() -> io::Result<T>,
    busy_code: i32,
    mut remaining: impl FnMut() -> Option<u32>,
    mut wait: impl FnMut(u32) -> io::Result<()>,
) -> io::Result<T> {
    loop {
        match open() {
            Err(error) if error.raw_os_error() == Some(busy_code) => {
                wait(remaining().ok_or(io::ErrorKind::TimedOut)?)?;
            }
            result => return result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_platform_identity_snapshot_fields() {
        let stat = b"42 (worker ) with spaces) S 1 42 0 0 0 0 0 0 0 0 0 0 0 0 0 0 3 0 250 0 8";
        let identity =
            samples::linux_identity(42, stat, 100, 4096, false, || panic!("snapshot sampled fd"))
                .unwrap();
        assert_eq!(
            identity,
            serde_json::json!({"pid":42,"parentPid":1,"processGroupId":42,"startedAtUnixMicros":2_500_001,"rssBytes":32768})
        );
        let usage = samples::linux_identity(42, stat, 100, 4096, true, || None).unwrap();
        assert_eq!(
            usage["startedAtUnixMicros"],
            identity["startedAtUnixMicros"]
        );
        assert_eq!(usage["threads"], 3);
        assert_eq!(usage.get("fileDescriptors"), Some(&serde_json::Value::Null));
        assert_eq!(usage["rssBytes"], 32768);
        assert_eq!(samples::windows_start(0), None);
        assert_eq!(samples::windows_start(116_444_736_000_000_010), Some(1));
        assert_eq!(samples::linux_nofile_target(u64::MAX), 1_048_576);
        assert_eq!(samples::linux_nofile_target(2048), 2048);
    }

    #[test]
    fn native_platform_identity_pipe_reconnect() -> io::Result<()> {
        let namespace = Path::new("rd-S-1-5-21-123-aaaaaaaaaaaaaaaaaaaa");
        assert_eq!(
            pipe_name(&namespace.join("s.sock"))?,
            r"\\.\pipe\rawdesk-S-1-5-21-123-aaaaaaaaaaaaaaaaaaaa-s"
        );
        assert_eq!(
            pipe_name(&namespace.join("launch").join("register.sock"))?,
            r"\\.\pipe\rawdesk-S-1-5-21-123-aaaaaaaaaaaaaaaaaaaa-launch!register.sock"
        );
        assert!(pipe_name(Path::new("unscoped/launch/control.sock")).is_err());
        let mut opens = [Err(io::Error::from_raw_os_error(231)), Ok(42)].into_iter();
        let mut waits = Vec::new();
        assert_eq!(
            connect_when_available(
                || opens.next().unwrap(),
                231,
                || Some(17),
                |ms| {
                    waits.push(ms);
                    Ok(())
                }
            )?,
            42
        );
        assert_eq!(waits, [17]);
        let expired = connect_when_available::<()>(
            || Err(io::Error::from_raw_os_error(231)),
            231,
            || None,
            |_| panic!("expired"),
        );
        assert_eq!(expired.unwrap_err().kind(), io::ErrorKind::TimedOut);
        Ok(())
    }

    #[test]
    fn native_platform_identity_hash_padding_and_interrupted_read() -> io::Result<()> {
        use std::io::Read;
        struct InterruptOnce<R>(bool, R);
        impl<R: Read> Read for InterruptOnce<R> {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                if std::mem::take(&mut self.0) {
                    return Err(io::ErrorKind::Interrupted.into());
                }
                self.1.read(buffer)
            }
        }
        for (length, expected) in [
            (
                0,
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            ),
            (
                55,
                "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318",
            ),
            (
                56,
                "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a",
            ),
            (
                64,
                "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb",
            ),
        ] {
            let bytes = vec![b'a'; length];
            assert_eq!(
                file_digest(InterruptOnce(true, bytes.as_slice()))?,
                expected
            );
        }
        Ok(())
    }

    #[test]
    fn native_platform_identity() -> io::Result<()> {
        let me = std::process::id() as i32;
        let handle = watch_exit(me)?;
        assert!(!exited(&handle, 0)?);
        assert_eq!(
            sha256::digest("abc".as_bytes())?,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        Ok(())
    }
}
