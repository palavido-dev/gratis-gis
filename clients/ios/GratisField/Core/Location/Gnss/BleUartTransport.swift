// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreBluetooth
import Foundation

/// The Bluetooth LE services that carry a serial stream (the receiver's NMEA text) and the characteristic each one
/// notifies it on. iOS gives an app no Bluetooth Classic serial link (SPP) and no USB serial, which are what the
/// Android app uses, so a receiver has to speak one of these.
///
/// Taken from vendor documentation, none of it checked on a receiver:
/// - Nordic UART Service (base UUID 6E400001-B5A3-F393-E0A9-E50E24DCCA9E; the characteristic ending 0003 sends to the
///   central), which most BLE serial modules and many receiver boards use. Adafruit's UART service page lists both.
/// - The 0xFFE0 service and 0xFFE1 notify characteristic that HM-10 style modules use by default (the HM-10
///   datasheet; the module can be reconfigured to other UUIDs).
/// u-blox's Serial Port Service is left out on purpose: it needs credit based flow control, which this does not do.
enum BleSerial {
    struct Profile {
        let service: CBUUID
        let notify: CBUUID
    }

    static let profiles: [Profile] = [
        Profile(service: CBUUID(string: "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"), notify: CBUUID(string: "6E400003-B5A3-F393-E0A9-E50E24DCCA9E")),
        Profile(service: CBUUID(string: "FFE0"), notify: CBUUID(string: "FFE1")),
    ]

    static var services: [CBUUID] { profiles.map(\.service) }

    static func profile(for service: CBUUID) -> Profile? { profiles.first { $0.service == service } }

    /// Whether the person has refused Bluetooth to the app (not "not asked yet").
    static var denied: Bool {
        switch CBCentralManager.authorization {
        case .denied, .restricted: return true
        default: return false
        }
    }
}

/// Finds receivers by scanning for the serial services above. Created when the picker opens, so the system's
/// Bluetooth prompt appears then and not at launch. The person finds a receiver by name, as in any BLE app: unlike
/// Android's picker there is no paired list to read.
@MainActor
final class BleReceiverScanner: NSObject, ObservableObject, CBCentralManagerDelegate {
    enum State: Equatable {
        case idle
        case scanning
        case off
        case denied
        case unsupported
    }

    @Published private(set) var state: State = .idle
    @Published private(set) var found: [ReceiverChoice] = []

    private var manager: CBCentralManager?
    private var wantScan = false

    /// Start (or restart) a search. Clears the earlier results.
    func start() {
        found = []
        wantScan = true
        if manager == nil { manager = CBCentralManager(delegate: self, queue: .main) }
        else { beginIfReady() }
    }

    func stop() {
        wantScan = false
        manager?.stopScan()
        if state == .scanning { state = .idle }
    }

    private func beginIfReady() {
        guard let manager else { return }
        switch manager.state {
        case .poweredOn:
            if wantScan {
                manager.scanForPeripherals(withServices: BleSerial.services, options: nil)
                state = .scanning
            }
        case .poweredOff: state = .off
        case .unauthorized: state = .denied
        case .unsupported: state = .unsupported
        default: break
        }
    }

    nonisolated func centralManagerDidUpdateState(_ central: CBCentralManager) {
        Task { @MainActor in self.beginIfReady() }
    }

    nonisolated func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                                    advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let id = peripheral.identifier.uuidString
        let name = peripheral.name ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? id
        Task { @MainActor in
            if self.found.contains(where: { $0.address == id }) { return }
            self.found.append(ReceiverChoice(kind: .bluetooth, address: id, name: name))
            self.found.sort { $0.name.lowercased() < $1.name.lowercased() }
        }
    }
}

/// A receiver over Bluetooth LE: connects to the peripheral the person picked, finds a serial service from
/// `BleSerial`, and turns its notifications into a byte stream. Not tested on hardware: written against the
/// CoreBluetooth documentation and checked on recorded NMEA logs through a fake link only.
struct BleUartTransport: GnssTransport {
    /// How long to look for the picked peripheral and connect before giving up.
    var timeoutSeconds: Double = 15

    func open(_ choice: ReceiverChoice) async throws -> GnssConnection {
        let session = BleSession(choice: choice, timeoutSeconds: timeoutSeconds)
        try await session.connect()
        return session
    }
}

