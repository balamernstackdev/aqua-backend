import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { getPool } from '../db/pool';
import { getSessionFromRequest } from '../utils/auth';
import { normalizeMobile, sanitizeMultiline, sanitizeText } from '../utils/sanitize';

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

const createOrderSchema = z.object({
  customerName: z.string().trim().min(2, 'Please enter recipient name.').max(120),
  customerEmail: z.string().trim().email('Please enter a valid email address.').max(180).optional().or(z.literal('')),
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
  pincode: z.string().trim().min(4, 'Please enter a valid PIN / postal code.').max(20),
  companyName: z.string().trim().max(160).optional().default(''),
  gstNumber: z.string().trim().max(30).optional().default(''),
  paymentMethod: z.enum(['cod', 'b2b_invoice']),
  notes: z.string().trim().max(1000).optional().default(''),
  items: z.array(orderItemSchema).min(1, 'Your cart is empty. Add at least one product before checkout.'),
});

function generateOrderNumber(): string {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `AW-${ymd}-${rand}`;
}

// POST /api/orders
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
  const session = getSessionFromRequest(req);
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    let computedSubtotal: number | null = 0;
    const resolvedItems: Array<{
      productId: number | null;
      variantId: number | null;
      variantLabel: string | null;
      productSlug: string;
      productName: string;
      sku: string | null;
      quantity: number;
      unitPrice: number | null;
      lineTotal: number | null;
    }> = [];

    for (const item of data.items) {
      const prodRes = await client.query<{
        id: number;
        name: string;
        sku: string | null;
        unit_price: string | null;
      }>('SELECT id, name, sku, unit_price FROM products WHERE slug = $1 LIMIT 1', [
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

      const lineTotal = unitPrice != null ? unitPrice * item.quantity : null;

      if (lineTotal == null) {
        computedSubtotal = null;
      } else if (computedSubtotal != null) {
        computedSubtotal += lineTotal;
      }

      resolvedItems.push({
        productId: found?.id ?? null,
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

    const orderNumber = generateOrderNumber();
    const paymentStatus = data.paymentMethod === 'cod' ? 'cod_due' : 'pending';

    const orderRes = await client.query<{ id: number; order_number: string; created_at: string }>(
      `
      INSERT INTO orders (
        order_number, user_id, customer_name, customer_email, mobile_number,
        shipping_address, city_area, pincode, company_name, gst_number,
        payment_method, payment_status, order_status, subtotal_amount, notes
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'placed', $13, $14)
      RETURNING id, order_number, created_at
      `,
      [
        orderNumber,
        session?.userId ?? null,
        sanitizeText(data.customerName),
        data.customerEmail ? sanitizeText(data.customerEmail).toLowerCase() : null,
        normalizeMobile(data.mobileNumber),
        sanitizeMultiline(data.shippingAddress),
        sanitizeText(data.cityArea),
        sanitizeText(data.pincode),
        data.companyName ? sanitizeText(data.companyName) : null,
        data.gstNumber ? sanitizeText(data.gstNumber).toUpperCase() : null,
        data.paymentMethod,
        paymentStatus,
        computedSubtotal,
        data.notes ? sanitizeMultiline(data.notes) : null,
      ]
    );

    const createdOrder = orderRes.rows[0];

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

    await client.query('COMMIT');

    res.status(201).json({
      success: true,
      order: {
        id: createdOrder.id,
        orderNumber: createdOrder.order_number,
        paymentMethod: data.paymentMethod,
        paymentStatus,
        orderStatus: 'placed',
        subtotalAmount: computedSubtotal,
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
    next(err);
  } finally {
    client.release();
  }
});
