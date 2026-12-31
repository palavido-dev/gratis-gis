// SPDX-License-Identifier: AGPL-3.0-or-later
import AuthenticationServices
import XCTest
@testable import GratisField

/// The system sheet's completion block can run more than once (1.5.1 crashed on that). The first answer decides, later
/// ones are dropped, and a cancelled or replaced sheet always answers its caller.
final class WebSignInGateTests: XCTestCase {
    private let redirect = URL(string: "gratisgis://auth-callback?code=c&state=s")!

    private func run(_ drive: @escaping (WebSignInGate) -> Void) async throws -> (URL, WebSignInGate) {
        var made: WebSignInGate?
        let url: URL = try await withCheckedThrowingContinuation { cont in
            let gate = WebSignInGate(cont)
            made = gate
            drive(gate)
        }
        return (url, made!)
    }

    func testASecondAnswerIsIgnoredAndDoesNotCrash() async throws {
        let (url, gate) = try await run { gate in
            gate.handle(callback: self.redirect, error: nil)
            gate.handle(callback: self.redirect, error: nil)
            gate.handle(callback: nil, error: ASWebAuthenticationSessionError(.canceledLogin))
        }
        XCTAssertEqual(url, redirect)
        XCTAssertEqual(gate.dropped, 2)
        XCTAssertFalse(gate.isWaiting)
    }

    func testTheFirstAnswerWinsWhenItIsACancel() async {
        do {
            _ = try await run { gate in
                gate.handle(callback: nil, error: ASWebAuthenticationSessionError(.canceledLogin))
                gate.handle(callback: self.redirect, error: nil)
            }
            XCTFail("expected a cancel")
        } catch {
            XCTAssertEqual(error as? SignInError, .cancelled)
        }
    }

    func testAnUnknownFailureIsAFailureWithText() async {
        do {
            _ = try await run { $0.handle(callback: nil, error: nil) }
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(error as? SignInError, .failed("Sign-in failed"))
        }
    }

    func testAReplacedSheetAnswersItsCallerOnce() async {
        do {
            _ = try await run { gate in
                gate.finish(.failure(SignInError.cancelled))
                gate.finish(.failure(SignInError.cancelled))
            }
            XCTFail("expected a cancel")
        } catch {
            XCTAssertEqual(error as? SignInError, .cancelled)
        }
    }
}
