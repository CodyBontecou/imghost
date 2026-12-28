import SwiftUI

/// Shows the account's API key so it can be pasted into the Obsidian plugin or a script.
struct APIKeyView: View {
    @Environment(\.dismiss) private var dismiss

    @State private var apiKey: String?
    @State private var isLoading = false
    @State private var didCopy = false
    @State private var errorMessage: String?
    @State private var showResetConfirmation = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                Text("settings.api_key.title")
                    .font(.system(size: 20, weight: .bold))
                Spacer()
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("settings.api_key.close"))
            }

            Text("settings.api_key.explanation")
                .font(.system(size: 14))
                .foregroundStyle(Color.brutalTextSecondary)

            Group {
                if let apiKey {
                    Text(verbatim: apiKey)
                        .textSelection(.enabled)
                        .privacySensitive()
                        .accessibilityIdentifier("api-key")
                } else if isLoading {
                    ProgressView()
                } else {
                    Text(verbatim: errorMessage ?? "")
                        .foregroundStyle(Color.brutalError)
                }
            }
            .font(.system(size: 13, design: .monospaced))
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.horizontal, 12)
            .overlay(Rectangle().stroke(Color.brutalBorder, lineWidth: 1))

            HStack(spacing: 24) {
                if let apiKey {
                    Button(didCopy ? String(localized: "settings.api_key.copied") : String(localized: "settings.api_key.copy")) {
                        copy(apiKey)
                    }
                    Button(String(localized: "settings.api_key.reset"), role: .destructive) {
                        showResetConfirmation = true
                    }
                    .foregroundStyle(Color.brutalError)
                } else if !isLoading {
                    Button(String(localized: "paywall.button.retry")) {
                        Task { await load { try await AuthService.shared.getAPIKey() } }
                    }
                }
            }
            .buttonStyle(.plain)
            .font(.system(size: 14, weight: .semibold))
            .disabled(isLoading)

            Spacer(minLength: 0)
        }
        .padding(24)
        .foregroundStyle(Color.white)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.brutalBackground)
        .preferredColorScheme(.dark)
        .task { await load { try await AuthService.shared.getAPIKey() } }
        .alert(String(localized: "settings.api_key.reset.title"), isPresented: $showResetConfirmation) {
            Button(String(localized: "settings.api_key.reset"), role: .destructive) {
                Task { await load { try await AuthService.shared.resetAPIKey() } }
            }
            Button(String(localized: "settings.alert.delete_account.button.cancel"), role: .cancel) {}
        } message: {
            Text("settings.api_key.reset.message")
        }
    }

    private func load(_ request: () async throws -> String) async {
        isLoading = true
        errorMessage = nil
        didCopy = false
        do {
            apiKey = try await request()
        } catch {
            // After a failed reset the old key may or may not still work, so don't keep showing it.
            apiKey = nil
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func copy(_ key: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(key, forType: .string)
        #else
        UIPasteboard.general.string = key
        #endif
        didCopy = true
    }
}
