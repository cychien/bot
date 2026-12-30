import CoreLocation

/// Asks the system once where this device is.
final class LocationRequest: NSObject, CLLocationManagerDelegate {
    enum Failure: Error { case isOff, isUnknown }

    private let manager = CLLocationManager()
    private var waits: CheckedContinuation<CLLocation, any Error>?

    static func find() async throws -> CLLocation {
        let request = LocationRequest()
        return try await withCheckedThrowingContinuation { request.start($0) }
    }

    /// The system then calls back with what the owner allowed before.
    private func start(_ waits: CheckedContinuation<CLLocation, any Error>) {
        self.waits = waits
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.delegate = self
    }

    private func end(_ result: Result<CLLocation, any Error>) {
        manager.delegate = nil
        waits?.resume(with: result)
        waits = nil
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        switch manager.authorizationStatus {
        case .notDetermined: manager.requestWhenInUseAuthorization()
        case .denied, .restricted: end(.failure(Failure.isOff))
        default: manager.requestLocation()
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        if let last = locations.last { end(.success(last)) }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {
        end(.failure((error as? CLError)?.code == .denied ? Failure.isOff : .isUnknown))
    }
}
