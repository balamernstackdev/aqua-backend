import crypto from 'crypto';
import { z } from 'zod';
import { env } from '../config/env';
import { getPool, query } from '../db/pool';
import { sanitizeMultiline, sanitizeText } from '../utils/sanitize';
import { encryptSecret as encryptSmtpSecret, resolveEffectiveSmtpConfig } from './mailer';

export const SETTINGS_SECTIONS = [
  'store_profile',
  'contact_support',
  'orders_payments',
  'shipping_delivery',
  'notifications',
  'seo_storefront',
  'admin_security',
] as const;

export type SettingsSectionKey = (typeof SETTINGS_SECTIONS)[number];

const optionalUrlSchema = z
  .string()
  .trim()
  .max(300)
  .refine(
    (val) =>
      val === '' ||
      val.startsWith('/') ||
      /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(val),
    'Enter a valid URL starting with https://, http://, or /'
  )
  .default('');

const optionalEmailSchema = z
  .string()
  .trim()
  .max(160)
  .refine((val) => val === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val), 'Enter a valid email address.')
  .default('');

export const storeProfileSchema = z.object({
  storeName: z.string().trim().min(1, 'Store name is required.').max(120),
  companyName: z.string().trim().max(120).default(''),
  publicSiteUrl: optionalUrlSchema,
  businessEmail: optionalEmailSchema,
  supportPhone: z.string().trim().max(40).default(''),
  whatsappNumber: z.string().trim().max(30).default(''),
  addressLine1: z.string().trim().max(240).default(''),
  city: z.string().trim().max(100).default(''),
  state: z.string().trim().max(100).default(''),
  postalCode: z.string().trim().max(20).default(''),
  currency: z.enum(['INR']).default('INR'),
  timezone: z.string().trim().min(1).max(60).default('Asia/Kolkata'),
  gstDisplayMode: z.enum(['inclusive', 'exclusive', 'hide']).default('inclusive'),
});

export const contactSupportSchema = z.object({
  supportEmail: optionalEmailSchema,
  supportPhone: z.string().trim().max(40).default(''),
  secondaryPhones: z.string().trim().max(180).default(''),
  whatsappNumber: z.string().trim().max(30).default(''),
  supportHours: z.string().trim().max(160).default(''),
  enquiryDestinationEmail: optionalEmailSchema,
  showContactPhoneOnHeader: z.boolean().default(true),
  showWhatsAppCta: z.boolean().default(true),
  showGuidanceCta: z.boolean().default(true),
});

export const ordersPaymentsSchema = z.object({
  codEnabled: z.boolean().default(true),
  razorpayEnabled: z.boolean().default(true),
  b2bInvoiceEnabled: z.boolean().default(true),
  autoConfirmPaidOrders: z.boolean().default(true),
  requirePriceForOnlinePayment: z.boolean().default(true),
  orderPrefix: z
    .string()
    .trim()
    .min(2, 'Order prefix must be 2 to 8 characters.')
    .max(8)
    .regex(/^[A-Za-z0-9-]+$/, 'Use letters, numbers, or hyphens only.')
    .default('AW'),
  codInstructions: z.string().trim().max(400).default(''),
});

export const shippingDeliverySchema = z.object({
  serviceRegions: z.string().trim().max(240).default(''),
  dispatchCity: z.string().trim().max(120).default(''),
  deliveryInfoNotice: z.string().trim().max(500).default(''),
  shippingPolicySummary: z.string().trim().max(600).default(''),
  allowOfficeDeliveryTiming: z.boolean().default(true),
});

export const notificationsSchema = z.object({
  adminOrderAlertsEnabled: z.boolean().default(true),
  adminEnquiryAlertsEnabled: z.boolean().default(true),
  lowStockAlertsEnabled: z.boolean().default(true),
  adminAlertEmail: optionalEmailSchema,
  customerOrderStatusUpdatesEnabled: z.boolean().default(false),
  smtpEnabled: z.boolean().default(false),
  smtpHost: z.string().trim().max(180).default(''),
  smtpPort: z.number().int().min(1).max(65535).default(587),
  smtpSecure: z.boolean().default(false),
  smtpUser: z.string().trim().max(160).default(''),
  smtpFromName: z.string().trim().max(120).default('Auro Water'),
  smtpFromEmail: optionalEmailSchema,
  smtpPassword: z.string().max(200).optional(),
  clearSmtpPassword: z.boolean().optional(),
});

