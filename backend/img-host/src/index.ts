import { generatePublicId } from './ids';
import { Database } from './database';
import { Auth } from './auth';
import { extractAuthCredential, resolveAuthenticatedUser } from './request-auth';
import { ExportService } from './export';
import { Analytics } from './analytics';
import { RateLimiter, getIpRateLimitConfig } from './rate-limiter';
import { stripLocation } from './strip-location';
import { ContentModerator, HiveModerationClient, computeFileSha256 } from './content-moderation';
import { handleAbuseReport, handleModeration, sendAbuseAlerts } from './abuse';
import { RETRY_CRON, recordCsamUpload, retryCsamReports, sendCsamReport } from './ncmec';
import {
  parseTransformParams,
  isTransformableContentType,
  buildCloudflareImageOptions,
  getBestFormat,
  type ImageTransformOptions,
} from './image-optimization';
import {
  handleRegisterV2,
  handleLoginV2,
  handleRefreshToken,
  handleForgotPassword,
  handleResetPassword,
  handleVerifyEmail,
  handleResendVerification,
  handleAppleSignIn,
  handleAnonymousSignIn,
  handleDeleteAccount
} from './auth-handlers';
import {
  handleVerifyPurchase,
  handleSubscriptionStatus,
  handleRestorePurchases,
  checkSubscriptionAccess,
  getFreeAllowance,
  FREE_DAILY_UPLOADS,
  FREE_MAX_FILE_SIZE
} from './subscription-handlers';
import type { ExportJobResponse } from './types';
import { appAnalyticsCorsHeaders, handleAppAnalyticsIngest } from './app-analytics';
import { handlePasswordResetPage } from './password-reset-page';

// CORS configuration
const ALLOWED_ORIGINS = [
  'https://imghost.isolated.tech',
  'http://localhost:3000', // Local development
];

function getCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-DMCA-API-Key',
    'Access-Control-Max-Age': '86400',
  };

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
  }

  return headers;
}

function handleOptions(request: Request): Response {
  const origin = request.headers.get('Origin');
  const corsHeaders = getCorsHeaders(origin);

  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
}

function addCorsHeaders(response: Response, origin: string | null): Response {
  const corsHeaders = getCorsHeaders(origin);
  const newHeaders = new Headers(response.headers);

  for (const [key, value] of Object.entries(corsHeaders)) {
    newHeaders.set(key, value);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

export interface Env {
  IMAGES: R2Bucket;
  DB: D1Database;
  UPLOAD_TOKEN: string; // Legacy - kept for backward compatibility
  JWT_SECRET: string;
  EMAIL_FROM?: string;
  BASE_URL?: string;
  APPLE_BUNDLE_ID?: string;
  /** Files an account without a plan may keep. 0 or unset turns the free plan off. */
  FREE_UPLOAD_LIMIT?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_REGION?: string;
  /** Key of a Hive "CSAM Detection" project; without it nothing is scanned or sent to Hive */
  HIVE_CSAM_API_KEY?: string;
  /** CyberTipline credentials issued by NCMEC, and the options in src/ncmec.ts */
  NCMEC_USERNAME?: string;
  NCMEC_PASSWORD?: string;
  NCMEC_REPORTER_EMAIL?: string;
  NCMEC_API_URL?: string;
  /** Private bucket holding blocked files for law enforcement; never served */
  EVIDENCE?: R2Bucket;
  /** Shared secret for privileged DMCA takedown API access */
  DMCA_API_KEY?: string;
  /** Comma/whitespace-separated public IPs whose browser analytics hits should be ignored */
  ANALYTICS_EXCLUDED_IPS?: string;
  /** Optional bearer token for native app analytics ingestion */
  APP_ANALYTICS_INGEST_TOKEN?: string;
  /** Optional cap for native app analytics batch size (max 50) */
  APP_ANALYTICS_MAX_BATCH_SIZE?: string;
}

const MAX_FILE_SIZE = 500 * 1024 * 1024;        // 500MB max (Cloudflare Workers limit)
const ANONYMOUS_UPLOAD_ERROR = 'Subscribe to upload now. Email registration is optional and only needed for access on other devices.';

export function isAnonymousFreeTierUser(user: { is_anonymous?: number | null; subscription_tier: string }): boolean {
  return user.is_anonymous === 1 && user.subscription_tier === 'free';
}

function generateId(): string {
  return generatePublicId();
}

function generateDeleteToken(): string {
  return crypto.randomUUID();
}

export function getExtension(filename: string): string {
  const parts = filename.split('.');
  const ext = parts.length > 1 ? parts.pop()!.toLowerCase() : 'png';
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : 'png';
}

function getClientIp(request: Request): string {
  // Try CF-Connecting-IP first (Cloudflare)
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp;

  // Fallback to X-Forwarded-For
  const forwardedFor = request.headers.get('X-Forwarded-For');
  if (forwardedFor) {
    return forwardedFor.split(',')[0].trim();
  }

  // Default fallback
  return 'unknown';
}

function json(data: unknown, status = 200, headers?: Record<string, string>, origin?: string | null): Response {
  const corsHeaders = getCorsHeaders(origin ?? null);
  const responseHeaders = new Headers({
    'Content-Type': 'application/json',
    ...corsHeaders,
    ...headers,
  });

  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders,
  });
}

