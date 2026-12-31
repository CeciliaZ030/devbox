// trusted-producer | swift open-offer.swift   (macOS 12+, T3 Code Beta already open)
// Pairing material stays in stdin, process memory and the targeted Apple event.
import Foundation
#if os(macOS)
import AppKit
import Darwin
#endif

let gateway = "https://t3-gateway.zhangyixin319.workers.dev"
let smoke = "c4d72f79-d60c-4f73-84c0-998821a81c2b"
let desktop = "t3code://app"
let discovery = URL(string: gateway + "/.well-known/t3/environment")!

func stop(_ reason: String) -> Never {
    FileHandle.standardError.write(Data((reason + "\n").utf8))
    exit(1)
}

func pairingLink(_ data: Data) -> URL {
    guard let offer = try? JSONDecoder().decode([String:String].self, from: data),
          offer.count == 3, offer["origin"] == gateway, offer["environmentId"] == smoke,
          let code = offer["credential"], (8...128).contains(code.utf8.count),
          code.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) ||
                                  (48...57).contains($0) || [45,46,95,126].contains($0) }),
          let encoded = (gateway + "/pair#token=" + code).addingPercentEncoding(
            withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))),
          let link = URL(string: "t3code://pair?pairingUrl=" + encoded)
    else { stop("Invalid manager-smoke offer.") }
    return link
}

struct Descriptor: Decodable { let environmentId: String }

func verify(_ data: Data, _ status: Int, _ origin: String?) {
    guard status == 200, origin == desktop,
          let descriptor = try? JSONDecoder().decode(Descriptor.self, from: data),
          descriptor.environmentId == smoke
    else { stop("Desktop discovery, CORS or identity check failed.") }
}

#if OFFER_FIXTURE
// Offline only. One synthetic fixture on stdin. Never open an application.
struct Fixture: Decodable {
    let offer: String
    let body: String
    let status: Int
    let allow: String?
}
guard let f = try? JSONDecoder().decode(Fixture.self, from: FileHandle.standardInput.readDataToEndOfFile())
else { stop("Bad fixture.") }
verify(Data(f.body.utf8), f.status, f.allow)
let url = pairingLink(Data(f.offer.utf8))
guard URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value ==
    gateway + "/pair#token=TEST_ONLY_123" else { stop("Encoding mismatch.") }
#elseif os(macOS)
final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

let app = URL(fileURLWithPath: "/Applications/T3 Code (Beta).app", isDirectory: true)
guard NSWorkspace.shared.runningApplications.contains(where: { $0.bundleURL?.path == app.path })
else { stop("Open T3 Code (Beta) first.") }
if Array(CommandLine.arguments.dropFirst()) == ["--check-running"] { exit(0) }

var metadata = stat()
guard CommandLine.arguments.count == 1, fstat(STDIN_FILENO, &metadata) == 0,
      (metadata.st_mode & mode_t(S_IFMT)) == mode_t(S_IFIFO) else { stop("Expected a piped offer.") }
var bytes = Data()
do {
    while let chunk = try FileHandle.standardInput.read(upToCount: 4097 - bytes.count), !chunk.isEmpty {
        bytes.append(chunk)
        guard bytes.count <= 4096 else { stop("Oversize offer.") }
    }
} catch { stop("Cannot read offer.") }
let link = pairingLink(bytes)
let config = URLSessionConfiguration.ephemeral
config.urlCache = nil
config.httpCookieStorage = nil
config.urlCredentialStorage = nil
config.timeoutIntervalForResource = 20
var request = URLRequest(url: discovery)
request.setValue(desktop, forHTTPHeaderField: "Origin")
do {
    let (data, response) = try await URLSession(configuration: config).data(for: request, delegate: NoRedirect())
    guard let http = response as? HTTPURLResponse, http.url == discovery
    else { stop("Unexpected discovery response.") }
    verify(data, http.statusCode, http.value(forHTTPHeaderField: "Access-Control-Allow-Origin"))
} catch { stop("Desktop discovery transport failed.") }
let options = NSWorkspace.OpenConfiguration()
options.activates = false
options.addsToRecentItems = false
options.createsNewApplicationInstance = false
// The completion-handler overload can otherwise return before Launch Services delivers the URL.
let delivered: Bool = await withCheckedContinuation { continuation in
    NSWorkspace.shared.open([link], withApplicationAt: app, configuration: options) { running, error in
        continuation.resume(returning: error == nil && running?.bundleURL?.path == app.path)
    }
}
guard delivered else { stop("Could not deliver the pairing offer.") }
print("Launch Services confirmed delivery to T3 Code (Beta).")
#else
stop("Requires macOS.")
#endif
