import Foundation
import KeyAgentSupport
import Security

// DER for a self-signed P-256 X.509 leaf. The TBS certificate, like the final
// code signature, is signed in-process with the non-extractable Keychain key.
private func der(_ tag: UInt8, _ value: Data) -> Data {
    var n = value.count, length = Data()
    if n < 128 { length.append(UInt8(n)) } else {
        while n != 0 { length.insert(UInt8(n & 255), at: 0); n >>= 8 }
        length.insert(0x80 | UInt8(length.count), at: 0)
    }
    return Data([tag]) + length + value
}
private func seq(_ fields: Data...) -> Data { der(0x30, fields.reduce(Data(), +)) }
private func oid(_ value: [UInt8]) -> Data { der(6, Data(value)) }
private func bits(_ data: Data) -> Data { der(3, Data([0]) + data) }
func makeCertificate(name commonName: String, publicPoint: Data, key: SecKey) throws -> SecCertificate {
    let algorithm = seq(oid([0x2a,0x86,0x48,0xce,0x3d,4,3,2])) // ecdsa-with-SHA256
    let name = seq(der(0x31, seq(oid([0x55,4,3]), der(0x0c, Data(commonName.utf8)))))
    let spki = seq(seq(oid([0x2a,0x86,0x48,0xce,0x3d,2,1]), oid([0x2a,0x86,0x48,0xce,0x3d,3,1,7])), bits(publicPoint))
    let critical = der(1, Data([255]))
    let constraints = seq(oid([0x55,0x1d,0x13]), critical, der(4, seq()))
    let usage = seq(oid([0x55,0x1d,0x0f]), critical, der(4, der(3, Data([7,128]))))
    let eku = seq(oid([0x55,0x1d,0x25]), critical, der(4, seq(oid([0x2b,6,1,5,5,7,3,3]))))
    let validity = seq(der(0x17, Data("200101000000Z".utf8)), der(0x18, Data("20991231235959Z".utf8)))
    var serial = UUID().uuid
    let serialBytes = withUnsafeBytes(of: &serial) { Data($0) }
    let tbs = seq(der(0xa0, der(2, Data([2]))), der(2, Data([1]) + serialBytes), algorithm, name, validity, name,
                  spki, der(0xa3, seq(constraints, usage, eku)))
    let certificate = try seq(tbs, algorithm, bits(sign(tbs, with: key)))
    guard let cert = SecCertificateCreateWithData(nil, certificate as CFData) else { throw Failure("Invalid self-signed certificate") }
    try check(try point(SecCertificateCopyKey(cert)!) == publicPoint, "Certificate public key mismatch")
    return cert
}
