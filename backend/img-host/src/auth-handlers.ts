// Authentication endpoint handlers
import { sendEmailSES } from './ses';
import { Database } from './database';
import { Auth } from './auth';
import { AppleAuth } from './apple-auth';
import { Analytics } from './analytics';
import { RateLimiter } from './rate-limiter';
import { resolveAuthenticatedUser } from './request-auth';

interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  EMAIL_FROM?: string;
  BASE_URL?: string;
  APPLE_CLIENT_ID?: string;
  APPLE_MAC_CLIENT_ID?: string;
  /** Services ID used by the website. */
  APPLE_WEB_CLIENT_ID?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_REGION?: string;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Send email via AWS SES
async function sendEmail(to: string, subject: string, body: string, env: Env): Promise<boolean> {
  const from = env.EMAIL_FROM || 'noreply@isolated.tech';

  // Fail closed in every environment: email bodies contain authentication secrets.
  if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    throw new Error('SES credentials are not configured');
  }

  await sendEmailSES(
    to,
    subject,
    body,
    from,
    env.AWS_ACCESS_KEY_ID,
    env.AWS_SECRET_ACCESS_KEY,
    env.AWS_REGION || 'us-east-1'
  );
  return true;
}

/**
 * Enhanced registration with email verification and JWT tokens
 * POST /auth/register
 */
export async function handleRegisterV2(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const analytics = new Analytics(env.DB);
  const rateLimiter = new RateLimiter(env.DB);

  // Rate limiting for registration
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateLimitCheck = await rateLimiter.checkIpRateLimit(clientIp, '/auth/register', { windowMs: 3600000, maxRequests: 5 }); // 5 per hour

  if (!rateLimitCheck.allowed) {
    return json({
      error: 'Too many registration attempts. Please try again later.',
      retry_after: Math.ceil((rateLimitCheck.reset - Date.now()) / 1000)
    }, 429);
  }

  let body: { email: string; password: string };
  try {
    body = await request.json() as { email: string; password: string };
  } catch {
    return json({ error: 'Invalid request body' }, 400);
  }

  const { email, password } = body;

  if (!email || !password) {
    return json({ error: 'Email and password required' }, 400);
  }

  // Validate email format
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    return json({ error: 'Invalid email format' }, 400);
  }

  // Validate password strength
  if (password.length < 8) {
    return json({ error: 'Password must be at least 8 characters long' }, 400);
  }

  // Check if user already exists
  const existingUser = await db.getUserByEmail(email);
  if (existingUser) {
    return json({ error: 'Email already registered' }, 409);
  }

  // Hash password using PBKDF2
  const passwordHash = await Auth.hashPassword(password);
  const apiToken = Auth.generateApiToken();

  // Create an account without a hosting entitlement
  const user = await db.createUser(email, passwordHash, apiToken, 'free');

  // Generate 6-digit verification code
  const verificationToken = Auth.generateVerificationCode();
  await db.setEmailVerificationToken(user.id, verificationToken, 24 * 60 * 60 * 1000); // 24 hours

  // Send verification email — fail registration if delivery fails
  try {
    await sendEmail(
      email,
      'Your imghost verification code',
      `Your verification code is:\n\n${verificationToken}\n\nEnter this code in the app to verify your email. It expires in 24 hours.`,
      env
    );
  } catch (error) {
    console.error('Register: failed to send verification email:', error);
    // Roll back the created user so they can try again
    try {
      await db.deleteUserAccount(user.id);
    } catch (rollbackErr) {
      console.error('Register: rollback also failed:', rollbackErr);
    }
    return json({ error: 'Failed to send verification email. Please try again.' }, 500);
  }

  // Create JWT tokens
  const jwtSecret = env.JWT_SECRET || 'default-secret-change-in-production';

  const accessToken = await Auth.createJWT(
    {
      sub: user.id,
      email: user.email,
      tier: user.subscription_tier,
      type: 'access'
    },
    3600, // 1 hour
    jwtSecret
  );

  const refreshToken = Auth.generateSecureToken();
  await db.createRefreshToken(user.id, refreshToken, 30 * 24 * 60 * 60 * 1000); // 30 days

  return json({
    access_token: accessToken,
    refresh_token: refreshToken,
    api_token: apiToken, // For backward compatibility
    expires_in: 3600,
    token_type: 'Bearer',
    user_id: user.id,
    email: user.email,
    subscription_tier: user.subscription_tier,
    email_verified: false,
    is_anonymous: false,
    message: 'Registration successful. Please check your email to verify your account.'
  }, 201);
}

