import Foundation

/// Why fetching a collection's forms failed, in the words the person is told. The Android app says the same four things.
enum FormFetchProblem: Equatable {
    /// No signal, or the portal did not answer.
    case noConnection
    /// The sign-in has expired.
    case signIn
    /// The account may not read this collection's forms.
    case noAccess
    /// Anything else.
    case other

    init(_ error: Error) {
        if case PortalError.auth(let status, _, _) = error {
            switch status {
            case 401: self = .signIn
            case 403: self = .noAccess
            default: self = .other
            }
        } else if case PortalError.notFound = error {
            // The collection was deleted or unshared since the list loaded: from here it reads the same as no access.
            self = .noAccess
        } else if error is URLError {
            self = .noConnection
        } else {
            self = .other
        }
    }

    var message: String {
        switch self {
        case .noConnection: return String(localized: "collection_open_online_needs_connection")
        case .signIn: return String(localized: "error_session_expired")
        case .noAccess: return String(localized: "collection_fetch_no_access")
        case .other: return String(localized: "collection_fetch_failed")
        }
    }
}
