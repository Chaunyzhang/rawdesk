// Synthetic protocol samples shared with the TypeScript reader.
use super::driver::{AccountReport, RoundOpened, RoundOpenedV2, SubagentReport, UsageReport};
use serde_json::{from_str, from_value, to_value, Value};

#[test]
fn old_and_versioned_reports_round_trip_losslessly() {
    let samples: Value = from_str(include_str!("reports.json")).unwrap();
    let frames = samples["opened"].as_array().unwrap();
    let legacy: RoundOpened = from_value(frames[0].clone()).unwrap();
    assert_eq!(to_value(legacy).unwrap(), frames[0]);
    for frame in &frames[1..] {
        let report: RoundOpenedV2 = from_value(frame.clone()).unwrap();
        assert_eq!(report.target.round.attempt_id, format!("attempt-{}", report.runtime.driver_id));
        assert_eq!(report.target.vendor_round_id.is_some(), report.runtime.driver_id == "codex");
        assert_eq!(report.runtime.actual_driver_version.as_deref(), Some("sdk-test"));
        assert_eq!(to_value(report).unwrap(), *frame);
    }
    let events = samples["events"].as_array().unwrap();
    let child: SubagentReport = from_value(events[0].clone()).unwrap();
    assert_eq!(child.child.parent_task_id.as_deref(), Some("native-parent"));
    assert_eq!(child.child.parent_task_generation, Some(3));
    let account: AccountReport = from_value(events[1].clone()).unwrap();
    let usage: UsageReport = from_value(events[2].clone()).unwrap();
    assert_eq!(to_value(child).unwrap(), events[0]);
    assert_eq!(to_value(account).unwrap(), events[1]);
    assert_eq!(to_value(usage).unwrap(), events[2]);
}
