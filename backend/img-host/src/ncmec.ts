// Reports suspected CSAM to NCMEC's CyberTipline (18 USC 2258A).
// API: https://report.cybertip.org/ispws/documentation/index.html
import { sendEmailSES } from './ses';

const PRODUCTION_URL = 'https://report.cybertip.org/ispws';
const REQUEST_TIMEOUT_MS = 30_000;
/** Leaves a report alone while an attempt may still be running. */
const RETRY_AFTER_MS = 10 * 60_000;
/** Must match the hourly entry under [triggers] in wrangler.toml. */
export const RETRY_CRON = '30 * * * *';
/** Reports per run, least recently tried first, so a long outage cannot outlast the job. */
const RETRY_BATCH = 20;
/** Slightly under a day, so the hourly job lands on the same hour each day. */
const ALERT_EVERY_MS = 23.5 * 3_600_000;

export interface NcmecEnv {
  DB: D1Database;
  /** Private bucket for blocked files. Never served: only IMAGES is reachable from the web. */
  EVIDENCE?: R2Bucket;
  NCMEC_USERNAME?: string;
  NCMEC_PASSWORD?: string;
  /** Contact address on every report; also told when reports are stuck. */
  NCMEC_REPORTER_EMAIL?: string;
  /** Set to https://exttest.cybertip.org/ispws to use NCMEC's test system. */
  NCMEC_API_URL?: string;
  EMAIL_FROM?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_REGION?: string;
}

export interface CsamUpload {
  userId: string;
  accountEmail: string | null;
  fileHash: string;
  fileName: string;
  contentType: string;
  uploaderIp: string;
  uploadedAt: number;
  detectedBy: string;
  /** Where the file was public. Leave out when it was blocked during the upload. */
  fileUrl?: string;
  /** A person at imghost looked at the file. */
  viewed?: boolean;
}

interface CsamReportRow {
  id: string;
  user_id: string;
  account_email: string | null;
  file_hash: string;
  file_name: string;
  content_type: string;
  uploader_ip: string | null;
  uploaded_at: number;
  detected_by: string;
  file_url: string | null;
  viewed: number;
  evidence_key: string | null;
  status: 'pending' | 'finishing' | 'reported';
  ncmec_report_id: string | null;
}

export class CyberTiplineError extends Error {
  constructor(readonly step: string, readonly code: number | null, detail: string) {
    super(`${step}: ${detail}`);
  }
}

