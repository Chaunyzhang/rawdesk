import Foundation
import KeyAgentIPC
import KeyAgentSupport
import Security
import XPC

private func nonempty(_ value: Any?) throws -> String {
    guard let text = value as? String, !text.isEmpty else { throw Failure("INVALID_ARGUMENT") }
    return text
}
func integer(_ value: Any?) throws -> Int64 {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue >= 0,
          n.doubleValue <= 9_007_199_254_740_991, n.doubleValue == Double(n.int64Value) else { throw Failure("INVALID_ARGUMENT") }
    return n.int64Value
}
func controlID(_ point: Data) -> String { "control-" + digest(point) }
// V2 transports the engine's original challenge and the canonical operation as
// separate UTF-8 strings. Only the original challenge bytes are signed.
private let cliOwnerVersion = UInt64(RD_KEY_OWNER_CLI_VERSION)

private func displayJSON(_ value: Any) throws -> String {
    String(decoding: try json(value), as: UTF8.self)
}

private func address(_ value: Any?, company: Bool) throws -> Object {
    guard let fields = value as? Object else { throw Failure("INVALID_ARGUMENT") }
    let keys = company ? ["deviceId", "instanceId", "companyId"] : ["deviceId", "instanceId"]
    try check(Set(fields.keys) == Set(keys), "INVALID_ARGUMENT")
    for key in keys { _ = try nonempty(fields[key]) }
    return fields
}

private func trustSummary(_ method: String, _ params: Object, _ request: Object) throws -> String {
    guard let subject = params["subject"] as? Object, let peer = subject["peer"] as? Object else { throw Failure("INVALID_ARGUMENT") }
    let remote = try address(peer["address"], company: false)
    let fingerprint = try nonempty(peer["fingerprint"]), role = try nonempty(peer["mode"])
    try check(validHex(fingerprint, count: 64), "INVALID_ARGUMENT")
    let prefix = "devices.trust:", target = try nonempty(request["targetId"])
    guard target.hasPrefix(prefix),
          let ids = (try? JSONSerialization.jsonObject(with: Data(target.dropFirst(prefix.count).utf8))) as? [String],
          ids == [try nonempty(remote["deviceId"]), try nonempty(remote["instanceId"])] else { throw Failure("OWNER_DIGEST_MISMATCH") }
    let companies: String
    if role == "company" {
        try check(peer["allowedCompanies"] == nil, "INVALID_ARGUMENT")
        companies = try displayJSON([try nonempty(peer["companyId"])])
    } else {
        guard role == "executor", peer["companyId"] == nil, let allowed = peer["allowedCompanies"] as? [Object] else { throw Failure("INVALID_ARGUMENT") }
        companies = try displayJSON(allowed.map { try address($0, company: true) })
    }
    let pair = method == "devices.pair"
    if pair { _ = try nonempty(params["pairingId"]) }
    else { try check(params["pairingId"] == nil, "INVALID_ARGUMENT") }
    return [pair ? "配对设备" : "撤销设备配对", "对端 " + (try displayJSON(remote)), "SHA-256 " + fingerprint,
            "角色 " + role, "获准公司 " + companies, "连接代次 " + String(try integer(subject["connectionGeneration"]))].joined(separator: "\n")
}

private func cliSummary(_ packet: Object, request: Object, issuer: Object) throws -> (text: String, includesTarget: Bool) {
    let bytes = Data(try nonempty(packet["details"]).utf8)
    try check(digest(bytes) == request["operationDigest"] as? String, "OWNER_DIGEST_MISMATCH")
    let details = try object(bytes)
    guard let method = details["method"] as? String, method == request["operation"] as? String,
          let target = details["target"] as? NSDictionary, target.isEqual(to: issuer),
          let params = details["params"] as? Object else { throw Failure("OWNER_DIGEST_MISMATCH") }
    try check(try integer(details["expectedVersion"]) == integer(request["targetVersion"]), "OWNER_DIGEST_MISMATCH")
    switch method {
    case "devices.pair", "devices.unpair":
        return (try trustSummary(method, params, request), false)
    case "approvals.approve", "approvals.reject":
        let raw = Data(try nonempty(packet["binding"]).utf8)
        try check(digest(raw) == params["bindingDigest"] as? String, "OWNER_DIGEST_MISMATCH")
        let binding = try object(raw)
        guard let action = binding["actionId"] as? String, action == params["actionId"] as? String,
              let boundTarget = binding["target"] as? Object else { throw Failure("OWNER_DIGEST_MISMATCH") }
        var lines = [try nonempty(binding["operation"]), try displayJSON(boundTarget)]
        if method == "approvals.reject" { lines.append("驳回原因 " + (try nonempty(params["reason"]))) }
        return (lines.joined(separator: "\n"), false)
    case "budget.setLimit":
        guard let limit = params["limit"] as? Object, let scope = limit["scope"] as? Object else { throw Failure("INVALID_ARGUMENT") }
        if unlimitedBudget(limit) { return (try budgetSubject(scope) + "上限改为不限", true) }
        let amount = NSDecimalNumber(value: try integer(limit["limit"]))
        let percent = scope["kind"] as? String == "accountWindow"
        let unit = percent ? "%" : try nonempty(scope["currency"])
        var summary = "上限 " + amount.dividing(by: percent ? 100 : 1_000_000).stringValue + " " + unit + "\n" + (try displayJSON(scope))
        if scope["kind"] as? String == "accountCredits" {
            let enabled = limit["creditsEnabled"] ?? false
            guard let flag = enabled as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw Failure("INVALID_ARGUMENT") }
            summary = (flag.boolValue ? "允许动用 credits：开启" : "允许动用 credits：关闭") + "\n" + summary
        }
        return (summary, false)
    case "privacy.setGrant", "approvals.setRules":
        return (try displayJSON(params), false)
    default: throw Failure("INVALID_ARGUMENT")
    }
}