/**
 * Anonymous device account sign-in.
 * Lets users purchase IAPs without sharing personal information.
 * POST /auth/anonymous
 */
export async function handleAnonymousSignIn(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const rateLimiter = new RateLimiter(env.DB);

  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateLimitCheck = await rateLimiter.checkIpRateLimit(clientIp, '/auth/anonymous', { windowMs: 3600000, maxRequests: 20 });

  if (!rateLimitCheck.allowed) {
    return json({
      error: 'Too many anonymous sign-ins. Please try again later.',
      retry_after: Math.ceil((rateLimitCheck.reset - Date.now()) / 1000)
    }, 429);
  }

  const user = await db.createAnonymousUser('free');

  const jwtSecret = env.JWT_SECRET || 'default-secret-change-in-production';
  const accessToken = await Auth.createJWT(
    {
      sub: user.id,
      email: user.email,
      tier: user.subscription_tier,
      type: 'access'
    },
    3600,
    jwtSecret
  );

  const refreshToken = Auth.generateSecureToken();
  await db.createRefreshToken(user.id, refreshToken, 30 * 24 * 60 * 60 * 1000);

  return json({
    access_token: accessToken,
    refresh_token: refreshToken,
    api_token: user.api_token,
    expires_in: 3600,
    token_type: 'Bearer',
    user_id: user.id,
    email: user.email,
    subscription_tier: user.subscription_tier,
    email_verified: true,
    is_anonymous: true,
    message: 'Anonymous device account created. You can add an email later to use your account on other devices.'
  }, 201);
}

/**
 * Enhanced login with JWT tokens
 * POST /auth/login
 */
export async function handleLoginV2(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const rateLimiter = new RateLimiter(env.DB);

  try {
    // Rate limiting for login
    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rateLimitCheck = await rateLimiter.checkIpRateLimit(clientIp, '/auth/login', { windowMs: 900000, maxRequests: 10 }); // 10 per 15 minutes

    if (!rateLimitCheck.allowed) {
      return json({
        error: 'Too many login attempts. Please try again later.',
        retry_after: Math.ceil((rateLimitCheck.reset - Date.now()) / 1000)
      }, 429);
    }

    const body = await request.json() as { email: string; password: string };
    const { email, password } = body;

    if (!email || !password) {
      return json({ error: 'Email and password required' }, 400);
    }

    // Get user
    const user = await db.getUserByEmail(email);
    if (!user) {
      return json({ error: 'Invalid credentials' }, 401);
    }

    // Verify password
    const isValid = await Auth.verifyPassword(password, user.password_hash);
    if (!isValid) {
      return json({ error: 'Invalid credentials' }, 401);
    }

    // Create JWT tokens
    const jwtSecret = env.JWT_SECRET || 'default-secret-change-in-production';

    const accessToken = await Auth.createJWT(
      {
        sub: user.id,
        email: user.email,
        tier: user.subscription_tier,
        type: 'access'
      },
      3600, // 1 hour
      jwtSecret
    );

    const refreshToken = Auth.generateSecureToken();
    await db.createRefreshToken(user.id, refreshToken, 30 * 24 * 60 * 60 * 1000); // 30 days

    return json({
      access_token: accessToken,
      refresh_token: refreshToken,
      api_token: user.api_token, // For backward compatibility
      expires_in: 3600,
      token_type: 'Bearer',
      user_id: user.id,
      email: user.email,
      subscription_tier: user.subscription_tier,
      email_verified: user.email_verified === 1,
      is_anonymous: user.is_anonymous === 1
    });
  } catch (error) {
    console.error('Login error:', error);
    return json({ error: 'Invalid request body' }, 400);
  }
}

