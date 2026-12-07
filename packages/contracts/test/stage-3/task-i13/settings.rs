use crate::{accounting, owner};
use serde_json::{from_value, json, to_value};

#[test]
fn preserves_explicit_unlimited_in_single_and_batch_commands() {
    let scope = json!({"kind": "company", "scopeId": "studio", "currency": "USD"});
    for unlimited in [json!(null), json!("unlimited")] {
        let clear = json!({"scope": scope, "limit": unlimited});
        let limit: accounting::BudgetLimitEdit = from_value(clear.clone()).unwrap();
        assert_eq!(to_value(limit).unwrap(), clear);
        let change = json!({"method": "budget.setLimit", "expectedVersion": 0,
            "before": {"limit": clear}, "params": {"limit": clear}});
        let batch_item: owner::SettingsChange = from_value(change.clone()).unwrap();
        assert_eq!(to_value(batch_item).unwrap(), change);
    }
}
