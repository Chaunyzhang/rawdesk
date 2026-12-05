use rawdesk_tree_proxy::platform::{checked, file_digest, owned};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Seek},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
};
use windows_sys::Win32::{
    Foundation::*,
    Storage::FileSystem::*,
    System::{Diagnostics::ToolHelp::*, JobObjects::*, ProcessStatus::*, Threading::*},
};

// Only the proxy can establish a tree membership. Test the kernel job for
// each candidate, retaining the kernel process handle while reading its times.
fn process_entries() -> io::Result<Vec<(u32, u32, u32)>> {
    let snapshot = owned(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) })?;
    let mut entry = PROCESSENTRY32W::default();
    entry.dwSize = size_of_val(&entry) as u32;
    let mut entries = Vec::new();
    checked(unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) })?;
    loop {
        let pid = entry.th32ProcessID;
        entries.push((pid, entry.th32ParentProcessID, entry.cntThreads));
        if unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } == 0 {
            if io::Error::last_os_error().raw_os_error() != Some(ERROR_NO_MORE_FILES as i32) {
                return Err(io::Error::last_os_error());
            }
            break;
        }
    }
    Ok(entries)
}

pub fn count() -> io::Result<usize> {
    Ok(process_entries()?.len())
}

pub fn snapshot(usage: bool) -> io::Result<Vec<Value>> {
    let entries = process_entries()?;
    let mut jobs = Vec::new();
    for &(pid, _, _) in &entries {
        let name: Vec<_> = format!("Local\\RawDesk-tree-{pid}")
            .encode_utf16()
            .chain([0])
            .collect();
        if let Ok(job) = owned(unsafe {
            OpenJobObjectW(
                windows_sys::Win32::System::SystemServices::JOB_OBJECT_QUERY,
                0,
                name.as_ptr(),
            )
        }) {
            jobs.push((pid, job));
        }
    }
    let mut result = Vec::new();
    for (pid, parent, threads) in entries {
        let Ok(handle) = owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })
        else {
            continue;
        };
        let (mut start, mut end, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        if unsafe {
            GetProcessTimes(
                handle.as_raw_handle(),
                &mut start,
                &mut end,
                &mut kernel,
                &mut user,
            )
        } == 0
        {
            continue;
        }
        let group = jobs.iter().find_map(|(leader, job)| {
            let mut member = 0;
            (unsafe { IsProcessInJob(handle.as_raw_handle(), job.as_raw_handle(), &mut member) }
                != 0
                && member != 0)
                .then_some(*leader)
        });
        // 1 is outside the Windows user PID namespace, including all tree Job leaders.
        let ticks = (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime);
        let Some(start) = rawdesk_tree_proxy::platform::samples::windows_start(ticks) else {
            continue;
        };
        let mut row = json!({"pid":pid, "parentPid":parent, "processGroupId":group.unwrap_or(1), "startedAtUnixMicros":start});
        let mut memory = PROCESS_MEMORY_COUNTERS::default();
        let rss = (unsafe {
            K32GetProcessMemoryInfo(
                handle.as_raw_handle(),
                &mut memory,
                size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            )
        } != 0)
            .then_some(memory.WorkingSetSize);
        row["rssBytes"] = rss.into();
        if usage {
            let mut handles = 0;
            let measured = unsafe { GetProcessHandleCount(handle.as_raw_handle(), &mut handles) };
            row["threads"] = threads.into();
            row["fileDescriptors"] = (measured != 0).then_some(handles).into();
        }
        result.push(row);
    }
    Ok(result)
}

