import Foundation
import Security

// Fake vault and transport, with no production secrets.
var stored: Data? = Data(#"{"id":42,"login":"demo","token":"before","refresh":"initial"}"#.utf8)
func SecItemCopyMatching(_ query: CFDictionary, _ output: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
  guard let value = stored else { return errSecItemNotFound }
  output?.pointee = value as CFData
  return errSecSuccess
}
func SecItemUpdate(_ query: CFDictionary, _ values: CFDictionary) -> OSStatus {
  stored = (values as NSDictionary)[kSecValueData] as? Data
  return errSecSuccess
}
func SecItemAdd(_ item: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus { fatalError("unexpected save") }
func SecItemDelete(_ query: CFDictionary) -> OSStatus { fatalError("unexpected delete") }
actor StubAPI {
  var refreshes = 0
  var reads = 0
  func call(_ request: URLRequest) async throws -> Data {
    if request.url?.path == "/login/device/code" {
      return Data(#"{"device_code":"test","user_code":"demo","expires_in":60,"interval":5}"#.utf8)
    }
    if request.url?.path == "/user" {
      // Another helper completes login while this account is still being checked.
      stored = Data(#"{"id":13,"login":"winner","token":"other"}"#.utf8)
      return Data(#"{"id":42,"login":"demo"}"#.utf8)
    }
    if request.url?.host == "github.com" {
      if String(data: request.httpBody!, encoding: .utf8)!.contains("device_code=test") {
        return Data(#"{"access_token":"late"}"#.utf8)
      }
      refreshes += 1
      precondition(String(data:request.httpBody!,encoding:.utf8)!.contains("refresh_token=initial"))
      try await Task.sleep(nanoseconds: 50000000)
      return Data(#"{"access_token":"after","refresh_token":"rotated","expires_in":28800}"#.utf8)
    }
    precondition(request.value(forHTTPHeaderField:"Authorization") == "Bearer after")
    reads += 1
    return Data("[]".utf8)
  }
}
let api = StubAPI()
struct URLSession {
  init(configuration: URLSessionConfiguration) {}
  func data(for request: URLRequest) async throws -> (Data,URLResponse) {
    if request.value(forHTTPHeaderField: "Authorization") == "Bearer before" {
      return (Data(), HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!)
    }
    let result = try await api.call(request)
    return (result, HTTPURLResponse(url:request.url!,statusCode:200,httpVersion:nil,headerFields:nil)!)
  }
}
@main struct Probe {
  static func main() async throws {
    let a = GitHubSession(), b = GitHubSession()
    async let first = a.get("repos/org/demo/issues",account:"42")
    async let second = b.get("repos/org/demo/issues",account:"42")
    let results = try await [first,second]
    let rotations=await api.refreshes, reads=await api.reads
    precondition(rotations==1 && reads==2 && results==["[]","[]"])
    let status = try await b.auth("status")
    precondition(!status.contains("after") && !status.contains("rotated"))
    precondition(String(data:stored!,encoding:.utf8)!.contains("rotated"))
    stored = nil
    _ = try await a.auth("start")
    try await Task.sleep(nanoseconds: 5_050_000_000)
    do {
      _ = try await a.auth("poll")
      fatalError("late grant accepted")
    } catch let error as URLError where error.code == .cancelled {}
    let active = try await b.auth("status")
    precondition(active.contains("winner"))
    print("PASS: shared rotation and late login rejection")
  }
}
