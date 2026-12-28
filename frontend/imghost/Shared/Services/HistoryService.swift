import Foundation

final class HistoryService {
    static let shared = HistoryService()

    private let fileManager = FileManager.default
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    /// Guards read-modify-write: thumbnails are saved in the background while the user uploads or deletes.
    private let lock = NSRecursiveLock()

    private var historyFileURL: URL? {
        Config.sharedContainerURL?.appendingPathComponent(Config.historyFileName)
    }

    init() {
        encoder.dateEncodingStrategy = .iso8601
        decoder.dateDecodingStrategy = .iso8601
    }

    // MARK: - Public Methods

    func save(_ record: UploadRecord) throws {
        lock.lock()
        defer { lock.unlock() }
        var records = try loadAll()

        // Remove any existing record with the same ID
        records.removeAll { $0.id == record.id }

        // Add new record at the beginning
        records.insert(record, at: 0)

        // Limit to max count
        if records.count > Config.maxHistoryCount {
            records = Array(records.prefix(Config.maxHistoryCount))
        }

        try write(records)
    }

    func loadAll() throws -> [UploadRecord] {
        guard let url = historyFileURL else {
            throw ImghostError.fileSystemError(underlying: NSError(
                domain: "HistoryService",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Could not access shared container"]
            ))
        }

        guard fileManager.fileExists(atPath: url.path) else {
            return []
        }

        do {
            let data = try Data(contentsOf: url)
            return try decoder.decode([UploadRecord].self, from: data)
        } catch {
            throw ImghostError.fileSystemError(underlying: error)
        }
    }

    func delete(id: String) throws {
        lock.lock()
        defer { lock.unlock() }
        var records = try loadAll()
        records.removeAll { $0.id == id }
        try write(records)
    }

    func clear() throws {
        lock.lock()
        defer { lock.unlock() }
        try write([])
    }

    /// Replace the history with the server's list, keeping thumbnails already on this device
    /// and anything uploaded here after the list was requested. Returns what was saved.
    func replaceWithServerRecords(_ serverRecords: [UploadRecord], fetchStartedAt: Date) throws -> [UploadRecord] {
        lock.lock()
        defer { lock.unlock() }
        let existing = (try? loadAll()) ?? []
        let thumbnails = Dictionary(existing.map { ($0.id, $0.thumbnailData) }, uniquingKeysWith: { first, _ in first })
        let serverIds = Set(serverRecords.map(\.id))

        let newUploads = existing.filter { $0.createdAt >= fetchStartedAt && !serverIds.contains($0.id) }
        let merged = newUploads + serverRecords.map { $0.withThumbnail(thumbnails[$0.id] ?? nil) }
        let records = Array(merged.sorted { $0.createdAt > $1.createdAt }.prefix(Config.maxHistoryCount))
        try write(records)
        return records
    }

    /// Add thumbnails to records that are still in the history.
    func setThumbnails(_ thumbnails: [String: Data]) throws {
        lock.lock()
        defer { lock.unlock() }
        try write(loadAll().map { record in
            thumbnails[record.id].map { record.withThumbnail($0) } ?? record
        })
    }

    func getRecord(id: String) throws -> UploadRecord? {
        let records = try loadAll()
        return records.first { $0.id == id }
    }

    // MARK: - Private Methods

    private func write(_ records: [UploadRecord]) throws {
        guard let url = historyFileURL else {
            throw ImghostError.fileSystemError(underlying: NSError(
                domain: "HistoryService",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Could not access shared container"]
            ))
        }

        do {
            let data = try encoder.encode(records)
            try data.write(to: url, options: .atomic)
        } catch {
            throw ImghostError.fileSystemError(underlying: error)
        }
    }
}
