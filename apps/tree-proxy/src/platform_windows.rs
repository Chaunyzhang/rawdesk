use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    net::Shutdown,
    os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr,
    sync::{Arc, Mutex},
};
use windows_sys::Win32::{
    Foundation::{
        ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS, ERROR_BROKEN_PIPE, ERROR_IO_PENDING,
        ERROR_NOT_FOUND, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG},
    Storage::FileSystem::{
        ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
        PIPE_ACCESS_DUPLEX,
    },
    System::{
        Pipes::*,
        Threading::*,
        IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
    },
};

pub fn checked(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
pub fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

pub fn random(buf: &mut [u8]) -> io::Result<()> {
    let status = unsafe {
        BCryptGenRandom(
            ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(io::Error::other(format!("BCryptGenRandom {status:x}")));
    }
    Ok(())
}
#[link(name = "ntdll")]
extern "system" {
    fn NtQuerySystemInformation(class: u32, info: *mut u8, size: u32, returned: *mut u32) -> i32;
}
pub fn boot_id() -> io::Result<String> {
    // SystemBootEnvironmentInformation begins with the boot instance GUID.
    let mut info = [0u64; 4];
    let status =
        unsafe { NtQuerySystemInformation(90, info.as_mut_ptr().cast(), 32, ptr::null_mut()) };
    if status < 0 {
        return Err(io::Error::other(format!("boot identity {status:x}")));
    }
    Ok(info[..2]
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .map(|b| format!("{b:02x}"))
        .collect())
}

pub type ExitHandle = OwnedHandle;
pub fn watch_exit(pid: i32) -> io::Result<ExitHandle> {
    owned(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid as u32) })
}
pub fn exited(exit: &ExitHandle, timeout: i32) -> io::Result<bool> {
    match unsafe { WaitForSingleObject(exit.as_raw_handle(), timeout as u32) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(io::Error::last_os_error()),
    }
}
pub fn terminate(pid: i32, exit: &ExitHandle) -> io::Result<()> {
    let target = match owned(unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid as u32) }) {
        Err(_) if exited(exit, 0)? => return Ok(()),
        result => result?,
    };
    if exited(exit, 0)? {
        return Ok(());
    }
    match checked(unsafe { TerminateProcess(target.as_raw_handle(), 1) }) {
        Err(_) if exited(exit, 0)? => Ok(()),
        result => result,
    }
}

// Each operation owns its event and buffer until completion. The short lock
// serializes submission with shutdown; waiting never holds the lock.
struct PipeOperation {
    _event: OwnedHandle,
    state: OVERLAPPED,
}
impl PipeOperation {
    fn new() -> io::Result<Self> {
        let event = owned(unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) })?;
        let state = OVERLAPPED {
            hEvent: event.as_raw_handle(),
            ..Default::default()
        };
        Ok(Self {
            _event: event,
            state,
        })
    }
    fn finish(&mut self, file: &File) -> io::Result<usize> {
        let mut bytes = 0;
        checked(unsafe { GetOverlappedResult(file.as_raw_handle(), &self.state, &mut bytes, 1) })?;
        Ok(bytes as usize)
    }
}
#[derive(Clone)]
pub struct LocalStream {
    file: Arc<File>,
    closed: Arc<Mutex<bool>>,
    server: bool,
}
impl LocalStream {
    fn new(file: File, server: bool) -> Self {
        Self {
            file: Arc::new(file),
            closed: Arc::new(Mutex::new(false)),
            server,
        }
    }
    pub fn connect(path: impl AsRef<Path>) -> io::Result<Self> {
        use std::time::{Duration, Instant};
        let pipe = super::pipe_name(path.as_ref())?;
        let wide: Vec<_> = pipe.encode_utf16().chain([0]).collect();
        let deadline = Instant::now() + Duration::from_secs(5);
        let file = super::connect_when_available(
            || {
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .custom_flags(FILE_FLAG_OVERLAPPED)
                    .open(&pipe)
            },
            ERROR_PIPE_BUSY as i32,
            || {
                deadline
                    .checked_duration_since(Instant::now())
                    .map(|d| d.as_millis().max(1) as u32)
            },
            |ms| checked(unsafe { WaitNamedPipeW(wide.as_ptr(), ms) }),
        )?;
        Ok(Self::new(file, false))
    }
    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(self.clone())
    }
    fn transfer(&self, issue: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32) -> io::Result<usize> {
        let mut op = PipeOperation::new()?;
        let closed = self.closed.lock().unwrap();
        if *closed {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        if issue(self.file.as_raw_handle(), &mut op.state) == 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(err);
            }
        }
        drop(closed);
        op.finish(&self.file)
    }
    pub fn shutdown(&self, _how: Shutdown) -> io::Result<()> {
        let mut closed = self.closed.lock().unwrap();
        if *closed {
            return Ok(());
        }
        *closed = true;
        let handle = self.file.as_raw_handle();
        if unsafe { CancelIoEx(handle, ptr::null()) } == 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(ERROR_NOT_FOUND as i32) {
                return Err(err);
            }
        }
        if self.server {
            checked(unsafe { DisconnectNamedPipe(handle) })?;
        }
        Ok(())
    }
}
impl Read for &LocalStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        match self.transfer(|h, op| unsafe {
            ReadFile(
                h,
                buf.as_mut_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                ptr::null_mut(),
                op,
            )
        }) {
            Err(e) if e.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) => Ok(0),
            result => result,
        }
    }
}
impl Read for LocalStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        (&*self).read(buf)
    }
}
impl Write for LocalStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.transfer(|h, op| unsafe {
            WriteFile(
                h,
                buf.as_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                ptr::null_mut(),
                op,
            )
        })
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
pub fn pipe_peer_pid(handle: HANDLE) -> io::Result<i32> {
    let mut flags = 0;
    checked(unsafe {
        GetNamedPipeInfo(
            handle,
            &mut flags,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
        )
    })?;
    let mut pid = 0;
    checked(unsafe {
        if flags & PIPE_SERVER_END != 0 {
            GetNamedPipeClientProcessId(handle, &mut pid)
        } else {
            GetNamedPipeServerProcessId(handle, &mut pid)
        }
    })?;
    if pid == 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    i32::try_from(pid).map_err(io::Error::other)
}
pub fn peer_pid(socket: &LocalStream) -> io::Result<i32> {
    pipe_peer_pid(socket.file.as_raw_handle())
}

