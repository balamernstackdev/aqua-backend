import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { env } from '../config/env';
import { getPool } from '../db/pool';
import { getSessionFromRequest } from '../utils/auth';
import { normalizeMobile, sanitizeMultiline, sanitizeText } from '../utils/sanitize';
import { getOrdersPaymentsSettings, getResolvedRazorpayCredentials } from '../services/settings';
import { notifyOrderCreated, notifyOrderPaymentEvent } from '../services/notifications';
import {
  CouponError,
  evaluateCouponForOrder,
  incrementCouponUsage,
} from '../services/coupons';
import { invalidateCatalogueCache } from '../utils/catalogueCache';

export const ordersRouter = Router();

const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many order submissions. Please try again in 15 minutes.' },
});

const orderItemSchema = z.object({
  productSlug: z.string().trim().min(1).max(220),
  productName: z.string().trim().min(1).max(220),
  sku: z.string().trim().max(100).nullable().optional(),
  variantId: z.number().int().positive().nullable().optional(),
  variantSku: z.string().trim().max(100).nullable().optional(),
  variantLabel: z.string().trim().max(200).nullable().optional(),
  quantity: z.number().int().min(1).max(500),
});

const baseCheckoutSchema = z.object({
  customerName: z.string().trim().min(2, 'Please enter recipient name.').max(120),
  customerEmail: z
    .string()
    .trim()
    .email('Please enter a valid email address.')
    .max(180)
    .optional()
    .or(z.literal('')),
  mobileNumber: z
    .string()
    .trim()
    .min(7, 'Please enter a valid mobile number.')
    .max(30)
    .refine((v) => {
      const digits = v.replace(/\D/g, '');
      return digits.length >= 7 && digits.length <= 15;
    }, 'Mobile number must have 7 to 15 digits.'),
  shippingAddress: z.string().trim().min(6, 'Please enter your complete delivery address.').max(500),
  cityArea: z.string().trim().min(2, 'Please enter your city or area.').max(140),
  stateName: z.string().trim().max(120).optional().default(''),
  cityName: z.string().trim().max(120).optional().default(''),
  saveAddress: z.boolean().optional().default(true),
  addressLabel: z.string().trim().max(60).optional().default('Home'),
  pincode: z.string().trim().min(4, 'Please enter a valid PIN / postal code.').max(20),
  companyName: z.string().trim().max(160).optional().default(''),
  gstNumber: z.string().trim().max(30).optional().default(''),
  couponCode: z.string().trim().max(40).optional().default(''),
  notes: z.string().trim().max(1000).optional().default(''),
  items: z.array(orderItemSchema).min(1, 'Your cart is empty. Add at least one product before checkout.'),
});

const createOrderSchema = baseCheckoutSchema.extend({
  paymentMethod: z.enum(['cod', 'b2b_invoice']),
});

const verifyRazorpaySchema = z.object({
  orderNumber: z.string().trim().min(1).max(40),
  razorpay_order_id: z.string().trim().min(1).max(100),
  razorpay_payment_id: z.string().trim().min(1).max(100),
  razorpay_signature: z.string().trim().min(1).max(255),
});

const failureRazorpaySchema = z.object({
  orderNumber: z.string().trim().min(1).max(40),
  razorpay_order_id: z.string().trim().min(1).max(100),
  reason: z.string().trim().max(500).optional().default(''),
});

const cancelRazorpaySchema = z.object({
  orderNumber: z.string().trim().min(1).max(40),
  token: z.string().trim().max(255).optional().default(''),
});

interface ResolvedOrderItem {
  productId: number | null;
  categoryId: number | null;
  variantId: number | null;
  variantLabel: string | null;
  productSlug: string;
  productName: string;
  sku: string | null;
  quantity: number;
  unitPrice: number | null;
  lineTotal: number | null;
}

function generateOrderNumber(): string {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `AW-${ymd}-${rand}`;
}

function createOrderConfirmationToken(orderNumber: string, orderId: number): string {
  return crypto
    .createHmac('sha256', env.sessionSecret)
    .update(`order_confirm:${orderId}:${orderNumber}`)
    .digest('base64url');
}