/**
 * Refresh access token using refresh token
 * POST /auth/refresh
 */
export async function handleRefreshToken(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);

  try {
    const body = await request.json() as { refresh_token: string };
    const { refresh_token } = body;

    if (!refresh_token) {
      return json({ error: 'Refresh token required' }, 400);
    }

    // Verify refresh token
    const tokenRecord = await db.getRefreshToken(refresh_token);
    if (!tokenRecord) {
      return json({ error: 'Invalid or expired refresh token' }, 401);
    }

    // Get user
    const user = await db.getUserById(tokenRecord.user_id);
    if (!user) {
      return json({ error: 'User not found' }, 404);
    }

    // Create new access token
    const jwtSecret = env.JWT_SECRET || 'default-secret-change-in-production';

    const accessToken = await Auth.createJWT(
      {
        sub: user.id,
        email: user.email,
        tier: user.subscription_tier,
        type: 'access'
      },
      3600, // 1 hour
      jwtSecret
    );

    // Optionally rotate refresh token (recommended for security)
    const newRefreshToken = Auth.generateSecureToken();
    const rotated = await db.rotateRefreshToken(refresh_token, user.id, newRefreshToken, 30 * 24 * 60 * 60 * 1000);
    if (!rotated) {
      return json({ error: 'Invalid or expired refresh token' }, 401);
    }

    return json({
      access_token: accessToken,
      refresh_token: newRefreshToken,
      expires_in: 3600,
      token_type: 'Bearer',
      user_id: user.id,
      email: user.email,
      subscription_tier: user.subscription_tier,
      is_anonymous: user.is_anonymous === 1
    });
  } catch (error) {
    console.error('Refresh token failed');
    return json({ error: 'Invalid request body' }, 400);
  }
}

/**
 * Request password reset
 * POST /auth/forgot-password
 */
export async function handleForgotPassword(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const rateLimiter = new RateLimiter(env.DB);

  try {
    // Rate limiting
    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rateLimitCheck = await rateLimiter.checkIpRateLimit(clientIp, '/auth/forgot-password', { windowMs: 3600000, maxRequests: 3 }); // 3 per hour

    if (!rateLimitCheck.allowed) {
      return json({
        error: 'Too many password reset requests. Please try again later.',
        retry_after: Math.ceil((rateLimitCheck.reset - Date.now()) / 1000)
      }, 429);
    }

    let body: { email: string };
    try {
      body = await request.json() as { email: string };
    } catch {
      return json({ error: 'Invalid request body' }, 400);
    }

    const { email } = body;

    if (!email) {
      return json({ error: 'Email required' }, 400);
    }

    // Get user
    const user = await db.getUserByEmail(email);

    // Always return success to prevent email enumeration
    if (!user) {
      return json({
        message: 'If an account exists with this email, you will receive password reset instructions.'
      });
    }

    // Generate password reset token
    const resetToken = Auth.generateSecureToken();
    if (!await db.setPasswordResetToken(user.id, user.email, user.password_hash, resetToken, 60 * 60 * 1000)) {
      // A conversion/password change beat this lookup. Do not rebind or mail a code.
      return json({
        message: 'If an account exists with this email, you will receive password reset instructions.'
      });
    }

    // Both native clients already have a Reset Code field; do not advertise a web form.
    try {
      await sendEmail(
        email,
        'Your imghost password reset code',
        `Your password reset code is:\n\n${resetToken}\n\nIn imghost on iOS or macOS, return to Forgot Password and choose Enter Code. Copy the entire code above into the Reset Code field, then enter and confirm a new password (at least 8 characters).\n\nThis code expires in 1 hour and can be used only once. Requesting another code replaces this one.\n\nUse the same email address you requested this code for when signing in. This also lets you set a password for an account created with Sign in with Apple, without creating a new account.\n\nIf you didn't request this, please ignore this email. Never share this code.`,
        env
      );
    } catch {
      console.error('Forgot password: failed to send reset email');
      return json({ error: 'Failed to send password reset email. Please try again.' }, 500);
    }

    return json({
      message: 'If an account exists with this email, you will receive password reset instructions.'
    });
  } catch (error) {
    console.error('Forgot password failed');
    return json({ error: 'Internal server error' }, 500);
  }
}

