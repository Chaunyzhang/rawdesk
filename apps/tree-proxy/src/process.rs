//! Launch the proxy in its own session via setsid or Node's `detached: true`.
//! A process-group leader in the supervisor's session cannot call setsid.
//! Call initialize in the newly exec'd proxy, before starting its workers.
//! The CLI is in its own process group inside that session.
#[cfg(target_os = "linux")]
#[path = "linux_scope.rs"]
mod scope;
use crate::{
    spool::{RawOutput, FRAGMENT_BYTES},
    tree::TreeOutputStream,
};
use std::{
    fs::File,
    io,
    os::{fd::AsRawFd, unix::process::CommandExt},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
};

fn os_result(result: libc::c_int) -> io::Result<()> {
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Whether the child has exited. It stays unreaped, so its PID and PGID cannot be reused.
fn exited(child: &Child) -> io::Result<bool> {
    let mut status = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
    os_result(unsafe {
        libc::waitid(
            libc::P_PID,
            child.id(),
            &mut status,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    })?;
    #[cfg(target_os = "macos")]
    let pid = status.si_pid;
    #[cfg(target_os = "linux")]
    let pid = unsafe { status.si_pid() };
    Ok(pid != 0)
}

pub fn initialize() -> io::Result<i64> {
    // No supervisor stdio should remain open for the lifetime of the tree.
    let null = File::options().read(true).write(true).open("/dev/null")?;
    unsafe {
        if libc::getsid(0) != libc::getpid() {
            os_result(libc::setsid())?;
        }
        crate::platform::announce_proxy()?;
        for fd in [0, 1, 2] {
            os_result(libc::dup2(null.as_raw_fd(), fd))?;
        }
        #[cfg(target_os = "linux")]
        return crate::platform::configure_nofile();
        #[cfg(not(target_os = "linux"))]
        {
            let mut limit = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            os_result(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit))?;
            let target = limit.rlim_max;
            #[cfg(target_os = "macos")]
            let target = {
                let mut max: libc::c_int = 0;
                let mut size = size_of_val(&max);
                os_result(libc::sysctlbyname(
                    c"kern.maxfilesperproc".as_ptr(),
                    (&mut max as *mut libc::c_int).cast(),
                    &mut size,
                    std::ptr::null_mut(),
                    0,
                ))?;
                target.min(max as libc::rlim_t)
            };
            if limit.rlim_cur < target {
                limit.rlim_cur = target;
                // Even if raising it was refused, the supervisor needs the effective limit.
                libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
            }
            os_result(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit))?;
            Ok(limit.rlim_cur as i64)
        }
    }
}

pub struct Pipes {
    #[cfg(target_os = "linux")]
    group: scope::VendorGroup,
    pid: u32,
    child: Mutex<Option<Child>>,
    pub(crate) stdin: Mutex<ChildStdin>,
    pub capture: JoinHandle<io::Result<()>>,
}

