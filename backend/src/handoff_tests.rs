use super::*;
use serde_json::{Value, json};
fn assessment() -> Value {
    json!({"version":1,"policy":1,"builder_id":"builder","snapshot_sha256":digest("snapshot"),"readiness":"ready","risk":"low","workspace":"/workspace","scope":["Fix local label"],"acceptance":["Label matches behavior"],"checks_planned":["Run regression"],"checks_observed":["Inspected label and existing test"],"defaults":[],"unresolved":[],"side_effects":[],"reversible":true,"validation_available":true,"human_review_required":false})
}
fn report(a: &Value) -> String {
    format!("Human report\n{START}\n{a}\n{END}\nMemory follows")
}
#[test]
fn adaptive_parser_and_conservative_decisions() {
    let a = assessment();
    let parsed = parse(&report(&a), "builder", "snapshot").unwrap();
    assert_eq!(decision(&parsed), ("eligible", "bounded_local_change"));
    for (field, value, expected) in [
        ("readiness", json!("needs_input"), "needs_input"),
        (
            "unresolved",
            json!(["The browser checks still need to run in a validation environment."]),
            "awaiting_review",
        ),
        ("risk", json!("unknown"), "awaiting_review"),
        ("risk", json!("elevated"), "awaiting_review"),
        ("side_effects", json!(["publication"]), "awaiting_review"),
        ("scope", json!([]), "awaiting_review"),
        ("acceptance", json!([]), "awaiting_review"),
        ("checks_observed", json!([]), "awaiting_review"),
        ("checks_planned", json!([]), "awaiting_review"),
        ("reversible", json!(false), "awaiting_review"),
        ("human_review_required", json!(true), "awaiting_review"),
        ("validation_available", json!(false), "awaiting_review"),
    ] {
        let mut bad = a.clone();
        bad[field] = value;
        assert_eq!(
            decision(&parse(&report(&bad), "builder", "snapshot").unwrap()).0,
            expected,
            "{field}"
        );
    }
}
#[test]
fn adaptive_parser_rejects_hostile_framing_types_and_binding() {
    let a = assessment();
    let valid = report(&a);
    for invalid in [
        String::new(),
        format!("{valid}\n{valid}"),
        format!("```json\n{valid}\n```"),
        format!("~~~\n{valid}\n~~~"),
        valid.replace(START, &format!("> {START}")),
        valid.replace(START, &format!("    {START}")),
        valid.replace(END, ""),
        valid.replace("\nMemory", &format!("\n{START}\nMemory")),
        valid.replace("\n{", "\n\n{"),
        valid.replace("\"version\":1", "\"version\":1,\"version\":1"),
        valid.replace("Memory", "\0"),
        format!("`{START}`\n{valid}"),
    ] {
        assert!(
            parse(&invalid, "builder", "snapshot").is_err(),
            "accepted: {invalid}"
        );
    }
    assert!(parse(&valid, "other", "snapshot").is_err());
    assert!(parse(&valid, "builder", "changed").is_err());
    for (field, value) in [
        ("version", json!(2)),
        ("policy", json!(2)),
        ("unknown", json!(true)),
        ("scope", json!(["x".repeat(2049)])),
        ("scope", json!(vec!["x"; 33])),
        ("scope", json!([""])),
        ("risk", json!("safe")),
        ("reversible", json!("true")),
        ("side_effects", json!(["none"])),
        ("workspace", json!(null)),
        ("defaults", json!(["é".repeat(1025)])),
        ("unresolved", json!(["\0"])),
    ] {
        let mut invalid = a.clone();
        invalid[field] = value;
        assert!(
            parse(&report(&invalid), "builder", "snapshot").is_err(),
            "{field}"
        );
    }
    let oversized = valid.replace("Fix local label", &"x".repeat(17 * 1024));
    assert!(parse(&oversized, "builder", "snapshot").is_err());
    let nested = valid.replace(
        "\"Fix local label\"",
        &format!("{}0{}", "[".repeat(150), "]".repeat(150)),
    );
    assert!(parse(&nested, "builder", "snapshot").is_err());
}
