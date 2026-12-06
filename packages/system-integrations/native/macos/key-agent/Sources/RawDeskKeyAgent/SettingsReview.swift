import Foundation
import KeyAgentSupport

// Only the signed operation's structured values enter these lines. Keep each edit on its own line.
private func label(_ value: Any?) throws -> String {
    guard let text = value as? String, !text.isEmpty else { throw Failure("INVALID_ARGUMENT") }
    return text.replacingOccurrences(of: #"[\x00-\x1f\x7f-\x9f\x{2028}\x{2029}\x{202a}-\x{202e}\x{2066}-\x{2069}]"#,
                                     with: " ", options: .regularExpression)
        .replacingOccurrences(of: #"(?i)\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b"#, with: "所选项目", options: .regularExpression)
}

private func flag(_ value: Any?) throws -> Bool {
    guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { throw Failure("INVALID_ARGUMENT") }
    return n.boolValue
}

private func condition(_ value: Any) throws -> String {
    if let values = value as? [Any] { return values.isEmpty ? "空列表" : try values.map(condition).joined(separator: "、") }
    if let fields = value as? Object {
        return fields.isEmpty ? "无条件" : try fields.keys.sorted().map { try label($0) + "为" + condition(fields[$0]!) }.joined(separator: "，")
    }
    if value is NSNull { return "空值" }
    if let n = value as? NSNumber { return CFGetTypeID(n) == CFBooleanGetTypeID() ? (n.boolValue ? "是" : "否") : n.stringValue }
    return try label(value)
}

private func reviewRules(_ params: Object) throws -> String {
    guard let rules = params["rules"] as? [Object] else { throw Failure("INVALID_ARGUMENT") }
    if rules.isEmpty { return "无" }
    return try rules.map { rule in
        let op = try label(rule["operation"])
        var parts = [op == "git.merge" ? "合并代码" : op]
        if let repo = rule["repository"] { parts.append("仓库 " + (try label(repo))) }
        if let branch = rule["targetBranch"] { parts.append("分支 " + (try label(branch))) }
        if let values = rule["parameters"] { parts.append(try condition(values)) }
        return parts.joined(separator: "，")
    }.joined(separator: "；")
}

func unlimitedBudget(_ limit: Object) -> Bool {
    limit["limit"] is NSNull || limit["limit"] as? String == "unlimited"
}

private func budgetAmount(_ limit: Object, scope: Object) throws -> String {
    if unlimitedBudget(limit) { return "不限" }
    let value = try integer(limit["limit"])
    let percent = scope["kind"] as? String == "accountWindow"
    return NSDecimalNumber(value: value).dividing(by: percent ? 100 : 1_000_000).stringValue +
        (percent ? "%" : " " + (try label(scope["currency"])))
}

func budgetSubject(_ scope: Object) throws -> String {
    switch scope["kind"] as? String {
    case "company": return "公司预算"
    case "business": return "业务「" + (try label(scope["scopeId"])) + "」预算"
    case "accountWindow": return "Agent「" + (try label(scope["scopeId"])) + "」的「" + (try label(scope["windowId"])) + "」额度"
    case "accountMoney": return "Agent「" + (try label(scope["scopeId"])) + "」的金额预算"
    case "accountCredits": return "Agent「" + (try label(scope["scopeId"])) + "」的点数预算"
    default: throw Failure("INVALID_ARGUMENT")
    }
}

private func reviewBudget(_ before: Object, _ params: Object) throws -> String {
    guard let from = before["limit"] as? Object, let to = params["limit"] as? Object,
          let scope = to["scope"] as? Object else { throw Failure("INVALID_ARGUMENT") }
    var line = try budgetSubject(scope) + "上限从" + budgetAmount(from, scope: scope) + "改为" + budgetAmount(to, scope: scope)
    if scope["kind"] as? String == "accountCredits" {
        line += try "，允许使用点数从" + on(from["creditsEnabled"] ?? false) + "改为" + on(to["creditsEnabled"] ?? false)
    }
    return line
}

private func on(_ value: Any?) throws -> String { try flag(value) ? "开" : "关" }

func reviewSettings(_ bytes: String, request: Object, issuer: Object) throws -> String {
    let raw = Data(bytes.utf8)
    let detail = try object(raw)
    guard digest(raw) == request["operationDigest"] as? String,
          request["settingsBytes"] as? String == bytes,
          let company = issuer["companyId"] as? String, request["targetId"] as? String == "owner.settings:" + company,
          try integer(request["targetVersion"]) == 0, detail["expectedVersion"] == nil,
          detail["method"] as? String == "owner.applySettings", (detail["target"] as? NSDictionary)?.isEqual(to: issuer) == true,
          let params = detail["params"] as? Object, params.count == 1,
          let edits = params["changes"] as? [Object], !edits.isEmpty else { throw Failure("OWNER_DIGEST_MISMATCH") }
    let companyName = try label(company)
    var lines = [companyName == "所选项目" ? "保存所选公司的设置" : "保存公司「" + companyName + "」的设置"]
    for edit in edits {
        guard let before = edit["before"] as? Object, let after = edit["params"] as? Object else { throw Failure("INVALID_ARGUMENT") }
        _ = try integer(edit["expectedVersion"])
        switch edit["method"] as? String {
        case "budget.setLimit": lines.append(try reviewBudget(before, after))
        case "approvals.setRules":
            lines.append(try "需要本人批准的操作从「" + reviewRules(before) + "」改为「" + reviewRules(after) + "」")
        case "privacy.setGrant":
            guard let from = before["grant"] as? Object, let to = after["grant"] as? Object, let device = to["execution"] as? Object else { throw Failure("INVALID_ARGUMENT") }
            let resource = to["resourceKind"] as? String == "browserIdentity" ? "浏览身份" : "凭据"
            let subject = try "业务「" + label(to["businessId"]) + "」在设备「" + label(device["deviceId"]) +
                "」的实例「" + label(device["instanceId"]) + "」使用" + resource + "「" + label(to["credentialRef"]) + "」"
            lines.append(try subject + "从" + (flag(from["granted"]) ? "允许" : "不允许") + "改为" + (flag(to["granted"]) ? "允许" : "不允许"))
        case "notifications.configure":
            lines.append(try "系统通知从" + on(before["enabled"]) + "改为" + on(after["enabled"]) +
                         "，声音从" + on(before["sound"]) + "改为" + on(after["sound"]))
        default: throw Failure("INVALID_ARGUMENT")
        }
    }
    return lines.joined(separator: "\n")
}
