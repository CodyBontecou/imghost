import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Service responsible for syncing images from the backend to local storage
final class ImageSyncService {
    static let shared = ImageSyncService()

    private static let maxConcurrentThumbnails = 4

    private let historyService = HistoryService.shared
    private let keychainService = KeychainService.shared

    @MainActor private var thumbnailTask: Task<Void, Never>?

    private init() {}

    /// Sync the image list from the backend to local storage.
    /// Returns as soon as the list is saved. Missing thumbnails load in the background,
    /// and `.uploadHistoryDidSync` is posted whenever there is something new to show.
    func syncImages() async throws {
        guard let accessToken = keychainService.loadAccessToken() else {
            throw SyncError.notAuthenticated
        }

        let backendUrl = Config.backendURL
        guard let url = URL(string: "\(backendUrl)/images") else {
            throw SyncError.invalidURL
        }

        var request = URLRequest(url: url)
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")

        let startedAt = Date()
        let (data, response) = try await URLSession.shared.data(for: request)

        guard let httpResponse = response as? HTTPURLResponse else {
            throw SyncError.invalidResponse
        }

        guard httpResponse.statusCode == 200 else {
            throw SyncError.serverError(statusCode: httpResponse.statusCode)
        }

        let images = try JSONDecoder().decode(ImagesResponse.self, from: data).images

        let records = images.map { image in
            UploadRecord(
                id: image.id,
                url: image.url,
                deleteUrl: image.deleteUrl,
                // Backend returns timestamps in milliseconds, divide by 1000 for seconds
                createdAt: Date(timeIntervalSince1970: TimeInterval(image.createdAt) / 1000),
                originalFilename: image.filename
            )
        }
        let saved = try historyService.replaceWithServerRecords(records, fetchStartedAt: startedAt)
        await notifyHistoryChanged()

        // Only images: downloading a whole video can't produce a thumbnail here.
        let imageIds = Set(images.filter { $0.contentType.hasPrefix("image/") }.map(\.id))
        await loadThumbnails(for: saved.filter { $0.thumbnailData == nil && imageIds.contains($0.id) })
    }

    // MARK: - Thumbnails

    /// Start loading thumbnails, replacing any earlier run. Thumbnails already saved are kept.
    @MainActor
    private func loadThumbnails(for records: [UploadRecord]) {
        thumbnailTask?.cancel()
        guard !records.isEmpty else { return }

        thumbnailTask = Task.detached(priority: .utility) { [weak self] in
            for start in stride(from: 0, to: records.count, by: Self.maxConcurrentThumbnails) {
                guard let self, !Task.isCancelled else { return }
                let batch = records[start..<min(start + Self.maxConcurrentThumbnails, records.count)]

                let thumbnails = await withTaskGroup(of: (String, Data?).self) { group in
                    for record in batch {
                        group.addTask { (record.id, await Self.fetchThumbnail(from: record.url)) }
                    }
                    var result: [String: Data] = [:]
                    for await (id, data) in group {
                        result[id] = data
                    }
                    return result
                }

                guard !thumbnails.isEmpty, !Task.isCancelled else { continue }
                do {
                    try self.historyService.setThumbnails(thumbnails)
                    await self.notifyHistoryChanged()
                } catch {
                    print("Saving thumbnails failed: \(error)")
                }
            }
        }
    }

    private static func fetchThumbnail(from urlString: String) async -> Data? {
        guard let url = URL(string: urlString),
              let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return makeThumbnail(from: data)
    }

    private static func makeThumbnail(from data: Data) -> Data? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: Config.thumbnailSize
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }

        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            output, UTType.jpeg.identifier as CFString, 1, nil
        ) else { return nil }
        CGImageDestinationAddImage(
            destination, image,
            [kCGImageDestinationLossyCompressionQuality: Config.thumbnailQuality] as CFDictionary
        )
        return CGImageDestinationFinalize(destination) ? output as Data : nil
    }

    @MainActor
    private func notifyHistoryChanged() {
        NotificationCenter.default.post(name: .uploadHistoryDidSync, object: nil)
    }
}

extension Notification.Name {
    /// Posted on the main thread when a sync has saved new images or thumbnails.
    static let uploadHistoryDidSync = Notification.Name("uploadHistoryDidSync")
}

// MARK: - Response Models

private struct ImagesResponse: Codable {
    let images: [ImageItem]
    let count: Int
}

private struct ImageItem: Codable {
    let id: String
    let filename: String
    let url: String
    let deleteUrl: String
    let sizeBytes: Int
    let contentType: String
    let createdAt: Int

    enum CodingKeys: String, CodingKey {
        case id, filename, url
        case deleteUrl = "delete_url"
        case sizeBytes = "size_bytes"
        case contentType = "content_type"
        case createdAt = "created_at"
    }
}

// MARK: - Errors

enum SyncError: LocalizedError {
    case notAuthenticated
    case invalidURL
    case invalidResponse
    case serverError(statusCode: Int)

    var errorDescription: String? {
        switch self {
        case .notAuthenticated:
            return "Not authenticated"
        case .invalidURL:
            return "Invalid backend URL"
        case .invalidResponse:
            return "Invalid server response"
        case .serverError(let statusCode):
            return "Server error: \(statusCode)"
        }
    }
}
