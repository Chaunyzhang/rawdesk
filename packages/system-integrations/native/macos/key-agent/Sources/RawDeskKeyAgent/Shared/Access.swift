import Foundation
import Security

func requirementData(_ req: SecRequirement) throws -> Data {
    var bytes: CFData?
    try checked(SecRequirementCopyData(req, [], &bytes), "Read code requirement")
    return bytes! as Data
}

private struct SigningRule {
    var owner = CSSM_ACL_OWNER_PROTOTYPE()
    var entry = CSSM_ACL_ENTRY_INFO()
}

// Swift imports the legacy functions and constructors but hides some C typedef names.
private func output<T>(for _: T) -> UnsafeMutablePointer<T>? { nil }
private func constOutput<T>(for _: T) -> UnsafePointer<T>? { nil }

package func checkNonextractable(_ key: SecKey) throws {
    var stored = constOutput(for: CSSM_KEY())
    try checked(SecKeyGetCSSMKey(key, &stored), "Read stored key attributes")
    guard let stored else { throw Failure("Missing stored key attributes") }
    try check(stored.pointee.KeyHeader.KeyAttr & UInt32(CSSM_KEYATTR_EXTRACTABLE) == 0, "Stored private key is extractable")
}

private func withAccessRule<T>(_ req: SecRequirement, right: CSSM_ACL_AUTHORIZATION_TAG, _ body: (inout SigningRule) throws -> T) throws -> T {
    let fields = [Data(repeating: 0, count: 20), Data((agentID + "\0").utf8), try requirementData(req)] as [NSData]
    var nodes = [CSSM_LIST_ELEMENT](repeating: CSSM_LIST_ELEMENT(), count: 5)
    return try withExtendedLifetime(fields) {
        try nodes.withUnsafeMutableBufferPointer { buffer in
            let first = buffer.baseAddress!
            for i in 0..<5 {
                if i < 4 { first[i].NextElement = first + i + 1 }
                if i < 2 {
                    first[i].ElementType = UInt32(CSSM_LIST_ELEMENT_WORDID)
                    first[i].WordID = Int32(i == 0 ? CSSM_ACL_SUBJECT_TYPE_CODE_SIGNATURE : CSSM_ACL_CODE_SIGNATURE_OSX)
                } else {
                    let data = fields[i - 2]
                    first[i].ElementType = UInt32(CSSM_LIST_ELEMENT_DATUM)
                    first[i].Element.Word = .init(Length: data.length,
                        Data: UnsafeMutablePointer(mutating: data.bytes.assumingMemoryBound(to: UInt8.self)))
                }
            }
            let subject = CSSM_LIST(ListType: UInt32(CSSM_LIST_TYPE_SEXPR), Head: first, Tail: first + 4)
            var rule = SigningRule()
            rule.owner.TypedSubject = subject
            rule.entry.EntryPublicInfo.TypedSubject = subject
            var authorization = right
            return try withUnsafeMutablePointer(to: &authorization) { tag in
                rule.entry.EntryPublicInfo.Authorization = .init(NumberOfAuthTags: 1, AuthTags: tag)
                return try body(&rule)
            }
        }
    }
}

func itemAccess(_ req: SecRequirement, right: CSSM_ACL_AUTHORIZATION_TAG) throws -> SecAccess {
    try withAccessRule(req, right: right) { rule in
        var result: SecAccess?
        try checked(SecAccessCreateFromOwnerAndACL(&rule.owner, 1, &rule.entry, &result), "Create key-agent item ACL")
        return result!
    }
}

