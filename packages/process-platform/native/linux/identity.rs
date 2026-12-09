use serde_json::Value;
use std::{ffi::CString, fs, io, os::unix::ffi::OsStrExt, path::Path};
pub fn count() -> io::Result<usize> {
    fs::read_dir("/proc")?.try_fold(0, |n, entry| {
        Ok(n + usize::from(entry?.file_name().to_string_lossy().parse::<u32>().is_ok()))
    })
}
fn stat_exited(stat: &[u8]) -> Option<bool> {
    let tail = stat.iter().rposition(|b| *b == b')')?;
    let state = std::str::from_utf8(&stat[tail + 1..])
        .ok()?
        .split_ascii_whitespace()
        .next()?;
    Some(matches!(state, "Z" | "X"))
}
pub fn snapshot(usage: bool) -> io::Result<Vec<Value>> {
    let ticks = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if ticks <= 0 || page <= 0 {
        return Err(io::Error::last_os_error());
    }
    let mut result = Vec::new();
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
            continue;
        };
        // comm may contain spaces, closing parentheses and non-UTF8 bytes.
        let Ok(bytes) = fs::read(entry.path().join("stat")) else {
            continue;
        };
        let exited = stat_exited(&bytes).unwrap_or(false);
        if usage && exited {
            continue;
        }
        if let Some(mut row) = rawdesk_tree_proxy::platform::samples::linux_identity(
            pid,
            &bytes,
            ticks,
            page,
            usage,
            || {
                fs::read_dir(entry.path().join("fd"))
                    .ok()?
                    .try_fold(0, |n, fd| fd.map(|_| n + 1))
                    .ok()
            },
        ) {
            if exited {
                row["exited"] = Value::Bool(true);
            }
            result.push(row);
        }
    }
    Ok(result)
}

pub fn exchange(source: &Path, target: &Path) -> io::Result<()> {
    let source = CString::new(source.as_os_str().as_bytes())?;
    let target = CString::new(target.as_os_str().as_bytes())?;
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            target.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    if result < 0 {
        let err = io::Error::last_os_error();
        if matches!(
            err.raw_os_error(),
            Some(libc::ENOSYS | libc::EOPNOTSUPP | libc::EINVAL | libc::EXDEV)
        ) {
            println!("unsupported");
            return Ok(());
        }
        return Err(err);
    }
    println!("exchanged");
    Ok(())
}