/**
 * Reset password with token
 * POST /auth/reset-password
 */
export async function handleResetPassword(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);

  try {
    let body: { token?: unknown; new_password?: unknown };
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return json({ error: 'Invalid request body' }, 400);
      }
      body = parsed as { token?: unknown; new_password?: unknown };
    } catch {
      return json({ error: 'Invalid request body' }, 400);
    }
    const { token, new_password } = body;

    if (typeof token !== 'string' || !token || typeof new_password !== 'string' || !new_password) {
      return json({ error: 'Token and new password required' }, 400);
    }

    // Validate password strength
    if (new_password.length < 8) {
      return json({ error: 'Password must be at least 8 characters long' }, 400);
    }

    // Mail copy/paste can include a trailing newline; existing base64 tokens
    // contain no whitespace. Keep the native POST contract unchanged.
    const resetToken = token.trim();
    const user = await db.getUserByPasswordResetToken(resetToken);
    if (!user) {
      return json({ error: 'Invalid or expired reset token' }, 400);
    }

    // Hash new password
    const passwordHash = await Auth.hashPassword(new_password);

    // Recheck expiry and atomically consume this account's challenge, change its
    // password and revoke refresh sessions. Storage failure leaves the code reusable.
    if (!await db.consumePasswordResetToken(user.id, resetToken, passwordHash)) {
      return json({ error: 'Invalid or expired reset token' }, 400);
    }

    // The reset is already committed. Notification failure must not tell the client
    // the password change failed or encourage retrying a consumed code.
    try {
      await sendEmail(
        user.email,
        'Password Changed',
        'Your password has been successfully changed. If you did not make this change, please contact support immediately.',
        env
      );
    } catch {
      console.error('Reset password: failed to send confirmation email');
    }

    return json({
      message: 'Password successfully reset. Please log in with your new password.'
    });
  } catch (error) {
    console.error('Reset password failed');
    return json({ error: 'Failed to reset password. Please try again.' }, 500);
  }
}

/**
 * Verify email address
 * POST /auth/verify-email
 */
export async function handleVerifyEmail(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);

  try {
    const url = new URL(request.url);
    const token = url.searchParams.get('token');

    if (!token) {
      // Try getting token from body for POST requests
      const body = await request.json() as { token?: string };
      if (!body.token) {
        return json({ error: 'Verification token required' }, 400);
      }

      // Use token from body
      const user = await db.getUserByVerificationToken(body.token);
      if (!user) {
        return json({ error: 'Invalid or expired verification token' }, 400);
      }

      // Mark email as verified
      await db.markEmailAsVerified(user.id);

      // Send welcome email
      await sendEmail(
        user.email,
        'Email Verified - Welcome!',
        'Your email has been successfully verified. You now have full access to all features!',
        env
      );

      return json({
        message: 'Email successfully verified!',
        email_verified: true
      });
    }

    // Token from query parameter (for GET requests)
    const user = await db.getUserByVerificationToken(token);
    if (!user) {
      return json({ error: 'Invalid or expired verification token' }, 400);
    }

    // Mark email as verified
    await db.markEmailAsVerified(user.id);

    // Send welcome email
    await sendEmail(
      user.email,
      'Email Verified - Welcome!',
      'Your email has been successfully verified. You now have full access to all features!',
      env
    );

    return json({
      message: 'Email successfully verified!',
      email_verified: true
    });
  } catch (error) {
    console.error('Verify email error:', error);
    return json({ error: 'Invalid request' }, 400);
  }
}

