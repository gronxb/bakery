import BakeNativeKit
import Foundation
import Security
import SQLite3
import UIKit

final class BakeryStore: NativeModule {
  private static let hostSessionQuery: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "dev.bakery.preview.host",
    kSecAttrAccount as String: "paired-host",
  ]

  private static var pendingPairUrl: String = ""
  private static let pendingLock = NSLock()

  static func setPendingPairUrl(_ url: URL) {
    guard url.scheme?.lowercased() == "bakery",
          url.host?.lowercased() == "pair" || url.path.lowercased() == "/pair" else { return }
    pendingLock.lock()
    pendingPairUrl = url.absoluteString
    pendingLock.unlock()
  }

  private static func consumePendingPairUrl() -> String {
    pendingLock.lock()
    defer { pendingLock.unlock() }
    let value = pendingPairUrl
    pendingPairUrl = ""
    return value
  }

  func definition() -> ModuleDefinition {
    Name("BakeryStore")
    AsyncFunction("auth") { (action: String) in try await GitHubSession.shared.auth(action) }
    AsyncFunction("github") { (path: String, account: String) in try await GitHubSession.shared.get(path, account: account) }
    AsyncFunction("issueStatus") { (path: String, account: String, status: String) in
      try await GitHubSession.shared.get(path, account: account, issueStatus: status)
    }
    AsyncFunction("read") { (key: String) in try Self.access(key, nil) }
    AsyncFunction("write") { (key: String, value: String) in
      _ = try Self.access(key, value)
    }
    AsyncFunction("clearPrefix") { (prefix: String) in
      try Self.clearPrefix(prefix)
    }
    AsyncFunction("hostSessionRead") { () -> String in
      try Self.readHostSession()
    }
    AsyncFunction("hostSessionWrite") { (value: String) in
      try Self.writeHostSession(value)
    }
    AsyncFunction("consumePendingPairUrl") { () -> String in
      Self.consumePendingPairUrl()
    }
    AsyncFunction("open") { (link: String) in
      guard let url = URL(string: link), ["https", "http"].contains(url.scheme?.lowercased()) else { return }
      _ = await UIApplication.shared.open(url)
    }
  }

  private static func readHostSession() throws -> String {
    var query = hostSessionQuery
    query[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return "" }
    guard status == errSecSuccess, let data = result as? Data else {
      throw URLError(.userAuthenticationRequired)
    }
    return String(decoding: data, as: UTF8.self)
  }

  private static func writeHostSession(_ value: String) throws {
    if value.isEmpty {
      let status = SecItemDelete(hostSessionQuery as CFDictionary)
      guard status == errSecSuccess || status == errSecItemNotFound else {
        throw CocoaError(.fileWriteUnknown)
      }
      return
    }
    let data = Data(value.utf8)
    let update = [kSecValueData as String: data]
    let updateStatus = SecItemUpdate(hostSessionQuery as CFDictionary, update as CFDictionary)
    if updateStatus == errSecSuccess { return }
    if updateStatus != errSecItemNotFound {
      _ = SecItemDelete(hostSessionQuery as CFDictionary)
    }
    var item = hostSessionQuery
    item[kSecValueData as String] = data
    item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else {
      throw CocoaError(.fileWriteUnknown)
    }
  }

  private static func openDatabase() throws -> OpaquePointer? {
    let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                appropriateFor: nil, create: true)
    var db: OpaquePointer?
    guard sqlite3_open(directory.appendingPathComponent("issues.sqlite").path, &db) == SQLITE_OK else {
      sqlite3_close(db)
      throw CocoaError(.fileReadUnknown)
    }
    sqlite3_busy_timeout(db, 3000)
    guard sqlite3_exec(db, "CREATE TABLE IF NOT EXISTS cache (id TEXT PRIMARY KEY, value TEXT NOT NULL)", nil, nil, nil) == SQLITE_OK else {
      sqlite3_close(db)
      throw CocoaError(.fileWriteUnknown)
    }
    return db
  }

  private static func clearPrefix(_ prefix: String) throws {
    guard !prefix.isEmpty else { return }
    var db = try openDatabase()
    defer { sqlite3_close(db) }
    var stmt: OpaquePointer?
    defer { sqlite3_finalize(stmt) }
    let copy = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    guard sqlite3_prepare_v2(db, "DELETE FROM cache WHERE substr(id, 1, length(?)) = ?", -1, &stmt, nil) == SQLITE_OK,
          sqlite3_bind_text(stmt, 1, prefix, -1, copy) == SQLITE_OK,
          sqlite3_bind_text(stmt, 2, prefix, -1, copy) == SQLITE_OK,
          sqlite3_step(stmt) == SQLITE_DONE else {
      throw CocoaError(.fileWriteUnknown)
    }
  }

  private static func access(_ key: String, _ value: String?) throws -> String {
    var db = try openDatabase()
    defer { sqlite3_close(db) }
    let sql = value == nil ? "SELECT value FROM cache WHERE id=?" : "INSERT OR REPLACE INTO cache VALUES (?,?)"
    var stmt: OpaquePointer?
    defer { sqlite3_finalize(stmt) }
    let copy = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK,
          sqlite3_bind_text(stmt, 1, key, -1, copy) == SQLITE_OK else { throw CocoaError(.fileReadUnknown) }
    if let value {
      guard sqlite3_bind_text(stmt, 2, value, -1, copy) == SQLITE_OK,
            sqlite3_step(stmt) == SQLITE_DONE else { throw CocoaError(.fileWriteUnknown) }
      return ""
    }
    switch sqlite3_step(stmt) {
    case SQLITE_ROW: return String(cString: sqlite3_column_text(stmt, 0))
    case SQLITE_DONE: return ""
    default: throw CocoaError(.fileReadUnknown)
    }
  }
}