fn identity(file: &File) -> io::Result<(u32, u64)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    checked(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) })?;
    Ok((
        info.dwVolumeSerialNumber,
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}
fn final_path(file: &File) -> io::Result<PathBuf> {
    let mut path = vec![0u16; 32768];
    let size = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            path.as_mut_ptr(),
            path.len() as u32,
            0,
        )
    };
    if size == 0 || size as usize >= path.len() {
        return Err(io::Error::last_os_error());
    }
    use std::os::windows::ffi::OsStringExt;
    Ok(std::ffi::OsString::from_wide(&path[..size as usize]).into())
}
fn rename_exclusive(file: &File, destination: &Path) -> io::Result<()> {
    let name: Vec<u16> = destination.as_os_str().encode_wide().collect();
    let length = size_of_val(name.as_slice());
    let bytes = std::mem::offset_of!(FILE_RENAME_INFO, FileName) + length;
    let mut buffer = vec![0usize; bytes.div_ceil(size_of::<usize>())];
    let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // The zeroed union gives ReplaceIfExists=false. Address the opened
    // file by handle so its pathname cannot select a different source.
    unsafe {
        (*info).FileNameLength = length as u32;
        std::ptr::copy_nonoverlapping(
            name.as_ptr(),
            std::ptr::addr_of_mut!((*info).FileName).cast(),
            name.len(),
        );
        checked(SetFileInformationByHandle(
            file.as_raw_handle(),
            FileRenameInfo,
            info.cast(),
            bytes as u32,
        ))
    }
}

#[derive(Debug)]
pub enum StoreError {
    InvalidSource,
    Conflict,
    Io(io::Error),
}
impl From<io::Error> for StoreError {
    fn from(error: io::Error) -> Self {
        match error.raw_os_error().map(|code| code as u32) {
            Some(ERROR_LOCK_VIOLATION | ERROR_SHARING_VIOLATION) => Self::Conflict,
            _ => Self::Io(error),
        }
    }
}

pub fn store(
    source: &Path,
    checkout: &Path,
    temp: &Path,
    directory: &Path,
) -> Result<(), StoreError> {
    // No write/delete sharing while validating and copying the opened object.
    let mut input = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(source)
        .map_err(|err| match err.raw_os_error().map(|n| n as u32) {
            Some(ERROR_PATH_NOT_FOUND | ERROR_FILE_NOT_FOUND | ERROR_DIRECTORY) => {
                StoreError::InvalidSource
            }
            _ => StoreError::from(err),
        })?;
    let before = input.metadata()?;
    let id = identity(&input)?;
    if before.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || !final_path(&input)?.starts_with(fs::canonicalize(checkout)?)
    {
        return Err(StoreError::Conflict);
    }
    if !before.is_file() {
        return Err(StoreError::InvalidSource);
    }
    let mut output = OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE)
        .share_mode(FILE_SHARE_READ)
        .open(temp)?;
    let result = (|| {
        let length = io::copy(&mut input, &mut output)?;
        if id != identity(&input)? || length != before.len() {
            return Err(StoreError::Conflict);
        }
        output.sync_all()?;
        output.rewind()?;
        let digest = file_digest(&output)?;
        let dest = directory.join(&digest);
        match rename_exclusive(&output, &dest) {
            Ok(()) => output.sync_all()?,
            Err(error) if matches!(error.raw_os_error(), Some(80 | 183)) => {
                let existing = OpenOptions::new()
                    .read(true)
                    .share_mode(FILE_SHARE_READ)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(&dest)?;
                let metadata = existing.metadata()?;
                if !metadata.is_file()
                    || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
                    || file_digest(existing)? != digest
                {
                    return Err(StoreError::Conflict);
                }
            }
            Err(error) => return Err(error.into()),
        }
        println!("{}", json!({"digest":digest,"byteLength":length}));
        Ok(())
    })();
    drop(output);
    if let Err(err) = fs::remove_file(temp) {
        if err.kind() != io::ErrorKind::NotFound && result.is_ok() {
            return Err(err.into());
        }
    }
    result
}

pub fn replace_file(staged: &Path, destination: &Path) -> io::Result<()> {
    if staged.parent() != destination.parent() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    checked(unsafe {
        MoveFileExW(
            wide(staged).as_ptr(),
            wide(destination).as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    })
}