export class CyberTiplineClient {
  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly baseUrl: string = PRODUCTION_URL,
    private readonly fetchFn: typeof globalThis.fetch = (...args) => globalThis.fetch(...args),
  ) {}

  /** Opens a report and returns its ID. NCMEC drops it unless it is finished. */
  async submit(reportXml: string): Promise<string> {
    return requireTag(await this.post('submit', reportXml), 'reportId', 'submit');
  }

  async upload(reportId: string, file: Blob, fileName: string): Promise<string> {
    const form = new FormData();
    form.append('id', reportId);
    form.append('file', file, fileName);
    return requireTag(await this.post('upload', form), 'fileId', 'upload');
  }

  async fileInfo(fileDetailsXml: string): Promise<void> {
    await this.post('fileinfo', fileDetailsXml);
  }

  async finish(reportId: string): Promise<void> {
    const form = new FormData();
    form.append('id', reportId);
    await this.post('finish', form);
  }

  private async post(step: string, body: string | FormData): Promise<string> {
    const credentials = new TextEncoder().encode(`${this.username}:${this.password}`);
    const headers: Record<string, string> = {
      Authorization: `Basic ${btoa(String.fromCharCode(...credentials))}`,
    };
    if (typeof body === 'string') headers['Content-Type'] = 'text/xml; charset=utf-8';

    const response = await this.fetchFn(`${this.baseUrl}/${step}`, {
      method: 'POST', headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const xml = await response.text();
    // Success is responseCode 0 in the body, whatever the HTTP status says.
    const codeText = readTag(xml, 'responseCode');
    const code = codeText !== null && /^\d+$/.test(codeText) ? Number(codeText) : null;
    if (code !== 0) {
      throw new CyberTiplineError(step, code, [
        `HTTP ${response.status}`,
        `code ${code ?? 'missing'}`,
        readTag(xml, 'responseDescription'),
        `Request-ID ${response.headers.get('Request-ID') ?? 'none'}`,
      ].filter(Boolean).join(', '));
    }
    return xml;
  }
}

function readTag(xml: string, tag: string): string | null {
  return xml.match(new RegExp(`<(?:\\w+:)?${tag}>\\s*([^<]*?)\\s*</`))?.[1] || null;
}

function requireTag(xml: string, tag: string, step: string): string {
  const value = readTag(xml, tag);
  if (!value) throw new CyberTiplineError(step, 0, `no ${tag} in the response`);
  return value;
}

export function escapeXml(value: string): string {
  return value
    // Characters XML 1.0 does not allow, even escaped
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const truncate = (value: string, max: number) => Array.from(value).slice(0, max).join('');
const el = (tag: string, value: string) => `<${tag}>${escapeXml(value)}</${tag}>`;
const ROOT_ATTRIBUTES = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"'
  + ' xsi:noNamespaceSchemaLocation="https://report.cybertip.org/ispws/xsd"';
const document = (root: string, ...children: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<${root} ${ROOT_ATTRIBUTES}>${children.join('')}</${root}>`;

function ipEvent(row: CsamReportRow): string {
  if (!row.uploader_ip) return '';
  return `<ipCaptureEvent>${el('ipAddress', row.uploader_ip)}${el('eventName', 'Upload')}`
    + `${el('dateTime', new Date(row.uploaded_at).toISOString())}</ipCaptureEvent>`;
}

// Element order below follows the documentation; the schema is order-sensitive.
export function buildReportXml(row: CsamReportRow, reporterEmail: string, fileIncluded: boolean): string {
  const person = row.account_email
    ? `<personOrUserReportedPerson>${el('email', row.account_email)}</personOrUserReportedPerson>`
    : '';
  return document('report',
    '<incidentSummary>',
    el('incidentType', 'Child Pornography (possession, manufacture, and distribution)'),
    el('incidentDateTime', new Date(row.uploaded_at).toISOString()),
    '</incidentSummary>',
    `<reporter><reportingPerson>${el('email', reporterEmail)}</reportingPerson></reporter>`,
    `<personOrUserReported>${person}${el('espIdentifier', row.user_id)}${el('espService', 'imghost')}${ipEvent(row)}</personOrUserReported>`,
    el('additionalInfo', (row.file_url
      ? `The file was public at ${row.file_url} and has been taken offline. `
      : 'Upload blocked before it was stored or published. ')
      + `Detected by ${row.detected_by}; ${row.viewed ? 'viewed' : 'not viewed'} by a person at imghost. SHA-256 of the uploaded file: ${row.file_hash}.`
      + (fileIncluded ? '' : ' The file itself could not be kept and is not attached.')),
  );
}

export function buildFileDetailsXml(row: CsamReportRow, reportId: string, fileId: string): string {
  return document('fileDetails',
    el('reportId', reportId),
    el('fileId', fileId),
    el('originalFileName', truncate(row.file_name, 2056)),
    el('uploadedToEspTimestamp', new Date(row.uploaded_at).toISOString()),
    el('fileViewedByEsp', String(row.viewed === 1)),
    el('exifViewedByEsp', 'false'),
    el('publiclyAvailable', String(row.file_url !== null)),
    el('fileRelevance', 'Reported'),
    `<originalFileHash hashType="SHA256">${escapeXml(row.file_hash)}</originalFileHash>`,
    ipEvent(row),
  );
}

/**
 * Keeps a blocked upload and what is known about it, so it can be reported now or later.
 * Returns the record ID, or null when this account already has a record for the same file.
 */
export async function recordCsamUpload(env: NcmecEnv, upload: CsamUpload, file: () => Promise<ArrayBuffer>): Promise<string | null> {
  const id = crypto.randomUUID();
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO csam_reports
       (id, user_id, account_email, file_hash, file_name, content_type, uploader_ip, uploaded_at, detected_by, file_url, viewed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, upload.userId, upload.accountEmail, upload.fileHash, upload.fileName, upload.contentType,
    upload.uploaderIp === 'unknown' ? null : upload.uploaderIp, upload.uploadedAt, upload.detectedBy,
    upload.fileUrl ?? null, upload.viewed ? 1 : 0,
  ).run();
  if (inserted.meta.changes === 0) return null;

  try {
    if (!env.EVIDENCE) throw new Error('EVIDENCE bucket is not configured');
    await env.EVIDENCE.put(id, await file(), { httpMetadata: { contentType: 'application/octet-stream' } });
    await env.DB.prepare('UPDATE csam_reports SET evidence_key = ? WHERE id = ?').bind(id, id).run();
  } catch (error) {
    console.error('[NCMEC] Blocked file was NOT kept:', { id, error: String(error) });
  }
  return id;
}

/** Sends one recorded upload to NCMEC. Returns true only when NCMEC confirmed the finished report. */
export async function sendCsamReport(env: NcmecEnv, id: string, fetchFn?: typeof globalThis.fetch): Promise<boolean> {
  const row = await env.DB.prepare('SELECT * FROM csam_reports WHERE id = ?').bind(id).first<CsamReportRow>();
  if (!row) throw new Error(`No CSAM report record ${id}`);
  if (row.status === 'reported') return true;

  await env.DB.prepare('UPDATE csam_reports SET attempts = attempts + 1, last_attempt_at = ? WHERE id = ?')
    .bind(Date.now(), id).run();
  try {
    if (!env.NCMEC_USERNAME || !env.NCMEC_PASSWORD || !env.NCMEC_REPORTER_EMAIL) {
      throw new Error('NCMEC credentials are not configured');
    }
    const client = new CyberTiplineClient(env.NCMEC_USERNAME, env.NCMEC_PASSWORD, env.NCMEC_API_URL || undefined, fetchFn);

    let reportId = row.status === 'finishing' ? await confirmFinished(client, row.ncmec_report_id!) : null;
    if (!reportId) {
      const evidence = row.evidence_key ? await env.EVIDENCE?.get(row.evidence_key) : null;
      if (row.evidence_key && !evidence) throw new Error('The kept file could not be read');

      reportId = await client.submit(buildReportXml(row, env.NCMEC_REPORTER_EMAIL, !!evidence));
      if (evidence) {
        const file = new Blob([await evidence.arrayBuffer()], { type: row.content_type });
        const fileId = await client.upload(reportId, file, truncate(row.file_name, 255));
        await client.fileInfo(buildFileDetailsXml(row, reportId, fileId));
      }
      // Saved before finishing: if the answer is lost, the retry must not file a second report.
      await env.DB.prepare(`UPDATE csam_reports SET status = 'finishing', ncmec_report_id = ? WHERE id = ?`)
        .bind(reportId, id).run();
      await client.finish(reportId);
    }

    await env.DB.prepare(`UPDATE csam_reports SET status = 'reported', reported_at = ?, last_error = NULL WHERE id = ?`)
      .bind(Date.now(), id).run();
    console.log('[NCMEC] Report accepted:', { id, reportId });
    return true;
  } catch (error) {
    console.error('[NCMEC] Upload was blocked but is NOT reported yet:', { id, error: String(error) });
    await env.DB.prepare('UPDATE csam_reports SET last_error = ? WHERE id = ?').bind(String(error), id).run();
    return false;
  }
}

/** Finishes a report whose earlier /finish went unanswered. Null means NCMEC no longer has it. */
async function confirmFinished(client: CyberTiplineClient, reportId: string): Promise<string | null> {
  try {
    await client.finish(reportId);
    return reportId;
  } catch (error) {
    const code = error instanceof CyberTiplineError ? error.code : null;
    if (code === 5102) return reportId; // already finished
    if (code === 5001 || code === 5101) return null; // does not exist, or retracted: start again
    throw error;
  }
}

/**
 * Hourly: tries unreported uploads again and emails the owner about any that failed at least twice,
 * at most once a day per report.
 */
export async function retryCsamReports(env: NcmecEnv, fetchFn?: typeof globalThis.fetch): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id FROM csam_reports WHERE status != 'reported' AND (last_attempt_at IS NULL OR last_attempt_at < ?)
     ORDER BY last_attempt_at LIMIT ?`
  ).bind(Date.now() - RETRY_AFTER_MS, RETRY_BATCH).all<{ id: string }>();
  for (const { id } of results) await sendCsamReport(env, id, fetchFn);

  const now = Date.now();
  const stuck = await env.DB.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(alerted_at IS NULL OR alerted_at < ?), 0) AS due
     FROM csam_reports WHERE status != 'reported' AND attempts > 1`
  ).bind(now - ALERT_EVERY_MS).first<{ total: number; due: number }>();
  if (!stuck || stuck.due === 0) return;

  if (!env.NCMEC_REPORTER_EMAIL || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    console.error('[NCMEC] Reports are stuck and no owner email is configured:', { stuck: stuck.total });
    return;
  }
  await sendEmailSES(
    env.NCMEC_REPORTER_EMAIL,
    `imghost: ${stuck.total} CyberTipline report(s) not sent`,
    `${stuck.total} blocked upload(s) could not be reported to NCMEC. They are tried again every hour.\n\n`
      + 'The reason is in the last_error column of the csam_reports table. To report by hand meanwhile: '
      + 'https://report.cybertip.org/cybertip/login',
    env.EMAIL_FROM || 'noreply@isolated.tech',
    env.AWS_ACCESS_KEY_ID, env.AWS_SECRET_ACCESS_KEY, env.AWS_REGION || 'us-east-1',
  );
  // Only after the email went out, so a failed email is tried again next hour.
  await env.DB.prepare(`UPDATE csam_reports SET alerted_at = ? WHERE status != 'reported' AND attempts > 1`)
    .bind(now).run();
}
