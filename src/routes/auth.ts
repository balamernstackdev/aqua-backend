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
  acceptedTerms: z
    .boolean()
    .refine((v) => v === true, 'Please agree to the Terms & Conditions and Privacy Policy.'),
});

const signinSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.'),
  password: z.string().min(1, 'Please enter your password.'),
  rememberMe: z.boolean().optional().default(true),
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
  terms_accepted_at?: string | null;
  privacy_accepted_at?: string | null;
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
    termsAcceptedAt: user.terms_accepted_at ?? null,
    privacyAcceptedAt: user.privacy_accepted_at ?? null,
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
      terms_accepted_at: string | null;
      privacy_accepted_at: string | null;
      created_at: string;
    }>(
      `
      INSERT INTO users (
        full_name, email, mobile_number, password_hash,
        role, account_type, company_name, gst_number, city_area,
        is_active, terms_accepted_at, privacy_accepted_at
      )
      VALUES ($1, $2, $3, $4, 'customer', $5, $6, $7, $8, TRUE, NOW(), NOW())
      RETURNING id, full_name, email, mobile_number, role, account_type, company_name, gst_number, city_area, is_active, terms_accepted_at, privacy_accepted_at, created_at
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
    const token = createSessionToken(
      {
        userId: user.id,
        email: user.email,
        role: user.role,
        accountType: user.account_type,
      },
      true
    );
    setSessionCookie(res, token);

    res.status(201).json({
      user: formatUserRow(user),
      token,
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

    const token = createSessionToken(
      {
        userId: user.id,
        email: user.email,
        role: user.role,
        accountType: user.account_type,
      },
      parsed.data.rememberMe
    );
    setSessionCookie(res, token, parsed.data.rememberMe);

    res.json({
      user: formatUserRow(user),
      token,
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

    const [ordersRes, b2bRes, enquiriesRes, addressesRes, unreadNotifRes] = await Promise.all([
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
        courier_name: string | null;
        tracking_number: string | null;
        dispatch_notes: string | null;
        confirmed_at: string | null;
        dispatched_at: string | null;
        delivered_at: string | null;
        created_at: string;
        item_count: string;
        items_preview: Array<{
          id: number;
          productName: string;
          productSlug: string;
          variantLabel: string | null;
          sku: string | null;
          quantity: number;
          unitPrice: number | string | null;
          lineTotal: number | string | null;
          productImageUrl: string | null;
        }>;
      }>(
        `
        SELECT
          o.id, o.order_number, o.payment_method, o.payment_status, o.order_status,
          o.subtotal_amount, o.currency, o.shipping_address, o.city_area, o.pincode,
          o.courier_name, o.tracking_number, o.dispatch_notes,
          o.confirmed_at, o.dispatched_at, o.delivered_at, o.created_at,
          COALESCE(SUM(oi.quantity), 0)::text AS item_count,
          COALESCE(
            (
              SELECT json_agg(
                json_build_object(
                  'id', oi2.id,
                  'productName', oi2.product_name,
                  'productSlug', oi2.product_slug,
                  'variantLabel', oi2.variant_label,
                  'sku', oi2.sku,
                  'quantity', oi2.quantity,
                  'unitPrice', oi2.unit_price,
                  'lineTotal', oi2.line_total,
                  'productImageUrl', pi.image_url
                )
                ORDER BY oi2.id ASC
              )
              FROM order_items oi2
              LEFT JOIN products p2
                ON (oi2.product_id IS NOT NULL AND p2.id = oi2.product_id)
                OR (oi2.product_id IS NULL AND p2.slug = oi2.product_slug)
              LEFT JOIN LATERAL (
                SELECT image_url
                FROM product_images
                WHERE product_id = p2.id
                ORDER BY is_primary DESC, display_order ASC, id ASC
                LIMIT 1
              ) pi ON TRUE
              WHERE oi2.order_id = o.id
            ),
            '[]'::json
          ) AS items_preview
        FROM orders o
        LEFT JOIN order_items oi ON oi.order_id = o.id
        WHERE o.user_id = $1
          AND NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))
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
        product_slug: string | null;
        product_image_url: string | null;
        product_image_alt: string | null;
        product_category_name: string | null;
        intended_use: string;
        city_area: string;
        status: string;
        message: string | null;
        created_at: string;
      }>(
        `
        SELECT
          e.id,
          COALESCE(e.product_name_snapshot, prod.product_name) AS product_name_snapshot,
          prod.product_slug,
          prod.image_url AS product_image_url,
          prod.image_alt AS product_image_alt,
          prod.category_name AS product_category_name,
          e.intended_use,
          e.city_area,
          e.status,
          e.message,
          e.created_at
        FROM enquiries e
        LEFT JOIN LATERAL (
          SELECT
            p.name AS product_name,
            p.slug AS product_slug,
            c.name AS category_name,
            img.image_url,
            img.image_alt
          FROM products p
          INNER JOIN categories c ON c.id = p.category_id
          LEFT JOIN LATERAL (
            SELECT pi.image_url, pi.alt_text AS image_alt
            FROM product_images pi
            WHERE pi.product_id = p.id
            ORDER BY pi.is_primary DESC, pi.display_order ASC, pi.id ASC
            LIMIT 1
          ) img ON TRUE
          WHERE (e.product_id IS NOT NULL AND p.id = e.product_id)
             OR (e.product_id IS NULL AND e.product_name_snapshot IS NOT NULL AND LOWER(p.name) = LOWER(e.product_name_snapshot))
          ORDER BY (p.id = e.product_id) DESC NULLS LAST, p.id ASC
          LIMIT 1
        ) prod ON TRUE
        WHERE e.user_id = $1
        ORDER BY e.created_at DESC
        LIMIT 25
        `,
        [user.id]
      ),
      query<{
        id: number;
        label: string;
        recipient_name: string;
        mobile_number: string;
        email: string | null;
        shipping_address: string;
        state_name: string;
        city_name: string;
        pincode: string;
        is_default: boolean;
        updated_at: string;
      }>(
        `
        SELECT id, label, recipient_name, mobile_number, email, shipping_address,
               state_name, city_name, pincode, is_default, updated_at
        FROM user_addresses
        WHERE user_id = $1
        ORDER BY is_default DESC, updated_at DESC, id DESC
        LIMIT 20
        `,
        [user.id]
      ),
      query<{ cnt: string }>(
        `
        SELECT COUNT(*)::text AS cnt
        FROM customer_notifications cn
        LEFT JOIN orders o ON o.id = cn.order_id
        WHERE cn.user_id = $1
          AND cn.is_read = FALSE
          AND (
            o.id IS NULL
            OR NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))
          )
        `,
        [user.id]
      ).catch(() => ({ rows: [{ cnt: '0' }] })),
    ]);

    res.json({
      user: formatUserRow(user),
      addresses: addressesRes.rows.map((a) => ({
        id: a.id,
        label: a.label,
        recipientName: a.recipient_name,
        mobileNumber: a.mobile_number,
        email: a.email,
        shippingAddress: a.shipping_address,
        stateName: a.state_name,
        cityName: a.city_name,
        pincode: a.pincode,
        isDefault: a.is_default,
        updatedAt: a.updated_at,
      })),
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
        courierName: o.courier_name,
        trackingNumber: o.tracking_number,
        dispatchNotes: o.dispatch_notes,
        confirmedAt: o.confirmed_at,
        dispatchedAt: o.dispatched_at,
        deliveredAt: o.delivered_at,
        itemCount: Number(o.item_count || 0),
        itemsPreview: Array.isArray(o.items_preview)
          ? o.items_preview.map((it) => ({
              id: Number(it.id),
              productName: it.productName,
              productSlug: it.productSlug,
              variantLabel: it.variantLabel ?? null,
              sku: it.sku ?? null,
              quantity: Number(it.quantity || 1),
              unitPrice: it.unitPrice != null ? Number(it.unitPrice) : null,
              lineTotal: it.lineTotal != null ? Number(it.lineTotal) : null,
              productImageUrl: it.productImageUrl ?? null,
            }))
          : [],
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
        productSlug: e.product_slug,
        productImageUrl: e.product_image_url,
        productImageAlt: e.product_image_alt,
        productCategoryName: e.product_category_name,
        intendedUse: e.intended_use,
        cityArea: e.city_area,
        status: e.status,
        message: e.message,
        createdAt: e.created_at,
      })),
      unreadNotificationsCount: Number(unreadNotifRes.rows[0]?.cnt || 0),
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
      razorpay_payment_id: string | null;
      paid_at: string | null;
      courier_name: string | null;
      tracking_number: string | null;
      dispatch_notes: string | null;
      confirmed_at: string | null;
      dispatched_at: string | null;
      delivered_at: string | null;
      cancelled_at: string | null;
      created_at: string;
    }>(
      `
      SELECT id, order_number, user_id, customer_name, customer_email, mobile_number,
             shipping_address, city_area, pincode, company_name, gst_number,
             payment_method, payment_status, order_status, subtotal_amount, currency, notes,
             razorpay_payment_id, paid_at, courier_name, tracking_number, dispatch_notes,
             confirmed_at, dispatched_at, delivered_at, cancelled_at, created_at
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

    if (
      req.authUser!.role !== 'admin' &&
      order.payment_method === 'razorpay' &&
      (order.payment_status === 'pending' ||
        order.payment_status === 'failed' ||
        order.payment_status === 'cancelled')
    ) {
      res.status(404).json({ error: 'Order not found.' });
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
      product_image_url: string | null;
    }>(
      `
      SELECT
        oi.id,
        oi.product_id,
        oi.variant_id,
        oi.variant_label,
        oi.product_slug,
        oi.product_name,
        oi.sku,
        oi.quantity,
        oi.unit_price,
        oi.line_total,
        pi.image_url AS product_image_url
      FROM order_items oi
      LEFT JOIN products p
        ON (oi.product_id IS NOT NULL AND p.id = oi.product_id)
        OR (oi.product_id IS NULL AND p.slug = oi.product_slug)
      LEFT JOIN LATERAL (
        SELECT image_url
        FROM product_images
        WHERE product_id = p.id
        ORDER BY is_primary DESC, display_order ASC, id ASC
        LIMIT 1
      ) pi ON TRUE
      WHERE oi.order_id = $1
      ORDER BY oi.id ASC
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
        razorpayPaymentId: order.razorpay_payment_id,
        paidAt: order.paid_at,
        courierName: order.courier_name,
        trackingNumber: order.tracking_number,
        dispatchNotes: order.dispatch_notes,
        confirmedAt: order.confirmed_at,
        dispatchedAt: order.dispatched_at,
        deliveredAt: order.delivered_at,
        cancelledAt: order.cancelled_at,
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
          productImageUrl: it.product_image_url ?? null,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

const addressInputSchema = z.object({
  label: z.string().trim().min(1).max(60).optional().default('Home'),
  recipientName: z.string().trim().min(2, 'Recipient name is required.').max(120),
  mobileNumber: mobileSchema,
  email: z.string().trim().email('Invalid email.').max(180).optional().or(z.literal('')),
  shippingAddress: z.string().trim().min(6, 'Street address is required.').max(500),
  stateName: z.string().trim().max(120).optional().default(''),
  cityName: z.string().trim().max(120).optional().default(''),
  pincode: z.string().trim().min(4, 'PIN / postal code is required.').max(20),
  isDefault: z.boolean().optional().default(true),
});

function formatAddressRow(a: {
  id: number;
  label: string;
  recipient_name: string;
  mobile_number: string;
  email: string | null;
  shipping_address: string;
  state_name: string;
  city_name: string;
  pincode: string;
  is_default: boolean;
  updated_at: string;
}) {
  return {
    id: a.id,
    label: a.label,
    recipientName: a.recipient_name,
    mobileNumber: a.mobile_number,
    email: a.email,
    shippingAddress: a.shipping_address,
    stateName: a.state_name,
    cityName: a.city_name,
    pincode: a.pincode,
    isDefault: a.is_default,
    updatedAt: a.updated_at,
  };
}

// GET /api/auth/addresses
authRouter.get('/addresses', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await query<{
      id: number;
      label: string;
      recipient_name: string;
      mobile_number: string;
      email: string | null;
      shipping_address: string;
      state_name: string;
      city_name: string;
      pincode: string;
      is_default: boolean;
      updated_at: string;
    }>(
      `
      SELECT id, label, recipient_name, mobile_number, email, shipping_address,
             state_name, city_name, pincode, is_default, updated_at
      FROM user_addresses
      WHERE user_id = $1
      ORDER BY is_default DESC, updated_at DESC, id DESC
      `,
      [req.authUser!.id]
    );
    res.json({ items: result.rows.map(formatAddressRow) });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/addresses
authRouter.post('/addresses', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = addressInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid address details.' });
      return;
    }

    const d = parsed.data;
    const userId = req.authUser!.id;
    const cleanAddr = sanitizeText(d.shippingAddress);
    const cleanPin = sanitizeText(d.pincode);

    if (d.isDefault) {
      await query('UPDATE user_addresses SET is_default = FALSE WHERE user_id = $1', [userId]);
    }

    const existingRes = await query<{ id: number }>(
      `
      SELECT id
      FROM user_addresses
      WHERE user_id = $1
        AND LOWER(TRIM(shipping_address)) = LOWER($2)
        AND TRIM(pincode) = $3
      LIMIT 1
      `,
      [userId, cleanAddr, cleanPin]
    );

    const savedRes = existingRes.rows[0]
      ? await query<{
          id: number;
          label: string;
          recipient_name: string;
          mobile_number: string;
          email: string | null;
          shipping_address: string;
          state_name: string;
          city_name: string;
          pincode: string;
          is_default: boolean;
          updated_at: string;
        }>(
          `
          UPDATE user_addresses
          SET label = $1, recipient_name = $2, mobile_number = $3, email = $4,
              shipping_address = $5, state_name = $6, city_name = $7, pincode = $8,
              is_default = $9, updated_at = NOW()
          WHERE id = $10 AND user_id = $11
          RETURNING id, label, recipient_name, mobile_number, email, shipping_address,
                    state_name, city_name, pincode, is_default, updated_at
          `,
          [
            sanitizeText(d.label),
            sanitizeText(d.recipientName),
            normalizeMobile(d.mobileNumber),
            d.email ? sanitizeText(d.email).toLowerCase() : null,
            cleanAddr,
            sanitizeText(d.stateName),
            sanitizeText(d.cityName),
            cleanPin,
            d.isDefault,
            existingRes.rows[0].id,
            userId,
          ]
        )
      : await query<{
          id: number;
          label: string;
          recipient_name: string;
          mobile_number: string;
          email: string | null;
          shipping_address: string;
          state_name: string;
          city_name: string;
          pincode: string;
          is_default: boolean;
          updated_at: string;
        }>(
          `
          INSERT INTO user_addresses (
            user_id, label, recipient_name, mobile_number, email,
            shipping_address, state_name, city_name, pincode, is_default
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          RETURNING id, label, recipient_name, mobile_number, email, shipping_address,
                    state_name, city_name, pincode, is_default, updated_at
          `,
          [
            userId,
            sanitizeText(d.label),
            sanitizeText(d.recipientName),
            normalizeMobile(d.mobileNumber),
            d.email ? sanitizeText(d.email).toLowerCase() : null,
            cleanAddr,
            sanitizeText(d.stateName),
            sanitizeText(d.cityName),
            cleanPin,
            d.isDefault,
          ]
        );

    res.status(201).json({ address: formatAddressRow(savedRes.rows[0]) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/auth/addresses/:id/default
authRouter.patch('/addresses/:id/default', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid address ID.' });
      return;
    }
    const userId = req.authUser!.id;
    await query('UPDATE user_addresses SET is_default = FALSE WHERE user_id = $1', [userId]);
    const upd = await query<{ id: number }>(
      'UPDATE user_addresses SET is_default = TRUE, updated_at = NOW() WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, userId]
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Address not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/auth/addresses/:id
authRouter.patch('/addresses/:id', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid address ID.' });
      return;
    }

    const parsed = addressInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid address details.' });
      return;
    }

    const d = parsed.data;
    const userId = req.authUser!.id;

    if (d.isDefault) {
      await query('UPDATE user_addresses SET is_default = FALSE WHERE user_id = $1 AND id <> $2', [userId, id]);
    }

    const upd = await query<{
      id: number;
      label: string;
      recipient_name: string;
      mobile_number: string;
      email: string | null;
      shipping_address: string;
      state_name: string;
      city_name: string;
      pincode: string;
      is_default: boolean;
      updated_at: string;
    }>(
      `
      UPDATE user_addresses
      SET label = $1, recipient_name = $2, mobile_number = $3, email = $4,
          shipping_address = $5, state_name = $6, city_name = $7, pincode = $8,
          is_default = $9, updated_at = NOW()
      WHERE id = $10 AND user_id = $11
      RETURNING id, label, recipient_name, mobile_number, email, shipping_address,
                state_name, city_name, pincode, is_default, updated_at
      `,
      [
        sanitizeText(d.label),
        sanitizeText(d.recipientName),
        normalizeMobile(d.mobileNumber),
        d.email ? sanitizeText(d.email).toLowerCase() : null,
        sanitizeText(d.shippingAddress),
        sanitizeText(d.stateName),
        sanitizeText(d.cityName),
        sanitizeText(d.pincode),
        d.isDefault,
        id,
        userId,
      ]
    );

    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Address not found.' });
      return;
    }
    res.json({ address: formatAddressRow(upd.rows[0]) });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/auth/addresses/:id
authRouter.delete('/addresses/:id', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid address ID.' });
      return;
    }
    const del = await query<{ id: number }>(
      'DELETE FROM user_addresses WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, req.authUser!.id]
    );
    if (!del.rows[0]) {
      res.status(404).json({ error: 'Address not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/notifications — customer's order/payment/tracking notifications
authRouter.get('/notifications', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.authUser!.id;
    const [listRes, countRes] = await Promise.all([
      query<{
        id: string;
        order_id: number | null;
        order_number: string | null;
        event_type: string;
        title: string;
        message: string;
        is_read: boolean;
        read_at: string | null;
        created_at: string;
      }>(
        `
        SELECT cn.id::text, cn.order_id, cn.order_number, cn.event_type, cn.title, cn.message,
               cn.is_read, cn.read_at, cn.created_at
        FROM customer_notifications cn
        LEFT JOIN orders o ON o.id = cn.order_id
        WHERE cn.user_id = $1
          AND (
            o.id IS NULL
            OR NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))
          )
        ORDER BY cn.created_at DESC, cn.id DESC
        LIMIT 50
        `,
        [userId]
      ),
      query<{ cnt: string }>(
        `
        SELECT COUNT(*)::text AS cnt
        FROM customer_notifications cn
        LEFT JOIN orders o ON o.id = cn.order_id
        WHERE cn.user_id = $1
          AND cn.is_read = FALSE
          AND (
            o.id IS NULL
            OR NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))
          )
        `,
        [userId]
      ),
    ]);

    res.json({
      items: listRes.rows.map((n) => ({
        id: Number(n.id),
        orderId: n.order_id,
        orderNumber: n.order_number,
        eventType: n.event_type,
        title: n.title,
        message: n.message,
        isRead: n.is_read,
        readAt: n.read_at,
        createdAt: n.created_at,
      })),
      unreadCount: Number(countRes.rows[0]?.cnt || 0),
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/auth/notifications/:id/read — mark single notification as read
authRouter.patch('/notifications/:id/read', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid notification ID.' });
      return;
    }
    const upd = await query<{ id: string }>(
      `
      UPDATE customer_notifications
      SET is_read = TRUE, read_at = COALESCE(read_at, NOW())
      WHERE id = $1 AND user_id = $2
      RETURNING id::text
      `,
      [id, req.authUser!.id]
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Notification not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/notifications/read-all — mark all unread notifications as read
authRouter.post('/notifications/read-all', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await query(
      `
      UPDATE customer_notifications
      SET is_read = TRUE, read_at = COALESCE(read_at, NOW())
      WHERE user_id = $1 AND is_read = FALSE
      `,
      [req.authUser!.id]
    );
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});