function verifyOrderConfirmationToken(
  orderNumber: string,
  orderId: number,
  token: string
): boolean {
  if (!token) return false;
  const expected = createOrderConfirmationToken(orderNumber, orderId);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(token.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function getAllowedFrontendOrigins(): string[] {
  const defaults = [
    'https://aqua-one-sigma.vercel.app',
    'http://localhost:5172',
    'http://127.0.0.1:5172',
    'http://localhost:3000',
  ];
  return Array.from(
    new Set(
      [...env.corsOrigin.split(','), ...defaults]
        .map((o) => o.trim().replace(/\/+$/, ''))
        .filter((o) => Boolean(o) && o !== '*')
    )
  );
}

function resolveSafeFrontendOrigin(candidate?: string | null): string {
  const allowed = getAllowedFrontendOrigins();
  const fallback = allowed[0] || 'https://aqua-one-sigma.vercel.app';
  if (!candidate) return fallback;
  try {
    const parsed = new URL(String(candidate).trim());
    const normalized = parsed.origin.replace(/\/+$/, '');
    if (allowed.includes(normalized)) {
      return normalized;
    }
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return normalized;
    }
  } catch {
    // invalid candidate URL; fall back safely
  }
  return fallback;
}

function extractBodyString(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  return typeof val === 'string' ? val.trim() : '';
}

function extractRazorpayCallbackError(body: Record<string, unknown>): {
  reason: string;
  orderIdFromMeta: string;
} {
  const errorObj =
    body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : null;
  const desc =
    extractBodyString(body, 'error[description]') ||
    (errorObj && typeof errorObj.description === 'string' ? errorObj.description.trim() : '');
  const reasonText =
    extractBodyString(body, 'error[reason]') ||
    (errorObj && typeof errorObj.reason === 'string' ? errorObj.reason.trim() : '');
  const rawMeta =
    extractBodyString(body, 'error[metadata]') ||
    (errorObj && typeof errorObj.metadata === 'string' ? errorObj.metadata.trim() : '');

  let orderIdFromMeta = '';
  if (rawMeta) {
    try {
      const parsedMeta = JSON.parse(rawMeta) as { order_id?: string };
      if (typeof parsedMeta.order_id === 'string') {
        orderIdFromMeta = parsedMeta.order_id.trim();
      }
    } catch {
      // ignore malformed metadata JSON
    }
  } else if (errorObj && errorObj.metadata && typeof errorObj.metadata === 'object') {
    const metaOrderId = (errorObj.metadata as { order_id?: unknown }).order_id;
    if (typeof metaOrderId === 'string') orderIdFromMeta = metaOrderId.trim();
  }

  return {
    reason: desc || reasonText || 'Payment failed or was cancelled.',
    orderIdFromMeta,
  };
}

function verifyRazorpaySignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  signature: string,
  keySecret: string
): boolean {
  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(signature.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

async function resolveOrderItemsAndSubtotal(
  client: PoolClient,
  items: z.infer<typeof orderItemSchema>[]
): Promise<{ resolvedItems: ResolvedOrderItem[]; computedSubtotal: number | null }> {
  let computedSubtotal: number | null = 0;
  const resolvedItems: ResolvedOrderItem[] = [];

  for (const item of items) {
    const prodRes = await client.query<{
      id: number;
      category_id: number;
      name: string;
      sku: string | null;
      unit_price: string | null;
    }>('SELECT id, category_id, name, sku, unit_price FROM products WHERE slug = $1 LIMIT 1', [
      sanitizeText(item.productSlug),
    ]);

    const found = prodRes.rows[0];
    let resolvedVariantId: number | null = null;
    let resolvedVariantLabel: string | null = item.variantLabel ? sanitizeText(item.variantLabel) : null;
    let resolvedSku: string | null = found?.sku || (item.sku ? sanitizeText(item.sku) : null);
    let unitPrice: number | null = found?.unit_price != null ? Number(found.unit_price) : null;

    if (found && (item.variantId || item.variantSku)) {
      const varRes = item.variantId
        ? await client.query<{
            id: number;
            sku: string | null;
            variant_name: string | null;
            attributes: Record<string, string>;
            unit_price: string | null;
          }>(
            'SELECT id, sku, variant_name, attributes, unit_price FROM product_variants WHERE id = $1 AND product_id = $2 AND is_active = TRUE LIMIT 1',
            [item.variantId, found.id]
          )
        : await client.query<{
            id: number;
            sku: string | null;
            variant_name: string | null;
            attributes: Record<string, string>;
            unit_price: string | null;
          }>(
            'SELECT id, sku, variant_name, attributes, unit_price FROM product_variants WHERE sku = $1 AND product_id = $2 AND is_active = TRUE LIMIT 1',
            [sanitizeText(item.variantSku || ''), found.id]
          );

      const foundVar = varRes.rows[0];
      if (foundVar) {
        resolvedVariantId = foundVar.id;
        if (foundVar.sku) resolvedSku = foundVar.sku;
        if (foundVar.unit_price != null) unitPrice = Number(foundVar.unit_price);
        const attrText = Object.entries(foundVar.attributes || {})
          .map(([k, v]) => `${k}: ${v}`)
          .join(', ');
        resolvedVariantLabel = foundVar.variant_name || attrText || resolvedVariantLabel;
      }
    }

    const lineTotal = unitPrice != null ? Math.round(unitPrice * item.quantity * 100) / 100 : null;

    if (lineTotal == null) {
      computedSubtotal = null;
    } else if (computedSubtotal != null) {
      computedSubtotal = Math.round((computedSubtotal + lineTotal) * 100) / 100;
    }

    resolvedItems.push({
      productId: found?.id ?? null,
      categoryId: found?.category_id != null ? Number(found.category_id) : null,
      variantId: resolvedVariantId,
      variantLabel: resolvedVariantLabel,
      productSlug: sanitizeText(item.productSlug),
      productName: found?.name || sanitizeText(item.productName),
      sku: resolvedSku,
      quantity: item.quantity,
      unitPrice,
      lineTotal,
    });
  }

  return { resolvedItems, computedSubtotal };
}

async function insertOrderWithItems(
  client: PoolClient,
  params: {
    orderNumber: string;
    userId: number | null;
    data: z.infer<typeof baseCheckoutSchema>;
    paymentMethod: 'cod' | 'b2b_invoice' | 'razorpay';
    paymentStatus: 'pending' | 'cod_due';
    computedSubtotal: number | null;
    couponId?: number | null;
    couponCode?: string | null;
    discountAmount?: number;
    resolvedItems: ResolvedOrderItem[];
    razorpayOrderId?: string | null;
  }
): Promise<{ id: number; order_number: string; created_at: string }> {
  const {
    orderNumber,
    userId,
    data,
    paymentMethod,
    paymentStatus,
    computedSubtotal,
    couponId,
    couponCode,
    discountAmount,
    resolvedItems,
    razorpayOrderId,
  } = params;

  const orderRes = await client.query<{ id: number; order_number: string; created_at: string }>(
    `
    INSERT INTO orders (
      order_number, user_id, customer_name, customer_email, mobile_number,
      shipping_address, city_area, pincode, company_name, gst_number,
      payment_method, payment_status, order_status, subtotal_amount, notes, razorpay_order_id,
      coupon_id, coupon_code, discount_amount
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'placed', $13, $14, $15, $16, $17, $18)
    RETURNING id, order_number, created_at
    `,
    [
      orderNumber,
      userId,
      sanitizeText(data.customerName),
      data.customerEmail ? sanitizeText(data.customerEmail).toLowerCase() : null,
      normalizeMobile(data.mobileNumber),
      sanitizeMultiline(data.shippingAddress),
      sanitizeText(data.cityArea),
      sanitizeText(data.pincode),
      data.companyName ? sanitizeText(data.companyName) : null,
      data.gstNumber ? sanitizeText(data.gstNumber).toUpperCase() : null,
      paymentMethod,
      paymentStatus,
      computedSubtotal,
      data.notes ? sanitizeMultiline(data.notes) : null,
      razorpayOrderId ?? null,
      couponId ?? null,
      couponCode ?? null,
      discountAmount ?? 0,
    ]
  );

  const createdOrder = orderRes.rows[0];

  // Auto-save delivery address to PostgreSQL user_addresses when user is signed in
  if (userId && data.saveAddress !== false) {
    const cleanAddr = sanitizeMultiline(data.shippingAddress);
    const cleanPin = sanitizeText(data.pincode);
    const parts = sanitizeText(data.cityArea).split(',').map((s) => s.trim());
    const resolvedCity = sanitizeText(data.cityName) || parts[0] || '';
    const resolvedState = sanitizeText(data.stateName) || parts[1] || '';

    const existingAddr = await client.query<{ id: number }>(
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

    if (existingAddr.rows[0]) {
      await client.query(
        `
        UPDATE user_addresses
        SET recipient_name = $1, mobile_number = $2, email = $3,
            state_name = $4, city_name = $5, updated_at = NOW()
        WHERE id = $6
        `,
        [
          sanitizeText(data.customerName),
          normalizeMobile(data.mobileNumber),
          data.customerEmail ? sanitizeText(data.customerEmail).toLowerCase() : null,
          resolvedState,
          resolvedCity,
          existingAddr.rows[0].id,
        ]
      );
    } else {
      const countRes = await client.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM user_addresses WHERE user_id = $1',
        [userId]
      );
      const isFirst = Number(countRes.rows[0]?.cnt || 0) === 0;
      await client.query(
        `
        INSERT INTO user_addresses (
          user_id, label, recipient_name, mobile_number, email,
          shipping_address, state_name, city_name, pincode, is_default
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        `,
        [
          userId,
          sanitizeText(data.addressLabel || 'Home'),
          sanitizeText(data.customerName),
          normalizeMobile(data.mobileNumber),
          data.customerEmail ? sanitizeText(data.customerEmail).toLowerCase() : null,
          cleanAddr,
          resolvedState,
          resolvedCity,
          cleanPin,
          isFirst,
        ]
      );
    }
  }

  for (const ri of resolvedItems) {
    await client.query(
      `
      INSERT INTO order_items (
        order_id, product_id, variant_id, variant_label, product_slug, product_name, sku, quantity, unit_price, line_total
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `,
      [
        createdOrder.id,
        ri.productId,
        ri.variantId,
        ri.variantLabel,
        ri.productSlug,
        ri.productName,
        ri.sku,
        ri.quantity,
        ri.unitPrice,
        ri.lineTotal,
      ]
    );
  }

  return createdOrder;
}

// GET /api/orders/payment-config
ordersRouter.get('/payment-config', async (_req: Request, res: Response) => {
  const [rzpCreds, orderSettings] = await Promise.all([
    getResolvedRazorpayCredentials(),
    getOrdersPaymentsSettings(),
  ]);

  res.json({
    razorpayEnabled: rzpCreds.configured && orderSettings.razorpayEnabled,
    razorpayKeyId:
      rzpCreds.configured && orderSettings.razorpayEnabled ? rzpCreds.keyId : null,
    codEnabled: orderSettings.codEnabled,
    b2bInvoiceEnabled: orderSettings.b2bInvoiceEnabled,
    codInstructions: orderSettings.codInstructions || null,
    mode: rzpCreds.mode,
  });
});

// POST /api/orders — Cash on Delivery (COD) and B2B Invoice orders
ordersRouter.post('/', orderLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] || 'form');
      if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    res.status(400).json({ error: 'Please check the highlighted checkout fields.', fieldErrors });
    return;
  }

  const data = parsed.data;
  const orderSettings = await getOrdersPaymentsSettings();
  if (data.paymentMethod === 'cod' && !orderSettings.codEnabled) {
    res.status(400).json({ error: 'Cash on Delivery (COD) is currently disabled by the store administrator.' });
    return;
  }
  if (data.paymentMethod === 'b2b_invoice' && !orderSettings.b2bInvoiceEnabled) {
    res.status(400).json({ error: 'B2B Invoice checkout is currently disabled.' });
    return;
  }

  const session = getSessionFromRequest(req);
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { resolvedItems, computedSubtotal } = await resolveOrderItemsAndSubtotal(client, data.items);

    let appliedCoupon: Awaited<ReturnType<typeof evaluateCouponForOrder>> | null = null;
    if (data.couponCode && data.couponCode.trim()) {
      if (computedSubtotal == null || computedSubtotal <= 0) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Coupons can only be applied when all cart items have verified pricing.' });
        return;
      }
      appliedCoupon = await evaluateCouponForOrder({
        code: data.couponCode,
        subtotal: computedSubtotal,
        items: resolvedItems.map((it) => ({
          productId: it.productId,
          categoryId: it.categoryId,
          lineTotal: it.lineTotal,
        })),
        userId: session?.userId ?? null,
        mobileNumber: data.mobileNumber,
        client,
        forUpdate: true,
      });
    }

    const finalOrderTotal = appliedCoupon ? appliedCoupon.finalTotal : computedSubtotal;
    const orderNumber = generateOrderNumber();
    const paymentStatus = data.paymentMethod === 'cod' ? 'cod_due' : 'pending';

    const createdOrder = await insertOrderWithItems(client, {
      orderNumber,
      userId: session?.userId ?? null,
      data,
      paymentMethod: data.paymentMethod,
      paymentStatus,
      computedSubtotal: finalOrderTotal,
      couponId: appliedCoupon?.couponId ?? null,
      couponCode: appliedCoupon?.code ?? null,
      discountAmount: appliedCoupon?.discountAmount ?? 0,
      resolvedItems,
    });

    if (appliedCoupon) {
      await incrementCouponUsage(client, appliedCoupon.couponId);
    }

    await client.query('COMMIT');

    void notifyOrderCreated({
      userId: session?.userId ?? null,
      customerEmail: data.customerEmail ? sanitizeText(data.customerEmail).toLowerCase() : null,
      customerName: sanitizeText(data.customerName),
      orderId: createdOrder.id,
      orderNumber: createdOrder.order_number,
      paymentMethod: data.paymentMethod,
      paymentStatus,
      subtotalAmount: finalOrderTotal,
    });

    res.status(201).json({
      success: true,
      order: {
        id: createdOrder.id,
        orderNumber: createdOrder.order_number,
        confirmationToken: createOrderConfirmationToken(createdOrder.order_number, createdOrder.id),
        paymentMethod: data.paymentMethod,
        paymentStatus,
        orderStatus: 'placed',
        subtotalAmount: finalOrderTotal,
        couponCode: appliedCoupon?.code ?? null,
        discountAmount: appliedCoupon?.discountAmount ?? 0,
        itemCount: resolvedItems.reduce((sum, i) => sum + i.quantity, 0),
        createdAt: createdOrder.created_at,
      },
      message:
        data.paymentMethod === 'cod'
          ? 'Your Cash on Delivery (COD) order has been placed and saved. Our team will confirm dispatch and final invoice details.'
          : 'Your B2B invoice order has been placed and saved. Our team will share the proforma invoice shortly.',
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof CouponError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  } finally {
    client.release();
  }
});