impl Pipes {
    /// command contains the holding device's resolved cwd, executable and per-session env.
    pub fn spawn(command: &mut Command, output: Arc<RawOutput>) -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        let group = scope::VendorGroup::prepare(command)?;
        let mut child = command
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let capture = thread::spawn(move || {
            let result = (|| {
                let mut pipes = [stdout.as_raw_fd(), stderr.as_raw_fd()].map(|fd| libc::pollfd {
                    fd,
                    events: libc::POLLIN,
                    revents: 0,
                });
                let mut buf = vec![0; FRAGMENT_BYTES];
                let mut continued = [false; 2];
                let mut pending_tail = false;
                while pipes.iter().any(|p| p.fd >= 0) {
                    let ready = unsafe {
                        libc::poll(pipes.as_mut_ptr(), 2, if pending_tail { 250 } else { -1 })
                    };
                    if ready == -1 {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        return Err(err);
                    }
                    if ready == 0 {
                        pending_tail = output.retry_idle_seal();
                        continue;
                    }
                    pending_tail = true;
                    for (i, p) in pipes.iter_mut().enumerate().filter(|(_, p)| p.revents != 0) {
                        let open = if i == 0 {
                            output.capture(
                                &mut stdout,
                                &TreeOutputStream::Stdout,
                                &mut buf,
                                &mut continued[i],
                            )?
                        } else {
                            output.capture(
                                &mut stderr,
                                &TreeOutputStream::Stderr,
                                &mut buf,
                                &mut continued[i],
                            )?
                        };
                        if !open {
                            p.fd = -1;
                        }
                    }
                }
                Ok(())
            })();
            let sealed = output.finish();
            result.and(sealed)
        });
        Ok(Self {
            #[cfg(target_os = "linux")]
            group,
            pid: child.id(),
            child: Mutex::new(Some(child)),
            stdin: Mutex::new(stdin),
            capture,
        })
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn verify_membership(&self) -> io::Result<()> {
        self.group.verify(self.pid)
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// A live unreaped child pins its PID. Acknowledges only the kernel's signal result.
    pub(crate) fn stop_group(&self) -> io::Result<()> {
        let child = self.child.lock().unwrap();
        let child = child.as_ref().ok_or(io::ErrorKind::NotFound)?;
        // Leave an exited leader unreaped until group teardown so its PGID cannot be reused.
        if exited(child)? {
            return Err(io::ErrorKind::NotFound.into());
        }
        #[cfg(target_os = "linux")]
        {
            self.group.verify(child.id())?;
            self.group.interrupt()
        }
        #[cfg(target_os = "macos")]
        os_result(unsafe { libc::kill(-(child.id() as i32), libc::SIGINT) })
    }

    pub fn reap_group(&self) -> io::Result<()> {
        let mut owner = self.child.lock().unwrap();
        if let Some(child) = owner.as_mut() {
            #[cfg(target_os = "linux")]
            {
                if child.try_wait()?.is_none() {
                    self.group.verify(child.id())?;
                }
                self.group.kill()?;
            }
            // macOS answers EPERM, not ESRCH, when the group's only member is the exited, unreaped leader.
            #[cfg(target_os = "macos")]
            if let Err(error) =
                os_result(unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) })
            {
                let gone = match error.raw_os_error() {
                    Some(libc::ESRCH) => true,
                    Some(libc::EPERM) => exited(child)?,
                    _ => false,
                };
                if !gone {
                    return Err(error);
                }
            }
            child.wait()?;
            *owner = None;
        }
        Ok(())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use crate::{
        spool::{InstanceConfig, Spool},
        tree::TreeRef,
    };

    /// The vendor exits by itself before release. Its leader stays unreaped as the group's only member,
    /// and macOS refuses the group signal with EPERM. Release still reaps the leader and ends the group.
    #[test]
    fn releases_a_group_whose_leader_already_exited() -> io::Result<()> {
        let dir = std::env::temp_dir().join(format!("rawdesk-reap-{}", std::process::id()));
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(dir.clone());
        let tree = TreeRef {
            launch_id: "launch".into(),
            tree_generation: 1,
            tree_id: "tree".into(),
        };
        let output = Arc::new(RawOutput::new(Spool::open(
            &dir,
            tree,
            &InstanceConfig::default(),
        )?));
        let pipes = Pipes::spawn(Command::new("/bin/sh").args(["-c", "exit 0"]), output)?;
        let pid = pipes.pid();
        // Wait for the leader's exit and leave it unreaped.
        let mut status = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
        os_result(unsafe {
            libc::waitid(libc::P_PID, pid, &mut status, libc::WEXITED | libc::WNOWAIT)
        })?;
        let refused = os_result(unsafe { libc::kill(-(pid as i32), libc::SIGKILL) }).unwrap_err();
        assert_eq!(refused.raw_os_error(), Some(libc::EPERM));
        pipes.reap_group()?;
        assert!(pipes.child.lock().unwrap().is_none());
        let reaped = os_result(unsafe {
            libc::waitid(libc::P_PID, pid, &mut status, libc::WEXITED | libc::WNOHANG)
        })
        .unwrap_err();
        assert_eq!(reaped.raw_os_error(), Some(libc::ECHILD));
        let Pipes { capture, .. } = pipes;
        capture.join().unwrap()
    }
}