func localDeviceId(root: String, instanceId: String) throws -> String {
    let file = URL(fileURLWithPath: root, isDirectory: true).appendingPathComponent("local-identity.json")
    try check(rd_key_inside(root, file.path) != 0, "INSTANCE_MISMATCH")
    let fd = open(file.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw Failure("INSTANCE_MISMATCH") }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? handle.close() }
    guard let bytes = try? handle.readToEnd(), let record = try? object(bytes),
          let local = record["instance"] as? Object, local["instanceId"] as? String == instanceId,
          let deviceId = local["deviceId"] as? String, !deviceId.isEmpty else { throw Failure("INSTANCE_MISMATCH") }
    return deviceId
}

func confirmedChallenge(_ data: Data, shown: String?, cliPacket: Object?, instanceId: String, control: String,
                        instanceRoot: String?,
                        presence: (String) throws -> Void, signature: (Data) throws -> Data) throws -> Data {
    let challenge = try object(data)
    guard let request = challenge["request"] as? Object else { throw Failure("INVALID_ARGUMENT") }
    let device = challenge["kind"] as? String == "device"
    let settings = request["operation"] as? String == "owner.applySettings"
    try check(device ? challenge["company"] == nil : challenge["device"] == nil &&
              (settings ? challenge["kind"] as? String == "settings" : challenge["kind"] == nil), "INVALID_ARGUMENT")
    let issuer = try address(challenge[device ? "device" : "company"], company: !device)
    try check(issuer["instanceId"] as? String == instanceId, "INSTANCE_MISMATCH")
    try check(challenge["controlId"] as? String == control, "OWNER_KEY_UNAVAILABLE")
    let operation = try nonempty(request["operation"]), target = try nonempty(request["targetId"])
    let trust = operation == "devices.pair" || operation == "devices.unpair"
    try check(!device || trust, "INVALID_ARGUMENT")
    if trust {
        try check(cliPacket != nil, "PROTOCOL_UNSUPPORTED")
        guard let instanceRoot else { throw Failure("INSTANCE_MISMATCH") }
        try check(issuer["deviceId"] as? String == (try localDeviceId(root: instanceRoot, instanceId: instanceId)), "INSTANCE_MISMATCH")
    }
    let version = try integer(request["targetVersion"]), expiry = try integer(challenge["expiresAtMs"])
    var reason = "确认 \(operation)，目标 \(target)，版本 \(version)（实例 \(instanceId)）"
    if settings {
        let bytes = try nonempty(request["settingsBytes"])
        if let cliPacket { try check(cliPacket["details"] as? String == bytes, "OWNER_DIGEST_MISMATCH") }
        else { try check(shown == request["operationDigest"] as? String, "OWNER_DIGEST_MISMATCH") }
        reason = try reviewSettings(bytes, request: request, issuer: issuer)
    } else if let cliPacket {
        let summary = try cliSummary(cliPacket, request: request, issuer: issuer)
        if summary.includesTarget { reason = summary.text }
        else { reason += "\n" + summary.text + "\n" + (try displayJSON(issuer)) }
    } else {
        try check(shown != nil && validHex(shown!, count: 64) && request["operationDigest"] as? String == shown, "OWNER_DIGEST_MISMATCH")
        // Only the details-bearing protocol can display the signed amount and switch.
        if operation == "budget.setLimit" && target.hasPrefix("budget.limit:accountCredits:") { throw Failure("PROTOCOL_UNSUPPORTED") }
    }
    func fresh() throws { try check(Date().timeIntervalSince1970 * 1000 < Double(expiry), "OWNER_CHALLENGE_EXPIRED") }
    try fresh()
    try presence(reason)
    try fresh()
    return try signature(data)
}

