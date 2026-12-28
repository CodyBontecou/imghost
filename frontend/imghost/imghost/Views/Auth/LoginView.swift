import SwiftUI
import AuthenticationServices

struct LoginView: View {
    @EnvironmentObject var authState: AuthState

    @State private var isAppleSignInLoading = false
    @State private var errorMessage: String?
    @State private var showPlansPreview = false

    var body: some View {
        NavigationStack {
            ZStack {
                Color.brutalBackground.ignoresSafeArea()

                ScrollView {
                    VStack(spacing: 0) {
                        // Top bar with logo
                        HStack {
                            Spacer()
                            Image("AppIconImage")
                                .resizable()
                                .aspectRatio(contentMode: .fit)
                                .frame(width: 32, height: 32)
                                .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                        .padding(.horizontal, 24)
                        .padding(.top, 16)

                        // Hero text
                        VStack(alignment: .leading, spacing: 8) {
                            Text("auth.login.title")
                                .font(.system(size: 72, weight: .black))
                                .foregroundStyle(.white)
                                .lineSpacing(-8)

                            HStack {
                                Rectangle()
                                    .fill(Color.white)
                                    .frame(width: 24, height: 1)

                                Text("auth.login.subtitle")
                                    .brutalTypography(.monoSmall, color: .brutalTextSecondary)
                                    .tracking(2)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 24)
                        .padding(.top, 32)
                        .padding(.bottom, 48)

                        // Sign in with Apple
                        VStack(spacing: 24) {
                            SignInWithAppleButton(.signIn) { request in
                                request.requestedScopes = [.email, .fullName]
                            } onCompletion: { result in
                                handleAppleSignInResult(result)
                            }
                            .signInWithAppleButtonStyle(.white)
                            .frame(height: 52)
                            .disabled(isAppleSignInLoading)
                            .overlay {
                                if isAppleSignInLoading {
                                    Rectangle()
                                        .fill(Color.black.opacity(0.3))
                                    ProgressView()
                                        .tint(.black)
                                }
                            }

                            // Error message
                            if let errorMessage = errorMessage {
                                Text(errorMessage.uppercased())
                                    .brutalTypography(.monoSmall, color: .brutalError)
                                    .tracking(1)
                                    .multilineTextAlignment(.center)
                            }
                        }
                        .padding(.horizontal, 24)

                        Spacer(minLength: 48)

                        // View Plans link
                        BrutalTextButton(title: String(localized: "auth.login.button.view_pro_plans")) {
                            showPlansPreview = true
                        }
                        .padding(.bottom, 32)
                    }
                }
            }
            .navigationBarHidden(true)
            .preferredColorScheme(.dark)
            .sheet(isPresented: $showPlansPreview) {
                NavigationStack {
                    PaywallView()
                        .environmentObject(SubscriptionState.shared)
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button {
                                    showPlansPreview = false
                                } label: {
                                    Image(systemName: "xmark")
                                        .foregroundColor(.white)
                                }
                            }
                        }
                }
                .preferredColorScheme(.dark)
            }
        }
    }

    private func handleAppleSignInResult(_ result: Result<ASAuthorization, Error>) {
        switch result {
        case .success(let authorization):
            guard let appleIDCredential = authorization.credential as? ASAuthorizationAppleIDCredential else {
                errorMessage = String(localized: "auth.login.error.invalid_apple_credential")
                return
            }

            guard let identityTokenData = appleIDCredential.identityToken,
                  let identityToken = String(data: identityTokenData, encoding: .utf8) else {
                errorMessage = String(localized: "auth.login.error.no_identity_token")
                return
            }

            let appleResult = AppleSignInResult(
                identityToken: identityToken,
                userIdentifier: appleIDCredential.user,
                email: appleIDCredential.email,
                fullName: appleIDCredential.fullName
            )

            signInWithApple(result: appleResult)

        case .failure(let error):
            if let authError = error as? ASAuthorizationError,
               authError.code == .canceled {
                return
            }
            errorMessage = String(format: String(localized: "auth.login.error.apple_failed"), error.localizedDescription)
        }
    }

    private func signInWithApple(result: AppleSignInResult) {
        isAppleSignInLoading = true
        errorMessage = nil

        Task {
            do {
                let response = try await AuthService.shared.signInWithApple(result: result)
                await authState.setAuthenticated(response: response)
            } catch let error as AuthError {
                await MainActor.run {
                    errorMessage = error.errorDescription
                }
            } catch {
                await MainActor.run {
                    errorMessage = String(localized: "auth.login.error.apple_failed_generic")
                }
            }

            await MainActor.run {
                isAppleSignInLoading = false
            }
        }
    }
}

#Preview {
    LoginView()
        .environmentObject(AuthState.shared)
}
