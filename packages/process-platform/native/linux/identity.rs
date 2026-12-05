use serde_json::{json, Value};
use std::{ffi::CString, fs, io, os::unix::ffi::OsStrExt, path::Path};
pub fn snapshot() -> io::Result<Vec<Value>> {
    let boot = fs::read_to_string("/proc/stat")?
        .lines()
        .find_map(|line| line.strip_prefix("btime ")?.parse::<i64>().ok())
        .ok_or_else(|| io::Error::other("no kernel boot time"))?;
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
        let Some(tail) = bytes.iter().rposition(|b| *b == b')') else {
            continue;
        };
        let Ok(fields) = std::str::from_utf8(&bytes[tail + 1..]) else {
            continue;
        };
        let f: Vec<_> = fields.split_ascii_whitespace().collect();
        let num = |i: usize| f.get(i)?.parse::<i64>().ok();
        let (Some(parent), Some(group), Some(t), Some(rss)) = (num(1), num(2), num(19), num(21))
        else {
            continue;
        };
        if group <= 0 {
            continue;
        }
        result.push(json!({"pid":pid,"parentPid":parent,"processGroupId":group,
            "startedAtUnixMicros":boot*1_000_000+t*1_000_000/ticks,"rssBytes":rss*page}));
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