/**
 * Resend email verification
 * POST /auth/resend-verification
 */
export async function handleResendVerification(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const rateLimiter = new RateLimiter(env.DB);

  try {
    // Rate limiting
    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rateLimitCheck = await rateLimiter.checkIpRateLimit(clientIp, '/auth/resend-verification', { windowMs: 3600000, maxRequests: 10 }); // 10 per hour

    if (!rateLimitCheck.allowed) {
      return json({
        error: 'Too many requests. Please try again later.',
        retry_after: Math.ceil((rateLimitCheck.reset - Date.now()) / 1000)
      }, 429);
    }

    let body: { email: string };
    try {
      body = await request.json() as { email: string };
    } catch {
      return json({ error: 'Invalid request body' }, 400);
    }

    const { email } = body;

    if (!email) {
      return json({ error: 'Email required' }, 400);
    }

    // Get user
    const user = await db.getUserByEmail(email);
    if (!user) {
      // Return success to prevent email enumeration
      return json({ message: 'If your email is registered, you will receive a verification email.' });
    }

    // Check if already verified
    if (user.email_verified === 1) {
      return json({ error: 'Email already verified' }, 400);
    }

    // Generate new 6-digit verification code
    const verificationToken = Auth.generateVerificationCode();
    await db.setEmailVerificationToken(user.id, verificationToken, 24 * 60 * 60 * 1000); // 24 hours

    try {
      await sendEmail(
        email,
        'Your imghost verification code',
        `Your verification code is:\n\n${verificationToken}\n\nEnter this code in the app to verify your email. It expires in 24 hours.`,
        env
      );
    } catch (error) {
      console.error('Resend verification: failed to send email:', error);
      return json({ error: 'Failed to send verification email. Please try again.' }, 500);
    }

    return json({
      message: 'If your email is registered, you will receive a verification email.'
    });
  } catch (error) {
    console.error('Resend verification error:', error);
    return json({ error: 'Internal server error' }, 500);
  }
}

/**
 * Delete user account and all associated data
 * DELETE /auth/account
 * Requires: JWT access token or API key
 */
export async function handleDeleteAccount(request: Request, env: Env, r2Bucket: R2Bucket): Promise<Response> {
  const db = new Database(env.DB);

  try {
    // Verify authentication (JWT access token or API key)
    const user = await resolveAuthenticatedUser(request, env, db);
    if (!user) {
      return json({ error: 'Unauthorized' }, 401);
    }

    // Delete all user data from database and get R2 keys
    const { deletedImages } = await db.deleteUserAccount(user.id);

    // Delete all images from R2 storage
    for (const r2Key of deletedImages) {
      try {
        await r2Bucket.delete(r2Key);
      } catch (error) {
        // Log but don't fail - the database records are already deleted
        console.error(`Failed to delete R2 object ${r2Key}:`, error);
      }
    }

    return json({
      message: 'Account and all data have been permanently deleted',
      deleted_images_count: deletedImages.length
    });
  } catch (error) {
    console.error('Delete account error:', error);
    return json({ error: 'Failed to delete account' }, 500);
  }
}

/**
 * Sign in with Apple
 * POST /auth/apple
 *
 * Request body:
 * {
 *   identity_token: string,    // JWT from ASAuthorizationAppleIDCredential
 *   user_identifier?: string,  // User ID from ASAuthorizationAppleIDCredential (apps only)
 *   email?: string,           // Only provided on first sign-in
 *   full_name?: {             // Only provided on first sign-in
 *     given_name?: string,
 *     family_name?: string
 *   }
 * }
 */
