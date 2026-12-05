// The transient systemd scope survives a guardian restart. Its delegated
// vendor subgroup supplies a kernel boundary even when a tool calls setsid.
use std::{
    fs::{self, File},
    io,
    os::{fd::AsRawFd, unix::process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
};
fn membership(pid: u32) -> io::Result<PathBuf> {
    let text = fs::read_to_string(format!("/proc/{pid}/cgroup"))?;
    let group = text
        .lines()
        .find_map(|line| line.strip_prefix("0::/"))
        .ok_or_else(|| io::Error::other("cgroup v2 required"))?;
    Ok(Path::new("/sys/fs/cgroup").join(group))
}
pub struct VendorGroup(PathBuf);
impl VendorGroup {
    pub fn prepare(command: &mut Command) -> io::Result<Self> {
        let scope = membership(std::process::id())?;
        let name = scope.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if !name.starts_with("rawdesk-tree-") || !name.ends_with(".scope") {
            return Err(io::Error::other("proxy outside its transient scope"));
        }
        let path = scope.join("vendor");
        fs::create_dir(&path)?;
        let group = Self(path);
        let member = File::options()
            .write(true)
            .open(group.0.join("cgroup.procs"))?;
        unsafe {
            command.pre_exec(move || {
                if libc::write(member.as_raw_fd(), b"0".as_ptr().cast(), 1) != 1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Ok(group)
    }
    pub fn verify(&self, pid: u32) -> io::Result<()> {
        if !membership(pid)?.starts_with(&self.0) {
            return Err(io::Error::other("unconfirmed vendor cgroup"));
        }
        Ok(())
    }
    pub fn interrupt(&self) -> io::Result<()> {
        let mut groups = vec![self.0.clone()];
        while let Some(group) = groups.pop() {
            for entry in fs::read_dir(&group)? {
                let entry = entry?;
                if entry.file_type()?.is_dir() {
                    groups.push(entry.path());
                }
            }
            for line in fs::read_to_string(group.join("cgroup.procs"))?.lines() {
                let pid: i32 = line.parse().map_err(io::Error::other)?;
                let result = (|| {
                    let handle = crate::platform::watch_exit(pid)?;
                    if !membership(pid as u32)?.starts_with(&self.0) {
                        // The enumerated PID exited or moved before we pinned it.
                        return Ok(());
                    }
                    if unsafe {
                        libc::syscall(
                            libc::SYS_pidfd_send_signal,
                            handle.as_raw_fd(),
                            libc::SIGINT,
                            std::ptr::null::<libc::siginfo_t>(),
                            0,
                        )
                    } < 0
                    {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                })();
                if let Err(err) = result {
                    if !matches!(err.raw_os_error(), Some(libc::ESRCH | libc::ENOENT)) {
                        return Err(err);
                    }
                }
            }
        }
        Ok(())
    }
    pub fn kill(&self) -> io::Result<()> {
        fs::write(self.0.join("cgroup.kill"), b"1")
    }
}
impl Drop for VendorGroup {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}