export const seoStorefrontSchema = z.object({
  siteTitle: z.string().trim().min(1, 'Site title is required.').max(140),
  defaultMetaDescription: z.string().trim().max(320).default(''),
  socialShareImageUrl: optionalUrlSchema,
  logoUrl: optionalUrlSchema,
  canonicalBaseUrl: optionalUrlSchema,
  enableSitemap: z.boolean().default(true),
  enableLlmsTxt: z.boolean().default(true),
});

export const adminSecuritySchema = z.object({
  sessionRememberDays: z.number().int().min(1).max(90).default(30),
  allowNewCustomerSignups: z.boolean().default(true),
  minPasswordLength: z.number().int().min(8).max(32).default(8),
});

export type StoreProfileSettings = z.infer<typeof storeProfileSchema>;
export type ContactSupportSettings = z.infer<typeof contactSupportSchema>;
export type OrdersPaymentsSettings = z.infer<typeof ordersPaymentsSchema>;
export type ShippingDeliverySettings = z.infer<typeof shippingDeliverySchema>;
export type NotificationsSettings = z.infer<typeof notificationsSchema>;
export type SeoStorefrontSettings = z.infer<typeof seoStorefrontSchema>;
export type AdminSecuritySettings = z.infer<typeof adminSecuritySchema>;

export interface AllSettingsData {
  store_profile: StoreProfileSettings;
  contact_support: ContactSupportSettings;
  orders_payments: OrdersPaymentsSettings;
  shipping_delivery: ShippingDeliverySettings;
  notifications: NotificationsSettings;
  seo_storefront: SeoStorefrontSettings;
  admin_security: AdminSecuritySettings;
}

export interface SectionAuditMeta {
  updatedAt: string | null;
  updatedByName: string | null;
  updatedByEmail: string | null;
}

export interface RuntimeIntegrationStatus {
  razorpay: {
    configured: boolean;
    mode: 'test' | 'live' | 'unconfigured';
    maskedKeyId: string | null;
    source: 'database' | 'environment' | 'none';
  };
  sessionSecurity: {
    usingCustomSecret: boolean;
    nodeEnv: string;
    cookieFlags: string;
  };
  outboundChannels: {
    emailSmtpConfigured: boolean;
    smtpSource: 'database' | 'env' | 'unconfigured';
    hasSavedSmtpPassword: boolean;
    whatsappApiConfigured: boolean;
    inAppAdminNotifications: boolean;
  };
}

export const DEFAULT_SETTINGS: AllSettingsData = {
  store_profile: {
    storeName: 'Auro Water',
    companyName: '',
    publicSiteUrl: '',
    businessEmail: '',
    supportPhone: '',
    whatsappNumber: '',
    addressLine1: '',
    city: '',
    state: '',
    postalCode: '',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    gstDisplayMode: 'inclusive',
  },
  contact_support: {
    supportEmail: '',
    supportPhone: '',
    secondaryPhones: '',
    whatsappNumber: '',
    supportHours: '',
    enquiryDestinationEmail: '',
    showContactPhoneOnHeader: true,
    showWhatsAppCta: true,
    showGuidanceCta: true,
  },
  orders_payments: {
    codEnabled: true,
    razorpayEnabled: true,
    b2bInvoiceEnabled: true,
    autoConfirmPaidOrders: true,
    requirePriceForOnlinePayment: true,
    orderPrefix: 'AW',
    codInstructions: '',
  },
  shipping_delivery: {
    serviceRegions: '',
    dispatchCity: '',
    deliveryInfoNotice: '',
    shippingPolicySummary: '',
    allowOfficeDeliveryTiming: true,
  },
  notifications: {
    adminOrderAlertsEnabled: true,
    adminEnquiryAlertsEnabled: true,
    lowStockAlertsEnabled: true,
    adminAlertEmail: '',
    customerOrderStatusUpdatesEnabled: false,
    smtpEnabled: false,
    smtpHost: '',
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: '',
    smtpFromName: 'Auro Water',
    smtpFromEmail: '',
  },
  seo_storefront: {
    siteTitle: 'Auro Water',
    defaultMetaDescription: '',
    socialShareImageUrl: '',
    logoUrl: '/images/ultra-groups-logo.webp',
    canonicalBaseUrl: '',
    enableSitemap: true,
    enableLlmsTxt: true,
  },
  admin_security: {
    sessionRememberDays: 30,
    allowNewCustomerSignups: true,
    minPasswordLength: 8,
  },
};

