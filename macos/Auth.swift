import Foundation
import Security

@main
struct Auth {
  struct Request: Decodable {
    let action: String?
    let path: String?
    let account: String?
    let query: String?
    let label: String?
    let removePriority: String?
    let issueStatus: String?
    let removeStage: String?
  }

  static func main() async {
    // This process also serves unattended MCP clients. Never block on SecurityAgent.
    guard SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else { return }
    let session = GitHubSession.shared
    while let line = readLine() {
      do {
        let request = try JSONDecoder().decode(Request.self, from: Data(line.utf8))
        let result: String
        if let action = request.action {
          result = try await session.auth(action)
        } else if let path = request.path, let account = request.account {
          result = try await session.get(path, account: account, query: request.query, label: request.label, removePriority: request.removePriority, issueStatus: request.issueStatus, removeStage: request.removeStage)
        } else {
          throw URLError(.badURL)
        }
        print(String(decoding: try JSONEncoder().encode(["result": result]), as: UTF8.self))
      } catch {
        let message = (error as NSError).domain == "GitHub" ? error.localizedDescription : "Could not complete GitHub request."
        print(String(decoding: try! JSONEncoder().encode(["failure": message]), as: UTF8.self))
      }
      fflush(stdout)
    }
  }
}