async function handleUpload(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const db = new Database(env.DB);
  const analytics = new Analytics(env.DB);
  const rateLimiter = new RateLimiter(env.DB);
  const moderator = new ContentModerator(env.DB);

  const user = await resolveAuthenticatedUser(request, env, db);
  if (!user) {
    return json({ error: 'Unauthorized', code: 'unauthorized' }, 401);
  }

  // Check if email is verified
  if (user.email_verified !== 1) {
    return json({ error: 'Email verification required', code: 'email_not_verified', email_verified: false }, 403);
  }

  if (isAnonymousFreeTierUser(user)) {
    return json({
      error: ANONYMOUS_UPLOAD_ERROR,
      code: 'subscription_required',
      subscription_required: true,
      upgrade_required: true,
    }, 403);
  }

  const subscriptionCheck = await checkSubscriptionAccess(user.id, db);
  const isFreeUpload = !subscriptionCheck.hasAccess;
  if (isFreeUpload) {
    const free = getFreeAllowance(env, (await db.getStorageUsage(user.id)).image_count);
    if (free.remaining === 0) {
      return json({
        error: free.limit > 0 ? 'Free plan is full' : 'Subscription required',
        code: free.limit > 0 ? 'free_limit_reached' : 'subscription_required',
        subscription_required: true,
        upgrade_required: true,
        free_upload_limit: free.limit,
        reason: subscriptionCheck.reason,
        current_tier: subscriptionCheck.tier,
        current_status: subscriptionCheck.status,
      }, 403);
    }
  }

  // Check if user is suspended
  const suspension = await rateLimiter.checkUserSuspension(user.id);
  if (suspension.suspended) {
    return json({
      error: 'Account suspended',
      code: 'account_suspended',
      reason: suspension.reason,
      suspended_until: suspension.until,
    }, 403);
  }

  // Check for unusual upload patterns
  const patternCheck = await moderator.detectUnusualUploadPattern(user.id);
  if (patternCheck.suspicious) {
    // Log for monitoring but don't block yet (could be legitimate bulk upload)
    console.warn('Unusual upload pattern detected:', {
      userId: user.id,
      reasons: patternCheck.reasons,
    });

    // Flag for manual review if severity is high
    if (patternCheck.reasons.length >= 2) {
      await moderator.flagContent(
        'pending_upload',
        'suspicious',
        0.7,
        'system',
        { pattern_reasons: patternCheck.reasons }
      );
    }
  }

  // Parse form data
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return json({ error: 'Invalid form data', code: 'invalid_form' }, 400);
  }

  const file = formData.get('image') as unknown as File | null;
  if (!file || typeof file === 'string') {
    return json({ error: 'Missing image field', code: 'missing_file' }, 400);
  }

  // Validate content type - allow images, videos, audio, documents, and common file types
  const allowedTypes = [
    'image/',
    'video/',
    'audio/',
    'application/pdf',
    'application/zip',
    'application/gzip',
    'application/json',
    'application/xml',
    'application/octet-stream',
    'text/',
  ];
  
  const declaredType = normalizeContentType(file.type);
  const isAllowedType = declaredType !== null && allowedTypes.some(type => declaredType.startsWith(type));
  if (!isAllowedType) {
    return json({ error: 'Unsupported file type', code: 'unsupported_type' }, 400);
  }
  let normalizedType: string = declaredType;

  // Advanced file type validation and malware scanning
  // MUST run before file.arrayBuffer() as that consumes the stream
  const malwareScan = await moderator.scanForMalware(file);

  // Read file into ArrayBuffer ONCE to avoid stream consumption issues
  const fileBuffer = await file.arrayBuffer();
  if (malwareScan.flagged) {
    const highConfidenceFlags = malwareScan.flags.filter(f => f.confidence >= 0.8);
    if (highConfidenceFlags.length > 0) {
      // Log the issue for monitoring
      console.error('File validation failed:', {
        userId: user.id,
        filename: file.name,
        fileType: file.type,
        fileSize: file.size,
        flags: malwareScan.flags,
      });

      // Provide helpful error message with details
      const reasons = highConfidenceFlags.map(f => f.reason);
      return json({
        error: 'File rejected',
        code: 'security_check',
        reason: 'Security check failed',
        details: reasons.join('; '),
        file_type: file.type,
        hint: 'If this is a valid file, try re-saving it or converting to a common format like JPEG or PNG.',
      }, 400);
    }
  }

  // Links are public, so remove GPS coordinates before the file is hashed and stored.
  // Files removed before this existed are blocklisted by the hash of the untouched upload.
  const originalHash = await computeFileSha256(fileBuffer);
  let locationRemoved = false;
  try {
    locationRemoved = stripLocation(fileBuffer);
  } catch (error) {
    console.error('Location removal failed:', { fileType: file.type, fileSize: file.size, error: String(error) });
  }

  // Hash the file and check against the blocklist (catches re-uploads of removed content)
  const fileHash = locationRemoved ? await computeFileSha256(fileBuffer) : originalHash;
  const blockedReason = await moderator.checkHashBlocklist(fileHash)
    ?? (locationRemoved ? await moderator.checkHashBlocklist(originalHash) : null);

  // Blocks the upload first, then keeps the untouched file and reports it (18 USC 2258A).
  const rejectCsam = async (detectedBy: string): Promise<Response> => {
    await moderator.addToHashBlocklist(fileHash, 'csam');
    try {
      const reportId = await recordCsamUpload(env, {
        userId: user.id,
        accountEmail: user.is_anonymous === 1 ? null : user.email,
        fileHash: originalHash,
        fileName: file.name,
        contentType: normalizedType,
        uploaderIp: getClientIp(request),
        uploadedAt: Date.now(),
        detectedBy,
      }, () => file.arrayBuffer());
      if (reportId) ctx.waitUntil(sendCsamReport(env, reportId));
    } catch (error) {
      console.error('[NCMEC] Upload was blocked but could NOT be recorded for reporting:', { fileHash, error: String(error) });
    }
    return json({ error: 'File rejected', code: 'blocked_content', reason: 'This content has been removed' }, 451);
  };

  if (blockedReason === 'csam') {
    return rejectCsam('a match with a file blocked earlier as suspected CSAM');
  }
  if (blockedReason) {
    console.warn('Blocked hash upload attempt:', { userId: user.id, fileHash });
    return json({ error: 'File rejected', code: 'blocked_content', reason: 'This content has been removed' }, 451);
  }

  // The declared type is client-controlled, so also look at the bytes.
  const detectedType = moderator.detectFileTypeByMagicBytes(new Uint8Array(fileBuffer, 0, Math.min(32, fileBuffer.byteLength)));
  const detectedImage = detectedType !== null && detectedType.startsWith('image/');

  // Images (declared or detected), and only when a CSAM Detection key is set: nothing is sent to Hive otherwise
  if (env.HIVE_CSAM_API_KEY && (file.type.startsWith('image/') || detectedImage)) {
    const result = await new HiveModerationClient(env.HIVE_CSAM_API_KEY)
      .classify(fileBuffer, `upload.${getExtension(file.name)}`);
    if (result.csam) return rejectCsam(result.csamDetectedBy!);
  }

  // Image bytes under a non-image type are stored and served as the detected image type
  if (detectedImage && !normalizedType.startsWith('image/')) {
    normalizedType = detectedType!;
  }

  // Validate file size against absolute maximum (500MB paid plan limit)
  if (file.size > MAX_FILE_SIZE) {
    return json({ error: 'File exceeds 500MB limit', code: 'file_too_large' }, 400);
  }

  // The free plan is limited by number of files, file size and uploads per day
  if (isFreeUpload) {
    if (file.size > FREE_MAX_FILE_SIZE) {
      return json({
        error: 'Free plan files must be under 50MB',
        code: 'free_file_too_large',
        upgrade_required: true,
        limit_bytes: FREE_MAX_FILE_SIZE,
      }, 413);
    }
    const daily = await rateLimiter.checkUserRateLimit(
      user.id, 'free_upload', { windowMs: 24 * 60 * 60 * 1000, maxRequests: FREE_DAILY_UPLOADS }
    );
    if (!daily.allowed) {
      return json({
        error: 'Daily upload limit reached for the free plan',
        code: 'free_daily_limit',
        upgrade_required: true,
        limit: FREE_DAILY_UPLOADS,
        resets_at: new Date(daily.reset).toISOString(),
      }, 429);
    }
  }

  // Check storage limit (paid plans)
  const hasSpace = isFreeUpload || await db.checkStorageLimit(user.id, file.size);
  if (!hasSpace) {
    const usage = await db.getStorageUsage(user.id);
    return json({
      error: 'Storage limit exceeded',
      code: 'storage_full',
      current_usage: usage.total_bytes_used,
      limit: user.storage_limit_bytes,
    }, 403);
  }

  // Generate ID and delete token
  const id = generateId();
  const deleteToken = generateDeleteToken();
  const ext = getExtension(file.name);
  const key = `${id}.${ext}`;

  // Upload to R2 using the ArrayBuffer we already read
  await env.IMAGES.put(key, fileBuffer, {
    httpMetadata: {
      contentType: normalizedType,
    },
    customMetadata: {
      deleteToken,
      originalName: file.name,
      userId: user.id,
    },
  });

  // Uploaded images remain permanent.
  const expiresAt = null;

  // Save image metadata to database
  const image = await db.createImage(
    user.id,
    key,
    file.name,
    file.size,
    normalizedType,
    deleteToken,
    expiresAt
  );

  // Flag low-confidence issues for review (don't block upload)
  if (malwareScan.flagged) {
    for (const flag of malwareScan.flags) {
      await moderator.flagContent(
        image.id,
        flag.type,
        flag.confidence,
        'system',
        { reason: flag.reason }
      );
    }
  }

  // Log API usage
  await db.logApiUsage(user.id, '/upload', 'POST', 200);

  // Build response URLs
  const url = new URL(request.url);
  const host = url.origin;

  return json({
    url: `${host}/${key}`,
    id: image.id,
    deleteUrl: `${host}/delete/${image.id}?token=${deleteToken}`,
    expires_at: image.expires_at ? new Date(image.expires_at).toISOString() : null,
  });
}