function deriveEncryptionKey(): Buffer {
  return crypto.createHash('sha256').update(`razorpay-settings:${env.sessionSecret}`, 'utf8').digest();
}

function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptSecret(payload: string): string | null {
  try {
    const parts = payload.split('.');
    if (parts.length !== 3) return null;
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const data = Buffer.from(dataB64, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function redactSecretFields(obj: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!obj) return null;
  const copy = { ...obj };
  if ('razorpayKeyId' in copy && typeof copy.razorpayKeyId === 'string') {
    copy.razorpayKeyId = maskKeyId(copy.razorpayKeyId);
  }
  if ('razorpayKeySecretEncrypted' in copy) {
    copy.razorpayKeySecretEncrypted = '[REDACTED]';
  }
  if ('smtpPasswordEnc' in copy) {
    copy.smtpPasswordEnc = '[REDACTED]';
  }
  if ('smtpPassword' in copy) {
    copy.smtpPassword = '[REDACTED]';
  }
  return copy;
}

function stripCredentialFields(obj: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...obj };
  delete copy.razorpayKeyId;
  delete copy.razorpayKeySecretEncrypted;
  delete copy.smtpPasswordEnc;
  delete copy.smtpPassword;
  delete copy.clearSmtpPassword;
  return copy;
}

function maskKeyId(keyId: string): string | null {
  const clean = keyId.trim();
  if (!clean) return null;
  if (clean.length <= 8) return '********';
  const prefix = clean.startsWith('rzp_test_')
    ? 'rzp_test_'
    : clean.startsWith('rzp_live_')
      ? 'rzp_live_'
      : clean.slice(0, 4);
  const tail = clean.slice(-4);
  return `${prefix}****${tail}`;
}

export async function getResolvedRazorpayCredentials(): Promise<{
  keyId: string;
  keySecret: string;
  configured: boolean;
  mode: 'test' | 'live' | 'unconfigured';
  source: 'database' | 'environment' | 'none';
}> {
  try {
    const res = await query<{ settings: Record<string, unknown> }>(
      "SELECT settings FROM site_settings WHERE section = 'orders_payments' LIMIT 1"
    );
    const raw = res.rows[0]?.settings;
    if (
      raw &&
      typeof raw.razorpayKeyId === 'string' &&
      raw.razorpayKeyId.trim() &&
      typeof raw.razorpayKeySecretEncrypted === 'string' &&
      raw.razorpayKeySecretEncrypted.trim()
    ) {
      const decrypted = decryptSecret(raw.razorpayKeySecretEncrypted.trim());
      const keyId = raw.razorpayKeyId.trim();
      if (decrypted) {
        return {
          keyId,
          keySecret: decrypted,
          configured: true,
          mode: keyId.startsWith('rzp_test_') ? 'test' : 'live',
          source: 'database',
        };
      }
    }
  } catch {
    // Fall back to environment variables if DB read fails
  }

  const hasEnv = Boolean(env.razorpayKeyId && env.razorpayKeySecret);
  if (hasEnv) {
    return {
      keyId: env.razorpayKeyId,
      keySecret: env.razorpayKeySecret,
      configured: true,
      mode: env.razorpayKeyId.startsWith('rzp_test_') ? 'test' : 'live',
      source: 'environment',
    };
  }

  return {
    keyId: '',
    keySecret: '',
    configured: false,
    mode: 'unconfigured',
    source: 'none',
  };
}

export async function getRuntimeIntegrationStatus(): Promise<RuntimeIntegrationStatus> {
  const [razorpay, smtp] = await Promise.all([
    getResolvedRazorpayCredentials(),
    resolveEffectiveSmtpConfig(),
  ]);

  const usingCustomSecret =
    Boolean(env.sessionSecret) &&
    env.sessionSecret !== 'auro-water-dev-session-secret-change-in-production';

  return {
    razorpay: {
      configured: razorpay.configured,
      mode: razorpay.mode,
      maskedKeyId: razorpay.configured ? maskKeyId(razorpay.keyId) : null,
      source: razorpay.source,
    },
    sessionSecurity: {
      usingCustomSecret,
      nodeEnv: env.nodeEnv,
      cookieFlags:
        env.nodeEnv === 'production'
          ? 'HttpOnly; Secure; SameSite=None'
          : 'HttpOnly; SameSite=Lax',
    },
    outboundChannels: {
      emailSmtpConfigured: smtp.configured,
      smtpSource: smtp.source,
      hasSavedSmtpPassword: smtp.hasSavedDbPassword,
      whatsappApiConfigured: false,
      inAppAdminNotifications: true,
    },
  };
}

function sanitizeObjectStrings<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      out[k] =
        k.toLowerCase().includes('description') ||
        k.toLowerCase().includes('summary') ||
        k.toLowerCase().includes('notice') ||
        k.toLowerCase().includes('instructions')
          ? sanitizeMultiline(v)
          : sanitizeText(v);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

export function validateAndSanitizeSection(
  section: SettingsSectionKey,
  rawBody: unknown
): { ok: true; data: AllSettingsData[SettingsSectionKey] } | { ok: false; error: string; fieldErrors: Record<string, string> } {
  const schemaMap: Record<SettingsSectionKey, z.ZodTypeAny> = {
    store_profile: storeProfileSchema,
    contact_support: contactSupportSchema,
    orders_payments: ordersPaymentsSchema,
    shipping_delivery: shippingDeliverySchema,
    notifications: notificationsSchema,
    seo_storefront: seoStorefrontSchema,
    admin_security: adminSecuritySchema,
  };

  const schema = schemaMap[section];
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] || 'form');
      if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    return {
      ok: false,
      error: parsed.error.issues[0]?.message || 'Please check the highlighted settings fields.',
      fieldErrors,
    };
  }

  const sanitized = sanitizeObjectStrings(parsed.data as Record<string, unknown>);
  return { ok: true, data: sanitized as AllSettingsData[SettingsSectionKey] };
}

