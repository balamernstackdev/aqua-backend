import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query } from '../db/pool';
import { normalizeMobile, sanitizeText } from '../utils/sanitize';
import {
  clearSessionCookie,
  createSessionToken,
  getSessionFromRequest,
  hashPassword,
  setSessionCookie,
  verifyPassword,
  type UserRole,
} from '../utils/auth';
import { requireAuth } from '../middleware/auth';

export const authRouter = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again later.' },
});

const mobileSchema = z
  .string()
  .trim()
  .min(7, 'Please enter a valid mobile number.')
  .max(30)
  .refine((v) => {
    const digits = v.replace(/\D/g, '');
    return digits.length >= 7 && digits.length <= 15;
  }, 'Mobile number must have 7 to 15 digits.');

const signupSchema = z.object({
  fullName: z.string().trim().min(2, 'Please enter your full name.').max(120),
  email: z.string().trim().email('Please enter a valid email address.').max(180),
  mobileNumber: mobileSchema,
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters long.')
    .max(128),
  accountType: z.enum(['individual', 'b2b']).optional().default('individual'),
  companyName: z.string().trim().max(160).optional().default(''),
  gstNumber: z.string().trim().max(30).optional().default(''),
  cityArea: z.string().trim().max(140).optional().default(''),
});

const signinSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.'),
  password: z.string().min(1, 'Please enter your password.'),
});

const updateProfileSchema = z.object({
  fullName: z.string().trim().min(2, 'Please enter your full name.').max(120),
  mobileNumber: mobileSchema,
  cityArea: z.string().trim().max(140).optional().default(''),
  companyName: z.string().trim().max(160).optional().default(''),
  gstNumber: z.string().trim().max(30).optional().default(''),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Please enter your current password.'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters long.').max(128),
});

function formatUserRow(user: {
  id: number;
  full_name: string;
  email: string;
  mobile_number: string;
  role: UserRole;
  account_type: 'individual' | 'b2b';
  company_name: string | null;
  gst_number: string | null;
  city_area: string | null;
  is_active?: boolean;
  created_at?: string;
}) {
  return {
    id: user.id,
    fullName: user.full_name,
    email: user.email,
    mobileNumber: user.mobile_number,
    role: user.role === 'admin' ? ('admin' as const) : ('customer' as const),
    accountType: user.account_type,
    companyName: user.company_name,
    gstNumber: user.gst_number,
    cityArea: user.city_area,
    isActive: user.is_active ?? true,
    createdAt: user.created_at,
  };
}

