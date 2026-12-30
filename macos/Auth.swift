import Foundation
import Security

private actor OutputWriter {
  private let encoder = JSONEncoder()

  func write(_ response: Auth.Response) {
    guard let data = try? encoder.encode(response),
          let line = String(data: data, encoding: .utf8) else { return }
    print(line)
    fflush(stdout)
  }
}

@main
struct Auth {
  struct Request: Decodable {
    let id: Int?
    let action: String?
    let path: String?
    let account: String?
    let query: String?
    let label: String?
    let removePriority: String?
    let issueStatus: String?
    let removeStage: String?
  }

  struct Response: Encodable {
    let id: Int?
    let result: String?
    let failure: String?
  }

  private struct Envelope: Decodable {
    let id: Int?
  }

  static func main() async {
    // This process also serves unattended MCP clients. Never block on SecurityAgent.
    guard SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else { return }
    let session = GitHubSession.shared
    let output = OutputWriter()
    let lines = AsyncStream<String> { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine() {
          continuation.yield(line)
        }
        continuation.finish()
      }
    }
    await withDiscardingTaskGroup { group in
      for await line in lines {
        group.addTask {
          let raw = Data(line.utf8)
          let id = (try? JSONDecoder().decode(Envelope.self, from: raw))?.id
          do {
            let request = try JSONDecoder().decode(Request.self, from: raw)
            let result: String
            if let action = request.action {
              result = try await session.auth(action)
            } else if let path = request.path, let account = request.account {
              result = try await session.get(path, account: account, query: request.query, label: request.label, removePriority: request.removePriority, issueStatus: request.issueStatus, removeStage: request.removeStage)
            } else {
              throw URLError(.badURL)
            }
            await output.write(Response(id: request.id, result: result, failure: nil))
          } catch {
            let message = (error as NSError).domain == "GitHub" ? error.localizedDescription : "Could not complete GitHub request."
            await output.write(Response(id: id, result: nil, failure: message))
          }
        }
      }
    }
  }
}
