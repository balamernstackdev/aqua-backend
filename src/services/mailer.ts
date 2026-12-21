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

  const transporter = nodemailer.createTransport({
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

  await transporter.verify();

  const fromAddress = cfg.fromName
    ? `"${cfg.fromName.replace(/"/g, '')}" <${cfg.fromEmail || cfg.user}>`
    : cfg.fromEmail || cfg.user;

  const info = await transporter.sendMail({
    from: fromAddress,
    to: toEmail,
    subject: 'Auro Water — SMTP Test Email',
    text: `Hello,\n\nThis is a test email from Auro Water Admin Settings confirming your SMTP configuration (${cfg.host}:${cfg.port}) is working properly.\n\nSent at: ${new Date().toISOString()}`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:520px;padding:20px;border:1px solid #e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 8px;color:#0f2942;">Auro Water — SMTP Test Successful</h2>
      <p style="margin:0 0 12px;color:#334155;font-size:14px;">Your outbound SMTP configuration is working properly.</p>
      <p style="margin:0;color:#64748b;font-size:12px;"><strong>Server:</strong> ${cfg.host}:${cfg.port} (${cfg.secure ? 'SSL/TLS' : 'STARTTLS'})<br/><strong>Sent at:</strong> ${new Date().toLocaleString('en-IN')}</p>
    </div>`,
  });

  return { messageId: info.messageId };
}
