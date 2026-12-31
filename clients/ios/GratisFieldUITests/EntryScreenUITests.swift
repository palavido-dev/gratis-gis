// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest

/// The entry screen on a fresh install (the simulator starts clean): one big button and an empty address, never an address
/// already filled in. Tapping the button opens the form.
final class EntryScreenUITests: FieldUITestCase {
    func testAFreshInstallShowsOneBigButtonAndAnEmptyAddress() {
        app.launch()
        let start = element("signin.start")
        XCTAssertTrue(waitFor(start, 90), "the one big button did not appear on a fresh install")
        XCTAssertTrue(element("signin.scan").exists)
        XCTAssertTrue(element("signin.demo").exists)
        XCTAssertFalse(element("signin.portal_url").exists, "the address field is open on a fresh install")
        XCTAssertFalse(element("signin.continue").exists, "Continue shows with no saved portal")
        shot("entry-first-install")

        start.tap()
        let field = element("signin.portal_url")
        XCTAssertTrue(waitForSheet(field, "tapping the button did not open the address field"), "tapping the button did not open the address field")
        XCTAssertTrue((field.value as? String ?? "").isEmpty || (field.value as? String) == "portal.example.org",
                      "the address field started with \(field.value as? String ?? "?")")
        XCTAssertTrue(element("signin.button").exists)
        shot("entry-address-open")
    }

    /// After signing out, the person who signed in before sees Continue for that portal, and the form is one tap away.
    func testAReturningPersonSeesContinueAfterSigningOut() {
        launchAndSignIn()
        let account = app.buttons["Account"]
        XCTAssertTrue(waitFor(account, 30), "the account button did not appear")
        account.tap()
        let signOut = element("account.sign_out")
        XCTAssertTrue(waitForSheet(signOut, "the account page did not open"), "the account page did not open")
        // The page slides in, so wait for the button to be tappable. If it never is, keep a picture and fail.
        let tappableBy = Date().addingTimeInterval(15)
        while !signOut.isHittable && Date() < tappableBy { Thread.sleep(forTimeInterval: 0.25) }
        if !signOut.isHittable { shot("entry-sign-out-not-tappable") }
        XCTAssertTrue(signOut.isHittable, "Sign out was not tappable on the account page after 15 seconds")
        signOut.tap()
        // The confirmation's own Sign out button, looked up inside the dialog.
        let confirm = app.buttons.matching(NSPredicate(format: "label == %@ AND identifier != %@", "Sign out", "account.sign_out")).firstMatch
        XCTAssertTrue(waitForSheet(confirm, "the sign out confirmation did not open"), "the sign out confirmation did not open")
        confirm.tap()

        let proceed = element("signin.continue")
        XCTAssertTrue(waitFor(proceed, 60), "Continue did not show after signing out")
        XCTAssertTrue(element("signin.last_portal").exists)
        XCTAssertFalse(element("signin.start").exists)
        XCTAssertFalse(element("signin.portal_url").exists)
        shot("entry-welcome-back")

        element("signin.other").tap()
        XCTAssertTrue(waitForSheet(element("signin.portal_url"), "Use a different portal did not open the address field"), "Use a different portal did not open the address field")
        shot("entry-different-portal")
    }
}