/// One open link. Every CoreBluetooth call and callback runs on the main queue (the manager is made with it), which
/// is what makes the unchecked Sendable safe.
final class BleSession: NSObject, GnssConnection, CBCentralManagerDelegate, CBPeripheralDelegate, @unchecked Sendable {
    private let choice: ReceiverChoice
    private let timeoutSeconds: Double
    private var manager: CBCentralManager?
    private var peripheral: CBPeripheral?
    private var notify: CBUUID?
    private var ready: CheckedContinuation<Void, Error>?
    private var continuation: AsyncThrowingStream<Data, Error>.Continuation?
    private var finished = false

    let chunks: AsyncThrowingStream<Data, Error>

    init(choice: ReceiverChoice, timeoutSeconds: Double) {
        self.choice = choice
        self.timeoutSeconds = timeoutSeconds
        var cont: AsyncThrowingStream<Data, Error>.Continuation!
        chunks = AsyncThrowingStream(bufferingPolicy: .unbounded) { cont = $0 }
        continuation = cont
        super.init()
    }

    func connect() async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            DispatchQueue.main.async {
                self.ready = cont
                self.manager = CBCentralManager(delegate: self, queue: .main)
                DispatchQueue.main.asyncAfter(deadline: .now() + self.timeoutSeconds) {
                    self.failSetup(String(format: String(localized: "link_ble_connect_failed"), self.choice.name))
                }
            }
        }
    }

    func close() {
        DispatchQueue.main.async { self.end(nil) }
    }

    // MARK: setup

    private func failSetup(_ message: String) {
        guard let ready else { return }
        self.ready = nil
        ready.resume(throwing: GnssLinkError(message: message))
        end(nil)
    }

    private func finishSetup() {
        guard let ready else { return }
        self.ready = nil
        ready.resume()
    }

    /// Ends the link: stops notifications, cancels the connection, finishes the stream.
    private func end(_ error: Error?) {
        if finished { return }
        finished = true
        manager?.stopScan()
        if let peripheral, let manager {
            manager.cancelPeripheralConnection(peripheral)
        }
        if let error { continuation?.finish(throwing: error) } else { continuation?.finish() }
        continuation = nil
        if let ready { self.ready = nil; ready.resume(throwing: GnssLinkError(message: String(format: String(localized: "link_ble_connect_failed"), choice.name))) }
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            guard let id = UUID(uuidString: choice.address) else {
                failSetup(String(format: String(localized: "link_ble_connect_failed"), choice.name))
                return
            }
            if let p = central.retrievePeripherals(withIdentifiers: [id]).first {
                connectTo(p, central)
            } else {
                // The system no longer knows the identifier (Bluetooth was reset, or the phone restored): look for the
                // receiver by its serial service and match the saved identifier. The setup timeout ends the search.
                central.scanForPeripherals(withServices: BleSerial.services, options: nil)
            }
        case .poweredOff: failSetup(String(localized: "link_bt_off"))
        case .unauthorized: failSetup(String(localized: "link_ble_permission"))
        case .unsupported: failSetup(String(localized: "link_bt_none"))
        default: break
        }
    }

    private func connectTo(_ p: CBPeripheral, _ central: CBCentralManager) {
        peripheral = p
        p.delegate = self
        central.connect(p, options: nil)
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        guard self.peripheral == nil, peripheral.identifier.uuidString.caseInsensitiveCompare(choice.address) == .orderedSame else { return }
        central.stopScan()
        connectTo(peripheral, central)
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        peripheral.discoverServices(BleSerial.services)
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        failSetup(String(format: String(localized: "link_ble_connect_failed"), choice.name))
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        // Before the first notification this is a failed attempt; after it, a link that dropped.
        if ready != nil { failSetup(String(format: String(localized: "link_ble_connect_failed"), choice.name)) }
        else { end(GnssLinkError(message: String(localized: "link_stopped"))) }
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard error == nil, let service = peripheral.services?.first(where: { BleSerial.profile(for: $0.uuid) != nil }),
              let profile = BleSerial.profile(for: service.uuid) else {
            failSetup(String(format: String(localized: "link_ble_no_uart"), choice.name))
            return
        }
        notify = profile.notify
        peripheral.discoverCharacteristics([profile.notify], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard error == nil, let characteristic = service.characteristics?.first(where: { $0.uuid == notify }) else {
            failSetup(String(format: String(localized: "link_ble_no_uart"), choice.name))
            return
        }
        peripheral.setNotifyValue(true, for: characteristic)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        if error != nil || !characteristic.isNotifying { failSetup(String(format: String(localized: "link_ble_no_uart"), choice.name)) }
        else { finishSetup() }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard error == nil, let data = characteristic.value else { return }
        continuation?.yield(data)
    }
}