package struct SigningPolicy {
    package struct Grant {
        let handle: CSSM_ACL_HANDLE
        package let rights: [Int32]
        package let requirement: Data?
    }
    package let owner: Data?
    package let grants: [Grant]

    func authorizesOnly(_ required: Data) -> Bool {
        let sign = Int32(CSSM_ACL_AUTHORIZATION_SIGN)
        let signers = grants.filter { $0.rights.contains(sign) }
        return owner == required && !grants.contains { $0.rights.contains(Int32(CSSM_ACL_AUTHORIZATION_ANY)) } &&
            !signers.isEmpty && signers.allSatisfy { $0.requirement == required }
    }

    init(_ access: SecAccess) throws {
        // SecAccessGetOwnerAndACL returns a deep, separately allocated list for each subject.
        func release(_ list: cssm_list) {
            var current = list.Head
            while let p = current {
                let node = p.pointee
                current = node.NextElement
                if node.ElementType == CSSM_LIST_ELEMENT_DATUM { free(node.Element.Word.Data) }
                if node.ElementType == CSSM_LIST_ELEMENT_SUBLIST { release(node.Element.Sublist) }
                free(p)
            }
        }
        func codeRequirement(_ list: cssm_list) -> Data? {
            guard let first = list.Head, first.pointee.WordID == CSSM_ACL_SUBJECT_TYPE_CODE_SIGNATURE,
                  let osx = first.pointee.NextElement, osx.pointee.WordID == CSSM_ACL_CODE_SIGNATURE_OSX,
                  let hash = osx.pointee.NextElement, let path = hash.pointee.NextElement,
                  let req = path.pointee.NextElement, req == list.Tail, req.pointee.NextElement == nil,
                  req.pointee.ElementType == CSSM_LIST_ELEMENT_DATUM, let bytes = req.pointee.Element.Word.Data
            else { return nil }
            return Data(bytes: bytes, count: req.pointee.Element.Word.Length)
        }
        var rawOwner = output(for: CSSM_ACL_OWNER_PROTOTYPE()), entries = output(for: CSSM_ACL_ENTRY_INFO())
        var count: UInt32 = 0
        try checked(SecAccessGetOwnerAndACL(access, &rawOwner, &count, &entries), "Read key access policy")
        guard let rawOwner else { throw Failure("Missing key owner") }
        defer { release(rawOwner.pointee.TypedSubject); free(rawOwner); free(entries) }
        owner = rawOwner.pointee.Delegate == 0 ? codeRequirement(rawOwner.pointee.TypedSubject) : nil
        grants = UnsafeBufferPointer(start: entries, count: Int(count)).map { entry in
            let acl = entry.EntryPublicInfo, group = acl.Authorization
            defer { release(acl.TypedSubject); free(group.AuthTags) }
            let rights = Array(UnsafeBufferPointer(start: group.AuthTags, count: Int(group.NumberOfAuthTags)))
            return Grant(handle: entry.EntryHandle, rights: rights,
                         requirement: acl.Delegate == 0 ? codeRequirement(acl.TypedSubject) : nil)
        }
    }

    package init(key: SecKey) throws {
        var access: SecAccess?
        try checked(SecKeychainItemCopyAccess(unsafeBitCast(key, to: SecKeychainItem.self), &access), "Read installed key ACL")
        try self.init(access!)
    }
}

package struct Partition {
    let access: SecAccess
    let entry: SecACL
    let apps: CFArray?
    let prompt: SecKeychainPromptSelector
    package let identifiers: [String]

    package init(_ key: SecKey) throws {
        try self.init(item: unsafeBitCast(key, to: SecKeychainItem.self))
    }
    package init(item: SecKeychainItem) throws {
        var access: SecAccess?
        try checked(SecKeychainItemCopyAccess(item, &access), "Read stored key access")
        guard let entries = SecAccessCopyMatchingACLList(access!, kSecACLAuthorizationPartitionID) as? [SecACL], entries.count == 1
        else { throw Failure("Missing partition ACL") }
        self.access = access!
        entry = entries[0]
        var apps: CFArray?, description: CFString?, prompt = SecKeychainPromptSelector()
        try checked(SecACLCopyContents(entry, &apps, &description, &prompt), "Read partition ACL")
        self.apps = apps
        self.prompt = prompt
        guard let source = description as String?, source.utf8.count % 2 == 0 else { throw Failure("Invalid partition metadata") }
        var data = Data(), remaining = source[...]
        while !remaining.isEmpty {
            guard let b = UInt8(remaining.prefix(2), radix: 16) else { throw Failure("Invalid partition hex") }
            data.append(b)
            remaining = remaining.dropFirst(2)
        }
        guard let list = try PropertyListSerialization.propertyList(from: data, format: nil) as? Object,
              let ids = list["Partitions"] as? [String], !ids.isEmpty else { throw Failure("Invalid partition list") }
        identifiers = ids
    }
    package func replace(with ids: [String], on item: SecKeychainItem, password: UnsafeRawBufferPointer) throws {
        typealias SetAccess = @convention(c) (SecKeychainItem, SecAccess, UInt32, UnsafeRawPointer?) -> OSStatus
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "SecKeychainItemSetAccessWithPassword")
        else { throw Failure("SecKeychainItemSetAccessWithPassword unavailable") }
        let xml = try PropertyListSerialization.data(fromPropertyList: ["Partitions": ids], format: .xml, options: 0)
        try checked(SecACLSetContents(entry, apps, hex(xml) as CFString, prompt), "Prepare partition change")
        let setAccess = unsafeBitCast(sym, to: SetAccess.self)
        try checked(setAccess(item, access, UInt32(password.count), password.baseAddress), "Change stored partition")
        try check(try Set(Partition(item: item).identifiers) == Set(ids), "Stored partition mismatch")
    }
}
package extension SigningPolicy {
    func validate() throws {
        try check(try authorizesOnly(requirementData(KeyAgentSupport.requirement("identifier \"\(agentID)\""))), "Unexpected signer ACL")
    }
}
