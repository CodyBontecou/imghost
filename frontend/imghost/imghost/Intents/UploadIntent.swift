import AppIntents
import Foundation
import UniformTypeIdentifiers

/// "Upload to imghost" in the Shortcuts app: takes files, returns their links.
struct UploadIntent: AppIntent {
    static let title: LocalizedStringResource = "intent.upload.title"
    static let description = IntentDescription("intent.upload.description")

    @Parameter(title: "intent.upload.files", supportedTypeIdentifiers: ["public.image", "public.movie"])
    var files: [IntentFile]

    static var parameterSummary: some ParameterSummary {
        Summary("intent.upload.summary \(\.$files)")
    }

    func perform() async throws -> some IntentResult & ReturnsValue<[String]> {
        guard UploadService.shared.isConfigured else { throw UploadIntentError.signedOut }

        var links: [String] = []
        for file in files {
            let (data, filename) = UploadQualityService.shared.processForUpload(
                data: file.data,
                filename: Self.filename(for: file)
            )
            await track { $0.trackUploadStarted(source: .shortcut, filename: filename, byteCount: data.count) }
            do {
                let record = try await UploadService.shared.upload(imageData: data, filename: filename) { _ in }
                try? HistoryService.shared.save(record)
                links.append(LinkFormatService.shared.format(url: record.url, filename: record.originalFilename))
                await track { $0.trackUploadFinished(source: .shortcut, filename: filename, byteCount: data.count) }
            } catch {
                await track { $0.trackUploadFailed(source: .shortcut, error: error, filename: filename, byteCount: data.count) }
                throw error
            }
        }
        return .result(value: links)
    }

    /// Shortcuts can hand over a file without an extension; the server needs one to serve it.
    private static func filename(for file: IntentFile) -> String {
        guard (file.filename as NSString).pathExtension.isEmpty,
              let fileExtension = file.type?.preferredFilenameExtension else { return file.filename }
        return "\(file.filename.isEmpty ? "upload" : file.filename).\(fileExtension)"
    }

    @MainActor
    private func track(_ event: (AppAnalytics) -> Void) {
        event(AppAnalytics.shared)
    }
}

enum UploadIntentError: Error, CustomLocalizedStringResourceConvertible {
    case signedOut

    var localizedStringResource: LocalizedStringResource { "intent.upload.error.signed_out" }
}