export async function handleAppleSignIn(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const rateLimiter = new RateLimiter(env.DB);

  try {
    // Rate limiting
    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rateLimitCheck = await rateLimiter.checkIpRateLimit(
      clientIp,
      '/auth/apple',
      { windowMs: 900000, maxRequests: 10 } // 10 per 15 minutes
    );

    if (!rateLimitCheck.allowed) {
      return json({
        error: 'Too many sign-in attempts. Please try again later.',
        retry_after: Math.ceil((rateLimitCheck.reset - Date.now()) / 1000)
      }, 429);
    }

    const body = await request.json() as {
      identity_token: string;
      user_identifier?: string;
      email?: string;
      full_name?: {
        given_name?: string;
        family_name?: string;
      };
    };

    const { identity_token, user_identifier } = body;

    if (!identity_token) {
      return json({ error: 'identity_token is required' }, 400);
    }

    // Verify the identity token with Apple
    // Accept the iOS and macOS bundle IDs and the website's Services ID
    const iosClientId = env.APPLE_CLIENT_ID || 'com.codybontecou.imghost';
    const macClientId = env.APPLE_MAC_CLIENT_ID || `${iosClientId}.mac`;
    const webClientId = env.APPLE_WEB_CLIENT_ID || `${iosClientId}.web`;
    const tokenPayload = await AppleAuth.verifyIdentityToken(identity_token, [iosClientId, macClientId, webClientId]);

    if (!tokenPayload) {
      return json({ error: 'Invalid Apple identity token' }, 401);
    }

    // The apps also send the user identifier; it must match the token's subject
    if (user_identifier && tokenPayload.sub !== user_identifier) {
      return json({ error: 'User identifier mismatch' }, 401);
    }

    const appleUserId = tokenPayload.sub;
    // Returning users are matched by the verified Apple subject; no email needed
    let user = await db.getUserByAppleId(appleUserId);

    if (!user) {
      // Only a verified email claim from the signed token may link or create an account
      const claimedVerified = (tokenPayload.email_verified as unknown) === true ||
        (tokenPayload.email_verified as unknown) === 'true';
      const email = tokenPayload.email && claimedVerified ? tokenPayload.email : undefined;

      if (!email) {
        return json({ error: 'A verified email is required for sign-in' }, 400);
      }

      const existing = await db.getUserByEmail(email);

      if (existing) {
        if (existing.apple_user_id && existing.apple_user_id !== appleUserId) {
          return json({ error: 'Account is already linked to a different Apple ID' }, 409);
        }
        user = existing;

        if (user.email_verified !== 1) {
          // Unverified account: reset all pre-existing credentials while linking
          user.api_token = await db.linkAppleIdToUnverifiedUser(user.id, appleUserId);
          user.password_hash = 'APPLE_SIGN_IN_ONLY';
          user.email_verified = 1;
        } else {
          await db.linkAppleIdToUser(user.id, appleUserId);
        }
      } else {
        // Create an Apple account without a hosting entitlement
        user = await db.createAppleUser(email, appleUserId, 'free');
      }
    }

    // Create JWT tokens (same as regular login)
    const jwtSecret = env.JWT_SECRET || 'default-secret-change-in-production';

    const accessToken = await Auth.createJWT(
      {
        sub: user.id,
        email: user.email,
        tier: user.subscription_tier,
        type: 'access'
      },
      3600, // 1 hour
      jwtSecret
    );

    const refreshToken = Auth.generateSecureToken();
    await db.createRefreshToken(user.id, refreshToken, 30 * 24 * 60 * 60 * 1000); // 30 days

    return json({
      access_token: accessToken,
      refresh_token: refreshToken,
      api_token: user.api_token,
      expires_in: 3600,
      token_type: 'Bearer',
      user_id: user.id,
      email: user.email,
      subscription_tier: user.subscription_tier,
      email_verified: true, // Always true for Apple Sign-In
      is_anonymous: false
    });
  } catch (error) {
    console.error('Apple Sign-In error:', error);
    return json({ error: 'Authentication failed' }, 500);
  }
}