// POST /api/orders/razorpay/create — create local pending order + Razorpay order
ordersRouter.post('/razorpay/create', orderLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const [orderSettings, rzpCreds] = await Promise.all([
    getOrdersPaymentsSettings(),
    getResolvedRazorpayCredentials(),
  ]);
  if (!orderSettings.razorpayEnabled) {
    res.status(400).json({
      error: 'Online Razorpay checkout is currently disabled by the store administrator.',
    });
    return;
  }

  if (!rzpCreds.configured) {
    res.status(503).json({
      error:
        'Razorpay online payment is not configured on the server yet. Please configure Razorpay keys in Admin Settings or use Cash on Delivery (COD).',
    });
    return;
  }

  const parsed = baseCheckoutSchema.safeParse(req.body);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] || 'form');
      if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    res.status(400).json({ error: 'Please check the highlighted checkout fields.', fieldErrors });
    return;
  }

  const data = parsed.data;
  const session = getSessionFromRequest(req);
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { resolvedItems, computedSubtotal } = await resolveOrderItemsAndSubtotal(client, data.items);

    if (computedSubtotal == null || computedSubtotal <= 0) {
      await client.query('ROLLBACK');
      res.status(400).json({
        error:
          'Online payment requires verified pricing for all items in your cart. Please choose Cash on Delivery (COD) for enquiry-priced items.',
      });
      return;
    }

    let appliedCoupon: Awaited<ReturnType<typeof evaluateCouponForOrder>> | null = null;
    if (data.couponCode && data.couponCode.trim()) {
      try {
        appliedCoupon = await evaluateCouponForOrder({
          code: data.couponCode,
          subtotal: computedSubtotal,
          items: resolvedItems.map((it) => ({
            productId: it.productId,
            categoryId: it.categoryId,
            lineTotal: it.lineTotal,
          })),
          userId: session?.userId ?? null,
          mobileNumber: data.mobileNumber,
          client,
          forUpdate: true,
        });
      } catch (couponErr) {
        await client.query('ROLLBACK');
        if (couponErr instanceof CouponError) {
          res.status(couponErr.statusCode).json({ error: couponErr.message });
          return;
        }
        throw couponErr;
      }
    }

    const finalPayableAmount = appliedCoupon ? appliedCoupon.finalTotal : computedSubtotal;
    const amountInPaise = Math.round(finalPayableAmount * 100);
    if (!Number.isInteger(amountInPaise) || amountInPaise < 100) {
      await client.query('ROLLBACK');
      res.status(400).json({
        error: 'Order total must be at least INR 1.00 for Razorpay checkout.',
      });
      return;
    }

    const orderNumber = generateOrderNumber();
    const authHeader = Buffer.from(`${rzpCreds.keyId}:${rzpCreds.keySecret}`, 'utf8').toString('base64');

    const rzpResponse = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountInPaise,
        currency: 'INR',
        receipt: orderNumber,
        notes: {
          order_number: orderNumber,
          customer_name: sanitizeText(data.customerName),
          mobile_number: normalizeMobile(data.mobileNumber),
        },
      }),
    });

    const rzpPayload = (await rzpResponse.json()) as {
      id?: string;
      amount?: number;
      currency?: string;
      error?: { description?: string; reason?: string };
    };

    if (!rzpResponse.ok || !rzpPayload.id) {
      await client.query('ROLLBACK');
      res.status(502).json({
        error:
          rzpPayload.error?.description ||
          'Unable to initialize Razorpay payment order. Please try again or use Cash on Delivery (COD).',
      });
      return;
    }

    const createdOrder = await insertOrderWithItems(client, {
      orderNumber,
      userId: session?.userId ?? null,
      data,
      paymentMethod: 'razorpay',
      paymentStatus: 'pending',
      computedSubtotal: finalPayableAmount,
      couponId: appliedCoupon?.couponId ?? null,
      couponCode: appliedCoupon?.code ?? null,
      discountAmount: appliedCoupon?.discountAmount ?? 0,
      resolvedItems,
      razorpayOrderId: rzpPayload.id,
    });

    await client.query('COMMIT');

    res.status(201).json({
      success: true,
      keyId: rzpCreds.keyId,
      order: {
        id: createdOrder.id,
        orderNumber: createdOrder.order_number,
        confirmationToken: createOrderConfirmationToken(createdOrder.order_number, createdOrder.id),
        paymentMethod: 'razorpay',
        paymentStatus: 'pending',
        orderStatus: 'placed',
        subtotalAmount: finalPayableAmount,
        couponCode: appliedCoupon?.code ?? null,
        discountAmount: appliedCoupon?.discountAmount ?? 0,
        currency: 'INR',
        itemCount: resolvedItems.reduce((sum, i) => sum + i.quantity, 0),
        createdAt: createdOrder.created_at,
      },
      razorpayOrder: {
        id: rzpPayload.id,
        amount: rzpPayload.amount ?? amountInPaise,
        currency: rzpPayload.currency ?? 'INR',
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

// POST /api/orders/razorpay/verify — verify Razorpay signature and mark order paid
ordersRouter.post('/razorpay/verify', orderLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const rzpCreds = await getResolvedRazorpayCredentials();
  if (!rzpCreds.configured) {
    res.status(503).json({ error: 'Razorpay online payment is not configured on the server.' });
    return;
  }

  const parsed = verifyRazorpaySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Missing or invalid Razorpay payment verification details.' });
    return;
  }

  const { orderNumber, razorpay_order_id, razorpay_payment_id, razorpay_signature } = parsed.data;
  const pool = getPool();

  try {
    const existingRes = await pool.query<{
      id: number;
      user_id: number | null;
      customer_email: string | null;
      customer_name: string;
      order_number: string;
      payment_status: string;
      order_status: string;
      subtotal_amount: string | null;
      razorpay_order_id: string | null;
      razorpay_payment_id: string | null;
      coupon_id: string | null;
    }>(
      `
      SELECT id, user_id, customer_email, customer_name, order_number, payment_status, order_status, subtotal_amount, razorpay_order_id, razorpay_payment_id, coupon_id::text
      FROM orders
      WHERE order_number = $1 AND razorpay_order_id = $2
      LIMIT 1
      `,
      [sanitizeText(orderNumber), sanitizeText(razorpay_order_id)]
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      res.status(404).json({ error: 'Matching Razorpay order was not found.' });
      return;
    }

    const itemCountRes = await pool.query<{ item_count: string }>(
      'SELECT COALESCE(SUM(quantity), 0)::text AS item_count FROM order_items WHERE order_id = $1',
      [existing.id]
    );
    const verifiedItemCount = Number(itemCountRes.rows[0]?.item_count || 0);

    if (
      existing.payment_status === 'paid' &&
      existing.razorpay_payment_id === razorpay_payment_id
    ) {
      res.json({
        success: true,
        order: {
          id: existing.id,
          orderNumber: existing.order_number,
          confirmationToken: createOrderConfirmationToken(existing.order_number, existing.id),
          paymentMethod: 'razorpay',
          paymentStatus: 'paid',
          orderStatus: existing.order_status,
          subtotalAmount: existing.subtotal_amount != null ? Number(existing.subtotal_amount) : null,
          razorpayPaymentId: existing.razorpay_payment_id,
          itemCount: verifiedItemCount,
        },
        message: 'Your Razorpay payment is confirmed and your order is placed.',
      });
      return;
    }

    const isValid = verifyRazorpaySignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      rzpCreds.keySecret
    );

    if (!isValid) {
      await pool.query(
        `
        UPDATE orders
        SET payment_status = CASE WHEN payment_status = 'pending' THEN 'failed' ELSE payment_status END,
            updated_at = NOW()
        WHERE id = $1
        `,
        [existing.id]
      );
      void notifyOrderPaymentEvent({
        userId: existing.user_id,
        customerEmail: existing.customer_email,
        customerName: existing.customer_name,
        orderId: existing.id,
        orderNumber: existing.order_number,
        outcome: 'failed',
        orderStatus: existing.order_status,
        subtotalAmount: existing.subtotal_amount != null ? Number(existing.subtotal_amount) : null,
        reason: 'Payment signature verification failed.',
      });
      res.status(400).json({ error: 'Payment signature verification failed. Please contact support if amount was debited.' });
      return;
    }

    const client = await pool.connect();
    let updated: {
      id: number;
      order_number: string;
      payment_status: string;
      order_status: string;
      subtotal_amount: string | null;
      razorpay_payment_id: string | null;
      paid_at: string;
    };

    try {
      await client.query('BEGIN');
      const updRes = await client.query<{
        id: number;
        order_number: string;
        payment_status: string;
        order_status: string;
        subtotal_amount: string | null;
        razorpay_payment_id: string | null;
        paid_at: string;
      }>(
        `
        UPDATE orders
        SET
          payment_status = 'paid',
          order_status = CASE WHEN order_status = 'placed' THEN 'confirmed' ELSE order_status END,
          confirmed_at = COALESCE(confirmed_at, NOW()),
          razorpay_payment_id = $1,
          razorpay_signature = $2,
          paid_at = NOW(),
          updated_at = NOW()
        WHERE id = $3
        RETURNING id, order_number, payment_status, order_status, subtotal_amount, razorpay_payment_id, paid_at
        `,
        [sanitizeText(razorpay_payment_id), sanitizeText(razorpay_signature), existing.id]
      );
      updated = updRes.rows[0];
      if (existing.coupon_id) {
        await incrementCouponUsage(client, Number(existing.coupon_id));
      }
      await client.query('COMMIT');
      invalidateCatalogueCache();
      void notifyOrderPaymentEvent({
        userId: existing.user_id,
        customerEmail: existing.customer_email,
        customerName: existing.customer_name,
        orderId: updated.id,
        orderNumber: updated.order_number,
        outcome: 'paid',
        orderStatus: updated.order_status,
        subtotalAmount: updated.subtotal_amount != null ? Number(updated.subtotal_amount) : null,
      });
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
    res.json({
      success: true,
      order: {
        id: updated.id,
        orderNumber: updated.order_number,
        confirmationToken: createOrderConfirmationToken(updated.order_number, updated.id),
        paymentMethod: 'razorpay',
        paymentStatus: updated.payment_status,
        orderStatus: updated.order_status,
        subtotalAmount: updated.subtotal_amount != null ? Number(updated.subtotal_amount) : null,
        razorpayPaymentId: updated.razorpay_payment_id,
        itemCount: verifiedItemCount,
        paidAt: updated.paid_at,
      },
      message: 'Payment verified successfully. Your Auro Water order is confirmed!',
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/orders/razorpay/failure — record failed payment attempt cleanly
ordersRouter.post('/razorpay/failure', orderLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = failureRazorpaySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid failure payload.' });
    return;
  }

  const { orderNumber, razorpay_order_id, reason } = parsed.data;
  const pool = getPool();
  try {
    const cleanReason = reason ? sanitizeMultiline(reason) : null;
    const failRes = await pool.query<{
      id: number;
      order_number: string;
    }>(
      `
      UPDATE orders
      SET
        payment_status = CASE WHEN payment_status = 'pending' THEN 'failed' ELSE payment_status END,
        order_status = CASE WHEN payment_status = 'pending' AND order_status = 'placed' THEN 'cancelled' ELSE order_status END,
        cancelled_at = CASE WHEN payment_status = 'pending' AND order_status = 'placed' THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
        notes = CASE
          WHEN $3::text IS NOT NULL AND $3::text <> '' THEN
            COALESCE(notes || E'\n', '') || 'Razorpay payment failed: ' || $3::text
          ELSE notes
        END,
        updated_at = NOW()
      WHERE order_number = $1 AND razorpay_order_id = $2
      RETURNING id, order_number
      `,
      [sanitizeText(orderNumber), sanitizeText(razorpay_order_id), cleanReason]
    );

    res.json({ success: true, cancelled: Boolean(failRes.rows[0]) });
  } catch (err) {
    next(err);
  }
});

// POST /api/orders/razorpay/cancel — cancel an unpaid Razorpay checkout draft when customer cancels or navigates back
ordersRouter.post('/razorpay/cancel', orderLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = cancelRazorpaySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid cancellation payload.' });
    return;
  }

  const orderNumber = sanitizeText(parsed.data.orderNumber);
  const providedToken = parsed.data.token.trim();
  const session = getSessionFromRequest(req);
  const pool = getPool();

  try {
    const existingRes = await pool.query<{
      id: number;
      user_id: number | null;
      order_number: string;
      payment_method: string;
      payment_status: string;
    }>(
      `
      SELECT id, user_id, order_number, payment_method, payment_status
      FROM orders
      WHERE order_number = $1
      LIMIT 1
      `,
      [orderNumber]
    );
    const existing = existingRes.rows[0];
    if (!existing || existing.payment_method !== 'razorpay') {
      res.json({ success: true, cancelled: false });
      return;
    }

    const tokenValid = verifyOrderConfirmationToken(existing.order_number, existing.id, providedToken);
    const ownerValid = Boolean(session && existing.user_id && existing.user_id === session.userId);
    if (!tokenValid && !ownerValid) {
      res.status(403).json({ error: 'Unable to verify ownership for this checkout attempt.' });
      return;
    }

    if (existing.payment_status !== 'pending') {
      res.json({ success: true, cancelled: false, paymentStatus: existing.payment_status });
      return;
    }

    await pool.query(
      `
      UPDATE orders
      SET
        payment_status = 'cancelled',
        order_status = CASE WHEN order_status = 'placed' THEN 'cancelled' ELSE order_status END,
        cancelled_at = COALESCE(cancelled_at, NOW()),
        notes = COALESCE(notes || E'\n', '') || 'Cancelled by customer at Razorpay payment gateway.',
        updated_at = NOW()
      WHERE id = $1
        AND payment_method = 'razorpay'
        AND payment_status = 'pending'
      `,
      [existing.id]
    );

    res.json({ success: true, cancelled: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/razorpay/callback — graceful fallback if user visits callback URL directly
ordersRouter.get('/razorpay/callback', (req: Request, res: Response) => {
  const returnOrigin = resolveSafeFrontendOrigin(
    typeof req.query.return_origin === 'string' ? req.query.return_origin : req.headers.referer
  );
  res.redirect(303, `${returnOrigin}/cart`);
});

// POST /api/orders/razorpay/callback — Hosted Checkout redirect callback (form-urlencoded POST)
ordersRouter.post('/razorpay/callback', orderLimiter, async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const returnOrigin = resolveSafeFrontendOrigin(
    typeof req.query.return_origin === 'string' ? req.query.return_origin : req.headers.origin || req.headers.referer
  );
  const queryOrderNumber = typeof req.query.order === 'string' ? sanitizeText(req.query.order) : '';

  const razorpayOrderId = extractBodyString(body, 'razorpay_order_id');
  const razorpayPaymentId = extractBodyString(body, 'razorpay_payment_id');
  const razorpaySignature = extractBodyString(body, 'razorpay_signature');

  const redirectToFailure = (message: string, orderRef?: string) => {
    const params = new URLSearchParams({ payment_error: message });
    if (orderRef) params.set('order', orderRef);
    res.redirect(303, `${returnOrigin}/cart?${params.toString()}`);
  };

  try {
    const pool = getPool();

    // Handle failure / cancel payload from Razorpay Hosted Checkout
    if (!razorpayPaymentId || !razorpaySignature) {
      const { reason, orderIdFromMeta } = extractRazorpayCallbackError(body);
      const effectiveRzpOrderId = razorpayOrderId || orderIdFromMeta;
      const cleanReason = sanitizeMultiline(reason);

      let matchedOrderNumber = queryOrderNumber;
      if (effectiveRzpOrderId || queryOrderNumber) {
        const failRes = await pool.query<{
          id: number;
          order_number: string;
        }>(
          effectiveRzpOrderId
            ? `
              UPDATE orders
              SET
                payment_status = CASE WHEN payment_status = 'pending' THEN 'failed' ELSE payment_status END,
                order_status = CASE WHEN payment_status = 'pending' AND order_status = 'placed' THEN 'cancelled' ELSE order_status END,
                cancelled_at = CASE WHEN payment_status = 'pending' AND order_status = 'placed' THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
                notes = CASE
                  WHEN $2::text IS NOT NULL AND $2::text <> '' THEN
                    COALESCE(notes || E'\n', '') || 'Razorpay payment failed: ' || $2::text
                  ELSE notes
                END,
                updated_at = NOW()
              WHERE razorpay_order_id = $1
              RETURNING id, order_number
              `
            : `
              UPDATE orders
              SET
                payment_status = CASE WHEN payment_status = 'pending' THEN 'failed' ELSE payment_status END,
                order_status = CASE WHEN payment_status = 'pending' AND order_status = 'placed' THEN 'cancelled' ELSE order_status END,
                cancelled_at = CASE WHEN payment_status = 'pending' AND order_status = 'placed' THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
                notes = CASE
                  WHEN $2::text IS NOT NULL AND $2::text <> '' THEN
                    COALESCE(notes || E'\n', '') || 'Razorpay payment failed: ' || $2::text
                  ELSE notes
                END,
                updated_at = NOW()
              WHERE order_number = $1 AND payment_method = 'razorpay'
              RETURNING id, order_number
              `,
          [effectiveRzpOrderId || queryOrderNumber, cleanReason]
        );
        const failedOrder = failRes.rows[0];
        if (failedOrder) {
          matchedOrderNumber = failedOrder.order_number;
        }
      }

      redirectToFailure(cleanReason, matchedOrderNumber || undefined);
      return;
    }

    const rzpCreds = await getResolvedRazorpayCredentials();
    if (!rzpCreds.configured) {
      redirectToFailure('Razorpay payment verification is temporarily unavailable.', queryOrderNumber || undefined);
      return;
    }

    if (!razorpayOrderId) {
      redirectToFailure('Missing Razorpay order reference in payment response.', queryOrderNumber || undefined);
      return;
    }

    const existingRes = await pool.query<{
      id: number;
      user_id: number | null;
      customer_email: string | null;
      customer_name: string;
      order_number: string;
      payment_status: string;
      order_status: string;
      subtotal_amount: string | null;
      razorpay_payment_id: string | null;
      coupon_id: string | null;
    }>(
      `
      SELECT id, user_id, customer_email, customer_name, order_number, payment_status, order_status, subtotal_amount, razorpay_payment_id, coupon_id::text
      FROM orders
      WHERE razorpay_order_id = $1
      LIMIT 1
      `,
      [sanitizeText(razorpayOrderId)]
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      redirectToFailure('Matching Razorpay order was not found.', queryOrderNumber || undefined);
      return;
    }

    const token = createOrderConfirmationToken(existing.order_number, existing.id);
    if (existing.payment_status === 'paid' && existing.razorpay_payment_id === razorpayPaymentId) {
      res.redirect(
        303,
        `${returnOrigin}/checkout/success?order=${encodeURIComponent(existing.order_number)}&token=${encodeURIComponent(token)}&paid=1`
      );
      return;
    }

    const isValid = verifyRazorpaySignature(
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      rzpCreds.keySecret
    );

    if (!isValid) {
      await pool.query(
        `
        UPDATE orders
        SET payment_status = CASE WHEN payment_status = 'pending' THEN 'failed' ELSE payment_status END,
            updated_at = NOW()
        WHERE id = $1
        `,
        [existing.id]
      );
      void notifyOrderPaymentEvent({
        userId: existing.user_id,
        customerEmail: existing.customer_email,
        customerName: existing.customer_name,
        orderId: existing.id,
        orderNumber: existing.order_number,
        outcome: 'failed',
        orderStatus: existing.order_status,
        subtotalAmount: existing.subtotal_amount != null ? Number(existing.subtotal_amount) : null,
        reason: 'Payment signature verification failed.',
      });
      redirectToFailure(
        'Payment signature verification failed. Please contact support if amount was debited.',
        existing.order_number
      );
      return;
    }

    const client = await pool.connect();
    let updated: {
      id: number;
      order_number: string;
      order_status: string;
      subtotal_amount: string | null;
    };
    try {
      await client.query('BEGIN');
      const updRes = await client.query<{
        id: number;
        order_number: string;
        order_status: string;
        subtotal_amount: string | null;
      }>(
        `
        UPDATE orders
        SET
          payment_status = 'paid',
          order_status = CASE WHEN order_status = 'placed' THEN 'confirmed' ELSE order_status END,
          confirmed_at = COALESCE(confirmed_at, NOW()),
          razorpay_payment_id = $1,
          razorpay_signature = $2,
          paid_at = NOW(),
          updated_at = NOW()
        WHERE id = $3
        RETURNING id, order_number, order_status, subtotal_amount
        `,
        [sanitizeText(razorpayPaymentId), sanitizeText(razorpaySignature), existing.id]
      );
      updated = updRes.rows[0];
      if (existing.coupon_id) {
        await incrementCouponUsage(client, Number(existing.coupon_id));
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    invalidateCatalogueCache();
    void notifyOrderPaymentEvent({
      userId: existing.user_id,
      customerEmail: existing.customer_email,
      customerName: existing.customer_name,
      orderId: updated.id,
      orderNumber: updated.order_number,
      outcome: 'paid',
      orderStatus: updated.order_status,
      subtotalAmount: updated.subtotal_amount != null ? Number(updated.subtotal_amount) : null,
    });

    const successToken = createOrderConfirmationToken(updated.order_number, updated.id);
    res.redirect(
      303,
      `${returnOrigin}/checkout/success?order=${encodeURIComponent(updated.order_number)}&token=${encodeURIComponent(successToken)}&paid=1`
    );
  } catch (err) {
    console.error('[Razorpay Callback Error]', err instanceof Error ? err.message : err);
    redirectToFailure(
      'Unable to confirm your payment right now. Please check your Orders page or contact support.',
      queryOrderNumber || undefined
    );
  }
});

// GET /api/orders/:orderNumber — fetch live non-PII confirmation summary via signed token or authenticated owner
ordersRouter.get('/:orderNumber', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderNumber = sanitizeText(String(req.params.orderNumber || ''));
    if (!orderNumber) {
      res.status(400).json({ error: 'Order reference is required.' });
      return;
    }

    const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const session = getSessionFromRequest(req);
    const pool = getPool();

    const orderRes = await pool.query<{
      id: number;
      order_number: string;
      user_id: number | null;
      payment_method: string;
      payment_status: string;
      order_status: string;
      subtotal_amount: string | null;
      currency: string;
      razorpay_payment_id: string | null;
      paid_at: string | null;
      created_at: string;
      item_count: string;
    }>(
      `
      SELECT
        o.id, o.order_number, o.user_id, o.payment_method, o.payment_status,
        o.order_status, o.subtotal_amount, o.currency, o.razorpay_payment_id,
        o.paid_at, o.created_at,
        COALESCE(SUM(oi.quantity), 0)::text AS item_count
      FROM orders o
      LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.order_number = $1
      GROUP BY o.id
      LIMIT 1
      `,
      [orderNumber]
    );

    const order = orderRes.rows[0];
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    const hasValidToken = verifyOrderConfirmationToken(order.order_number, order.id, token);
    const hasSessionAccess =
      Boolean(session) &&
      (session!.role === 'admin' || (order.user_id != null && order.user_id === session!.userId));

    if (!hasValidToken && !hasSessionAccess) {
      res.status(session || token ? 403 : 401).json({
        error: 'Sign in or use your order confirmation link to view this order summary.',
      });
      return;
    }

    res.json({
      order: {
        id: order.id,
        orderNumber: order.order_number,
        confirmationToken: hasValidToken
          ? token
          : createOrderConfirmationToken(order.order_number, order.id),
        paymentMethod: order.payment_method,
        paymentStatus: order.payment_status,
        orderStatus: order.order_status,
        subtotalAmount: order.subtotal_amount != null ? Number(order.subtotal_amount) : null,
        currency: order.currency,
        itemCount: Number(order.item_count || 0),
        razorpayPaymentId: order.razorpay_payment_id,
        paidAt: order.paid_at,
        createdAt: order.created_at,
      },
    });
  } catch (err) {
    next(err);
  }
});