const SAFE_INLINE_CONTENT_TYPES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp', 'image/avif',
  'image/heic', 'image/heif', 'image/bmp', 'image/tiff',
  'video/mp4', 'video/quicktime', 'video/x-msvideo', 'video/webm', 'video/mpeg', 'video/ogg',
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/ogg', 'audio/webm',
  'audio/aac', 'audio/flac', 'audio/x-m4a',
  'application/pdf',
  'text/plain',
]);

/**
 * Reduce a client/stored Content-Type to a single bare `type/subtype` token
 * (parameters stripped, lowercased). Returns null for anything else, e.g.
 * comma-joined or otherwise malformed values.
 */
export function normalizeContentType(contentType: string | null | undefined): string | null {
  if (!contentType) return null;
  const base = contentType.split(';')[0].trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(base) ? base : null;
}

/** Content type we are willing to emit for a stored value. */
function resolveServedContentType(stored: string | null | undefined): string {
  const normalized = normalizeContentType(stored);
  return normalized && SAFE_INLINE_CONTENT_TYPES.has(normalized)
    ? normalized
    : 'application/octet-stream';
}

function applyFileSafetyHeaders(headers: Headers, contentType: string | null | undefined): void {
  const served = resolveServedContentType(contentType);
  headers.set('Content-Type', served);
  headers.set('X-Content-Type-Options', 'nosniff');
  if (served !== 'application/pdf') {
    headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
  }
  if (served === 'application/octet-stream') {
    headers.set('Content-Disposition', 'attachment');
  }
}

function buildFileHeaders(contentType: string, etag: string): Headers {
  const headers = new Headers();
  headers.set('Cache-Control', 'public, max-age=31536000');
  headers.set('ETag', etag);
  headers.set('Access-Control-Allow-Origin', '*');
  applyFileSafetyHeaders(headers, contentType);
  return headers;
}

type ByteRange = { offset: number; length: number };

/**
 * Parse a Range header for a file of `size` bytes.
 * Returns null when the whole file should be sent (no header, several ranges, or a header
 * we don't understand, which RFC 9110 says to ignore) and 'unsatisfiable' for a 416.
 */
export function parseByteRange(header: string | null, size: number): ByteRange | 'unsatisfiable' | null {
  const match = header?.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match || (match[1] === '' && match[2] === '')) return null;

  if (match[1] === '') {
    // Suffix range: the last N bytes
    const length = Math.min(Number(match[2]), size);
    return length > 0 ? { offset: size - length, length } : 'unsatisfiable';
  }

  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (match[2] !== '' && Number(match[2]) < start) return null;
  if (start >= size) return 'unsatisfiable';
  return { offset: start, length: end - start + 1 };
}

/** Serve an original file, honouring Range (Safari needs 206 responses to play video). */
async function serveOriginal(
  request: Request,
  env: Env,
  key: string,
  object: R2ObjectBody,
  contentType: string
): Promise<Response> {
  const headers = buildFileHeaders(contentType, object.httpEtag);
  headers.set('Accept-Ranges', 'bytes');

  // If-Range: only send a part when the client's copy is still the current file.
  const ifRange = request.headers.get('If-Range');
  const range = request.method === 'GET' && (!ifRange || ifRange === object.httpEtag)
    ? parseByteRange(request.headers.get('Range'), object.size)
    : null;

  if (range === 'unsatisfiable') {
    await object.body.cancel();
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Range': `bytes */${object.size}`,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  if (range) {
    await object.body.cancel();
    const part = await env.IMAGES.get(key, { range });
    if (!part) {
      return json({ error: 'Not found' }, 404);
    }
    headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
    headers.set('Content-Length', String(range.length));
    return new Response(part.body, { status: 206, headers });
  }

  headers.set('Content-Length', String(object.size));
  return new Response(object.body, { headers });
}