// v2 is shared by the developer desktop and CLI. Delegation on that protocol
// is confined to development instances and explicitly confirmed by the owner.
func enrollOwner(_ data: Data, instanceId: String, cli: Bool, presence: (String) throws -> Void,
                 registeredPoint: () throws -> Data, signature: (Data) throws -> Data) throws -> Data {
    let desktop = String(decoding: data, as: UTF8.self)
    let reason: String
    if desktop.isEmpty {
        reason = "为 RawDesk 实例 \(instanceId) 登记本人控制端"
    } else {
        guard validHex(desktop, count: 64), !cli || instanceId.hasPrefix("dev-") else { throw Failure("INVALID_ARGUMENT") }
        reason = cli ? "为开发实例「\(instanceId)」登记预算凭据。持有它的程序可以直接修改这个实例的预算。" :
            "登记当前 RawDesk 桌面，允许它直接修改预算。凭据授权和不可逆操作仍需本人确认。"
    }
    try presence(reason)
    let pub = try registeredPoint(), id = controlID(pub)
    var record = ["controlId": id, "publicKey": pub.base64EncodedString()]
    if !desktop.isEmpty {
        let bytes = Data(("RawDesk/desktop-budget/v1\n" + id + "\n" + desktop).utf8)
        record["endorsement"] = try signature(bytes).base64EncodedString()
    }
    return try json(record)
}

func ownerResponse(_ op: String, data: Data, digest shown: String?, vault: Vault, hash: String, cli: Bool = false) throws -> Data {
    let instance = vault.instance
    if op == "enroll" {
        return try withInstallationLock(instance, nonblocking: true) { _ in
            try enrollOwner(data, instanceId: instance.id, cli: cli, presence: { try confirm($0, instance: instance) },
                            registeredPoint: {
                let original = try vault.record("control")
                if try vault.key(.control) == nil {
                    try check(original == nil && !exists(instance.directory.appendingPathComponent("owner-control.json")), "OWNER_KEY_UNAVAILABLE")
                    _ = try vault.createKey(.control, hash: hash)
                }
                let pub = try vault.publicPoint(.control, registered: original)
                if original == nil { try vault.store(pub, as: "control") }
                return pub
            }, signature: { try sign($0, with: vault.requireKey(.control)) })
        }
    }
    guard op == "confirm" else { throw Failure("INVALID_ARGUMENT") }
    guard let pub = try vault.record("control") else { throw Failure("OWNER_KEY_UNAVAILABLE") }
    let packet = cli ? try object(data) : nil
    let challenge = try packet.map { Data(try nonempty($0["challenge"]).utf8) } ?? data
    let key = try vault.requireKey(.control)
    return try confirmedChallenge(challenge, shown: shown, cliPacket: packet, instanceId: instance.id, control: controlID(pub),
                                  instanceRoot: instance.root,
                                  presence: { try confirm($0, instance: instance) },
                                  signature: { try sign($0, with: key) })
}

