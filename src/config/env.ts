import dotenv from 'dotenv';
import path from 'path';

// Load local overrides first (.env.local written by `neon deploy`), then .env fallbacks.
// dotenv does not overwrite already-defined environment variables.
dotenv.config({ path: path.resolve(__dirname, '../../.env.local') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env.local') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

function cleanEnvUrl(value?: string): string {
  return (value || '').trim().replace(/^['"]|['"]$/g, '');
}

export const env = {
  port: Number(process.env.PORT || 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: cleanEnvUrl(process.env.DATABASE_URL),
  databaseUrlUnpooled: cleanEnvUrl(process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL),
  neonBranch: process.env.NEON_BRANCH || '',
  corsOrigin:
    process.env.CORS_ORIGIN ||
    'http://localhost:5172,http://localhost:3000,https://aqua-one-sigma.vercel.app',
  sessionSecret:
    process.env.SESSION_SECRET || 'auro-water-dev-session-secret-change-in-production',
  razorpayKeyId: (process.env.RAZORPAY_KEY_ID || '').trim(),
  razorpayKeySecret: (process.env.RAZORPAY_KEY_SECRET || '').trim(),
  smtpHost: (process.env.SMTP_HOST || '').trim(),
  smtpPort: Number(process.env.SMTP_PORT || 587),
  smtpSecure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
  smtpUser: (process.env.SMTP_USER || '').trim(),
  smtpPass: (process.env.SMTP_PASS || '').trim(),
  smtpFromName: (process.env.SMTP_FROM_NAME || 'Auro Water').trim(),
  smtpFromEmail: (process.env.SMTP_FROM_EMAIL || '').trim(),
};
