// Abuse reports from the public /report page, the email they send the owner, and the page behind
// that email's link, where the owner blocks the file or closes the report.
import { ContentModerator, computeFileSha256, type AbuseReason, type BlocklistReason } from './content-moderation';
import { Database } from './database';
import { recordCsamUpload, sendCsamReport, type NcmecEnv } from './ncmec';
import { RateLimiter } from './rate-limiter';
import { sendEmailSES } from './ses';

export interface AbuseEnv extends NcmecEnv {
  IMAGES: R2Bucket;
  JWT_SECRET: string;
}

const REASONS: Record<AbuseReason, string> = {
  csam: 'Child sexual abuse material',
  nsfw: 'Sexual content',
  copyright: 'Copyright',
  malware: 'Malware or phishing',
  spam: 'Spam or scam',
  other: 'Something else',
};
const REPORTS_PER_HOUR = 10;
const MAX_DESCRIPTION = 2000;
/** A file reported again for the same reason within this time does not send another email. */
const REPEAT_ALERT_MS = 24 * 3_600_000;
const ALERT_BATCH = 20;
const MANUAL_REPORT_URL = 'https://report.cybertip.org/cybertip/login';

interface ReportRow {
  id: string;
  reported_image_id: string;
  reported_user_id: string;
  reason: AbuseReason;
  description: string | null;
  status: 'pending' | 'reviewing' | 'resolved' | 'dismissed';
  created_at: number;
  resolution_notes: string | null;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** The storage key in a pasted link, or null when it is not a link to a hosted file. */
export function fileKeyFromLink(link: string): string | null {
  const path = link.trim().replace(/^https?:\/\/[^/]+/i, '').replace(/[?#].*$/, '');
  return path.match(/^(?:[a-z0-9.-]+\/|\/)?([a-zA-Z0-9]+\.[a-zA-Z0-9]+)$/)?.[1] ?? null;
}

/** POST /api/abuse-report. Takes `url` (the web page) or `image_id`. No account needed. */
export async function handleAbuseReport(
  request: Request, env: AbuseEnv, ctx: ExecutionContext, reporterUserId: string | null, reporterIp: string,
): Promise<Response> {
  let body: { url?: unknown; image_id?: unknown; reason?: unknown; description?: unknown; contact_email?: unknown };
  try {
    body = await request.json() as typeof body;
  } catch {
    return json({ error: 'Invalid request body', code: 'invalid_request' }, 400);
  }
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const reason = text(body?.reason);
  if (!Object.keys(REASONS).includes(reason) || !(text(body.url) || text(body.image_id))) {
    return json({ error: 'A link and a reason are required', code: 'invalid_request' }, 400);
  }

  const limit = await new RateLimiter(env.DB).checkIpRateLimit(
    reporterIp, '/api/abuse-report', { windowMs: 3_600_000, maxRequests: REPORTS_PER_HOUR });
  if (!limit.allowed) return json({ error: 'Too many reports. Try again later.', code: 'rate_limited' }, 429);

  const db = new Database(env.DB);
  const key = fileKeyFromLink(text(body.url));
  const image = text(body.image_id) ? await db.getImageById(text(body.image_id)) : key && await db.getImageByR2Key(key);
  if (!image) return json({ error: 'No file found at that link', code: 'not_found' }, 404);

  const contact = text(body.contact_email).slice(0, 254);
  const description = [text(body.description).slice(0, MAX_DESCRIPTION), contact && `Contact: ${contact}`]
    .filter(Boolean).join('\n\n');
  const report = await new ContentModerator(env.DB).submitAbuseReport(
    image.id, image.user_id, reporterUserId, reporterIp, reason as AbuseReason, description || null);
  ctx.waitUntil(sendAbuseAlerts(env));

  return json({ report_id: report.id, status: report.status, message: 'Thank you for your report. We will review it shortly.' }, 201);
}

/** Emails the owner about new reports. Also runs hourly, so a failed email is sent later. */
export async function sendAbuseAlerts(env: AbuseEnv): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT r.*, i.r2_key, i.dmca_taken_down FROM abuse_reports r JOIN images i ON i.id = r.reported_image_id
     WHERE r.status = 'pending' AND r.alerted_at IS NULL ORDER BY r.reason = 'csam' DESC, r.created_at LIMIT ?`
  ).bind(ALERT_BATCH).all<ReportRow & { r2_key: string; dmca_taken_down: number }>();
  if (results.length === 0) return;
  if (!env.NCMEC_REPORTER_EMAIL || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    console.error('[Abuse] Reports are waiting and no owner email is configured:', { waiting: results.length });
    return;
  }

  for (const report of results) {
    const repeat = await env.DB.prepare(
      `SELECT 1 FROM abuse_reports WHERE reported_image_id = ? AND reason = ? AND status = 'pending' AND alerted_at > ?`
    ).bind(report.reported_image_id, report.reason, Date.now() - REPEAT_ALERT_MS).first();
    if (!repeat && !report.dmca_taken_down) {
      try {
        await sendEmailSES(
          env.NCMEC_REPORTER_EMAIL,
          `imghost abuse report: ${REASONS[report.reason] ?? report.reason}`,
          [
            `Reason: ${REASONS[report.reason] ?? report.reason}`,
            `File: ${report.r2_key}`,
            `Reported: ${new Date(report.created_at).toISOString()}`,
            `\nWhat they wrote (from a stranger, open links with care):\n${report.description || '(nothing)'}`,
            `\nReview it, block the file or close the report:\n${await moderationLink(env, report.id)}`,
          ].join('\n'),
          env.EMAIL_FROM || 'noreply@isolated.tech',
          env.AWS_ACCESS_KEY_ID, env.AWS_SECRET_ACCESS_KEY, env.AWS_REGION || 'us-east-1',
        );
      } catch (error) {
        console.error('[Abuse] Email was NOT sent, the hourly job tries again:', { id: report.id, error: String(error) });
        return;
      }
    }
    await env.DB.prepare('UPDATE abuse_reports SET alerted_at = ? WHERE id = ?').bind(Date.now(), report.id).run();
  }
}

// --- The owner's page. The signed link is the login: it only opens the one report it was made for. ---

const signingKey = (env: AbuseEnv) => crypto.subtle.importKey(
  'raw', new TextEncoder().encode(env.JWT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const signedText = (reportId: string) => new TextEncoder().encode(`moderate-abuse-report:${reportId}`);

export async function moderationLink(env: AbuseEnv, reportId: string): Promise<string> {
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(env), signedText(reportId)));
  const token = Array.from(signature, b => b.toString(16).padStart(2, '0')).join('');
  return `https://imghost.isolated.tech/moderate/${reportId}?token=${token}`;
}

async function hasValidToken(env: AbuseEnv, reportId: string, token: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  const signature = Uint8Array.from(token.match(/../g)!, hex => parseInt(hex, 16));
  return crypto.subtle.verify('HMAC', await signingKey(env), signature, signedText(reportId));
}

/** GET shows the report and changes nothing, because mail scanners open links. POST acts on it. */
export async function handleModeration(request: Request, env: AbuseEnv, ctx: ExecutionContext, reportId: string): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token') ?? '';
  if (!await hasValidToken(env, reportId, token)) return page('Not found', '<p>This link is not valid.</p>', 404);

  const load = () => env.DB.prepare('SELECT * FROM abuse_reports WHERE id = ?').bind(reportId).first<ReportRow>();
  let report = await load();
  if (!report) return page('Nothing to review', '<p>The uploader deleted this file or their account, so the report is gone too.</p>', 404);

  if (request.method === 'POST') {
    const form = await request.formData();
    const action = form.get('action');
    if (action === 'filed') {
      const ncmecId = String(form.get('ncmec_report_id') ?? '').trim();
      if (!/^\d{1,20}$/.test(ncmecId)) return page('Check the number', '<p>The report number has only digits. Go back and try again.</p>', 400);
      await env.DB.prepare(
        `UPDATE csam_reports SET status = 'reported', ncmec_report_id = ?, reported_at = ?, last_error = NULL
         WHERE id = ? AND status != 'reported'`
      ).bind(ncmecId, Date.now(), report.resolution_notes).run();
    } else if (report.status === 'pending') {
      if (action === 'csam') await blockAsCsam(env, ctx, report, form.get('viewed') === 'yes');
      else if (action === 'block') await blockFile(env, report);
      else if (action === 'dismiss') await closeReports(env, report, 'dismissed', null);
      else return page('Nothing done', '<p>Unknown action.</p>', 400);
    }
    // Redirect, so reloading the page does not send the form again
    return new Response(null, { status: 303, headers: { Location: `/moderate/${reportId}?token=${token}`, 'Referrer-Policy': 'no-referrer' } });
  }
  return report.status === 'pending' ? reviewPage(env, report) : closedPage(env, report);
}

/** Closes the report together with the other open reports about the same file. */
async function closeReports(env: AbuseEnv, report: ReportRow, status: 'resolved' | 'dismissed', notes: string | null): Promise<void> {
  // A dismissed copyright claim says nothing about an open report for another reason.
  const sameReasonOnly = status === 'dismissed' ? 'AND reason = ?' : 'AND ? IS NOT NULL';
  await env.DB.prepare(
    `UPDATE abuse_reports SET status = ?, reviewed_at = ?, reviewed_by = 'owner', resolution_notes = ?
     WHERE reported_image_id = ? AND status = 'pending' ${sameReasonOnly}`
  ).bind(status, Date.now(), notes, report.reported_image_id, report.reason).run();
}

const takeDown = (env: AbuseEnv, imageId: string) =>
  env.DB.prepare('UPDATE images SET dmca_taken_down = 1 WHERE id = ?').bind(imageId).run();

async function blockFile(env: AbuseEnv, report: ReportRow): Promise<void> {
  await takeDown(env, report.reported_image_id);
  const image = await new Database(env.DB).getImageById(report.reported_image_id);
  const object = image && await env.IMAGES.get(image.r2_key);
  if (object) {
    // The blocklist only knows these reasons; it is a label, uploads are refused either way.
    const reason: BlocklistReason = report.reason === 'malware' ? 'malware' : 'copyright';
    await new ContentModerator(env.DB).addToHashBlocklist(await computeFileSha256(await object.arrayBuffer()), reason);
  }
  await closeReports(env, report, 'resolved', null);
}

/** Stops serving the file first, then keeps it privately, suspends the account and reports to NCMEC. */
async function blockAsCsam(env: AbuseEnv, ctx: ExecutionContext, report: ReportRow, viewed: boolean): Promise<void> {
  await takeDown(env, report.reported_image_id);
  const rateLimiter = new RateLimiter(env.DB);
  if (!(await rateLimiter.checkUserSuspension(report.reported_user_id)).suspended) {
    await rateLimiter.suspendUser(report.reported_user_id, 'Violation of the terms of service', null, 'owner');
  }

  const db = new Database(env.DB);
  const image = await db.getImageById(report.reported_image_id);
  const user = await db.getUserById(report.reported_user_id);
  const object = image && await env.IMAGES.get(image.r2_key);
  if (!image || !object) throw new Error(`Reported file ${report.reported_image_id} is blocked but could not be read`);

  const file = await object.arrayBuffer();
  const fileHash = await computeFileSha256(file);
  await new ContentModerator(env.DB).addToHashBlocklist(fileHash, 'csam');
  await recordCsamUpload(env, {
    userId: image.user_id,
    accountEmail: !user || user.is_anonymous === 1 ? null : user.email,
    fileHash,
    fileName: image.filename,
    contentType: image.content_type,
    uploaderIp: 'unknown', // not stored with uploads
    uploadedAt: image.created_at,
    detectedBy: 'a report from the public, confirmed by the site owner',
    fileUrl: `https://imghost.isolated.tech/${image.r2_key}`,
    viewed,
  }, async () => file);
  const record = await env.DB.prepare('SELECT id, evidence_key FROM csam_reports WHERE user_id = ? AND file_hash = ?')
    .bind(image.user_id, fileHash).first<{ id: string; evidence_key: string | null }>();
  await closeReports(env, report, 'resolved', record?.id ?? null);
  // The public copy goes only once the private one exists. Until then the takedown keeps it unreachable.
  if (record?.evidence_key) await env.IMAGES.delete(image.r2_key);
  if (record) ctx.waitUntil(sendCsamReport(env, record.id));
}

async function reviewPage(env: AbuseEnv, report: ReportRow): Promise<Response> {
  const image = await new Database(env.DB).getImageById(report.reported_image_id);
  if (!image) return page('Nothing to review', '<p>The file is gone.</p>', 404);
  return page('Review abuse report', `
<dl><dt>Reason</dt><dd>${escapeHtml(REASONS[report.reason] ?? report.reason)}</dd>
<dt>File</dt><dd>${escapeHtml(image.r2_key)} (${escapeHtml(image.content_type)}, ${Math.ceil(image.size_bytes / 1024)} KB, uploaded ${new Date(image.created_at).toISOString()})</dd>
<dt>What they wrote</dt><dd class="text">${escapeHtml(report.description || '(nothing)')}</dd></dl>
<p>The file is not shown here on purpose. <a href="/${escapeHtml(image.r2_key)}" target="_blank" rel="noopener noreferrer">Open the file</a> only if you need to. Never copy, save or forward suspected child sexual abuse material.</p>
<form method="post"><h2>Child sexual abuse material</h2>
<p>Takes the file offline, keeps a private copy for law enforcement, suspends the account and reports to NCMEC. This cannot be undone here.</p>
<label><input type="checkbox" name="viewed" value="yes"> I opened the file and looked at it (NCMEC asks)</label>
<button class="danger" name="action" value="csam">Block and report to NCMEC</button></form>
<form method="post"><h2>Breaks the rules in another way</h2>
<p>Takes the file offline and refuses the same file in future. The account keeps working.</p>
<button name="action" value="block">Block the file</button></form>
<form method="post"><h2>Nothing wrong</h2><button name="action" value="dismiss">Close the report</button></form>`);
}

async function closedPage(env: AbuseEnv, report: ReportRow): Promise<Response> {
  if (report.status === 'dismissed') return page('Report closed', '<p>The file is still online.</p>');
  const record = report.resolution_notes && await env.DB.prepare('SELECT * FROM csam_reports WHERE id = ?')
    .bind(report.resolution_notes).first<Record<string, string | number | null>>();
  if (!record) return page('File blocked', '<p>The file is offline and the same file cannot be uploaded again.</p>');
  if (record.status === 'reported') {
    return page('Blocked and reported', `<p>The file is offline and NCMEC has the report, number ${escapeHtml(String(record.ncmec_report_id))}.</p>`);
  }
  const row = (label: string, value: unknown) => `<dt>${label}</dt><dd class="text">${escapeHtml(String(value ?? 'not known'))}</dd>`;
  return page('Blocked, NOT reported yet', `
<p>The file is offline. The report to NCMEC has not gone through yet; it is tried again every hour. ${record.last_error ? `Last error: ${escapeHtml(String(record.last_error))}` : ''}</p>
<h2>Report it by hand</h2>
<p>US law requires a report as soon as reasonably possible. If the automatic report is not set up, use <a href="${MANUAL_REPORT_URL}" rel="noopener noreferrer">NCMEC's form</a> with these details:</p>
<dl>${row('Link', record.file_url)}${row('Account ID', record.user_id)}${row('Account email', record.account_email)}
${row('File name', record.file_name)}${row('Type', record.content_type)}${row('Uploaded', new Date(Number(record.uploaded_at)).toISOString())}
${row('SHA-256', record.file_hash)}${row('Private copy (bucket imghost-evidence)', record.evidence_key ?? 'NOT KEPT')}</dl>
<form method="post"><label>NCMEC report number <input name="ncmec_report_id" inputmode="numeric" required></label>
<button name="action" value="filed">I reported it by hand</button></form>`);
}

function page(title: string, content: string, status = 200): Response {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{background:#000;color:#fff;font:16px/1.6 ui-monospace,Menlo,monospace;max-width:680px;margin:0 auto;padding:32px 20px}
h1{font-size:24px}h2{font-size:16px;margin:0 0 8px}a{color:#fff}dt{color:#999;font-size:13px;margin-top:12px}dd{margin:0;overflow-wrap:anywhere}
.text{white-space:pre-wrap}form{border:1px solid #333;padding:16px;margin:20px 0}label{display:block;margin:12px 0}
button{background:#fff;color:#000;border:0;padding:12px 16px;font:inherit;font-weight:700;cursor:pointer}.danger{background:#ff5a4f}
input[name=ncmec_report_id]{font:inherit;padding:8px;width:100%;box-sizing:border-box}</style></head>
<body><main><h1>${title}</h1>${content}</main></body></html>`, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}