async function handleGet(request: Request, env: Env, key: string): Promise<Response> {
  const url = new URL(request.url);

  // Parse transform parameters
  const { options, errors, hasTransforms } = parseTransformParams(url);

  // Return validation errors early (before fetching from R2)
  if (errors.length > 0) {
    return json({
      error: 'Invalid parameters',
      details: errors,
    }, 400);
  }

  // Fetch image from R2
  const object = await env.IMAGES.get(key);

  if (!object) {
    return json({ error: 'Not found' }, 404);
  }

  // Enforce DMCA takedowns at read-time
  const db = new Database(env.DB);
  const imageRecord = await db.getImageByR2Key(key) as ({ dmca_taken_down?: number } | null);
  if (imageRecord?.dmca_taken_down === 1) {
    return json(
      { error: 'Unavailable for legal reasons' },
      451,
      { 'Access-Control-Allow-Origin': '*' }
    );
  }

  const contentType = normalizeContentType(object.httpMetadata?.contentType) || 'application/octet-stream';

  // If transforms requested, validate content type
  if (hasTransforms && !isTransformableContentType(contentType)) {
    return json({
      error: 'Unsupported media type for transformation',
      content_type: contentType,
      hint: 'Image transformations only work with JPEG, PNG, GIF, WebP, AVIF, and SVG files.',
    }, 415);
  }

  // If no transforms, serve original image directly
  if (!hasTransforms) {
    return serveOriginal(request, env, key, object, contentType);
  }

  // Apply image transformations using Cloudflare Image Resizing
  // Handle format=auto by checking Accept header
  const transformOptions = { ...options };
  if (transformOptions.format === 'auto') {
    const acceptHeader = request.headers.get('Accept');
    transformOptions.format = getBestFormat(acceptHeader);
  }

  // Build Cloudflare image options
  const cfImageOptions = buildCloudflareImageOptions(transformOptions);

  // Use Cloudflare Image Resizing via fetch with cf.image
  // The image needs to be accessible via URL for CF to transform it
  const imageUrl = `${url.origin}/${key}`;

  try {
    const transformedResponse = await fetch(imageUrl, {
      cf: {
        image: cfImageOptions,
        cacheEverything: true,
        cacheTtl: 86400, // 24 hours
      },
    });

    // Check if transformation was successful
    if (!transformedResponse.ok) {
      // If CF Image Resizing fails, fall back to original
      console.error('Image transformation failed:', transformedResponse.status);

      const headers = buildFileHeaders(contentType, object.httpEtag);

      return new Response(object.body, { headers });
    }

    // Build response headers for transformed image
    const headers = new Headers(transformedResponse.headers);
    headers.set('Cache-Control', 'public, max-age=31536000');
    headers.set('Vary', 'Accept'); // Important for format=auto
    headers.set('X-Image-Optimized', 'true');
    headers.set('Access-Control-Allow-Origin', '*');
    applyFileSafetyHeaders(headers, transformedResponse.headers.get('Content-Type'));

    return new Response(transformedResponse.body, {
      status: 200,
      headers,
    });
  } catch (error) {
    // If transformation fails, fall back to serving original
    console.error('Image transformation error:', error);

    const headers = buildFileHeaders(contentType, object.httpEtag);

    return new Response(object.body, { headers });
  }
}

async function handleDelete(request: Request, env: Env, id: string): Promise<Response> {
  const db = new Database(env.DB);
  const url = new URL(request.url);
  const token = url.searchParams.get('token');

  if (!token) {
    return json({ error: 'Missing token' }, 400);
  }

  // Get image from database
  const image = await db.getImageById(id);
  if (!image) {
    return json({ error: 'Not found' }, 404);
  }

  // Validate delete token
  const isValid = await db.verifyDeleteToken(id, token);
  if (!isValid) {
    return json({ error: 'Invalid token' }, 403);
  }

  // Delete from R2
  await env.IMAGES.delete(image.r2_key);

  // Delete from database
  await db.deleteImage(id);

  // Log API usage
  await db.logApiUsage(image.user_id, `/delete/${id}`, 'DELETE', 200);

  return json({ deleted: true });
}

async function handleRegister(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const rateLimiter = new RateLimiter(env.DB);
  const clientIp = getClientIp(request);

  // Check IP-based rate limit for registration
  const ipRateLimit = await rateLimiter.checkIpRateLimit(
    clientIp,
    '/auth/register',
    getIpRateLimitConfig('/auth/register')
  );

  if (!ipRateLimit.allowed) {
    return json(
      {
        error: 'Too many registration attempts',
        retry_after: new Date(ipRateLimit.reset).toISOString(),
      },
      429,
      {
        'X-RateLimit-Limit': ipRateLimit.limit.toString(),
        'X-RateLimit-Remaining': ipRateLimit.remaining.toString(),
        'X-RateLimit-Reset': ipRateLimit.reset.toString(),
      }
    );
  }

  try {
    const body = await request.json() as { email: string; password: string };
    const { email, password } = body;

    if (!email || !password) {
      return json({ error: 'Email and password required' }, 400);
    }

    // Check failed attempts for this email
    const failedCheck = await rateLimiter.checkFailedAttempts(email, 'register');
    if (!failedCheck.allowed) {
      const lockoutMinutes = failedCheck.lockedUntil
        ? Math.ceil((failedCheck.lockedUntil - Date.now()) / (60 * 1000))
        : 0;

      return json({
        error: 'Too many failed attempts',
        locked_until: failedCheck.lockedUntil,
        retry_in_minutes: lockoutMinutes,
        requires_captcha: failedCheck.requiresCaptcha,
      }, 429);
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      await rateLimiter.recordFailedAttempt(email, 'register');
      return json({ error: 'Invalid email format' }, 400);
    }

    // Check if user already exists
    const existingUser = await db.getUserByEmail(email);
    if (existingUser) {
      await rateLimiter.recordFailedAttempt(email, 'register');
      return json({ error: 'Email already registered' }, 409);
    }

    // Hash password and generate API token
    const passwordHash = await Auth.hashPassword(password);
    const apiToken = Auth.generateApiToken();

    // Registration creates an identity; hosting access requires a purchase.
    const user = await db.createUser(email, passwordHash, apiToken, 'free');

    // Clear any failed attempts on successful registration
    await rateLimiter.clearFailedAttempts(email, 'register');

    return json({
      user_id: user.id,
      email: user.email,
      api_token: apiToken,
      subscription_tier: user.subscription_tier,
    }, 201);
  } catch (error) {
    console.error('Register error:', error);
    return json({ error: 'Invalid request body' }, 400);
  }
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const rateLimiter = new RateLimiter(env.DB);
  const clientIp = getClientIp(request);

  // Check IP-based rate limit for login
  const ipRateLimit = await rateLimiter.checkIpRateLimit(
    clientIp,
    '/auth/login',
    getIpRateLimitConfig('/auth/login')
  );

  if (!ipRateLimit.allowed) {
    return json(
      {
        error: 'Too many login attempts',
        retry_after: new Date(ipRateLimit.reset).toISOString(),
      },
      429,
      {
        'X-RateLimit-Limit': ipRateLimit.limit.toString(),
        'X-RateLimit-Remaining': ipRateLimit.remaining.toString(),
        'X-RateLimit-Reset': ipRateLimit.reset.toString(),
      }
    );
  }

  try {
    const body = await request.json() as { email: string; password: string };
    const { email, password } = body;

    if (!email || !password) {
      return json({ error: 'Email and password required' }, 400);
    }

    // Check failed attempts for this email
    const failedCheck = await rateLimiter.checkFailedAttempts(email, 'login');
    if (!failedCheck.allowed) {
      const lockoutMinutes = failedCheck.lockedUntil
        ? Math.ceil((failedCheck.lockedUntil - Date.now()) / (60 * 1000))
        : 0;

      return json({
        error: 'Account temporarily locked due to failed login attempts',
        locked_until: failedCheck.lockedUntil,
        retry_in_minutes: lockoutMinutes,
        requires_captcha: failedCheck.requiresCaptcha,
      }, 429);
    }

    // Get user
    const user = await db.getUserByEmail(email);
    if (!user) {
      await rateLimiter.recordFailedAttempt(email, 'login');
      await rateLimiter.recordFailedAttempt(clientIp, 'login');
      return json({ error: 'Invalid credentials' }, 401);
    }

    // Check if user is suspended
    const suspension = await rateLimiter.checkUserSuspension(user.id);
    if (suspension.suspended) {
      return json({
        error: 'Account suspended',
        reason: suspension.reason,
        suspended_until: suspension.until,
      }, 403);
    }

    // Verify password
    const isValid = await Auth.verifyPassword(password, user.password_hash);
    if (!isValid) {
      await rateLimiter.recordFailedAttempt(email, 'login');
      await rateLimiter.recordFailedAttempt(clientIp, 'login');
      return json({ error: 'Invalid credentials' }, 401);
    }

    // Clear failed attempts on successful login
    await rateLimiter.clearFailedAttempts(email, 'login');
    await rateLimiter.clearFailedAttempts(clientIp, 'login');

    return json({
      user_id: user.id,
      email: user.email,
      api_token: user.api_token,
      subscription_tier: user.subscription_tier,
    });
  } catch (error) {
    console.error('Login error:', error);
    return json({ error: 'Invalid request body' }, 400);
  }
}