export async function getAllSiteSettings(): Promise<{
  settings: AllSettingsData;
  metadata: Record<SettingsSectionKey, SectionAuditMeta>;
  runtime: RuntimeIntegrationStatus;
  recentChanges: Array<{
    id: number;
    section: string;
    changedByName: string | null;
    changedByEmail: string | null;
    createdAt: string;
  }>;
}> {
  const [rowsRes, auditRes] = await Promise.all([
    query<{
      section: SettingsSectionKey;
      settings: Record<string, unknown>;
      updated_at: string;
      updated_by_name: string | null;
      updated_by_email: string | null;
    }>(
      `
      SELECT
        s.section,
        s.settings,
        s.updated_at,
        u.full_name AS updated_by_name,
        u.email AS updated_by_email
      FROM site_settings s
      LEFT JOIN users u ON u.id = s.updated_by_user_id
      `
    ),
    query<{
      id: number;
      section: string;
      changed_by_name: string | null;
      changed_by_email: string | null;
      created_at: string;
    }>(
      `
      SELECT
        a.id,
        a.section,
        u.full_name AS changed_by_name,
        u.email AS changed_by_email,
        a.created_at
      FROM site_settings_audit a
      LEFT JOIN users u ON u.id = a.changed_by_user_id
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 15
      `
    ),
  ]);

  const merged: AllSettingsData = {
    store_profile: { ...DEFAULT_SETTINGS.store_profile },
    contact_support: { ...DEFAULT_SETTINGS.contact_support },
    orders_payments: { ...DEFAULT_SETTINGS.orders_payments },
    shipping_delivery: { ...DEFAULT_SETTINGS.shipping_delivery },
    notifications: { ...DEFAULT_SETTINGS.notifications },
    seo_storefront: { ...DEFAULT_SETTINGS.seo_storefront },
    admin_security: { ...DEFAULT_SETTINGS.admin_security },
  };

  const metadata = {} as Record<SettingsSectionKey, SectionAuditMeta>;
  for (const key of SETTINGS_SECTIONS) {
    metadata[key] = { updatedAt: null, updatedByName: null, updatedByEmail: null };
  }

  for (const row of rowsRes.rows) {
    if (SETTINGS_SECTIONS.includes(row.section)) {
      const cleanedRowSettings =
        row.section === 'orders_payments' || row.section === 'notifications'
          ? stripCredentialFields(row.settings || {})
          : row.settings || {};
      (merged as unknown as Record<string, Record<string, unknown>>)[row.section] = {
        ...(DEFAULT_SETTINGS as unknown as Record<string, Record<string, unknown>>)[row.section],
        ...cleanedRowSettings,
      };
      metadata[row.section] = {
        updatedAt: row.updated_at,
        updatedByName: row.updated_by_name,
        updatedByEmail: row.updated_by_email,
      };
    }
  }

  // Surface non-secret env SMTP host/port/user/from defaults if DB values are empty
  if (!merged.notifications.smtpHost && env.smtpHost) {
    merged.notifications.smtpHost = env.smtpHost;
    merged.notifications.smtpPort = env.smtpPort || 587;
    merged.notifications.smtpSecure = env.smtpSecure;
  }
  if (!merged.notifications.smtpUser && env.smtpUser) {
    merged.notifications.smtpUser = env.smtpUser;
  }
  if (!merged.notifications.smtpFromEmail && env.smtpFromEmail) {
    merged.notifications.smtpFromEmail = env.smtpFromEmail;
  }

  return {
    settings: merged,
    metadata,
    runtime: await getRuntimeIntegrationStatus(),
    recentChanges: auditRes.rows.map((r) => ({
      id: r.id,
      section: r.section,
      changedByName: r.changed_by_name,
      changedByEmail: r.changed_by_email,
      createdAt: r.created_at,
    })),
  };
}

