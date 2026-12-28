import SwiftUI
import AuthenticationServices

struct MacLoginView: View {
    @EnvironmentObject var authState: AuthState

    @State private var isLoading = false
    @State private var errorMessage: String?

    var body: some View {
        ZStack {
            Color.brutalBackground.ignoresSafeArea()

            HStack(spacing: 0) {
                // Left: Branding
                VStack(spacing: 0) {
                    Spacer()

                    VStack(alignment: .leading, spacing: 12) {
                        Image("AppIconImage")
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(width: 48, height: 48)
                            .clipShape(RoundedRectangle(cornerRadius: 8))

                        Text("auth.login.app_name")
                            .font(.system(size: 72, weight: .black))
                            .foregroundStyle(Color.white)

                        HStack {
                            Rectangle()
                                .fill(Color.white)
                                .frame(width: 24, height: 1)
                            Text("auth.login.tagline")
                                .font(.system(size: 11, weight: .medium, design: .monospaced))
                                .foregroundStyle(Color.brutalTextSecondary)
                                .tracking(2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 48)

                    Spacer()
                }
                .frame(maxWidth: .infinity)
                .background(Color.brutalBackground)

                // Right: Login form
                VStack(spacing: 0) {
                    Spacer()

                    VStack(spacing: 24) {
                        // Title
                        VStack(alignment: .leading, spacing: 4) {
                            Text("auth.login.section.sign_in")
                                .font(.system(size: 28, weight: .black))
                                .foregroundStyle(Color.white)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        // No personal information required before purchase.
                        VStack(spacing: 8) {
                            Button(action: continueWithoutAccount) {
                                HStack(spacing: 8) {
                                    if isLoading {
                                        ProgressView()
                                            .progressViewStyle(CircularProgressViewStyle(tint: .black))
                                            .scaleEffect(0.7)
                                    } else {
                                        Text("View plans without account")
                                            .font(.system(size: 13, weight: .bold, design: .monospaced))
                                            .tracking(1)
                                    }
                                }
                                .foregroundStyle(Color.black)
                                .frame(maxWidth: .infinity)
                                .frame(height: 44)
                                .background(Color.white)
                            }
                            .buttonStyle(.plain)
                            .disabled(isLoading)

                            Text("No email required to view or purchase. Sign in with Apple if you want your images on other devices.")
                                .font(.system(size: 10))
                                .foregroundStyle(Color.brutalTextTertiary)
                                .multilineTextAlignment(.center)
                        }

                        BrutalDivider(label: "OR SIGN IN")

                        // Error
                        if let errorMessage = errorMessage {
                            Text(errorMessage.uppercased())
                                .font(.system(size: 11, weight: .medium, design: .monospaced))
                                .foregroundStyle(Color.brutalError)
                                .tracking(1)
                        }

                        // Apple Sign In
                        SignInWithAppleButton(.signIn) { request in
                            request.requestedScopes = [.email, .fullName]
                        } onCompletion: { result in
                            handleAppleSignIn(result)
                        }
                        .signInWithAppleButtonStyle(.white)
                        .frame(height: 44)
                        .disabled(isLoading)
                    }
                    .frame(maxWidth: 340)
                    .padding(48)

                    Spacer()
                }
                .frame(maxWidth: .infinity)
                .background(Color.brutalSurface)
            }
        }
    }

    private func continueWithoutAccount() {
        isLoading = true
        errorMessage = nil

        Task {
            do {
                let response = try await AuthService.shared.continueAnonymously()
                await authState.setAuthenticated(response: response)
            } catch let error as AuthError {
                await MainActor.run { errorMessage = error.errorDescription }
            } catch {
                await MainActor.run { errorMessage = String(localized: "auth.login.error.unexpected") }
            }
            await MainActor.run { isLoading = false }
        }
    }

    private func handleAppleSignIn(_ result: Result<ASAuthorization, Error>) {
        switch result {
        case .success(let authorization):
            guard let appleIDCredential = authorization.credential as? ASAuthorizationAppleIDCredential,
                  let identityTokenData = appleIDCredential.identityToken,
                  let identityToken = String(data: identityTokenData, encoding: .utf8) else {
                errorMessage = String(localized: "auth.login.error.no_apple_credential")
                return
            }

            isLoading = true
            errorMessage = nil

            let appleResult = AppleSignInResult(
                identityToken: identityToken,
                userIdentifier: appleIDCredential.user,
                email: appleIDCredential.email,
                fullName: appleIDCredential.fullName
            )

            Task {
                do {
                    let response = try await AuthService.shared.signInWithApple(result: appleResult)
                    await authState.setAuthenticated(response: response)
                } catch let error as AuthError {
                    await MainActor.run { errorMessage = error.errorDescription }
                } catch {
                    await MainActor.run { errorMessage = String(localized: "auth.login.error.apple_failed") }
                }
                await MainActor.run { isLoading = false }
            }

        case .failure(let error):
            if (error as NSError).code != ASAuthorizationError.canceled.rawValue {
                errorMessage = String(format: String(localized: "auth.login.error.apple_failed_detailed"), error.localizedDescription)
            }
        }
    }
}
