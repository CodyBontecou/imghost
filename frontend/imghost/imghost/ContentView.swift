import SwiftUI

struct ContentView: View {
    @EnvironmentObject var authState: AuthState
    @StateObject private var subscriptionState = SubscriptionState.shared
    @AppStorage("hasCompletedOnboarding") private var hasCompletedOnboarding = false
    @State private var selectedTab = 0

    var body: some View {
        Group {
            if !hasCompletedOnboarding {
                // First time user - show onboarding
                OnboardingView()
            } else if authState.isLoading || subscriptionState.isLoading || (authState.isAuthenticated && subscriptionState.status == .loading) {
                // Loading state with brutal design
                ZStack {
                    Color.brutalBackground.ignoresSafeArea()

                    VStack(spacing: 24) {
                        Image("AppIconImage")
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(width: 48, height: 48)
                            .clipShape(RoundedRectangle(cornerRadius: 8))

                        BrutalLoading()
                    }
                }
                .preferredColorScheme(.dark)
            } else if !authState.isAuthenticated {
                // Not logged in - show login
                LoginView()
            } else if subscriptionState.status == .error {
                // Transient error checking subscription — show retry, not paywall
                ZStack {
                    Color.brutalBackground.ignoresSafeArea()
                    VStack(spacing: 24) {
                        Image("AppIconImage")
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(width: 48, height: 48)
                            .clipShape(RoundedRectangle(cornerRadius: 8))

                        VStack(spacing: 8) {
                            Text("CONNECTION ISSUE")
                                .font(.system(size: 14, weight: .bold, design: .monospaced))
                                .foregroundStyle(Color.white)
                                .tracking(2)

                            Text("Unable to verify your subscription.\nPlease check your connection and try again.")
                                .font(.system(size: 12))
                                .foregroundStyle(Color.brutalTextSecondary)
                                .multilineTextAlignment(.center)
                        }

                        Button(action: {
                            Task { await subscriptionState.checkStatus() }
                        }) {
                            Text("RETRY")
                                .font(.system(size: 13, weight: .medium, design: .monospaced))
                                .tracking(1)
                                .foregroundStyle(Color.black)
                                .frame(width: 160, height: 44)
                                .background(Color.white)
                        }

                        Button(action: {
                            authState.logout()
                        }) {
                            Text("settings.account.button.sign_out")
                                .font(.system(size: 11, weight: .medium, design: .monospaced))
                                .foregroundStyle(Color.brutalTextSecondary)
                                .tracking(1)
                        }
                    }
                }
                .preferredColorScheme(.dark)
            } else if subscriptionState.shouldBlockApp {
                VStack(spacing: 0) {
                    PaywallView()
                    PaywallAccountActions()
                }
                .background(Color.brutalBackground)
                .environmentObject(subscriptionState)
            } else {
                TabView(selection: $selectedTab) {
                    HistoryView()
                        .tabItem {
                            Label(String(localized: "tab.media"), systemImage: "square.grid.2x2")
                        }
                        .tag(0)

                    uploadTab
                        .tabItem {
                            Label(String(localized: "tab.upload"), systemImage: "arrow.up.circle")
                        }
                        .tag(1)

                    NavigationStack {
                        SettingsView()
                    }
                    .tabItem {
                        Label(String(localized: "tab.settings"), systemImage: "gearshape")
                    }
                    .tag(2)
                }
                .tint(.white)
                .preferredColorScheme(.dark)
                .environmentObject(subscriptionState)
                .onAppear {
                    AppAnalytics.shared.trackTabSelected(AppAnalyticsTab(index: selectedTab))
                }
                .onChange(of: selectedTab) { _, newValue in
                    AppAnalytics.shared.trackTabSelected(AppAnalyticsTab(index: newValue))
                }
            }
        }
        .task {
            // Check subscription status when authenticated
            if authState.isAuthenticated {
                await subscriptionState.checkStatus()
            }
        }
        .onChange(of: authState.isAuthenticated) { _, isAuthenticated in
            if isAuthenticated {
                // Check subscription status on login
                Task {
                    await subscriptionState.checkStatus()
                }
            } else if !isAuthenticated {
                // Reset subscription state on logout
                subscriptionState.reset()
            }
        }
    }

    @ViewBuilder
    private var uploadTab: some View {
        if subscriptionState.shouldShowPaywall {
            PaywallView()
        } else {
            UploadView()
        }
    }
}

/// Sign out and account deletion for people held at the paywall, who can't reach Settings.
private struct PaywallAccountActions: View {
    @EnvironmentObject var authState: AuthState
    @State private var showDeleteConfirmation = false
    @State private var isDeleting = false
    @State private var deleteError: String?

    var body: some View {
        HStack(spacing: 24) {
            Button(String(localized: "settings.account.button.sign_out")) {
                authState.logout()
            }

            Button(String(localized: "settings.action.delete_account.title"), role: .destructive) {
                showDeleteConfirmation = true
            }
        }
        .disabled(isDeleting)
        .padding()
        .alert(String(localized: "settings.alert.delete_account.title"), isPresented: $showDeleteConfirmation) {
            Button(String(localized: "settings.alert.delete_account.button.confirm"), role: .destructive) {
                deleteAccount()
            }
            Button(String(localized: "settings.alert.delete_account.button.cancel"), role: .cancel) {}
        } message: {
            Text("settings.alert.delete_account.message")
        }
        .alert(
            String(localized: "paywall.error.alert.title"),
            isPresented: Binding(get: { deleteError != nil }, set: { if !$0 { deleteError = nil } })
        ) {
            Button(String(localized: "paywall.error.alert.button.ok")) {}
        } message: {
            Text(verbatim: deleteError ?? "")
        }
    }

    private func deleteAccount() {
        isDeleting = true
        Task {
            do {
                try await AuthService.shared.deleteAccount()
                try? HistoryService.shared.clear()
                authState.logout()
            } catch {
                deleteError = error.localizedDescription
            }
            isDeleting = false
        }
    }
}

#Preview {
    ContentView()
        .environmentObject(AuthState.shared)
}