// POST /api/auth/signup — public signup always creates a 'customer' role account
authRouter.post('/signup', authLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] || 'form');
        if (!fieldErrors[key]) fieldErrors[key] = issue.message;
      }
      res.status(400).json({ error: 'Please check the highlighted fields.', fieldErrors });
      return;
    }

    const data = parsed.data;
    const emailLower = data.email.toLowerCase();

    const existing = await query<{ id: number }>(
      'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [emailLower]
    );
    if (existing.rows[0]) {
      res.status(409).json({
        error: 'An account with this email already exists. Please sign in instead.',
        fieldErrors: { email: 'Email is already registered.' },
      });
      return;
    }

    const passwordHash = hashPassword(data.password);
    const insertRes = await query<{
      id: number;
      full_name: string;
      email: string;
      mobile_number: string;
      role: UserRole;
      account_type: 'individual' | 'b2b';
      company_name: string | null;
      gst_number: string | null;
      city_area: string | null;
      is_active: boolean;
      created_at: string;
    }>(
      `
      INSERT INTO users (
        full_name, email, mobile_number, password_hash,
        role, account_type, company_name, gst_number, city_area, is_active
      )
      VALUES ($1, $2, $3, $4, 'customer', $5, $6, $7, $8, TRUE)
      RETURNING id, full_name, email, mobile_number, role, account_type, company_name, gst_number, city_area, is_active, created_at
      `,
      [
        sanitizeText(data.fullName),
        emailLower,
        normalizeMobile(data.mobileNumber),
        passwordHash,
        data.accountType,
        data.companyName ? sanitizeText(data.companyName) : null,
        data.gstNumber ? sanitizeText(data.gstNumber).toUpperCase() : null,
        data.cityArea ? sanitizeText(data.cityArea) : null,
      ]
    );

    const user = insertRes.rows[0];
    const token = createSessionToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      accountType: user.account_type,
    });
    setSessionCookie(res, token);

    res.status(201).json({
      user: formatUserRow(user),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/signin
authRouter.post('/signin', authLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = signinSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please enter a valid email and password.' });
      return;
    }

    const emailLower = parsed.data.email.toLowerCase();
    const userRes = await query<{
      id: number;
      full_name: string;
      email: string;
      mobile_number: string;
      password_hash: string;
      role: UserRole;
      account_type: 'individual' | 'b2b';
      company_name: string | null;
      gst_number: string | null;
      city_area: string | null;
      is_active: boolean;
      created_at: string;
    }>(
      `
      SELECT id, full_name, email, mobile_number, password_hash, role, account_type, company_name, gst_number, city_area, is_active, created_at
      FROM users
      WHERE LOWER(email) = $1
      LIMIT 1
      `,
      [emailLower]
    );

    const user = userRes.rows[0];
    if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    if (!user.is_active) {
      res.status(403).json({
        error: 'This account has been deactivated. Please contact an Auro Water administrator.',
      });
      return;
    }

    const token = createSessionToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      accountType: user.account_type,
    });
    setSessionCookie(res, token);

    res.json({
      user: formatUserRow(user),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/signout
authRouter.post('/signout', (_req: Request, res: Response) => {
  clearSessionCookie(res);
  res.json({ success: true });
});

// GET /api/auth/me
authRouter.get('/me', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const session = getSessionFromRequest(req);
    if (!session) {
      res.json({ user: null });
      return;
    }

    const userRes = await query<{
      id: number;
      full_name: string;
      email: string;
      mobile_number: string;
      role: UserRole;
      account_type: 'individual' | 'b2b';
      company_name: string | null;
      gst_number: string | null;
      city_area: string | null;
      is_active: boolean;
      created_at: string;
    }>(
      `
      SELECT id, full_name, email, mobile_number, role, account_type, company_name, gst_number, city_area, is_active, created_at
      FROM users
      WHERE id = $1
      LIMIT 1
      `,
      [session.userId]
    );

    const user = userRes.rows[0];
    if (!user || !user.is_active) {
      clearSessionCookie(res);
      res.json({ user: null });
      return;
    }

    const [ordersRes, b2bRes, enquiriesRes] = await Promise.all([
      query<{
        id: number;
        order_number: string;
        payment_method: string;
        payment_status: string;
        order_status: string;
        subtotal_amount: string | null;
        currency: string;
        shipping_address: string;
        city_area: string;
        pincode: string;
        created_at: string;
        item_count: string;
      }>(
        `
        SELECT
          o.id, o.order_number, o.payment_method, o.payment_status, o.order_status,
          o.subtotal_amount, o.currency, o.shipping_address, o.city_area, o.pincode, o.created_at,
          COALESCE(SUM(oi.quantity), 0)::text AS item_count
        FROM orders o
        LEFT JOIN order_items oi ON oi.order_id = o.id
        WHERE o.user_id = $1
        GROUP BY o.id
        ORDER BY o.created_at DESC
        LIMIT 25
        `,
        [user.id]
      ),
      query<{
        id: number;
        company_name: string;
        service_type: string;
        capacity_requirement: string | null;
        status: string;
        created_at: string;
      }>(
        `
        SELECT id, company_name, service_type, capacity_requirement, status, created_at
        FROM b2b_service_requests
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 25
        `,
        [user.id]
      ),
      query<{
        id: number;
        product_name_snapshot: string | null;
        intended_use: string;
        city_area: string;
        status: string;
        message: string | null;
        created_at: string;
      }>(
        `
        SELECT id, product_name_snapshot, intended_use, city_area, status, message, created_at
        FROM enquiries
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 25
        `,
        [user.id]
      ),
    ]);

    res.json({
      user: formatUserRow(user),
      orders: ordersRes.rows.map((o) => ({
        id: o.id,
        orderNumber: o.order_number,
        paymentMethod: o.payment_method,
        paymentStatus: o.payment_status,
        orderStatus: o.order_status,
        subtotalAmount: o.subtotal_amount ? Number(o.subtotal_amount) : null,
        currency: o.currency,
        shippingAddress: o.shipping_address,
        cityArea: o.city_area,
        pincode: o.pincode,
        itemCount: Number(o.item_count || 0),
        createdAt: o.created_at,
      })),
      b2bRequests: b2bRes.rows.map((b) => ({
        id: b.id,
        companyName: b.company_name,
        serviceType: b.service_type,
        capacityRequirement: b.capacity_requirement,
        status: b.status,
        createdAt: b.created_at,
      })),
      enquiries: enquiriesRes.rows.map((e) => ({
        id: e.id,
        productName: e.product_name_snapshot,
        intendedUse: e.intended_use,
        cityArea: e.city_area,
        status: e.status,
        message: e.message,
        createdAt: e.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/auth/profile — update current user's profile
authRouter.patch('/profile', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = updateProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] || 'form');
        if (!fieldErrors[key]) fieldErrors[key] = issue.message;
      }
      res.status(400).json({ error: 'Please check the highlighted profile fields.', fieldErrors });
      return;
    }

    const d = parsed.data;
    const result = await query<{
      id: number;
      full_name: string;
      email: string;
      mobile_number: string;
      role: UserRole;
      account_type: 'individual' | 'b2b';
      company_name: string | null;
      gst_number: string | null;
      city_area: string | null;
      is_active: boolean;
      created_at: string;
    }>(
      `
      UPDATE users
      SET
        full_name = $1,
        mobile_number = $2,
        city_area = $3,
        company_name = $4,
        gst_number = $5,
        updated_at = NOW()
      WHERE id = $6
      RETURNING id, full_name, email, mobile_number, role, account_type, company_name, gst_number, city_area, is_active, created_at
      `,
      [
        sanitizeText(d.fullName),
        normalizeMobile(d.mobileNumber),
        d.cityArea ? sanitizeText(d.cityArea) : null,
        d.companyName ? sanitizeText(d.companyName) : null,
        d.gstNumber ? sanitizeText(d.gstNumber).toUpperCase() : null,
        req.authUser!.id,
      ]
    );

    res.json({
      user: formatUserRow(result.rows[0]),
      message: 'Profile updated successfully.',
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/change-password
authRouter.post('/change-password', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] || 'form');
        if (!fieldErrors[key]) fieldErrors[key] = issue.message;
      }
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid password input.', fieldErrors });
      return;
    }

    const userRes = await query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1 LIMIT 1',
      [req.authUser!.id]
    );
    const row = userRes.rows[0];
    if (!row || !verifyPassword(parsed.data.currentPassword, row.password_hash)) {
      res.status(400).json({
        error: 'Current password is incorrect.',
        fieldErrors: { currentPassword: 'Current password is incorrect.' },
      });
      return;
    }

    const nextHash = hashPassword(parsed.data.newPassword);
    await query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [
      nextHash,
      req.authUser!.id,
    ]);

    res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/orders/:orderNumber — view full line items of own order (or any order if admin)
authRouter.get('/orders/:orderNumber', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderNumber = sanitizeText(String(req.params.orderNumber || ''));
    if (!orderNumber) {
      res.status(400).json({ error: 'Order reference is required.' });
      return;
    }

    const orderRes = await query<{
      id: number;
      order_number: string;
      user_id: number | null;
      customer_name: string;
      customer_email: string | null;
      mobile_number: string;
      shipping_address: string;
      city_area: string;
      pincode: string;
      company_name: string | null;
      gst_number: string | null;
      payment_method: string;
      payment_status: string;
      order_status: string;
      subtotal_amount: string | null;
      currency: string;
      notes: string | null;
      created_at: string;
    }>(
      `
      SELECT id, order_number, user_id, customer_name, customer_email, mobile_number,
             shipping_address, city_area, pincode, company_name, gst_number,
             payment_method, payment_status, order_status, subtotal_amount, currency, notes, created_at
      FROM orders
      WHERE order_number = $1
      LIMIT 1
      `,
      [orderNumber]
    );

    const order = orderRes.rows[0];
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    if (req.authUser!.role !== 'admin' && order.user_id !== req.authUser!.id) {
      res.status(403).json({ error: 'You do not have permission to view this order.' });
      return;
    }

    const itemsRes = await query<{
      id: number;
      product_id: number | null;
      variant_id: number | null;
      variant_label: string | null;
      product_slug: string;
      product_name: string;
      sku: string | null;
      quantity: number;
      unit_price: string | null;
      line_total: string | null;
    }>(
      `
      SELECT id, product_id, variant_id, variant_label, product_slug, product_name, sku, quantity, unit_price, line_total
      FROM order_items
      WHERE order_id = $1
      ORDER BY id ASC
      `,
      [order.id]
    );

    res.json({
      order: {
        id: order.id,
        orderNumber: order.order_number,
        customerName: order.customer_name,
        customerEmail: order.customer_email,
        mobileNumber: order.mobile_number,
        shippingAddress: order.shipping_address,
        cityArea: order.city_area,
        pincode: order.pincode,
        companyName: order.company_name,
        gstNumber: order.gst_number,
        paymentMethod: order.payment_method,
        paymentStatus: order.payment_status,
        orderStatus: order.order_status,
        subtotalAmount: order.subtotal_amount != null ? Number(order.subtotal_amount) : null,
        currency: order.currency,
        notes: order.notes,
        createdAt: order.created_at,
        items: itemsRes.rows.map((it) => ({
          id: it.id,
          productId: it.product_id,
          variantId: it.variant_id,
          variantLabel: it.variant_label,
          productSlug: it.product_slug,
          productName: it.product_name,
          sku: it.sku,
          quantity: it.quantity,
          unitPrice: it.unit_price != null ? Number(it.unit_price) : null,
          lineTotal: it.line_total != null ? Number(it.line_total) : null,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});
