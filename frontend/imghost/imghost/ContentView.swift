import SwiftUI

struct ContentView: View {
    @EnvironmentObject var authState: AuthState
    @StateObject private var subscriptionState = SubscriptionState.shared
    @AppStorage("hasCompletedOnboarding") private var hasCompletedOnboarding = false
    @State private var selectedTab = 0

    private var onboardingDone: Bool { hasCompletedOnboarding || SampleMode.isEnabled }

    var body: some View {
        Group {
            if !onboardingDone {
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
            } else if !authState.isEmailVerified {
                // Logged in but email not verified
                EmailVerificationView()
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
                            Text("auth.verify_email.button.sign_out")
                                .font(.system(size: 11, weight: .medium, design: .monospaced))
                                .foregroundStyle(Color.brutalTextSecondary)
                                .tracking(1)
                        }
                    }
                }
                .preferredColorScheme(.dark)
            } else if subscriptionState.shouldShowPaywall {
                VStack(spacing: 0) {
                    PaywallView()
                    Button(String(localized: "settings.account.button.sign_out")) {
                        authState.logout()
                    }
                    .padding()
                }
                .background(Color.brutalBackground)
                .environmentObject(subscriptionState)
            } else {
                TabView(selection: $selectedTab) {
                    HistoryView()
                        .tabItem {
                            Label("Media", systemImage: "square.grid.2x2")
                        }
                        .tag(0)

                    UploadView()
                        .tabItem {
                            Label("Upload", systemImage: "arrow.up.circle")
                        }
                        .tag(1)

                    NavigationStack {
                        SettingsView()
                    }
                    .tabItem {
                        Label("Settings", systemImage: "gearshape")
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
        #if DEBUG
        .task {
            // Debug-only (`-imghostSampleShare`): open the system share sheet with a generated
            // sample image so the share extension can be exercised by e2e tests.
            guard SampleMode.share else { return }
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            presentSampleShareSheet()
        }
        #endif
        .task {
            // Check subscription status when authenticated
            if authState.isAuthenticated && authState.isEmailVerified {
                await subscriptionState.checkStatus()
            }
        }
        .onChange(of: authState.isAuthenticated) { _, isAuthenticated in
            if isAuthenticated && authState.isEmailVerified {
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
}

#if DEBUG
private func presentSampleShareSheet() {
    let size = CGSize(width: 64, height: 64)
    let image = UIGraphicsImageRenderer(size: size).image { ctx in
        UIColor.systemTeal.setFill()
        ctx.fill(CGRect(origin: .zero, size: size))
    }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("sample.png")
    try? image.pngData()?.write(to: url)
    guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
          let root = scene.windows.first?.rootViewController else { return }
    var top = root
    while let presented = top.presentedViewController { top = presented }
    top.present(UIActivityViewController(activityItems: [url], applicationActivities: nil), animated: true)
}
#endif

#Preview {
    ContentView()
        .environmentObject(AuthState.shared)
}