#[derive(Clone)]
pub struct LocalListener {
    name: Arc<Vec<u16>>,
    next: Arc<Mutex<File>>,
}
impl LocalListener {
    fn instance(name: &[u16], first: bool) -> io::Result<File> {
        let access = PIPE_ACCESS_DUPLEX
            | FILE_FLAG_OVERLAPPED
            | if first {
                FILE_FLAG_FIRST_PIPE_INSTANCE
            } else {
                0
            };
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                access,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                ptr::null(),
            )
        };
        Ok(File::from(owned(handle)?))
    }
    pub fn bind(path: impl AsRef<Path>) -> io::Result<Self> {
        let pipe = super::pipe_name(path.as_ref())?;
        let name = Arc::new(
            std::ffi::OsStr::new(&pipe)
                .encode_wide()
                .chain([0])
                .collect::<Vec<_>>(),
        );
        let next = Arc::new(Mutex::new(Self::instance(&name, true)?));
        Ok(Self { name, next })
    }
    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(self.clone())
    }
    pub fn incoming(&self) -> impl Iterator<Item = io::Result<LocalStream>> + '_ {
        std::iter::repeat_with(|| {
            let mut next = self.next.lock().unwrap();
            let mut op = PipeOperation::new()?;
            if unsafe { ConnectNamedPipe(next.as_raw_handle(), &mut op.state) } == 0 {
                let error = io::Error::last_os_error();
                let connected = match error.raw_os_error() {
                    Some(code) if code == ERROR_PIPE_CONNECTED as i32 => Ok(()),
                    Some(code) if code == ERROR_IO_PENDING as i32 => op.finish(&next).map(|_| ()),
                    _ => Err(error),
                };
                if let Err(error) = connected {
                    // A client can disconnect before ConnectNamedPipe runs.
                    // Replace this consumed instance before accepting again.
                    *next = Self::instance(&self.name, false)?;
                    return Err(error);
                }
            }
            Ok(LocalStream::new(
                std::mem::replace(&mut *next, Self::instance(&self.name, false)?),
                true,
            ))
        })
    }
}

// Remaining slots in the Windows per-process kernel handle table (Kernel
// Objects, Microsoft Learn). Memory pressure may still deny an allocation.
pub fn handle_capacity() -> io::Result<i64> {
    let mut used = 0;
    checked(unsafe { GetProcessHandleCount(GetCurrentProcess(), &mut used) })?;
    Ok((1_i64 << 24) - i64::from(used))
}

#[link(name = "ntdll")]
extern "system" {
    fn NtResumeProcess(handle: windows_sys::Win32::Foundation::HANDLE) -> i32;
}

// Suspend first so neither the guardian nor a vendor can create an
// unaccounted descendant before membership is established.
pub fn spawn_in_job(
    cmd: &mut std::process::Command,
    guardian: bool,
) -> io::Result<(std::process::Child, OwnedHandle)> {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::JobObjects::*;
    let name = format!("Local\\RawDesk-guardian-{}", std::process::id());
    let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
    let job = owned(unsafe {
        CreateJobObjectW(
            ptr::null(),
            if guardian { wide.as_ptr() } else { ptr::null() },
        )
    })?;
    if guardian {
        if unsafe { windows_sys::Win32::Foundation::GetLastError() } == ERROR_ALREADY_EXISTS {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        cmd.env("RAWDESK_GUARDIAN_JOB", name);
    }
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        | if guardian {
            JOB_OBJECT_LIMIT_BREAKAWAY_OK
        } else {
            0
        };
    checked(unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&limits) as u32,
        )
    })?;
    let flags = CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP;
    let mut child = if guardian {
        match cmd
            .creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB)
            .spawn()
        {
            Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => {
                eprintln!("Outer Job denied guardian breakaway: {error}");
                cmd.creation_flags(flags).spawn()?
            }
            result => result?,
        }
    } else {
        cmd.creation_flags(flags).spawn()?
    };
    // The child remains suspended until the kernel binds its descendants.
    if let Err(err) =
        checked(unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) })
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }
    let status = unsafe { NtResumeProcess(child.as_raw_handle()) };
    if status < 0 {
        return Err(io::Error::other(format!("resume child {status:x}")));
    }
    Ok((child, job))
}
