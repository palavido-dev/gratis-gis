// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreLocation
import Photos

/// The "Also save photos to the gallery" copy: the finished file goes to the Photos library with its time and
/// position. Add-only access (the app cannot read the library). A failure is quiet: the app's own copy is what counts.
/// No GratisGIS album: finding an existing album needs read access, and creating one per photo would litter the library.
enum GalleryCopy {
    /// Ask for add-only access now, so the prompt comes when the switch is turned on and not mid-survey.
    static func requestAccess() async -> Bool {
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        return status == .authorized || status == .limited
    }

    static func save(_ jpeg: Data, takenAt: Date, fix: GpsFix?) async {
        let status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
        guard status == .authorized || status == .limited else { return }
        try? await PHPhotoLibrary.shared().performChanges {
            let request = PHAssetCreationRequest.forAsset()
            request.addResource(with: .photo, data: jpeg, options: nil)
            request.creationDate = takenAt
            if let fix { request.location = CLLocation(latitude: fix.lat, longitude: fix.lon) }
        }
    }
}
