// Compiled as an external crate by the Task-6 consumer test.
use rawdesk_contracts::{base, driver, harness, work, AuthenticatedRoundLink};

pub fn receive(frame: &harness::ExecutionFrame, link: &AuthenticatedRoundLink<'_>) -> Result<(), base::ErrorCode> {
    frame.header.check_inbound(link)
}

pub fn attempt(report: &driver::RoundOpenedV2) -> &str {
    &report.target.round.attempt_id
}

pub fn account(query: harness::CapabilityQuery) -> Option<String> {
    query.account_ref
}

pub fn legacy(state: driver::State, kind: work::Kind) -> (driver::State, work::Kind) {
    (state, kind)
}

#[test]
fn consumer_uses_public_query_and_original_enum_names() {
    assert_eq!(account(harness::CapabilityQuery { account_ref: Some("official".into()) }).as_deref(), Some("official"));
    assert!(matches!(legacy(driver::State::Completed, work::Kind::Role), (driver::State::Completed, work::Kind::Role)));
}
