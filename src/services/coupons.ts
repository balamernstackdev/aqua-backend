import type { PoolClient, QueryResultRow } from 'pg';
import { query } from '../db/pool';
import { normalizeMobile } from '../utils/sanitize';

export interface CouponRecord {
  id: string;
  code: string;
  description: string | null;
  discount_type: 'percentage' | 'fixed';
  discount_value: string;
  min_order_amount: string;
  max_discount_amount: string | null;
  usage_limit: number | null;
  used_count: number;
  per_user_limit: number | null;
  category_id: number | null;
  product_id: number | null;
  category_name: string | null;
  product_name: string | null;
  starts_at: string | null;
  expires_at: string | null;
  is_active: boolean;
}

export interface CartScopeItem {
  productId: number | null;
  categoryId: number | null;
  lineTotal: number | null;
}

export interface EvaluatedCoupon {
  couponId: number;
  code: string;
  description: string | null;
  discountType: 'percentage' | 'fixed';
  discountValue: number;
  discountAmount: number;
  eligibleSubtotal: number;
  originalSubtotal: number;
  finalTotal: number;
  categoryId: number | null;
  categoryName: string | null;
  productId: number | null;
  productName: string | null;
}

export class CouponError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'CouponError';
    this.statusCode = statusCode;
  }
}

export function normalizeCouponCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

