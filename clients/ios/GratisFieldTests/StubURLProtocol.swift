// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A URLProtocol that answers from a closure, so the sign-in code runs against a
/// scripted token endpoint with no network. Each test makes its own session.
final class StubURLProtocol: URLProtocol {
    struct Reply {
        var status = 200
        var body = Data()
        var headers: [String: String] = [:]
        static func json(_ object: Any, status: Int = 200) -> Reply {
            Reply(status: status, body: (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
        }
    }

    /// Requests seen, in order, with their bodies (URLSession moves the body to a stream).
    nonisolated(unsafe) static var requests: [(url: URL, method: String, body: String)] = []
    nonisolated(unsafe) static var handler: ((URLRequest) -> Reply)?

    static func makeSession(_ handler: @escaping (URLRequest) -> Reply) -> URLSession {
        requests = []
        Self.handler = handler
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var body = ""
        if let data = request.httpBody {
            body = String(decoding: data, as: UTF8.self)
        } else if let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                data.append(buffer, count: n)
            }
            stream.close()
            body = String(decoding: data, as: UTF8.self)
        }
        Self.requests.append((request.url!, request.httpMethod ?? "GET", body))
        let reply = Self.handler?(request) ?? Reply(status: 500)
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