export async function getOrdersPaymentsSettings(): Promise<OrdersPaymentsSettings> {
  try {
    const res = await query<{ settings: Partial<OrdersPaymentsSettings> }>(
      "SELECT settings FROM site_settings WHERE section = 'orders_payments' LIMIT 1"
    );
    if (!res.rows[0]) {
      return { ...DEFAULT_SETTINGS.orders_payments };
    }
    return {
      ...DEFAULT_SETTINGS.orders_payments,
      ...stripCredentialFields((res.rows[0].settings || {}) as Record<string, unknown>),
    };
  } catch {
    return { ...DEFAULT_SETTINGS.orders_payments };
  }
}

export async function saveSiteSettingsSection(
  section: SettingsSectionKey,
  data: AllSettingsData[SettingsSectionKey],
  adminUserId: number
): Promise<{
  section: SettingsSectionKey;
  settings: AllSettingsData[SettingsSectionKey];
  meta: SectionAuditMeta;
}> {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const prevRes = await client.query<{ settings: Record<string, unknown> }>(
      'SELECT settings FROM site_settings WHERE section = $1 FOR UPDATE',
      [section]
    );
    const prevSettings = prevRes.rows[0]?.settings ?? null;

    let payloadToStore: Record<string, unknown> = { ...(data as unknown as Record<string, unknown>) };
    let payloadToReturn: Record<string, unknown> = { ...payloadToStore };

    if (section === 'orders_payments' && prevSettings) {
      if (typeof prevSettings.razorpayKeyId === 'string') {
        payloadToStore.razorpayKeyId = prevSettings.razorpayKeyId;
      }
      if (typeof prevSettings.razorpayKeySecretEncrypted === 'string') {
        payloadToStore.razorpayKeySecretEncrypted = prevSettings.razorpayKeySecretEncrypted;
      }
    }

    if (section === 'notifications') {
      const rawPassword =
        typeof payloadToStore.smtpPassword === 'string' ? payloadToStore.smtpPassword.trim() : '';
      const clearPassword = Boolean(payloadToStore.clearSmtpPassword);

      delete payloadToStore.smtpPassword;
      delete payloadToStore.clearSmtpPassword;
      payloadToReturn = stripCredentialFields(payloadToStore);

      if (clearPassword) {
        delete payloadToStore.smtpPasswordEnc;
      } else if (rawPassword) {
        payloadToStore.smtpPasswordEnc = encryptSmtpSecret(rawPassword);
      } else if (prevSettings && typeof prevSettings.smtpPasswordEnc === 'string') {
        payloadToStore.smtpPasswordEnc = prevSettings.smtpPasswordEnc;
      }
    }

    const upsertRes = await client.query<{ updated_at: string }>(
      `
      INSERT INTO site_settings (section, settings, updated_by_user_id, updated_at)
      VALUES ($1, $2::jsonb, $3, NOW())
      ON CONFLICT (section) DO UPDATE
      SET
        settings = EXCLUDED.settings,
        updated_by_user_id = EXCLUDED.updated_by_user_id,
        updated_at = NOW()
      RETURNING updated_at
      `,
      [section, JSON.stringify(payloadToStore), adminUserId]
    );

    const auditPrev =
      section === 'orders_payments' || section === 'notifications'
        ? redactSecretFields(prevSettings)
        : prevSettings;
    const auditNext =
      section === 'orders_payments' || section === 'notifications'
        ? redactSecretFields(payloadToStore)
        : payloadToStore;

    await client.query(
      `
      INSERT INTO site_settings_audit (section, previous_settings, new_settings, changed_by_user_id)
      VALUES ($1, $2::jsonb, $3::jsonb, $4)
      `,
      [
        section,
        auditPrev ? JSON.stringify(auditPrev) : null,
        JSON.stringify(auditNext),
        adminUserId,
      ]
    );

    const userRes = await client.query<{ full_name: string; email: string }>(
      'SELECT full_name, email FROM users WHERE id = $1 LIMIT 1',
      [adminUserId]
    );

    await client.query('COMMIT');

    return {
      section,
      settings: payloadToReturn as AllSettingsData[SettingsSectionKey],
      meta: {
        updatedAt: upsertRes.rows[0].updated_at,
        updatedByName: userRes.rows[0]?.full_name ?? null,
        updatedByEmail: userRes.rows[0]?.email ?? null,
      },
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function saveRazorpayCredentials(
  rawKeyId: string,
  rawKeySecret: string | undefined,
  adminUserId: number
): Promise<RuntimeIntegrationStatus> {
  const keyId = sanitizeText(rawKeyId || '');
  const keySecret = (rawKeySecret || '').trim();

  if (!/^rzp_(test|live)_[A-Za-z0-9]{6,}$/.test(keyId)) {
    throw new Error('Enter a valid Razorpay Key ID starting with rzp_test_ or rzp_live_.');
  }

  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const prevRes = await client.query<{ settings: Record<string, unknown> }>(
      "SELECT settings FROM site_settings WHERE section = 'orders_payments' FOR UPDATE"
    );
    const prevSettings = prevRes.rows[0]?.settings ?? null;
    const baseSettings = {
      ...DEFAULT_SETTINGS.orders_payments,
      ...(prevSettings || {}),
    } as Record<string, unknown>;

    const existingKeyId =
      typeof prevSettings?.razorpayKeyId === 'string' ? prevSettings.razorpayKeyId.trim() : '';
    const existingEncryptedSecret =
      typeof prevSettings?.razorpayKeySecretEncrypted === 'string'
        ? prevSettings.razorpayKeySecretEncrypted.trim()
        : '';

    let encryptedSecretToStore = '';
    if (keySecret) {
      if (keySecret.length < 8 || keySecret.length > 200) {
        throw new Error('Razorpay Key Secret must be between 8 and 200 characters.');
      }
      encryptedSecretToStore = encryptSecret(keySecret);
    } else if (existingKeyId === keyId && existingEncryptedSecret) {
      encryptedSecretToStore = existingEncryptedSecret;
    } else {
      throw new Error('Please enter the Razorpay Key Secret for this Key ID.');
    }

    const nextSettings: Record<string, unknown> = {
      ...baseSettings,
      razorpayKeyId: keyId,
      razorpayKeySecretEncrypted: encryptedSecretToStore,
    };

    await client.query(
      `
      INSERT INTO site_settings (section, settings, updated_by_user_id, updated_at)
      VALUES ('orders_payments', $1::jsonb, $2, NOW())
      ON CONFLICT (section) DO UPDATE
      SET
        settings = EXCLUDED.settings,
        updated_by_user_id = EXCLUDED.updated_by_user_id,
        updated_at = NOW()
      `,
      [JSON.stringify(nextSettings), adminUserId]
    );

    await client.query(
      `
      INSERT INTO site_settings_audit (section, previous_settings, new_settings, changed_by_user_id)
      VALUES ('orders_payments', $1::jsonb, $2::jsonb, $3)
      `,
      [
        prevSettings ? JSON.stringify(redactSecretFields(prevSettings)) : null,
        JSON.stringify(redactSecretFields(nextSettings)),
        adminUserId,
      ]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return getRuntimeIntegrationStatus();
}

export async function clearRazorpayCredentials(
  adminUserId: number
): Promise<RuntimeIntegrationStatus> {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const prevRes = await client.query<{ settings: Record<string, unknown> }>(
      "SELECT settings FROM site_settings WHERE section = 'orders_payments' FOR UPDATE"
    );
    const prevSettings = prevRes.rows[0]?.settings ?? null;

    if (prevSettings) {
      const nextSettings = stripCredentialFields(prevSettings);
      await client.query(
        `
        UPDATE site_settings
        SET settings = $1::jsonb, updated_by_user_id = $2, updated_at = NOW()
        WHERE section = 'orders_payments'
        `,
        [JSON.stringify(nextSettings), adminUserId]
      );

      await client.query(
        `
        INSERT INTO site_settings_audit (section, previous_settings, new_settings, changed_by_user_id)
        VALUES ('orders_payments', $1::jsonb, $2::jsonb, $3)
        `,
        [
          JSON.stringify(redactSecretFields(prevSettings)),
          JSON.stringify(nextSettings),
          adminUserId,
        ]
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return getRuntimeIntegrationStatus();
}

export async function testRazorpayConnection(input?: {
  keyId?: string;
  keySecret?: string;
}): Promise<{
  ok: boolean;
  mode: 'test' | 'live' | 'unconfigured';
  maskedKeyId: string | null;
  source: 'database' | 'environment' | 'none' | 'input';
  message: string;
}> {
  const inputKeyId = typeof input?.keyId === 'string' ? sanitizeText(input.keyId) : '';
  const inputKeySecret = typeof input?.keySecret === 'string' ? input.keySecret.trim() : '';

  let keyIdToTest = '';
  let keySecretToTest = '';
  let source: 'database' | 'environment' | 'none' | 'input' = 'none';

  if (inputKeyId) {
    if (!/^rzp_(test|live)_[A-Za-z0-9]{6,}$/.test(inputKeyId)) {
      return {
        ok: false,
        mode: 'unconfigured',
        maskedKeyId: null,
        source: 'input',
        message: 'Enter a valid Razorpay Key ID starting with rzp_test_ or rzp_live_.',
      };
    }

    if (inputKeySecret) {
      keyIdToTest = inputKeyId;
      keySecretToTest = inputKeySecret;
      source = 'input';
    } else {
      const resolved = await getResolvedRazorpayCredentials();
      if (resolved.configured && resolved.keyId === inputKeyId) {
        keyIdToTest = resolved.keyId;
        keySecretToTest = resolved.keySecret;
        source = resolved.source;
      } else {
        return {
          ok: false,
          mode: inputKeyId.startsWith('rzp_test_') ? 'test' : 'live',
          maskedKeyId: maskKeyId(inputKeyId),
          source: 'input',
          message: 'Please enter the Razorpay Key Secret to test these credentials.',
        };
      }
    }
  } else {
    const resolved = await getResolvedRazorpayCredentials();
    if (!resolved.configured) {
      return {
        ok: false,
        mode: 'unconfigured',
        maskedKeyId: null,
        source: 'none',
        message: 'Razorpay is not configured yet. Enter a Key ID and Key Secret to test.',
      };
    }
    keyIdToTest = resolved.keyId;
    keySecretToTest = resolved.keySecret;
    source = resolved.source;
  }

  const mode: 'test' | 'live' = keyIdToTest.startsWith('rzp_test_') ? 'test' : 'live';
  const maskedKeyId = maskKeyId(keyIdToTest);
  const authHeader = Buffer.from(`${keyIdToTest}:${keySecretToTest}`, 'utf8').toString('base64');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch('https://api.razorpay.com/v1/orders?count=1', {
      method: 'GET',
      headers: {
        Authorization: `Basic ${authHeader}`,
      },
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => null)) as {
      error?: { description?: string; reason?: string; code?: string };
    } | null;

    if (!res.ok) {
      return {
        ok: false,
        mode,
        maskedKeyId,
        source,
        message:
          data?.error?.description ||
          `Razorpay authentication failed (HTTP ${res.status}). Check your Key ID and Key Secret.`,
      };
    }

    return {
      ok: true,
      mode,
      maskedKeyId,
      source,
      message: `Connection passed! Razorpay ${mode.toUpperCase()} credentials (${maskedKeyId}) verified.`,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      mode,
      maskedKeyId,
      source,
      message: isAbort
        ? 'Razorpay API request timed out. Please try again.'
        : 'Unable to reach Razorpay API from the server.',
    };
  } finally {
    clearTimeout(timer);
  }
}