export async function evaluateCouponForOrder(params: {
  code: string;
  subtotal: number;
  items?: CartScopeItem[];
  userId?: number | null;
  mobileNumber?: string | null;
  client?: PoolClient;
  forUpdate?: boolean;
}): Promise<EvaluatedCoupon> {
  const cleanCode = normalizeCouponCode(params.code || '');
  if (!cleanCode || cleanCode.length < 2) {
    throw new CouponError('Please enter a valid coupon code.');
  }
  if (!Number.isFinite(params.subtotal) || params.subtotal <= 0) {
    throw new CouponError('Coupon can only be applied to orders with verified item pricing.');
  }

  const runQuery = params.client
    ? <T extends QueryResultRow>(text: string, values?: unknown[]) =>
        params.client!.query<T>(text, values)
    : query;

  const lockSql = params.client && params.forUpdate ? 'FOR UPDATE OF cp' : '';
  const res = await runQuery<CouponRecord>(
    `
    SELECT cp.*, c.name AS category_name, p.name AS product_name
    FROM coupons cp
    LEFT JOIN categories c ON c.id = cp.category_id
    LEFT JOIN products p ON p.id = cp.product_id
    WHERE UPPER(cp.code) = $1
    LIMIT 1
    ${lockSql}
    `,
    [cleanCode]
  );

  const coupon = res.rows[0];
  if (!coupon) {
    throw new CouponError(`Coupon code "${cleanCode}" is invalid.`, 404);
  }
  if (!coupon.is_active) {
    throw new CouponError(`Coupon "${coupon.code}" is currently inactive.`);
  }

  const now = Date.now();
  if (coupon.starts_at && new Date(coupon.starts_at).getTime() > now) {
    throw new CouponError(
      `Coupon "${coupon.code}" is not active yet. Valid from ${new Date(coupon.starts_at).toLocaleDateString('en-IN')}.`
    );
  }
  if (coupon.expires_at && new Date(coupon.expires_at).getTime() < now) {
    throw new CouponError(`Coupon "${coupon.code}" has expired.`);
  }

  const scopedProductId = coupon.product_id != null ? Number(coupon.product_id) : null;
  const scopedCategoryId = coupon.category_id != null ? Number(coupon.category_id) : null;
  let eligibleSubtotal = params.subtotal;

  if (scopedProductId != null || scopedCategoryId != null) {
    if (!Array.isArray(params.items) || params.items.length === 0) {
      throw new CouponError(
        scopedProductId != null
          ? `Coupon "${coupon.code}" is only valid for ${coupon.product_name || 'a specific product'}.`
          : `Coupon "${coupon.code}" is only valid for ${coupon.category_name || 'a specific category'}.`
      );
    }
    const matching = params.items.filter((it) => {
      if (scopedProductId != null) return it.productId === scopedProductId;
      return it.categoryId === scopedCategoryId;
    });
    if (matching.length === 0) {
      throw new CouponError(
        scopedProductId != null
          ? `Coupon "${coupon.code}" is only valid for "${coupon.product_name || 'the selected product'}".`
          : `Coupon "${coupon.code}" is only valid for products in "${coupon.category_name || 'the selected category'}".`
      );
    }
    eligibleSubtotal = Math.round(
      matching.reduce((sum, it) => sum + (it.lineTotal != null && it.lineTotal > 0 ? it.lineTotal : 0), 0) * 100
    ) / 100;
    if (eligibleSubtotal <= 0) {
      throw new CouponError(`Coupon "${coupon.code}" does not match any priced items in your cart.`);
    }
  }

  const minOrder = Number(coupon.min_order_amount || 0);
  if (eligibleSubtotal < minOrder) {
    const scopeHint =
      scopedProductId != null
        ? ` on "${coupon.product_name || 'the selected product'}"`
        : scopedCategoryId != null
          ? ` on "${coupon.category_name || 'the selected category'}" products`
          : '';
    throw new CouponError(
      `Minimum order amount of ₹${minOrder.toLocaleString('en-IN')}${scopeHint} required for coupon "${coupon.code}".`
    );
  }

  if (coupon.usage_limit != null && coupon.used_count >= coupon.usage_limit) {
    throw new CouponError(`Coupon "${coupon.code}" has reached its maximum usage limit.`);
  }

  if (coupon.per_user_limit != null && (params.userId || params.mobileNumber)) {
    const cleanMobile = params.mobileNumber ? normalizeMobile(params.mobileNumber) : '';
    const usedRes = await runQuery<{ cnt: string }>(
      `
      SELECT COUNT(*)::text AS cnt
      FROM orders
      WHERE coupon_id = $1
        AND order_status <> 'cancelled'
        AND NOT (payment_method = 'razorpay' AND payment_status IN ('pending', 'failed', 'cancelled'))
        AND (
          ($2::int IS NOT NULL AND user_id = $2::int)
          OR ($3::text <> '' AND mobile_number = $3::text)
        )
      `,
      [Number(coupon.id), params.userId ?? null, cleanMobile]
    );
    const usedByUser = Number(usedRes.rows[0]?.cnt || 0);
    if (usedByUser >= coupon.per_user_limit) {
      throw new CouponError(
        `You have already used coupon "${coupon.code}" the maximum number of times (${coupon.per_user_limit}).`
      );
    }
  }

  const discountVal = Number(coupon.discount_value);
  let discount =
    coupon.discount_type === 'percentage'
      ? (eligibleSubtotal * discountVal) / 100
      : discountVal;

  if (coupon.max_discount_amount != null) {
    const cap = Number(coupon.max_discount_amount);
    if (Number.isFinite(cap) && cap > 0) {
      discount = Math.min(discount, cap);
    }
  }

  // Round to 2 decimals, never exceed eligible subtotal, and keep final payable >= ₹1
  discount = Math.round(discount * 100) / 100;
  const maxAllowed = Math.max(
    0,
    Math.round(Math.min(eligibleSubtotal, params.subtotal - 1) * 100) / 100
  );
  if (discount > maxAllowed) {
    discount = maxAllowed;
  }
  if (discount <= 0) {
    throw new CouponError(`Coupon "${coupon.code}" does not provide a discount on this order.`);
  }

  const finalTotal = Math.round((params.subtotal - discount) * 100) / 100;

  return {
    couponId: Number(coupon.id),
    code: coupon.code,
    description: coupon.description,
    discountType: coupon.discount_type,
    discountValue: discountVal,
    discountAmount: discount,
    eligibleSubtotal,
    originalSubtotal: params.subtotal,
    finalTotal,
    categoryId: scopedCategoryId,
    categoryName: coupon.category_name || null,
    productId: scopedProductId,
    productName: coupon.product_name || null,
  };
}

export async function incrementCouponUsage(
  client: PoolClient,
  couponId: number | null
): Promise<void> {
  if (!couponId) return;
  await client.query(
    `
    UPDATE coupons
    SET used_count = used_count + 1, updated_at = NOW()
    WHERE id = $1
      AND (usage_limit IS NULL OR used_count < usage_limit)
    `,
    [couponId]
  );
}
