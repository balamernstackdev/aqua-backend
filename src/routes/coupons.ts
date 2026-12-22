import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query } from '../db/pool';
import { CouponError, evaluateCouponForOrder } from '../services/coupons';
import { getSessionFromRequest } from '../utils/auth';

export const couponsRouter = Router();

const couponValidateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many coupon attempts. Please try again shortly.' },
});

const validateItemSchema = z.object({
  productSlug: z.string().trim().min(1).max(200),
  variantId: z.number().int().positive().nullable().optional(),
  variantSku: z.string().trim().max(120).nullable().optional(),
  quantity: z.number().int().min(1).max(500),
});

const validateSchema = z.object({
  code: z.string().trim().min(2, 'Please enter a coupon code.').max(40),
  subtotal: z.number().positive('Order subtotal must be greater than zero.'),
  mobileNumber: z.string().trim().max(30).optional().default(''),
  items: z.array(validateItemSchema).max(100).optional(),
});

// GET /api/coupons/available — list active, non-expired coupons with remaining usage
couponsRouter.get('/available', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await query<{
      code: string;
      description: string | null;
      discount_type: 'percentage' | 'fixed';
      discount_value: string;
      min_order_amount: string;
      max_discount_amount: string | null;
      category_id: number | null;
      category_name: string | null;
      product_id: number | null;
      product_name: string | null;
      expires_at: string | null;
    }>(
      `
      SELECT cp.code, cp.description, cp.discount_type, cp.discount_value,
             cp.min_order_amount, cp.max_discount_amount,
             cp.category_id, c.name AS category_name,
             cp.product_id, p.name AS product_name,
             cp.expires_at
      FROM coupons cp
      LEFT JOIN categories c ON c.id = cp.category_id
      LEFT JOIN products p ON p.id = cp.product_id
      WHERE cp.is_active = TRUE
        AND (cp.starts_at IS NULL OR cp.starts_at <= NOW())
        AND (cp.expires_at IS NULL OR cp.expires_at >= NOW())
        AND (cp.usage_limit IS NULL OR cp.used_count < cp.usage_limit)
      ORDER BY cp.min_order_amount ASC, cp.discount_value DESC
      LIMIT 12
      `
    );

    res.json({
      items: result.rows.map((c) => ({
        code: c.code,
        description: c.description,
        discountType: c.discount_type,
        discountValue: Number(c.discount_value),
        minOrderAmount: Number(c.min_order_amount || 0),
        maxDiscountAmount: c.max_discount_amount != null ? Number(c.max_discount_amount) : null,
        categoryId: c.category_id != null ? Number(c.category_id) : null,
        categoryName: c.category_name || null,
        productId: c.product_id != null ? Number(c.product_id) : null,
        productName: c.product_name || null,
        expiresAt: c.expires_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/coupons/validate — preview exact discount for checkout
couponsRouter.post(
  '/validate',
  couponValidateLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    const parsed = validateSchema.safeParse({
      ...req.body,
      subtotal: Number(req.body?.subtotal),
    });
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid coupon validation request.',
      });
      return;
    }

    try {
      const session = getSessionFromRequest(req);
      let resolvedScopeItems:
        | Array<{ productId: number | null; categoryId: number | null; lineTotal: number | null }>
        | undefined;
      let effectiveSubtotal = parsed.data.subtotal;

      if (parsed.data.items && parsed.data.items.length > 0) {
        resolvedScopeItems = [];
        let computed = 0;
        let allPriced = true;
        for (const item of parsed.data.items) {
          const prodRes = await query<{
            id: number;
            category_id: number;
            unit_price: string | null;
          }>('SELECT id, category_id, unit_price FROM products WHERE slug = $1 LIMIT 1', [
            item.productSlug,
          ]);
          const prod = prodRes.rows[0];
          let unitPrice = prod?.unit_price != null ? Number(prod.unit_price) : null;
          if (prod && (item.variantId || item.variantSku)) {
            const varRes = item.variantId
              ? await query<{ unit_price: string | null }>(
                  'SELECT unit_price FROM product_variants WHERE id = $1 AND product_id = $2 AND is_active = TRUE LIMIT 1',
                  [item.variantId, prod.id]
                )
              : await query<{ unit_price: string | null }>(
                  'SELECT unit_price FROM product_variants WHERE sku = $1 AND product_id = $2 AND is_active = TRUE LIMIT 1',
                  [item.variantSku || '', prod.id]
                );
            if (varRes.rows[0]?.unit_price != null) {
              unitPrice = Number(varRes.rows[0].unit_price);
            }
          }
          const lineTotal =
            unitPrice != null ? Math.round(unitPrice * item.quantity * 100) / 100 : null;
          if (lineTotal == null) {
            allPriced = false;
          } else {
            computed = Math.round((computed + lineTotal) * 100) / 100;
          }
          resolvedScopeItems.push({
            productId: prod ? Number(prod.id) : null,
            categoryId: prod ? Number(prod.category_id) : null,
            lineTotal,
          });
        }
        if (allPriced && computed > 0) {
          effectiveSubtotal = computed;
        }
      }

      const evaluated = await evaluateCouponForOrder({
        code: parsed.data.code,
        subtotal: effectiveSubtotal,
        items: resolvedScopeItems,
        userId: session?.userId ?? null,
        mobileNumber: parsed.data.mobileNumber || null,
      });

      res.json({
        valid: true,
        coupon: evaluated,
        message: `Coupon ${evaluated.code} applied — you save ₹${evaluated.discountAmount.toLocaleString('en-IN')}.`,
      });
    } catch (err) {
      if (err instanceof CouponError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      next(err);
    }
  }
);
