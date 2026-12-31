import Foundation
import Security

// Only a display name, numeric account ID and the short user code cross the native bridge.
actor GitHubSession {
  static let shared = GitHubSession()

  private struct Login: Codable {
    let id: Int
    let login: String
    let token: String
    let refresh: String?
  }

  private struct Challenge: Decodable {
    let device_code: String
    let user_code: String
    let expires_in: Int
    let interval: Int
  }

  private struct Grant: Decodable {
    let access_token: String?
    let refresh_token: String?
    let error: String?
  }

  private struct User: Decodable {
    let id: Int
    let login: String
  }

  private var challenge: Challenge?
  private var challengeAccount: String?
  private var challengeDenied: String?
  private var challengeEpoch = 0
  private var polling = false
  private var deniedAccount: String?
  private var expires = Date.distantPast
  private var nextPoll = Date.distantPast
  private var delay = 5
  #if os(macOS)
  private let clientID = (try? String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8))?
    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  #else
  private let clientID = Bundle.main.url(forResource: "GitHubClientID", withExtension: "txt")
    .flatMap { try? String(contentsOf: $0, encoding: .utf8) }?
    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  #endif
  private let session = URLSession(configuration: .ephemeral)

  // Synchronize Keychain mutations across the app and all stdio helpers.
  // No credential is written to the lock file.
  private let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("Bakery Preview", isDirectory: true)
  private func lockSession() async throws -> Int32 {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let fd = open(directory.appendingPathComponent("github.lock").path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
    do {
      for _ in 0..<350 {
        if flock(fd, LOCK_EX | LOCK_NB) == 0 { return fd }
        guard errno == EWOULDBLOCK else { break }
        try await Task.sleep(nanoseconds: 100_000_000)
      }
      throw URLError(.timedOut)
    } catch {
      close(fd)
      throw error
    }
  }

  #if os(macOS)
  // This marker contains only a random Keychain item identifier.
  private var slot: URL {
    directory.appendingPathComponent("github-slot-" + clientID.utf8.map { String(format: "%02x", $0) }.joined())
  }
  private var accountKey: String {
    guard let value = try? String(contentsOf: slot, encoding: .utf8), UUID(uuidString: value) != nil else { return clientID }
    return clientID + "." + value
  }
  #else
  private var accountKey: String { clientID }
  #endif

  private var key: [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: "dev.bakery.preview.github",
     kSecAttrAccount as String: accountKey]
  }

  private func login() throws -> Login? {
    guard !clientID.isEmpty else { return nil }
    deniedAccount = nil
    var query = key
    query[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    #if os(macOS)
    if status == errSecAuthFailed || status == errSecInteractionNotAllowed {
      deniedAccount = query[kSecAttrAccount as String] as? String
      return nil
    }
    #endif
    guard status == errSecSuccess, let data = result as? Data else { throw URLError(.userAuthenticationRequired) }
    return try JSONDecoder().decode(Login.self, from: data)
  }

  private func save(_ login: Login, replacing denied: String?) throws {
    var item = key
    item[kSecValueData as String] = try JSONEncoder().encode(login)
    item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    let status = SecItemAdd(item as CFDictionary, nil)
    #if os(macOS)
    // A changed ad-hoc signature can leave a previous item unreadable. Only an
    // explicit, completed GitHub login can create a replacement in that case.
    if status == errSecDuplicateItem, let denied, denied == accountKey, denied == deniedAccount {
      let replacement = UUID().uuidString
      item[kSecAttrAccount as String] = clientID + "." + replacement
      guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw CocoaError(.fileWriteUnknown) }
      try replacement.write(to: slot, atomically: true, encoding: .utf8)
      return
    }
    #endif
    guard status == errSecSuccess else { throw CocoaError(.fileWriteUnknown) }
  }

  private func json(_ values: [String: Any]) throws -> String {
    String(decoding: try JSONSerialization.data(withJSONObject: values), as: UTF8.self)
  }

  private func send(_ url: URL, token: String? = nil, body: Data? = nil, remove: Bool = false, patch: Bool = false) async throws -> Data {
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    request.setValue("Bakery", forHTTPHeaderField: "User-Agent")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
    if remove { request.httpMethod = "DELETE" }
    if let body {
      request.httpMethod = patch ? "PATCH" : "POST"
      request.setValue(url.host == "github.com" ? "application/x-www-form-urlencoded" : "application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = body
    }
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse, http.url?.host == url.host else { throw URLError(.badServerResponse) }
    guard (200...299).contains(http.statusCode) else {
      if http.statusCode == 403 || http.statusCode == 429 {
        let limited = http.value(forHTTPHeaderField: "X-RateLimit-Remaining") == "0" || http.statusCode == 429
        let message = limited ? "GitHub rate limit reached. Try again later." : "Check the repository access granted to Bakery on GitHub."
        throw NSError(domain: "GitHub", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: message])
      }
      let message = http.statusCode == 401 ? "Session expired. Sign out and sign in again." : "GitHub HTTP \(http.statusCode)"
      throw NSError(domain: "GitHub", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: message])
    }
    return data
  }

  private func form(_ fields: [String: String]) -> Data {
    var components = URLComponents()
    components.queryItems = fields.map { URLQueryItem(name: $0.key, value: $0.value) }
    return Data((components.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
  }

  private func authorized(_ url: URL, login current: Login, body: Data?, remove: Bool = false, patch: Bool = false) async throws -> Data {
    do {
      return try await send(url, token: current.token, body: body, remove: remove, patch: patch)
    } catch let error as NSError where error.domain == "GitHub" && error.code == 401 && current.refresh != nil {
      let renewed = try await renew(current)
      return try await send(url, token: renewed.token, body: body, remove: remove, patch: patch)
    }
  }

  private func renew(_ previous: Login) async throws -> Login {
    let fd = try await lockSession()
    defer { close(fd) }
    guard let active = try login(), active.id == previous.id else { throw URLError(.userAuthenticationRequired) }
    if active.token != previous.token { return active }
    guard let refresh = active.refresh else { throw URLError(.userAuthenticationRequired) }
    let fields = ["client_id": clientID, "grant_type": "refresh_token", "refresh_token": refresh]
    let data = try await send(URL(string: "https://github.com/login/oauth/access_token")!, body: form(fields))
    let grant = try JSONDecoder().decode(Grant.self, from: data)
    guard let token = grant.access_token, let next = grant.refresh_token else {
      let message = grant.error == "bad_refresh_token" ? "Session expired. Sign out and sign in again." : "GitHub refresh unavailable. Try again."
      throw NSError(domain: "GitHub", code: 401, userInfo: [NSLocalizedDescriptionKey: message])
    }
    guard try login()?.token == active.token else { throw URLError(.cancelled) }
    let renewed = Login(id: active.id, login: active.login, token: token, refresh: next)
    let update = [kSecValueData as String: try JSONEncoder().encode(renewed)]
    guard SecItemUpdate(key as CFDictionary, update as CFDictionary) == errSecSuccess else { throw CocoaError(.fileWriteUnknown) }
    return renewed
  }

  func auth(_ action: String) async throws -> String {
    if action == "signOut" || action == "cancel" {
      challengeEpoch += 1
      challenge = nil
      polling = false
      if action == "signOut" {
        let fd = try await lockSession()
        defer { close(fd) }
        let status = SecItemDelete(key as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw CocoaError(.fileWriteUnknown) }
      }
    }
    if let current = try login() {
      return try json(["id": String(current.id), "login": current.login])
    }
    if action == "start" && !clientID.isEmpty {
      challengeEpoch += 1
      let epoch = challengeEpoch
      challenge = nil
      polling = false
      let startedAccount = accountKey
      let startedDenied = deniedAccount
      let data = try await send(URL(string: "https://github.com/login/device/code")!,
                                body: form(["client_id": clientID]))
      guard epoch == challengeEpoch else { throw URLError(.cancelled) }
      let code = try JSONDecoder().decode(Challenge.self, from: data)
      challengeAccount = startedAccount
      challengeDenied = startedDenied
      challenge = code
      delay = max(5, code.interval)
      expires = Date().addingTimeInterval(Double(code.expires_in))
      nextPoll = Date().addingTimeInterval(Double(delay))
      return try json(["code": code.user_code, "delay": delay])
    }
    if action == "poll", let code = challenge {
      guard Date() < expires else {
        if challenge?.device_code == code.device_code { challenge = nil }
        return try json(["error": "Code expired. Try again."])
      }
      if polling || Date() < nextPoll { return try json(["delay": delay]) }
      polling = true
      let epoch = challengeEpoch
      defer { if epoch == challengeEpoch { polling = false } }
      nextPoll = Date().addingTimeInterval(Double(delay))
      let fields = ["client_id": clientID, "device_code": code.device_code,
                    "grant_type": "urn:ietf:params:oauth:grant-type:device_code"]
      let data = try await send(URL(string: "https://github.com/login/oauth/access_token")!,
                                body: form(fields))
      guard epoch == challengeEpoch, challenge?.device_code == code.device_code else {
        throw URLError(.cancelled)
      }
      let grant = try JSONDecoder().decode(Grant.self, from: data)
      if grant.error == "slow_down" { delay += 5 }
      if grant.error == "authorization_pending" || grant.error == "slow_down" {
        return try json(["delay": delay])
      }
      guard let token = grant.access_token else {
        if challenge?.device_code == code.device_code { challenge = nil }
        return try json(["error": "GitHub did not approve the sign-in. Try again."])
      }
      let profile = try await send(URL(string: "https://api.github.com/user")!, token: token)
      let user = try JSONDecoder().decode(User.self, from: profile)
      let fd = try await lockSession()
      defer { close(fd) }
      guard epoch == challengeEpoch, challenge?.device_code == code.device_code, accountKey == challengeAccount,
            try login() == nil else { throw URLError(.cancelled) }
      challenge = nil
      try save(Login(id: user.id, login: user.login, token: token, refresh: grant.refresh_token), replacing: challengeDenied)
      return try json(["id": String(user.id), "login": user.login])
    }
    return try json(["configured": !clientID.isEmpty])
  }

  func get(_ path: String, account: String, query: String? = nil, label: String? = nil, removePriority: String? = nil, issueStatus: String? = nil, removeStage: String? = nil) async throws -> String {
    guard let current = try login(), String(current.id) == account,
          var url = URL(string: "https://api.github.com/" + path), url.host == "api.github.com" else {
      throw URLError(.userAuthenticationRequired)
    }
    if let name = removeStage {
      guard query == nil, label == nil, removePriority == nil, issueStatus == nil,
            path.range(of: #"^repos/[\w-]+/[\w.-]+/issues/[1-9][0-9]*/labels$"#, options: .regularExpression) != nil,
            !path.contains("/../"), !path.contains("/./"),
            ["bakery:ready", "bakery:running", "bakery:review", "bakery:blocked", "bakery:verify", "bakery:train"].contains(name) else {
        throw URLError(.badURL)
      }
      url.appendPathComponent(name)
    }
    if let status = issueStatus {
      guard query == nil, label == nil, removePriority == nil,
            path.range(of: #"^repos/[\w-]+/[\w.-]+/issues/[1-9][0-9]*$"#, options: .regularExpression) != nil,
            !path.contains("/../"), !path.contains("/./"),
            ["Draft", "Backlog", "Todo", "In progress", "In review", "Done"].contains(status) else {
        throw URLError(.badURL)
      }
      let fields = status == "Done" ? ["state": "closed", "state_reason": "completed"] : ["status": status]
      let data = try await authorized(url, login: current, body: JSONEncoder().encode(fields), patch: true)
      guard try login()?.id == current.id else { throw URLError(.cancelled) }
      return String(decoding: data, as: UTF8.self)
    }
    if let query {
      guard path == "graphql", query.hasPrefix("query Bakery {") else { throw URLError(.badURL) }
    }
    if let name = removePriority {
      guard query == nil, label == nil,
            path.range(of: #"^repos/[\w-]+/[\w.-]+/issues/[1-9][0-9]*/labels$"#, options: .regularExpression) != nil,
            !path.contains("/../"), !path.contains("/./"),
            name.range(of: #"(?i)^(priority[: -]+)?p[0-4]$"#, options: .regularExpression) != nil else { throw URLError(.badURL) }
      url.appendPathComponent(name)
    }
    if label != nil {
      guard query == nil, path.range(of: #"^repos/[\w-]+/[\w.-]+(?:/issues/[1-9][0-9]*)?/labels$"#, options: .regularExpression) != nil,
            !path.contains("/../"), !path.contains("/./") else { throw URLError(.badURL) }
    }
    let body = try label.map { Data($0.utf8) } ?? query.map { try JSONEncoder().encode(["query": $0]) }
    let data = try await authorized(url, login: current, body: body, remove: removePriority != nil || removeStage != nil)
    guard try login()?.id == current.id else { throw URLError(.cancelled) }
    return String(decoding: data, as: UTF8.self)
  }
}
