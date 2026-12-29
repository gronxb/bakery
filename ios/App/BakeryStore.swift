import BakeNativeKit
import Foundation
import SQLite3
import UIKit

final class BakeryStore: NativeModule {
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
    AsyncFunction("open") { (link: String) in
      guard let url = URL(string: link), ["https", "http"].contains(url.scheme?.lowercased()) else { return }
      _ = await UIApplication.shared.open(url)
    }
  }

  private static func access(_ key: String, _ value: String?) throws -> String {
    let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                appropriateFor: nil, create: true)
    var db: OpaquePointer?
    defer { sqlite3_close(db) }
    guard sqlite3_open(directory.appendingPathComponent("issues.sqlite").path, &db) == SQLITE_OK else {
      throw CocoaError(.fileReadUnknown)
    }
    sqlite3_busy_timeout(db, 3000)
    guard sqlite3_exec(db, "CREATE TABLE IF NOT EXISTS cache (id TEXT PRIMARY KEY, value TEXT NOT NULL)", nil, nil, nil) == SQLITE_OK else {
      throw CocoaError(.fileWriteUnknown)
    }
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