private func listen(_ vault: Vault, registration: Registration, owner: Bool) throws -> xpc_connection_t {
    let name = vault.instance.label + (owner ? ".owner" : ".build")
    let version = UInt64(owner ? RD_KEY_OWNER_VERSION : RD_KEY_BUILD_VERSION)
    let queue = DispatchQueue(label: name)
    let listener = xpc_connection_create_mach_service(name, queue, UInt64(XPC_CONNECTION_MACH_SERVICE_LISTENER))
    let role = owner ? desktopID : updaterID
    let rule = "identifier \"\(role)\" and certificate leaf = H\"\(fingerprint(registration.cert))\""
    let legacyDesktop = owner ? try requirement(rule) : nil
    // The updater assigns this stable identifier to the instance's signed Node runtime.
    let nodeID = "com.rawdesk.component." + digest(Data("runtime/bin/node".utf8))
    let runtime = owner ? try requirement("identifier \"\(nodeID)\" and certificate leaf = H\"\(fingerprint(registration.cert))\"") : nil
    if !owner {
        try check(xpc_connection_set_peer_code_signing_requirement(listener, rule) == 0, "Cannot install \(role) signing requirement")
    }
    xpc_connection_set_event_handler(listener) { peer in
        guard xpc_get_type(peer) == XPC_TYPE_CONNECTION else { return }
        xpc_connection_set_target_queue(peer, queue)
        xpc_connection_set_event_handler(peer) { message in
            guard xpc_get_type(message) == XPC_TYPE_DICTIONARY, let reply = xpc_dictionary_create_reply(message) else { return }
            let required = xpc_dictionary_get_uint64(message, "version")
            let cli = owner && required == cliOwnerVersion
            let device = owner && required == UInt64(RD_KEY_DEVICE_VERSION)
            let negotiated = device ? UInt64(RD_KEY_DEVICE_VERSION) : (cli ? cliOwnerVersion : version)
            xpc_dictionary_set_uint64(reply, "version", negotiated)
            xpc_dictionary_set_uint64(reply, "requiredVersion", required)
            do {
                try check(required == negotiated, "PROTOCOL_UNSUPPORTED")
                // Only the signed desktop may use v1's shorter prompt. Check the
                // sender of this message, never a PID or caller-supplied mode.
                if let expected = device ? runtime : legacyDesktop, !cli {
                    var sender: SecCode?
                    guard SecCodeCreateWithXPCMessage(message, [], &sender) == errSecSuccess, let sender,
                          SecCodeCheckValidity(sender, [], expected) == errSecSuccess else { throw Failure("ACCESS_DENIED") }
                }
                guard let id = xpc_dictionary_get_string(message, "instance"), String(cString: id) == vault.instance.id else { throw Failure("INSTANCE_MISMATCH") }
                guard let operation = xpc_dictionary_get_string(message, "operation") else { throw Failure("INVALID_ARGUMENT") }
                let op = String(cString: operation)
                if op != "version" {
                    if op != "enroll" {
                        guard let payload = xpc_dictionary_get_value(message, "data"), xpc_get_type(payload) == XPC_TYPE_DATA else {
                            throw Failure("INVALID_ARGUMENT")
                        }
                    }
                    var length = 0
                    let buffer = xpc_dictionary_get_data(message, "data", &length)
                    if !owner && op == "manifest" { try check(length <= Int(RD_KEY_MANIFEST_MAX), "INVALID_ARGUMENT") }
                    let data = buffer.map { Data(bytes: $0, count: length) } ?? Data()
                    let result: Data
                    if device {
                        let instance = vault.instance
                        result = try withInstallationLock(instance, nonblocking: true) { _ in
                            try deviceTLSResponse(operation: op, request: data,
                                localDevice: localDeviceId(root: instance.root, instanceId: instance.id), storage: vault)
                        }
                    } else if owner {
                        let digest = xpc_dictionary_get_string(message, "digest").map { String(cString: $0) }
                        result = try ownerResponse(op, data: data, digest: digest, vault: vault, hash: registration.hash, cli: cli)
                    } else if op == "manifest" {
                        result = try sign(data, with: vault.requireKey(.build))
                    } else if op == "code" {
                        try signPlan(data, instance: vault.instance, signer: CodeSigner(vault, cert: registration.cert))
                        result = Data()
                    } else { throw Failure("INVALID_ARGUMENT") }
                    result.withUnsafeBytes { xpc_dictionary_set_data(reply, "data", $0.baseAddress, $0.count) }
                }
                xpc_dictionary_set_bool(reply, "ok", true)
            } catch {
                xpc_dictionary_set_bool(reply, "ok", false)
                let detail = (error as? Failure)?.description
                let ownerErrors = ["ACCESS_DENIED", "INVALID_ARGUMENT", "INSTANCE_MISMATCH", "PROTOCOL_UNSUPPORTED", "OWNER_KEY_UNAVAILABLE",
                                   "OWNER_KEY_LOCKED", "OWNER_AUTH_UNAVAILABLE", "OWNER_CANCELLED", "OWNER_DIGEST_MISMATCH", "OWNER_CHALLENGE_EXPIRED"]
                let reason = owner ? detail.flatMap { ownerErrors.contains($0) ? $0 : nil } ?? "OWNER_KEY_UNAVAILABLE" :
                    detail ?? "SIGNING_UNAVAILABLE"
                xpc_dictionary_set_string(reply, "error", reason)
            }
            xpc_connection_send_message(peer, reply)
        }
        xpc_connection_activate(peer)
    }
    return listener
}
func serve(_ vault: Vault, hash: String) throws -> Never {
    let reg = try Registration(vault)
    try check(reg.hash == hash, "Unregistered agent CDHash")
    _ = try reg.originalBuildPoint()
    try reg.checkPublished(vault.instance)
    let owner = try listen(vault, registration: reg, owner: true), build = try listen(vault, registration: reg, owner: false)
    xpc_connection_activate(owner)
    xpc_connection_activate(build)
    return withExtendedLifetime((owner, build)) { dispatchMain() }
}