async function handleGetUser(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);

  const user = await resolveAuthenticatedUser(request, env, db);
  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }

  // Get storage usage
  const usage = await db.getStorageUsage(user.id);

  // checkSubscriptionAccess may downgrade an expired trial → free (updating storage_limit_bytes).
  // Re-fetch the user after so we always return the authoritative limit.
  const subscriptionAccess = await checkSubscriptionAccess(user.id, db);
  const currentUser = await db.getUserById(user.id) ?? user;

  // Get subscription record (after any status updates above)
  const subscription = await db.getSubscriptionByUserId(user.id);

  // Calculate trial days remaining
  let trialDaysRemaining: number | undefined;
  if (subscription?.status === 'trialing' && subscription?.trial_ends_at) {
    const msRemaining = subscription.trial_ends_at - Date.now();
    trialDaysRemaining = Math.max(0, Math.ceil(msRemaining / (24 * 60 * 60 * 1000)));
  }

  return json({
    user_id: currentUser.id,
    email: currentUser.email,
    subscription_tier: currentUser.subscription_tier,
    subscription_status: subscription?.status || 'none',
    has_subscription_access: subscriptionAccess.hasAccess,
    email_verified: currentUser.email_verified === 1,
    is_anonymous: currentUser.is_anonymous === 1,
    storage_limit_bytes: (!subscriptionAccess.hasAccess && getFreeAllowance(env, usage.image_count).storageBytes)
      || currentUser.storage_limit_bytes,
    storage_used_bytes: usage.total_bytes_used,
    image_count: usage.image_count,
    trial_ends_at: subscription?.trial_ends_at ? new Date(subscription.trial_ends_at).toISOString() : undefined,
    trial_days_remaining: trialDaysRemaining,
    current_period_end: subscription?.current_period_end ? new Date(subscription.current_period_end).toISOString() : undefined,
  });
}

/**
 * Read (GET) or replace (POST) the account's API key.
 * Only a signed-in app session may do this, so a leaked key can't be used to lock its owner out.
 */
async function handleApiKey(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const usesAppSession = !request.headers.get('X-API-Key')
    && extractAuthCredential(request)?.split('.').length === 3;
  const user = usesAppSession ? await resolveAuthenticatedUser(request, env, db) : null;
  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }
  const apiKey = request.method === 'POST' ? await db.rotateApiToken(user.id) : user.api_token;
  return json({ api_key: apiKey }, 200, { 'Cache-Control': 'no-store' });
}

async function handleGetImages(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);

  const user = await resolveAuthenticatedUser(request, env, db);
  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }

  // Parse query params
  const url = new URL(request.url);
  const limit = parseInt(url.searchParams.get('limit') || '100');
  const offset = parseInt(url.searchParams.get('offset') || '0');

  const images = await db.getImagesByUserId(user.id, limit, offset);

  // Build full URLs for each image
  const host = url.origin;
  const imagesWithUrls = images.map(img => ({
    id: img.id,
    filename: img.filename,
    url: `${host}/${img.r2_key}`,
    delete_url: `${host}/delete/${img.id}?token=${img.delete_token}`,
    size_bytes: img.size_bytes,
    content_type: img.content_type,
    created_at: img.created_at,
  }));

  return json({
    images: imagesWithUrls,
    count: images.length,
  });
}

