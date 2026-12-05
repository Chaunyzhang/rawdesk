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

#[cfg(test)]
mod tests {
    use super::*;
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
