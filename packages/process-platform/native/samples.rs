// Linux starttime is immutable within a boot. The boot ID distinguishes restarts.
pub fn linux_identity(
    pid: i32,
    stat: &[u8],
    ticks: i64,
    page: i64,
    usage: bool,
    descriptors: impl FnOnce() -> Option<usize>,
) -> Option<serde_json::Value> {
    let tail = stat.iter().rposition(|b| *b == b')')?;
    let fields: Vec<_> = std::str::from_utf8(&stat[tail + 1..])
        .ok()?
        .split_ascii_whitespace()
        .collect();
    let num = |i: usize| fields.get(i)?.parse::<i64>().ok();
    let group = num(2)?;
    if group <= 0 {
        return None;
    }
    let start = i64::try_from(i128::from(num(19)?) * 1_000_000 / i128::from(ticks) + 1).ok()?;
    let mut row = serde_json::json!({"pid":pid, "parentPid":num(1)?, "processGroupId":group, "startedAtUnixMicros":start});
    row["rssBytes"] = num(21)?.checked_mul(page).into();
    if usage {
        row["threads"] = num(17).into();
        row["fileDescriptors"] = descriptors().into();
    }
    Some(row)
}

pub fn windows_start(ticks: u64) -> Option<u64> {
    (ticks / 10)
        .checked_sub(11_644_473_600_000_000)
        .filter(|start| *start > 0)
}

pub fn linux_nofile_target(hard: u64) -> u64 {
    hard.min(1_048_576)
}