async function handleDmcaTakedown(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const moderator = new ContentModerator(env.DB);
  const rateLimiter = new RateLimiter(env.DB);
  const clientIp = getClientIp(request);

  // Strong abuse protection: DMCA endpoint requires a shared secret
  if (!env.DMCA_API_KEY) {
    return json({ error: 'DMCA endpoint is not configured' }, 503);
  }

  const providedKey = request.headers.get('X-DMCA-API-Key') ?? '';
  if (providedKey !== env.DMCA_API_KEY) {
    return json({ error: 'Unauthorized' }, 401);
  }

  // Additional request-level protection
  const ipRateLimit = await rateLimiter.checkIpRateLimit(clientIp, '/api/dmca-takedown', {
    windowMs: 60 * 60 * 1000,
    maxRequests: 20,
  });

  if (!ipRateLimit.allowed) {
    return json(
      {
        error: 'Too many DMCA requests',
        retry_after: new Date(ipRateLimit.reset).toISOString(),
      },
      429,
      {
        'X-RateLimit-Limit': ipRateLimit.limit.toString(),
        'X-RateLimit-Remaining': ipRateLimit.remaining.toString(),
        'X-RateLimit-Reset': ipRateLimit.reset.toString(),
      }
    );
  }

  try {
    const body = await request.json() as {
      image_id: string;
      reported_url: string;
      complainant_email: string;
      description: string;
      file_hash?: string;
    };

    const { image_id, reported_url, complainant_email, description, file_hash } = body;

    if (!image_id || !reported_url || !complainant_email || !description) {
      return json({ error: 'image_id, reported_url, complainant_email, and description are required' }, 400);
    }

    // Basic email format check
    if (!complainant_email.includes('@')) {
      return json({ error: 'Invalid complainant_email' }, 400);
    }

    const image = await db.getImageById(image_id);
    if (!image) {
      return json({ error: 'Image not found' }, 404);
    }

    const takedown = await moderator.createDmcaTakedown({
      imageId: image_id,
      reportedUrl: reported_url,
      complainantEmail: complainant_email,
      description,
      fileHash: file_hash,
    });

    return json({
      takedown_id: takedown.id,
      status: takedown.status,
      message: 'DMCA takedown request received. The content has been removed pending review.',
    }, 201);
  } catch (error) {
    console.error('DMCA takedown error:', error);
    return json({ error: 'Invalid request body' }, 400);
  }
}

function handleHealth(): Response {
  return json({ status: 'ok' });
}

async function handleExportInitiate(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const db = new Database(env.DB);

  const user = await resolveAuthenticatedUser(request, env, db);
  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const access = await checkSubscriptionAccess(user.id, db);
  if (!access.hasAccess) {
    return json({
      error: 'Subscription required',
      subscription_required: true,
      upgrade_required: true,
    }, 403);
  }

  // Check rate limit (5 per hour)
  const canExport = await db.checkExportRateLimit(user.id);
  if (!canExport) {
    return json({ error: 'Rate limit exceeded. You can only export 5 times per hour.' }, 429);
  }

  // Create export job
  const job = await db.createExportJob(user.id);

  // Update rate limit
  await db.updateExportRateLimit(user.id);

  // Process export asynchronously using waitUntil for fire-and-forget background processing
  const exportService = new ExportService(db, env.IMAGES);
  ctx.waitUntil(exportService.processExportJob(job.id, user.id));

  const url = new URL(request.url);
  const host = url.origin;

  const response: ExportJobResponse = {
    jobId: job.id,
    status: job.status,
    imageCount: job.image_count,
  };

  return json(response, 202); // 202 Accepted - processing started
}

async function handleExportStatus(request: Request, env: Env, jobId: string): Promise<Response> {
  const db = new Database(env.DB);

  const user = await resolveAuthenticatedUser(request, env, db);
  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }

  // Get export job
  const job = await db.getExportJob(jobId);
  if (!job) {
    return json({ error: 'Export job not found' }, 404);
  }

  // Verify ownership
  if (job.user_id !== user.id) {
    return json({ error: 'Forbidden' }, 403);
  }

  const url = new URL(request.url);
  const host = url.origin;

  const response: ExportJobResponse = {
    jobId: job.id,
    status: job.status,
    imageCount: job.image_count,
    archiveSize: job.archive_size > 0 ? job.archive_size : undefined,
    downloadUrl: job.download_url ? `${host}/api/export/${job.id}/download` : undefined,
    expiresAt: job.expires_at ? new Date(job.expires_at).toISOString() : undefined,
    errorMessage: job.error_message || undefined,
  };

  return json(response);
}

async function handleExportDownload(request: Request, env: Env, jobId: string): Promise<Response> {
  const db = new Database(env.DB);

  const user = await resolveAuthenticatedUser(request, env, db);
  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }

  // Get export job
  const job = await db.getExportJob(jobId);
  if (!job) {
    return json({ error: 'Export job not found' }, 404);
  }

  // Verify ownership
  if (job.user_id !== user.id) {
    return json({ error: 'Forbidden' }, 403);
  }

  // Check if job is completed
  if (job.status !== 'completed') {
    return json({ error: 'Export is not ready yet', status: job.status }, 400);
  }

  // Check if expired
  if (job.expires_at && job.expires_at < Date.now()) {
    return json({ error: 'Export has expired' }, 410); // 410 Gone
  }

  // Get archive from R2
  if (!job.download_url) {
    return json({ error: 'Download URL not available' }, 500);
  }

  const object = await env.IMAGES.get(job.download_url);
  if (!object) {
    return json({ error: 'Archive not found' }, 404);
  }

  // Return the ZIP file
  const headers = new Headers();
  headers.set('Content-Type', 'application/zip');
  headers.set('Content-Disposition', `attachment; filename="export_${jobId}.zip"`);
  headers.set('Content-Length', object.size.toString());

  return new Response(object.body, { headers });
}

async function handleLanding(env: Env): Promise<Response> {
  const object = await env.IMAGES.get('landing.html');
  if (!object) {
    return new Response('Landing page not found', { status: 404 });
  }

  const headers = new Headers();
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'public, max-age=3600'); // 1 hour cache

  return new Response(object.body, { headers });
}

async function handleStaticPage(env: Env, filename: string): Promise<Response> {
  const object = await env.IMAGES.get(filename);
  if (!object) {
    return new Response('Page not found', { status: 404 });
  }

  const headers = new Headers();
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'public, max-age=3600'); // 1 hour cache

  return new Response(object.body, { headers });
}

async function handleStaticAsset(
  env: Env,
  filename: string,
  contentType: string,
  cacheControl = 'public, max-age=3600'
): Promise<Response> {
  const object = await env.IMAGES.get(filename);
  if (!object) {
    return new Response('Not found', { status: 404 });
  }

  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('Cache-Control', cacheControl);

  return new Response(object.body, { headers });
}

function getStaticContentType(filename: string): string | null {
  const extension = filename.split('.').pop()?.toLowerCase();

  switch (extension) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml; charset=utf-8';
    case 'css':
      return 'text/css; charset=utf-8';
    case 'js':
      return 'application/javascript; charset=utf-8';
    case 'txt':
      return 'text/plain; charset=utf-8';
    case 'xml':
      return 'application/xml; charset=utf-8';
    default:
      return null;
  }
}

