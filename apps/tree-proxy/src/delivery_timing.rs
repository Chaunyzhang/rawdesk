// The clock shares Node/libuv's origin on this host, including across processes.
use crate::{platform::file_digest, tree::RoundRef};
use serde_json::{json, Value};
use std::{fs::OpenOptions, io::Write, path::Path};

#[cfg(unix)]
pub(super) fn monotonic_ms() -> Option<f64> {
    #[cfg(target_os = "macos")]
    let clock = libc::CLOCK_MONOTONIC_RAW; // Match the Node 24/libuv clock across sleep and wake.
    #[cfg(not(target_os = "macos"))]
    let clock = libc::CLOCK_MONOTONIC;
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    (unsafe { libc::clock_gettime(clock, &mut ts) } == 0)
        .then(|| ts.tv_sec as f64 * 1000.0 + ts.tv_nsec as f64 / 1e6)
}

#[cfg(windows)]
pub(super) fn monotonic_ms() -> Option<f64> {
    #[link(name = "kernel32")]
    extern "system" {
        fn QueryPerformanceCounter(value: *mut i64) -> i32;
        fn QueryPerformanceFrequency(value: *mut i64) -> i32;
    }
    let (mut value, mut frequency) = (0, 0);
    (unsafe {
        QueryPerformanceCounter(&mut value) != 0 && QueryPerformanceFrequency(&mut frequency) != 0
    })
    .then(|| value as f64 * 1000.0 / frequency as f64)
}

// Only an opening business input contains RawDesk's {self, inputs} body. In
// particular SDK initialization, permission replies and interrupts are not delivery.
fn opening(record: &[u8]) -> Option<Value> {
    let frame: Value = serde_json::from_slice(record).ok()?;
    let body = match (frame["type"].as_str(), frame["method"].as_str()) {
        (Some("user"), _) if frame.pointer("/message/role")?.as_str()? == "user" => {
            frame.pointer("/message/content")?
        }
        (_, Some("turn/start")) => frame.pointer("/params/input/0/text")?,
        (_, Some("session/prompt")) => frame.pointer("/params/prompt/0/text")?,
        _ => return None,
    };
    let text = body
        .as_str()
        .or_else(|| body.pointer("/0/text")?.as_str())?;
    serde_json::from_str(text).ok()
}

pub(super) fn written(path: &Path, round: &RoundRef, at: f64, prefix: &[u8], last: &[u8]) {
    let Ok(log) = OpenOptions::new().append(true).open(path) else {
        return;
    };
    let record;
    let bytes = if prefix.is_empty() {
        last
    } else {
        record = [prefix, last].concat();
        &record
    };
    append_records(log, round, at, bytes);
}

fn append_records(mut log: impl Write, round: &RoundRef, at: f64, bytes: &[u8]) {
    for line in bytes.split(|b| *b == b'\n') {
        let Some(body) = opening(line) else { continue };
        if body.get("self") != Some(&json!(round.role)) {
            continue;
        }
        let Some(inputs) = body["inputs"].as_array() else {
            continue;
        };
        for id in inputs.iter().filter_map(|i| i["messageId"].as_str()) {
            let key = json!([round.role.company_id, id]).to_string();
            let Ok(correlation) = file_digest(key.as_bytes()) else {
                continue;
            };
            let row = json!({"correlationId": correlation, "stage": "stdinWritten", "atMs": at, "attemptId": round.attempt_id});
            let _ = log.write_all((row.to_string() + "\n").as_bytes());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn correlates_opening_messages_for_all_three_protocols_and_ignores_other_stdin() {
        let role = json!({"deviceId":"d","instanceId":"i","companyId":"c","roleId":"ceo"});
        let round = serde_json::from_value(json!({"role":role,"sessionId":"s","roundId":"r","attemptId":"a","occupancyGeneration":1})).unwrap();
        let text = json!({"self":role,"inputs":[{"messageId":"one","body":"private"},{"messageId":"two"}]}).to_string();
        let mut output = Vec::new();
        for frame in [
            json!({"type":"user","message":{"role":"user","content":text}}),
            json!({"method":"turn/start","params":{"input":[{"type":"text","text":text}]}}),
            json!({"method":"session/prompt","params":{"prompt":[{"type":"text","text":text}]}}),
            json!({"type":"control_request","message":{"content":text}}),
            json!({"type":"user","message":{"role":"user","content":"other input"}}),
            json!({"type":"user","message":{"role":"user","content":json!({"self":{"roleId":"other"},"inputs":[{"messageId":"one"}]}).to_string()}}),
        ] {
            append_records(&mut output, &round, 10.0, frame.to_string().as_bytes());
        }
        let log = String::from_utf8(output).unwrap();
        let rows: Vec<Value> = log
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 6);
        for pair in rows.chunks(2) {
            assert_eq!(
                pair[0],
                json!({"correlationId":"6dc78337a49328308e4202ab3cc68a2b5227ab6c5d3ec8757fc4cd60f5940f76","stage":"stdinWritten","attemptId":"a","atMs":10.0})
            );
            assert_ne!(pair[0]["correlationId"], pair[1]["correlationId"]);
        }
        assert!(!log.contains("private"));
    }
}
