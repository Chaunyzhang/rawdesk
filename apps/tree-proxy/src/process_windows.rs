use crate::{
    platform::{checked, owned},
    spool::{RawOutput, FRAGMENT_BYTES},
    tree::TreeOutputStream,
};
use std::{
    io::{self, Read},
    os::windows::io::{AsRawHandle, OwnedHandle},
    process::{Child, ChildStdin, Command, Stdio},
    ptr,
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
};
use windows_sys::Win32::System::{JobObjects::*, Threading::*};

pub fn initialize() -> io::Result<i64> {
    if let Some(name) = std::env::var_os("RAWDESK_GUARDIAN_JOB") {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::System::SystemServices::JOB_OBJECT_QUERY;
        let name: Vec<_> = name.encode_wide().chain([0]).collect();
        let job = owned(unsafe { OpenJobObjectW(JOB_OBJECT_QUERY, 0, name.as_ptr()) })?;
        let mut member = 0;
        checked(unsafe { IsProcessInJob(GetCurrentProcess(), job.as_raw_handle(), &mut member) })?;
        if member != 0 {
            return Err(io::Error::other("proxy did not leave the guardian job"));
        }
    }
    let name: Vec<_> = format!("Local\\RawDesk-tree-{}", std::process::id())
        .encode_utf16()
        .chain([0])
        .collect();
    let job = owned(unsafe { CreateJobObjectW(ptr::null(), name.as_ptr()) })?;
    if unsafe { windows_sys::Win32::Foundation::GetLastError() }
        == windows_sys::Win32::Foundation::ERROR_ALREADY_EXISTS
    {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    checked(unsafe { AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()) })?;
    // This handle belongs to the proxy for its entire lifetime.
    static TREE_JOB: std::sync::OnceLock<OwnedHandle> = std::sync::OnceLock::new();
    TREE_JOB
        .set(job)
        .map_err(|_| io::Error::other("tree job already initialized"))?;
    crate::platform::announce_proxy()?;
    if std::env::var_os("RAWDESK_REPORT_PROXY_PID").is_some() {
        use std::os::windows::io::IntoRawHandle;
        use windows_sys::Win32::System::Console::{GetStdHandle, SetStdHandle, STD_OUTPUT_HANDLE};
        let previous = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
        let null = std::fs::OpenOptions::new().write(true).open("NUL")?;
        checked(unsafe { SetStdHandle(STD_OUTPUT_HANDLE, null.as_raw_handle()) })?;
        // The process standard handle table now owns NUL.
        let _ = null.into_raw_handle();
        drop(owned(previous)?);
    }
    crate::platform::handle_capacity()
}

pub struct Pipes {
    pid: u32,
    child: Mutex<Option<Child>>,
    job: OwnedHandle,
    pub(crate) stdin: Mutex<ChildStdin>,
    pub capture: JoinHandle<io::Result<()>>,
}

fn capture(pipe: &mut impl Read, output: &RawOutput, stream: TreeOutputStream) -> io::Result<()> {
    // Blocking reads must stay outside the spool mutex so the other stream
    // and the acknowledgment path can always make progress.
    let mut input = vec![0; FRAGMENT_BYTES];
    let mut buffer = vec![0; FRAGMENT_BYTES];
    let mut continued = false;
    loop {
        let n = pipe.read(&mut input)?;
        let mut bytes = &input[..n];
        while !bytes.is_empty() {
            output.capture(&mut bytes, &stream, &mut buffer, &mut continued)?;
        }
        output.retry_idle_seal();
        if n == 0 {
            output.capture(&mut bytes, &stream, &mut buffer, &mut continued)?;
            return Ok(());
        }
    }
}

impl Pipes {
    pub fn spawn(cmd: &mut Command, output: Arc<RawOutput>) -> io::Result<Self> {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (mut child, job) = crate::platform::spawn_in_job(cmd, false)?;
        let stdin = Mutex::new(child.stdin.take().unwrap());
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let capture = thread::spawn(move || {
            let result = thread::scope(|scope| {
                let worker =
                    scope.spawn(|| capture(&mut stderr, &output, TreeOutputStream::Stderr));
                let first = capture(&mut stdout, &output, TreeOutputStream::Stdout);
                first.and(
                    worker
                        .join()
                        .map_err(|_| io::Error::other("stderr reader exited"))?,
                )
            });
            result.and(output.finish())
        });
        Ok(Self {
            pid: child.id(),
            child: Mutex::new(Some(child)),
            job,
            stdin,
            capture,
        })
    }
    pub fn pid(&self) -> u32 {
        self.pid
    }
    pub(crate) fn stop_group(&self) -> io::Result<()> {
        let mut owner = self.child.lock().unwrap();
        let child = owner.as_mut().ok_or(io::ErrorKind::NotFound)?;
        if child.try_wait()?.is_some() {
            return Err(io::ErrorKind::NotFound.into());
        }
        checked(unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) })
    }
    pub fn reap_group(&self) -> io::Result<()> {
        let mut owner = self.child.lock().unwrap();
        if let Some(child) = owner.as_mut() {
            checked(unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) })?;
            child.wait()?;
            *owner = None;
        }
        Ok(())
    }
}