async function handleBlogRoute(env: Env, path: string): Promise<Response> {
  let key: string;

  if (path === '/blog' || path === '/blog/' || path === '/blog/index.html') {
    key = 'blog/index.html';
  } else {
    key = path.replace(/^\/+/, '');

    if (key.includes('..')) {
      return new Response('Not found', { status: 404 });
    }

    const lastSegment = key.split('/').pop() ?? '';
    if (path.endsWith('/')) {
      key = `${key}index.html`;
    } else if (!lastSegment.includes('.')) {
      key = `${key}/index.html`;
    }
  }

  if (key.endsWith('.html')) {
    return await handleStaticPage(env, key);
  }

  const contentType = getStaticContentType(key);
  if (!contentType) {
    return new Response('Not found', { status: 404 });
  }

  const cacheControl = contentType.startsWith('image/')
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=3600';

  return await handleStaticAsset(env, key, contentType, cacheControl);
}

function analyticsGateHeaders(): Headers {
  return new Headers({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  });
}

function parseAnalyticsExcludedIps(value?: string): Set<string> {
  return new Set(
    (value ?? '')
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
}

function handleAnalyticsGate(request: Request, env: Env): Response {
  const excludedIps = parseAnalyticsExcludedIps(env.ANALYTICS_EXCLUDED_IPS);
  const clientIp = getClientIp(request);
  const track = clientIp !== 'unknown' && !excludedIps.has(clientIp);

  return new Response(JSON.stringify({ track }), {
    status: 200,
    headers: analyticsGateHeaders(),
  });
}

// ─── Scheduled Cron: delete expired free-tier images ─────────────────────────

async function runExpiredImageCleanup(env: Env): Promise<void> {
  const db = new Database(env.DB);
  const r2Keys = await db.deleteExpiredImages();

  if (r2Keys.length === 0) {
    console.log('[cleanup] No expired images to delete');
    return;
  }

  let deleted = 0;
  let failed = 0;
  for (const key of r2Keys) {
    try {
      await env.IMAGES.delete(key);
      deleted++;
    } catch (err) {
      console.error(`[cleanup] Failed to delete R2 object ${key}:`, err);
      failed++;
    }
  }
  console.log(`[cleanup] Deleted ${deleted} expired images (${failed} R2 failures)`);
}

const PUBLIC_PAGE_PATHS = new Set(['/', '/privacy', '/terms', '/report', '/blog', '/health']);

/** Public pages and files: GETs with no side effects, so HEAD can mirror them. */
function isPublicReadPath(path: string): boolean {
  return (
    PUBLIC_PAGE_PATHS.has(path) ||
    path.startsWith('/blog/') ||
    /^\/locales\/[A-Za-z-]{2,10}\.json$/.test(path) ||
    /^\/[a-zA-Z0-9-]+\.[a-zA-Z0-9]+$/.test(path)
  );
}

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // HEAD mirrors GET without the body. Link checkers and unfurlers send it first.
    // Not for other GET routes: /auth/verify-email changes data.
    if (request.method === 'HEAD' && isPublicReadPath(new URL(request.url).pathname)) {
      const headers = new Headers(request.headers);
      headers.delete('Range'); // Range is only defined for GET
      const response = await worker.fetch(new Request(request.url, { headers }), env, ctx);
      await response.body?.cancel();
      return new Response(null, { status: response.status, headers: response.headers });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const origin = request.headers.get('Origin');

    // Handle public analytics CORS before the app's authenticated API CORS rules.
    if (method === 'OPTIONS' && path === '/analytics-gate') {
      return new Response(null, { status: 204, headers: analyticsGateHeaders() });
    }
    if (method === 'OPTIONS' && path === '/v1/events') {
      return new Response(null, { status: 204, headers: appAnalyticsCorsHeaders() });
    }

    // Handle CORS preflight requests
    if (method === 'OPTIONS') {
      return handleOptions(request);
    }

    // Helper to add CORS headers to response
    const withCors = (response: Response) => addCorsHeaders(response, origin);

    try {
      // GET /analytics-gate - Cross-site analytics opt-out gate.
      // Used by hosted isolated.tech app pages so Cody's own IP never loads the beacon.
      if (method === 'GET' && path === '/analytics-gate') {
        return handleAnalyticsGate(request, env);
      }

      // POST /v1/events - Privacy-safe native app analytics ingestion.
      if (method === 'POST' && path === '/v1/events') {
        return handleAppAnalyticsIngest(request, env);
      }

      // GET / - Serve landing page (no CORS needed for HTML)
      if (method === 'GET' && path === '/') {
        return await handleLanding(env);
      }

      // GET /privacy or /privacy.html - Serve privacy policy
      if (method === 'GET' && (path === '/privacy' || path === '/privacy.html')) {
        return await handleStaticPage(env, 'privacy.html');
      }

      // GET /terms or /terms.html - Serve terms of service
      if (method === 'GET' && (path === '/terms' || path === '/terms.html')) {
        return await handleStaticPage(env, 'terms.html');
      }

      // GET /report or /report.html - Serve the abuse report form
      if (method === 'GET' && (path === '/report' || path === '/report.html')) {
        return await handleStaticPage(env, 'report.html');
      }

      // GET /blog/... - Serve blog index, posts, and post-local assets
      if (method === 'GET' && (path === '/blog' || path.startsWith('/blog/'))) {
        return await handleBlogRoute(env, path);
      }

      // GET /i18n.js - Landing page language picker (stored in R2 as i18n.js)
      if (method === 'GET' && path === '/i18n.js') {
        return await handleStaticAsset(env, 'i18n.js', 'application/javascript; charset=utf-8', 'public, max-age=3600');
      }

      // GET /locales/<lang>.json - Landing page message files (stored in R2 as locales/<lang>.json)
      if (method === 'GET' && /^\/locales\/[A-Za-z-]{2,10}\.json$/.test(path)) {
        return await handleStaticAsset(env, path.slice(1), 'application/json; charset=utf-8', 'public, max-age=3600');
      }

      // GET /favicon.png - Serve favicon
      if (method === 'GET' && path === '/favicon.png') {
        return await handleStaticAsset(env, 'favicon.png', 'image/png', 'public, max-age=86400');
      }

      // GET /logo.png - Serve logo
      if (method === 'GET' && path === '/logo.png') {
        return await handleStaticAsset(env, 'logo.png', 'image/png', 'public, max-age=31536000, immutable');
      }

      // GET /logo-64.webp - Serve optimized logo
      if (method === 'GET' && path === '/logo-64.webp') {
        return await handleStaticAsset(env, 'logo-64.webp', 'image/webp', 'public, max-age=31536000, immutable');
      }

      // GET /demo.png - Serve landing-page demo screenshot
      if (method === 'GET' && path === '/demo.png') {
        return await handleStaticAsset(env, 'demo.png', 'image/png', 'public, max-age=31536000, immutable');
      }

      // GET /demo-640.png - Serve optimized PNG demo fallback
      if (method === 'GET' && path === '/demo-640.png') {
        return await handleStaticAsset(env, 'demo-640.png', 'image/png', 'public, max-age=31536000, immutable');
      }

      // GET /demo-640.webp - Serve optimized WebP demo screenshot
      if (method === 'GET' && path === '/demo-640.webp') {
        return await handleStaticAsset(env, 'demo-640.webp', 'image/webp', 'public, max-age=31536000, immutable');
      }

      // GET /robots.txt - Serve crawler directives
      if (method === 'GET' && path === '/robots.txt') {
        return await handleStaticAsset(env, 'robots.txt', 'text/plain; charset=utf-8', 'public, max-age=3600');
      }

      // GET /sitemap.xml - Serve XML sitemap
      if (method === 'GET' && path === '/sitemap.xml') {
        return await handleStaticAsset(env, 'sitemap.xml', 'application/xml; charset=utf-8', 'public, max-age=3600');
      }

      // POST /auth/register - Enhanced with JWT and email verification
      if (method === 'POST' && path === '/auth/register') {
        return withCors(await handleRegisterV2(request, env));
      }

      // POST /auth/login - Enhanced with JWT tokens
      if (method === 'POST' && path === '/auth/login') {
        return withCors(await handleLoginV2(request, env));
      }

      // POST /auth/anonymous - Create an anonymous device account (no personal info required)
      if (method === 'POST' && path === '/auth/anonymous') {
        return withCors(await handleAnonymousSignIn(request, env));
      }

      // POST /auth/refresh - Refresh access token
      if (method === 'POST' && path === '/auth/refresh') {
        return withCors(await handleRefreshToken(request, env));
      }

      // POST /auth/forgot-password - Request password reset
      if (method === 'POST' && path === '/auth/forgot-password') {
        return withCors(await handleForgotPassword(request, env));
      }

      // GET /auth/reset-password - Read-only instructions for previously emailed links
      if (method === 'GET' && path === '/auth/reset-password') {
        return handlePasswordResetPage(request);
      }

      // POST /auth/reset-password - Reset password with token
      if (method === 'POST' && path === '/auth/reset-password') {
        return withCors(await handleResetPassword(request, env));
      }

      // POST /auth/verify-email - Verify email address
      if (method === 'POST' && path === '/auth/verify-email' || (method === 'GET' && path === '/auth/verify-email')) {
        return withCors(await handleVerifyEmail(request, env));
      }

      // POST /auth/resend-verification - Resend verification email
      if (method === 'POST' && path === '/auth/resend-verification') {
        return withCors(await handleResendVerification(request, env));
      }

      // POST /auth/apple - Sign in with Apple
      if (method === 'POST' && path === '/auth/apple') {
        return withCors(await handleAppleSignIn(request, env));
      }

      // DELETE /auth/account - Delete user account and all data
      if (method === 'DELETE' && path === '/auth/account') {
        return withCors(await handleDeleteAccount(request, env, env.IMAGES));
      }

      // POST /subscription/verify-purchase - Verify App Store purchase
      if (method === 'POST' && path === '/subscription/verify-purchase') {
        return withCors(await handleVerifyPurchase(request, env));
      }

      // GET /subscription/status - Get subscription status
      if (method === 'GET' && path === '/subscription/status') {
        return withCors(await handleSubscriptionStatus(request, env));
      }

      // POST /subscription/restore - Restore purchases
      if (method === 'POST' && path === '/subscription/restore') {
        return withCors(await handleRestorePurchases(request, env));
      }

      // GET /user
      if (method === 'GET' && path === '/user') {
        return withCors(await handleGetUser(request, env));
      }

      // GET /images
      if ((method === 'GET' || method === 'POST') && path === '/user/api-key') {
        return withCors(await handleApiKey(request, env));
      }

      if (method === 'GET' && path === '/images') {
        return withCors(await handleGetImages(request, env));
      }

      // POST /upload
      if (method === 'POST' && path === '/upload') {
        return withCors(await handleUpload(request, env, ctx));
      }

      // POST /api/abuse-report - Submit abuse report
      if (method === 'POST' && path === '/api/abuse-report') {
        const reporter = await resolveAuthenticatedUser(request, env, new Database(env.DB));
        return withCors(await handleAbuseReport(request, env, ctx, reporter?.id ?? null, getClientIp(request)));
      }

      // GET/POST /moderate/<report id> - The owner's page behind the link in an abuse report email
      if ((method === 'GET' || method === 'POST') && path.startsWith('/moderate/')) {
        return await handleModeration(request, env, ctx, path.slice('/moderate/'.length));
      }

      // POST /api/dmca-takedown - Submit DMCA takedown request
      if (method === 'POST' && path === '/api/dmca-takedown') {
        return withCors(await handleDmcaTakedown(request, env));
      }

      // POST /api/export - Initiate export job
      if (method === 'POST' && path === '/api/export') {
        return withCors(await handleExportInitiate(request, env, ctx));
      }

      // GET /api/export/{job_id}/status - Check export status
      if (method === 'GET' && path.startsWith('/api/export/')) {
        const parts = path.split('/');
        if (parts.length === 5 && parts[4] === 'status') {
          const jobId = parts[3];
          return withCors(await handleExportStatus(request, env, jobId));
        }
        if (parts.length === 5 && parts[4] === 'download') {
          const jobId = parts[3];
          return withCors(await handleExportDownload(request, env, jobId));
        }
      }

      // GET /health
      if (method === 'GET' && path === '/health') {
        return withCors(handleHealth());
      }

      // DELETE /delete/<id>
      if (method === 'DELETE' && path.startsWith('/delete/')) {
        const id = path.slice('/delete/'.length);
        if (!id) {
          return withCors(json({ error: 'Missing id' }, 400));
        }
        return withCors(await handleDelete(request, env, id));
      }

      // GET /<id>.<ext> - serve image (no CORS needed for images)
      if (method === 'GET') {
        const match = path.match(/^\/([a-zA-Z0-9]+\.[a-zA-Z0-9]+)$/);
        if (match) {
          return await handleGet(request, env, match[1]);
        }
      }

      return withCors(json({ error: 'Not found' }, 404));
    } catch (error) {
      console.error('Error:', error);
      return withCors(json({ error: 'Internal server error' }, 500));
    }
  },

  // Schedules are in wrangler.toml: hourly unsent reports and abuse emails, daily cleanup
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    if (event.cron === RETRY_CRON) {
      ctx.waitUntil(retryCsamReports(env));
      ctx.waitUntil(sendAbuseAlerts(env));
    } else {
      ctx.waitUntil(runExpiredImageCleanup(env));
    }
  },
};

export default worker;
