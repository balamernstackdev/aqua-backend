import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { env } from '../config/env';
import { query } from '../db/pool';

const ALGO = 'aes-256-gcm';

function getEncryptionKey(): Buffer {
  return crypto.createHash('sha256').update(env.sessionSecret || 'auro-water-key').digest();
}

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string): string | null {
  try {
    const parts = payload.split(':');
    if (parts.length !== 3) return null;
    const [ivHex, tagHex, dataHex] = parts;
    const decipher = crypto.createDecipheriv(
      ALGO,
      getEncryptionKey(),
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

export interface EffectiveSmtpConfig {
  enabled: boolean;
  configured: boolean;
  source: 'database' | 'env' | 'unconfigured';
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName: string;
  fromEmail: string;
  hasSavedDbPassword: boolean;
}

export async function resolveEffectiveSmtpConfig(): Promise<EffectiveSmtpConfig> {
  let dbRow: Record<string, unknown> = {};
  try {
    const res = await query<{ settings: Record<string, unknown> }>(
      "SELECT settings FROM site_settings WHERE section = 'notifications' LIMIT 1"
    );
    dbRow = res.rows[0]?.settings || {};
  } catch {
    dbRow = {};
  }

  const dbHost = typeof dbRow.smtpHost === 'string' ? dbRow.smtpHost.trim() : '';
  const dbPort = Number(dbRow.smtpPort) || 587;
  const dbSecure = Boolean(dbRow.smtpSecure);
  const dbUser = typeof dbRow.smtpUser === 'string' ? dbRow.smtpUser.trim() : '';
  const dbPassEnc = typeof dbRow.smtpPasswordEnc === 'string' ? dbRow.smtpPasswordEnc : '';
  const dbPass = dbPassEnc ? decryptSecret(dbPassEnc) || '' : '';
  const dbFromName =
    typeof dbRow.smtpFromName === 'string' && dbRow.smtpFromName.trim()
      ? dbRow.smtpFromName.trim()
      : '';
  const dbFromEmail =
    typeof dbRow.smtpFromEmail === 'string' ? dbRow.smtpFromEmail.trim() : '';
  const dbEnabled = Boolean(dbRow.smtpEnabled);

  const hasDbSmtp = Boolean(dbHost && dbUser && dbPass);
  const hasEnvSmtp = Boolean(env.smtpHost && env.smtpUser && env.smtpPass);

  if (hasDbSmtp) {
    return {
      enabled: dbEnabled,
      configured: true,
      source: 'database',
      host: dbHost,
      port: dbPort,
      secure: dbSecure,
      user: dbUser,
      pass: dbPass,
      fromName: dbFromName || env.smtpFromName || 'Auro Water',
      fromEmail: dbFromEmail || dbUser,
      hasSavedDbPassword: Boolean(dbPassEnc),
    };
  }

  if (hasEnvSmtp) {
    return {
      enabled: dbRow.smtpEnabled !== undefined ? dbEnabled : true,
      configured: true,
      source: 'env',
      host: env.smtpHost,
      port: env.smtpPort || 587,
      secure: env.smtpSecure,
      user: env.smtpUser,
      pass: env.smtpPass,
      fromName: dbFromName || env.smtpFromName || 'Auro Water',
      fromEmail: dbFromEmail || env.smtpFromEmail || env.smtpUser,
      hasSavedDbPassword: Boolean(dbPassEnc),
    };
  }

  return {
    enabled: dbEnabled,
    configured: false,
    source: 'unconfigured',
    host: dbHost || env.smtpHost,
    port: dbHost ? dbPort : env.smtpPort || 587,
    secure: dbHost ? dbSecure : env.smtpSecure,
    user: dbUser || env.smtpUser,
    pass: '',
    fromName: dbFromName || env.smtpFromName || 'Auro Water',
    fromEmail: dbFromEmail || env.smtpFromEmail || '',
    hasSavedDbPassword: Boolean(dbPassEnc),
  };
}

export async function sendSmtpTestEmail(toEmail: string): Promise<{ messageId: string }> {
  const cfg = await resolveEffectiveSmtpConfig();
  if (!cfg.configured) {
    throw new Error(
      'SMTP is not fully configured yet. Please save SMTP Host, Port, Username, and Password first.'
    );
  }

  const transporter = buildTransporter(cfg);
  await transporter.verify();

  const fromAddress = formatFromAddress(cfg);

  const info = await transporter.sendMail({
    from: fromAddress,
    to: toEmail,
    subject: 'Auro Water — SMTP Test Email',
    text: `Hello,\n\nThis is a test email from Auro Water Admin Settings confirming your SMTP configuration (${cfg.host}:${cfg.port}) is working properly.\n\nSent at: ${new Date().toISOString()}`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:520px;padding:20px;border:1px solid #e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 8px;color:#0f2942;">Auro Water — SMTP Test Successful</h2>
      <p style="margin:0 0 12px;color:#334155;font-size:14px;">Your outbound SMTP configuration is working properly.</p>
      <p style="margin:0;color:#64748b;font-size:12px;"><strong>Server:</strong> ${escapeHtml(cfg.host)}:${cfg.port} (${cfg.secure ? 'SSL/TLS' : 'STARTTLS'})<br/><strong>Sent at:</strong> ${escapeHtml(new Date().toLocaleString('en-IN'))}</p>
    </div>`,
  });

  return { messageId: info.messageId };
}

function buildTransporter(cfg: EffectiveSmtpConfig) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
}

function formatFromAddress(cfg: EffectiveSmtpConfig): string {
  return cfg.fromName
    ? `"${cfg.fromName.replace(/"/g, '')}" <${cfg.fromEmail || cfg.user}>`
    : cfg.fromEmail || cfg.user;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolveStoreBaseUrl(): string {
  const origins = (env.corsOrigin || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const publicOrigin = origins.find((o) => /^https:\/\//i.test(o) && !/localhost|127\.0\.0\.1/i.test(o));
  return publicOrigin || origins[0] || 'https://aqua-one-sigma.vercel.app';
}

export interface CustomerOrderEmailPayload {
  toEmail: string;
  customerName: string;
  orderNumber: string;
  subject: string;
  heading: string;
  message: string;
  orderStatus: string;
  paymentStatus: string;
  subtotalAmount?: number | null;
  courierName?: string | null;
  trackingNumber?: string | null;
  dispatchNotes?: string | null;
}

function prettyLabel(value: string): string {
  return value.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Sends a customer order update email when `notifications.customerOrderStatusUpdatesEnabled`
 * is turned on and SMTP is configured & enabled. Failures are caught and logged by callers
 * so they never block order or admin update requests.
 */
export async function sendCustomerOrderEmail(
  payload: CustomerOrderEmailPayload
): Promise<{ sent: boolean; skipped?: boolean; messageId?: string }> {
  const recipient = (payload.toEmail || '').trim();
  if (!recipient) return { sent: false, skipped: true };

  let customerUpdatesEnabled = false;
  try {
    const res = await query<{ settings: Record<string, unknown> }>(
      "SELECT settings FROM site_settings WHERE section = 'notifications' LIMIT 1"
    );
    customerUpdatesEnabled = Boolean(res.rows[0]?.settings?.customerOrderStatusUpdatesEnabled);
  } catch {
    return { sent: false, skipped: true };
  }

  if (!customerUpdatesEnabled) {
    return { sent: false, skipped: true };
  }

  const cfg = await resolveEffectiveSmtpConfig();
  if (!cfg.enabled || !cfg.configured) {
    return { sent: false, skipped: true };
  }

  const baseUrl = resolveStoreBaseUrl();
  const orderUrl = `${baseUrl}/account/orders/${encodeURIComponent(payload.orderNumber)}`;
  const statusLabel = prettyLabel(payload.orderStatus || 'placed');
  const paymentLabel = prettyLabel(payload.paymentStatus || 'pending');
  const amountLine =
    payload.subtotalAmount != null && Number.isFinite(payload.subtotalAmount)
      ? `₹${Number(payload.subtotalAmount).toLocaleString('en-IN')}`
      : null;

  const textParts = [
    `Hello ${payload.customerName || 'Customer'},`,
    '',
    payload.heading,
    payload.message,
    '',
    `Order Number: ${payload.orderNumber}`,
    `Order Status: ${statusLabel}`,
    `Payment Status: ${paymentLabel}`,
    amountLine ? `Order Total: ${amountLine}` : null,
    payload.courierName ? `Courier: ${payload.courierName}` : null,
    payload.trackingNumber ? `Tracking / AWB: ${payload.trackingNumber}` : null,
    payload.dispatchNotes ? `Dispatch Notes: ${payload.dispatchNotes}` : null,
    '',
    `Track your order: ${orderUrl}`,
  ].filter((line): line is string => line !== null);

  const trackingRows = [
    payload.courierName
      ? `<tr><td style="padding:6px 0;color:#64748b;font-size:13px;">Courier</td><td style="padding:6px 0;color:#0f2942;font-size:13px;font-weight:600;text-align:right;">${escapeHtml(payload.courierName)}</td></tr>`
      : '',
    payload.trackingNumber
      ? `<tr><td style="padding:6px 0;color:#64748b;font-size:13px;">Tracking / AWB</td><td style="padding:6px 0;color:#0f2942;font-size:13px;font-weight:700;font-family:monospace;text-align:right;">${escapeHtml(payload.trackingNumber)}</td></tr>`
      : '',
    amountLine
      ? `<tr><td style="padding:6px 0;color:#64748b;font-size:13px;">Order Total</td><td style="padding:6px 0;color:#0f2942;font-size:13px;font-weight:700;text-align:right;">${escapeHtml(amountLine)}</td></tr>`
      : '',
  ].join('');

  const notesHtml = payload.dispatchNotes
    ? `<div style="margin-top:14px;padding:12px;border-radius:10px;background:#f8fafc;border:1px solid #e2e8f0;font-size:13px;color:#334155;"><strong style="color:#0f2942;">Dispatch Notes:</strong> ${escapeHtml(payload.dispatchNotes)}</div>`
    : '';

  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:16px;background:#ffffff;">
    <p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;color:#0369a1;">Auro Water Order Update</p>
    <h2 style="margin:0 0 8px;color:#0f2942;font-size:20px;">${escapeHtml(payload.heading)}</h2>
    <p style="margin:0 0 18px;color:#334155;font-size:14px;line-height:1.5;">Hi ${escapeHtml(payload.customerName || 'Customer')}, ${escapeHtml(payload.message)}</p>
    <table style="width:100%;border-collapse:collapse;border-top:1px solid #f1f5f9;border-bottom:1px solid #f1f5f9;padding:8px 0;">
      <tr><td style="padding:6px 0;color:#64748b;font-size:13px;">Order Number</td><td style="padding:6px 0;color:#0f2942;font-size:13px;font-weight:700;font-family:monospace;text-align:right;">${escapeHtml(payload.orderNumber)}</td></tr>
      <tr><td style="padding:6px 0;color:#64748b;font-size:13px;">Order Status</td><td style="padding:6px 0;color:#0369a1;font-size:13px;font-weight:700;text-align:right;">${escapeHtml(statusLabel)}</td></tr>
      <tr><td style="padding:6px 0;color:#64748b;font-size:13px;">Payment Status</td><td style="padding:6px 0;color:#0f2942;font-size:13px;font-weight:600;text-align:right;">${escapeHtml(paymentLabel)}</td></tr>
      ${trackingRows}
    </table>
    ${notesHtml}
    <div style="margin-top:20px;">
      <a href="${escapeHtml(orderUrl)}" style="display:inline-block;background:#0369a1;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 20px;border-radius:10px;">View &amp; Track Order</a>
    </div>
    <p style="margin:18px 0 0;color:#94a3b8;font-size:12px;">You received this update regarding your Auro Water order ${escapeHtml(payload.orderNumber)}.</p>
  </div>`;

  const transporter = buildTransporter(cfg);
  const info = await transporter.sendMail({
    from: formatFromAddress(cfg),
    to: recipient,
    subject: payload.subject,
    text: textParts.join('\n'),
    html,
  });

  return { sent: true, messageId: info.messageId };
}
