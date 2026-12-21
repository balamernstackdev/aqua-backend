import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../db/pool';
import { sanitizeText } from '../utils/sanitize';

export const adminAnalyticsRouter = Router();

type RangeKey = '7d' | '30d' | '90d' | '12m' | 'custom' | 'all';
type GroupByKey = 'day' | 'week' | 'month';

const VALID_ORDER_STATUSES = new Set(['placed', 'confirmed', 'dispatched', 'delivered', 'cancelled']);
const VALID_PAYMENT_METHODS = new Set(['cod', 'razorpay', 'b2b_invoice']);
const VALID_PAYMENT_STATUSES = new Set(['pending', 'cod_due', 'paid', 'failed', 'cancelled']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface ResolvedFilters {
  range: RangeKey;
  from: string | null; // YYYY-MM-DD inclusive
  to: string | null;   // YYYY-MM-DD inclusive
  prevFrom: string | null;
  prevTo: string | null;
  groupBy: GroupByKey;
  orderStatus: string;
  paymentMethod: string;
  paymentStatus: string;
}

function toIsoDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addUtcDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return toIsoDate(d);
}

function diffUtcDaysInclusive(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00Z`).getTime();
  const b = new Date(`${to}T00:00:00Z`).getTime();
  return Math.max(1, Math.round((b - a) / (24 * 60 * 60 * 1000)) + 1);
}

function parseIsoDateSafe(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!ISO_DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return toIsoDate(d);
}

function resolveAnalyticsFilters(req: Request): ResolvedFilters {
  const rawRange = typeof req.query.range === 'string' ? req.query.range.toLowerCase() : '30d';
  const validRanges: RangeKey[] = ['7d', '30d', '90d', '12m', 'custom', 'all'];
  let range: RangeKey = validRanges.includes(rawRange as RangeKey) ? (rawRange as RangeKey) : '30d';

  const todayIso = toIsoDate(new Date());
  let from: string | null = null;
  let to: string | null = todayIso;

  if (range === 'all') {
    from = null;
    to = null;
  } else if (range === 'custom') {
    const qFrom = parseIsoDateSafe(req.query.from);
    const qTo = parseIsoDateSafe(req.query.to);
    if (qFrom && qTo) {
      from = qFrom <= qTo ? qFrom : qTo;
      to = qFrom <= qTo ? qTo : qFrom;
    } else if (qFrom) {
      from = qFrom;
      to = todayIso;
    } else if (qTo) {
      from = addUtcDays(qTo, -29);
      to = qTo;
    } else {
      range = '30d';
      from = addUtcDays(todayIso, -29);
      to = todayIso;
    }
  } else if (range === '7d') {
    from = addUtcDays(todayIso, -6);
  } else if (range === '30d') {
    from = addUtcDays(todayIso, -29);
  } else if (range === '90d') {
    from = addUtcDays(todayIso, -89);
  } else if (range === '12m') {
    const d = new Date(`${todayIso}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - 11);
    d.setUTCDate(1);
    from = toIsoDate(d);
  }

  let prevFrom: string | null = null;
  let prevTo: string | null = null;
  if (from && to) {
    const spanDays = diffUtcDaysInclusive(from, to);
    prevTo = addUtcDays(from, -1);
    prevFrom = addUtcDays(prevTo, -(spanDays - 1));
  }

  const rawGroupBy = typeof req.query.groupBy === 'string' ? req.query.groupBy.toLowerCase() : '';
  let groupBy: GroupByKey;
  if (rawGroupBy === 'day' || rawGroupBy === 'week' || rawGroupBy === 'month') {
    groupBy = rawGroupBy;
  } else if (range === '12m' || range === 'all') {
    groupBy = 'month';
  } else if (from && to && diffUtcDaysInclusive(from, to) > 120) {
    groupBy = 'month';
  } else if (from && to && diffUtcDaysInclusive(from, to) > 45) {
    groupBy = 'week';
  } else {
    groupBy = 'day';
  }

  const orderStatus =
    typeof req.query.orderStatus === 'string' && VALID_ORDER_STATUSES.has(req.query.orderStatus)
      ? req.query.orderStatus
      : '';
  const paymentMethod =
    typeof req.query.paymentMethod === 'string' && VALID_PAYMENT_METHODS.has(req.query.paymentMethod)
      ? req.query.paymentMethod
      : '';
  const paymentStatus =
    typeof req.query.paymentStatus === 'string' && VALID_PAYMENT_STATUSES.has(req.query.paymentStatus)
      ? req.query.paymentStatus
      : '';

  return {
    range,
    from,
    to,
    prevFrom,
    prevTo,
    groupBy,
    orderStatus,
    paymentMethod,
    paymentStatus,
  };
}

function buildOrderWhere(
  alias: string,
  filters: {
    from: string | null;
    to: string | null;
    orderStatus?: string;
    paymentMethod?: string;
    paymentStatus?: string;
  },
  params: unknown[],
  options?: { excludeCancelled?: boolean }
): string {
  const conditions: string[] = [];
  if (filters.from) {
    params.push(filters.from);
    conditions.push(`${alias}.created_at >= $${params.length}::date`);
  }
  if (filters.to) {
    params.push(filters.to);
    conditions.push(`${alias}.created_at < ($${params.length}::date + INTERVAL '1 day')`);
  }
  if (filters.orderStatus) {
    params.push(filters.orderStatus);
    conditions.push(`${alias}.order_status = $${params.length}`);
  } else if (options?.excludeCancelled) {
    conditions.push(`${alias}.order_status <> 'cancelled'`);
  }
  if (filters.paymentMethod) {
    params.push(filters.paymentMethod);
    conditions.push(`${alias}.payment_method = $${params.length}`);
  }
  if (filters.paymentStatus) {
    params.push(filters.paymentStatus);
    conditions.push(`${alias}.payment_status = $${params.length}`);
  }
  return conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
}

function buildDateOnlyWhere(
  alias: string,
  from: string | null,
  to: string | null,
  params: unknown[]
): string {
  const conditions: string[] = [];
  if (from) {
    params.push(from);
    conditions.push(`${alias}.created_at >= $${params.length}::date`);
  }
  if (to) {
    params.push(to);
    conditions.push(`${alias}.created_at < ($${params.length}::date + INTERVAL '1 day')`);
  }
  return conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Neutralize spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatBucketLabel(isoDate: string, groupBy: GroupByKey): string {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return isoDate;
  if (groupBy === 'month') {
    return new Intl.DateTimeFormat('en-IN', {
      month: 'short',
      year: '2-digit',
      timeZone: 'UTC',
    }).format(dt);
  }
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(dt);
}

// Compute effective order amount safely even when subtotal_amount is NULL (fallback to sum of order_items.line_total)
const EFFECTIVE_ORDER_AMOUNT_CTE = `
  order_totals AS (
    SELECT
      o.id,
      o.order_number,
      o.user_id,
      o.customer_name,
      o.customer_email,
      o.mobile_number,
      o.city_area,
      o.payment_method,
      o.payment_status,
      o.order_status,
      o.created_at,
      COALESCE(o.subtotal_amount, SUM(oi.line_total), 0)::numeric(14,2) AS effective_amount,
      COALESCE(SUM(oi.quantity), 0)::int AS units_count
    FROM orders o
    LEFT JOIN order_items oi ON oi.order_id = o.id
    GROUP BY o.id
  )
`;

// GET /api/admin/analytics/sales
adminAnalyticsRouter.get('/sales', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const f = resolveAnalyticsFilters(req);

    // 1. Summary KPIs
    const sumParams: unknown[] = [];
    const sumWhere = buildOrderWhere('ot', f, sumParams);

    // 2. Previous Period KPIs (for comparison deltas)
    const prevPromise =
      f.prevFrom && f.prevTo
        ? (() => {
            const pParams: unknown[] = [];
            const pWhere = buildOrderWhere(
              'ot',
              {
                from: f.prevFrom,
                to: f.prevTo,
                orderStatus: f.orderStatus,
                paymentMethod: f.paymentMethod,
                paymentStatus: f.paymentStatus,
              },
              pParams
            );
            return query<{
              valid_orders: string;
              total_revenue: string;
              total_units: string;
            }>(
              `
              WITH ${EFFECTIVE_ORDER_AMOUNT_CTE}
              SELECT
                COUNT(*) FILTER (WHERE ot.order_status <> 'cancelled')::text AS valid_orders,
                COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.order_status <> 'cancelled'), 0)::text AS total_revenue,
                COALESCE(SUM(ot.units_count) FILTER (WHERE ot.order_status <> 'cancelled'), 0)::text AS total_units
              FROM order_totals ot
              ${pWhere}
              `,
              pParams
            );
          })()
        : Promise.resolve(null);

    // 3. Enquiries in range
    const enqParams: unknown[] = [];
    const enqWhere = buildDateOnlyWhere('e', f.from, f.to, enqParams);

    // 4. Time series
    const tsParams: unknown[] = [];
    const tsOrderWhere = buildOrderWhere('ot', f, tsParams, { excludeCancelled: !f.orderStatus });
    const tsEnqStartIdx = tsParams.length + 1;
    let tsFromClause = '';
    if (f.from && f.to) {
      tsParams.push(f.from, f.to);
      tsFromClause = `
        buckets AS (
          SELECT generate_series(
            DATE_TRUNC('${f.groupBy}', $${tsEnqStartIdx}::date)::date,
            DATE_TRUNC('${f.groupBy}', $${tsEnqStartIdx + 1}::date)::date,
            INTERVAL '1 ${f.groupBy}'
          )::date AS bucket
        ),
      `;
    } else {
      tsFromClause = `
        bounds AS (
          SELECT
            COALESCE(
              (SELECT MIN(DATE_TRUNC('${f.groupBy}', created_at)::date) FROM orders),
              DATE_TRUNC('${f.groupBy}', CURRENT_DATE - INTERVAL '5 months')::date
            ) AS min_b,
            DATE_TRUNC('${f.groupBy}', CURRENT_DATE)::date AS max_b
        ),
        buckets AS (
          SELECT generate_series(b.min_b, b.max_b, INTERVAL '1 ${f.groupBy}')::date AS bucket
          FROM bounds b
        ),
      `;
    }

    const tsEnqParams: unknown[] = [];
    const tsEnqWhere = buildDateOnlyWhere('e', f.from, f.to, tsEnqParams);

    // 5. Status breakdown
    const stParams: unknown[] = [];
    const stWhere = buildOrderWhere(
      'ot',
      { from: f.from, to: f.to, paymentMethod: f.paymentMethod, paymentStatus: f.paymentStatus },
      stParams
    );

    // 6. Payment method & status breakdown (exclude cancelled unless specifically selected)
    const pmParams: unknown[] = [];
    const pmWhere = buildOrderWhere('ot', f, pmParams, { excludeCancelled: !f.orderStatus });

    // 7. Top products
    const prodParams: unknown[] = [];
    const prodWhere = buildOrderWhere('o', f, prodParams, { excludeCancelled: !f.orderStatus });

    // 8. Category breakdown
    const catParams: unknown[] = [];
    const catWhere = buildOrderWhere('o', f, catParams, { excludeCancelled: !f.orderStatus });

    // 9. Brand breakdown
    const brdParams: unknown[] = [];
    const brdWhere = buildOrderWhere('o', f, brdParams, { excludeCancelled: !f.orderStatus });

    // 10. Top cities
    const cityParams: unknown[] = [];
    const cityWhere = buildOrderWhere('ot', f, cityParams, { excludeCancelled: !f.orderStatus });

    // 11. Top customers
    const custParams: unknown[] = [];
    const custWhere = buildOrderWhere('ot', f, custParams, { excludeCancelled: !f.orderStatus });

    const [
      sumRes,
      prevRes,
      enqRes,
      tsOrdersRes,
      tsEnqRes,
      statusRes,
      paymentMethodRes,
      paymentStatusRes,
      topProductsRes,
      categoriesRes,
      brandsRes,
      citiesRes,
      customersRes,
    ] = await Promise.all([
      query<{
        total_orders: string;
        valid_orders: string;
        cancelled_orders: string;
        delivered_orders: string;
        total_revenue: string;
        paid_revenue: string;
        cod_due_revenue: string;
        pending_revenue: string;
        cancelled_value: string;
        total_units: string;
        unique_customers: string;
      }>(
        `
        WITH ${EFFECTIVE_ORDER_AMOUNT_CTE}
        SELECT
          COUNT(*)::text AS total_orders,
          COUNT(*) FILTER (WHERE ot.order_status <> 'cancelled')::text AS valid_orders,
          COUNT(*) FILTER (WHERE ot.order_status = 'cancelled')::text AS cancelled_orders,
          COUNT(*) FILTER (WHERE ot.order_status = 'delivered')::text AS delivered_orders,
          COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.order_status <> 'cancelled'), 0)::text AS total_revenue,
          COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.order_status <> 'cancelled' AND ot.payment_status = 'paid'), 0)::text AS paid_revenue,
          COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.order_status <> 'cancelled' AND ot.payment_status = 'cod_due'), 0)::text AS cod_due_revenue,
          COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.order_status <> 'cancelled' AND ot.payment_status = 'pending'), 0)::text AS pending_revenue,
          COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.order_status = 'cancelled'), 0)::text AS cancelled_value,
          COALESCE(SUM(ot.units_count) FILTER (WHERE ot.order_status <> 'cancelled'), 0)::text AS total_units,
          COUNT(DISTINCT COALESCE(ot.user_id::text, LOWER(TRIM(ot.mobile_number)))) FILTER (WHERE ot.order_status <> 'cancelled')::text AS unique_customers
        FROM order_totals ot
        ${sumWhere}
        `,
        sumParams
      ),
      prevPromise,
      query<{ total_enquiries: string; new_enquiries: string }>(
        `
        SELECT
          COUNT(*)::text AS total_enquiries,
          COUNT(*) FILTER (WHERE e.status = 'new')::text AS new_enquiries
        FROM enquiries e
        ${enqWhere}
        `,
        enqParams
      ),
      query<{
        bucket: string;
        orders: string;
        revenue: string;
        paid_revenue: string;
        units_sold: string;
      }>(
        `
        WITH ${tsFromClause}
        ${EFFECTIVE_ORDER_AMOUNT_CTE},
        grouped AS (
          SELECT
            DATE_TRUNC('${f.groupBy}', ot.created_at)::date AS bucket,
            COUNT(*)::int AS orders,
            COALESCE(SUM(ot.effective_amount), 0)::numeric(14,2) AS revenue,
            COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.payment_status = 'paid'), 0)::numeric(14,2) AS paid_revenue,
            COALESCE(SUM(ot.units_count), 0)::int AS units_sold
          FROM order_totals ot
          ${tsOrderWhere}
          GROUP BY 1
        )
        SELECT
          TO_CHAR(b.bucket, 'YYYY-MM-DD') AS bucket,
          COALESCE(g.orders, 0)::text AS orders,
          COALESCE(g.revenue, 0)::text AS revenue,
          COALESCE(g.paid_revenue, 0)::text AS paid_revenue,
          COALESCE(g.units_sold, 0)::text AS units_sold
        FROM buckets b
        LEFT JOIN grouped g ON g.bucket = b.bucket
        ORDER BY b.bucket ASC
        `,
        tsParams
      ),
      query<{ bucket: string; cnt: string }>(
        `
        SELECT
          TO_CHAR(DATE_TRUNC('${f.groupBy}', e.created_at)::date, 'YYYY-MM-DD') AS bucket,
          COUNT(*)::text AS cnt
        FROM enquiries e
        ${tsEnqWhere}
        GROUP BY 1
        `,
        tsEnqParams
      ),
      query<{ status: string; count: string; revenue: string }>(
        `
        WITH ${EFFECTIVE_ORDER_AMOUNT_CTE}
        SELECT
          ot.order_status AS status,
          COUNT(*)::text AS count,
          COALESCE(SUM(ot.effective_amount), 0)::text AS revenue
        FROM order_totals ot
        ${stWhere}
        GROUP BY ot.order_status
        ORDER BY COUNT(*) DESC
        `,
        stParams
      ),
      query<{ method: string; count: string; revenue: string }>(
        `
        WITH ${EFFECTIVE_ORDER_AMOUNT_CTE}
        SELECT
          ot.payment_method AS method,
          COUNT(*)::text AS count,
          COALESCE(SUM(ot.effective_amount), 0)::text AS revenue
        FROM order_totals ot
        ${pmWhere}
        GROUP BY ot.payment_method
        ORDER BY COALESCE(SUM(ot.effective_amount), 0) DESC, COUNT(*) DESC
        `,
        pmParams
      ),
      query<{ status: string; count: string; revenue: string }>(
        `
        WITH ${EFFECTIVE_ORDER_AMOUNT_CTE}
        SELECT
          ot.payment_status AS status,
          COUNT(*)::text AS count,
          COALESCE(SUM(ot.effective_amount), 0)::text AS revenue
        FROM order_totals ot
        ${pmWhere}
        GROUP BY ot.payment_status
        ORDER BY COALESCE(SUM(ot.effective_amount), 0) DESC, COUNT(*) DESC
        `,
        pmParams
      ),
      query<{
        product_id: number | null;
        product_name: string;
        product_slug: string;
        sku: string | null;
        category_name: string | null;
        brand_name: string | null;
        image_url: string | null;
        units_sold: string;
        order_count: string;
        revenue: string;
      }>(
        `
        SELECT
          oi.product_id,
          MAX(COALESCE(p.name, oi.product_name)) AS product_name,
          MAX(COALESCE(p.slug, oi.product_slug)) AS product_slug,
          MAX(COALESCE(oi.sku, p.sku)) AS sku,
          MAX(c.name) AS category_name,
          MAX(b.name) AS brand_name,
          MAX(img.image_url) AS image_url,
          COALESCE(SUM(oi.quantity), 0)::text AS units_sold,
          COUNT(DISTINCT o.id)::text AS order_count,
          COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0)::text AS revenue
        FROM order_items oi
        INNER JOIN orders o ON o.id = oi.order_id
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN categories c ON c.id = p.category_id
        LEFT JOIN brands b ON b.id = p.brand_id
        LEFT JOIN LATERAL (
          SELECT pi.image_url
          FROM product_images pi
          WHERE pi.product_id = p.id
          ORDER BY pi.is_primary DESC, pi.display_order ASC, pi.id ASC
          LIMIT 1
        ) img ON TRUE
        ${prodWhere}
        GROUP BY oi.product_id, COALESCE(p.slug, oi.product_slug)
        ORDER BY COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0) DESC, COALESCE(SUM(oi.quantity), 0) DESC
        LIMIT 12
        `,
        prodParams
      ),
      query<{
        category_id: number | null;
        category_name: string;
        category_slug: string | null;
        orders: string;
        units_sold: string;
        revenue: string;
      }>(
        `
        SELECT
          c.id AS category_id,
          COALESCE(c.name, 'Uncategorized') AS category_name,
          c.slug AS category_slug,
          COUNT(DISTINCT o.id)::text AS orders,
          COALESCE(SUM(oi.quantity), 0)::text AS units_sold,
          COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0)::text AS revenue
        FROM order_items oi
        INNER JOIN orders o ON o.id = oi.order_id
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN categories c ON c.id = p.category_id
        ${catWhere}
        GROUP BY c.id, c.name, c.slug
        ORDER BY COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0) DESC, COALESCE(SUM(oi.quantity), 0) DESC
        `,
        catParams
      ),
      query<{
        brand_id: number | null;
        brand_name: string;
        brand_slug: string | null;
        orders: string;
        units_sold: string;
        revenue: string;
      }>(
        `
        SELECT
          b.id AS brand_id,
          COALESCE(b.name, 'Other') AS brand_name,
          b.slug AS brand_slug,
          COUNT(DISTINCT o.id)::text AS orders,
          COALESCE(SUM(oi.quantity), 0)::text AS units_sold,
          COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0)::text AS revenue
        FROM order_items oi
        INNER JOIN orders o ON o.id = oi.order_id
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN brands b ON b.id = p.brand_id
        ${brdWhere}
        GROUP BY b.id, b.name, b.slug
        ORDER BY COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0) DESC, COALESCE(SUM(oi.quantity), 0) DESC
        `,
        brdParams
      ),
      query<{ city_area: string; orders: string; revenue: string }>(
        `
        WITH ${EFFECTIVE_ORDER_AMOUNT_CTE}
        SELECT
          COALESCE(NULLIF(TRIM(ot.city_area), ''), 'Unspecified') AS city_area,
          COUNT(*)::text AS orders,
          COALESCE(SUM(ot.effective_amount), 0)::text AS revenue
        FROM order_totals ot
        ${cityWhere}
        GROUP BY 1
        ORDER BY COALESCE(SUM(ot.effective_amount), 0) DESC, COUNT(*) DESC
        LIMIT 8
        `,
        cityParams
      ),
      query<{
        user_id: number | null;
        customer_name: string;
        mobile_number: string;
        city_area: string;
        order_count: string;
        total_spent: string;
        last_order_at: string;
      }>(
        `
        WITH ${EFFECTIVE_ORDER_AMOUNT_CTE}
        SELECT
          ot.user_id,
          MAX(ot.customer_name) AS customer_name,
          MAX(ot.mobile_number) AS mobile_number,
          MAX(ot.city_area) AS city_area,
          COUNT(*)::text AS order_count,
          COALESCE(SUM(ot.effective_amount), 0)::text AS total_spent,
          MAX(ot.created_at)::text AS last_order_at
        FROM order_totals ot
        ${custWhere}
        GROUP BY COALESCE(ot.user_id::text, LOWER(TRIM(ot.mobile_number))), ot.user_id
        ORDER BY COALESCE(SUM(ot.effective_amount), 0) DESC, COUNT(*) DESC
        LIMIT 8
        `,
        custParams
      ),
    ]);

    const s = sumRes.rows[0];
    const validOrders = Number(s?.valid_orders || 0);
    const totalRevenue = Number(s?.total_revenue || 0);
    const averageOrderValue = validOrders > 0 ? Math.round((totalRevenue / validOrders) * 100) / 100 : 0;

    let previousSummary: {
      validOrders: number;
      totalRevenue: number;
      averageOrderValue: number;
      totalUnitsSold: number;
    } | null = null;
    if (prevRes && prevRes.rows[0]) {
      const pValid = Number(prevRes.rows[0].valid_orders || 0);
      const pRev = Number(prevRes.rows[0].total_revenue || 0);
      const pUnits = Number(prevRes.rows[0].total_units || 0);
      previousSummary = {
        validOrders: pValid,
        totalRevenue: pRev,
        averageOrderValue: pValid > 0 ? Math.round((pRev / pValid) * 100) / 100 : 0,
        totalUnitsSold: pUnits,
      };
    }

    const enqByBucket = new Map<string, number>();
    for (const row of tsEnqRes.rows) {
      enqByBucket.set(row.bucket, Number(row.cnt || 0));
    }

    res.json({
      filters: {
        range: f.range,
        from: f.from,
        to: f.to,
        groupBy: f.groupBy,
        orderStatus: f.orderStatus || null,
        paymentMethod: f.paymentMethod || null,
        paymentStatus: f.paymentStatus || null,
      },
      summary: {
        totalOrders: Number(s?.total_orders || 0),
        validOrders,
        cancelledOrders: Number(s?.cancelled_orders || 0),
        deliveredOrders: Number(s?.delivered_orders || 0),
        totalRevenue,
        paidRevenue: Number(s?.paid_revenue || 0),
        codDueRevenue: Number(s?.cod_due_revenue || 0),
        pendingRevenue: Number(s?.pending_revenue || 0),
        cancelledValue: Number(s?.cancelled_value || 0),
        averageOrderValue,
        totalUnitsSold: Number(s?.total_units || 0),
        uniqueCustomers: Number(s?.unique_customers || 0),
        totalEnquiries: Number(enqRes.rows[0]?.total_enquiries || 0),
        newEnquiries: Number(enqRes.rows[0]?.new_enquiries || 0),
      },
      previousSummary,
      timeSeries: tsOrdersRes.rows.map((r) => ({
        bucket: r.bucket,
        label: formatBucketLabel(r.bucket, f.groupBy),
        orders: Number(r.orders || 0),
        revenue: Number(r.revenue || 0),
        paidRevenue: Number(r.paid_revenue || 0),
        unitsSold: Number(r.units_sold || 0),
        enquiries: enqByBucket.get(r.bucket) || 0,
      })),
      statusBreakdown: statusRes.rows.map((r) => ({
        status: r.status,
        count: Number(r.count || 0),
        revenue: Number(r.revenue || 0),
      })),
      paymentMethodBreakdown: paymentMethodRes.rows.map((r) => ({
        method: r.method,
        count: Number(r.count || 0),
        revenue: Number(r.revenue || 0),
      })),
      paymentStatusBreakdown: paymentStatusRes.rows.map((r) => ({
        status: r.status,
        count: Number(r.count || 0),
        revenue: Number(r.revenue || 0),
      })),
      topProducts: topProductsRes.rows.map((r) => ({
        productId: r.product_id,
        productName: r.product_name,
        productSlug: r.product_slug,
        sku: r.sku,
        categoryName: r.category_name,
        brandName: r.brand_name,
        imageUrl: r.image_url,
        unitsSold: Number(r.units_sold || 0),
        orderCount: Number(r.order_count || 0),
        revenue: Number(r.revenue || 0),
      })),
      categoryBreakdown: categoriesRes.rows.map((r) => ({
        categoryId: r.category_id,
        categoryName: r.category_name,
        categorySlug: r.category_slug,
        orders: Number(r.orders || 0),
        unitsSold: Number(r.units_sold || 0),
        revenue: Number(r.revenue || 0),
      })),
      brandBreakdown: brandsRes.rows.map((r) => ({
        brandId: r.brand_id,
        brandName: r.brand_name,
        brandSlug: r.brand_slug,
        orders: Number(r.orders || 0),
        unitsSold: Number(r.units_sold || 0),
        revenue: Number(r.revenue || 0),
      })),
      topCities: citiesRes.rows.map((r) => ({
        cityArea: r.city_area,
        orders: Number(r.orders || 0),
        revenue: Number(r.revenue || 0),
      })),
      topCustomers: customersRes.rows.map((r) => ({
        userId: r.user_id,
        customerName: r.customer_name,
        mobileNumber: r.mobile_number,
        cityArea: r.city_area,
        orderCount: Number(r.order_count || 0),
        totalSpent: Number(r.total_spent || 0),
        lastOrderAt: r.last_order_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/analytics/report — filterable, searchable, paginated Sales Report Ledger
adminAnalyticsRouter.get('/report', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const f = resolveAnalyticsFilters(req);
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;

    const sortColMap: Record<string, string> = {
      created_at: 'ot.created_at',
      amount: 'ot.effective_amount',
      units: 'ot.units_count',
      order_number: 'ot.order_number',
    };
    const sortBy = typeof req.query.sortBy === 'string' && sortColMap[req.query.sortBy] ? sortColMap[req.query.sortBy] : 'ot.created_at';
    const sortDir = String(req.query.sortDir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const params: unknown[] = [];
    const conditions: string[] = [];

    if (f.from) {
      params.push(f.from);
      conditions.push(`ot.created_at >= $${params.length}::date`);
    }
    if (f.to) {
      params.push(f.to);
      conditions.push(`ot.created_at < ($${params.length}::date + INTERVAL '1 day')`);
    }
    if (f.orderStatus) {
      params.push(f.orderStatus);
      conditions.push(`ot.order_status = $${params.length}`);
    }
    if (f.paymentMethod) {
      params.push(f.paymentMethod);
      conditions.push(`ot.payment_method = $${params.length}`);
    }
    if (f.paymentStatus) {
      params.push(f.paymentStatus);
      conditions.push(`ot.payment_status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(ot.order_number ILIKE $${idx} OR ot.customer_name ILIKE $${idx} OR ot.mobile_number ILIKE $${idx} OR COALESCE(ot.city_area, '') ILIKE $${idx} OR COALESCE(ot.items_summary, '') ILIKE $${idx})`
      );
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const reportCte = `
      WITH order_totals AS (
        SELECT
          o.id,
          o.order_number,
          o.user_id,
          o.customer_name,
          o.customer_email,
          o.mobile_number,
          o.city_area,
          o.payment_method,
          o.payment_status,
          o.order_status,
          o.created_at,
          COALESCE(o.subtotal_amount, SUM(oi.line_total), 0)::numeric(14,2) AS effective_amount,
          COALESCE(SUM(oi.quantity), 0)::int AS units_count,
          STRING_AGG(oi.product_name || ' ×' || oi.quantity::text, ', ' ORDER BY oi.id ASC) AS items_summary
        FROM orders o
        LEFT JOIN order_items oi ON oi.order_id = o.id
        GROUP BY o.id
      )
    `;

    const dataParams = [...params, limit, offset];
    const [totalsRes, rowsRes] = await Promise.all([
      query<{
        total_orders: string;
        valid_orders: string;
        total_revenue: string;
        total_units: string;
      }>(
        `
        ${reportCte}
        SELECT
          COUNT(*)::text AS total_orders,
          COUNT(*) FILTER (WHERE ot.order_status <> 'cancelled')::text AS valid_orders,
          COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.order_status <> 'cancelled'), 0)::text AS total_revenue,
          COALESCE(SUM(ot.units_count) FILTER (WHERE ot.order_status <> 'cancelled'), 0)::text AS total_units
        FROM order_totals ot
        ${where}
        `,
        params
      ),
      query<{
        id: number;
        order_number: string;
        customer_name: string;
        customer_email: string | null;
        mobile_number: string;
        city_area: string;
        payment_method: string;
        payment_status: string;
        order_status: string;
        effective_amount: string;
        units_count: number;
        items_summary: string | null;
        created_at: string;
      }>(
        `
        ${reportCte}
        SELECT *
        FROM order_totals ot
        ${where}
        ORDER BY ${sortBy} ${sortDir}, ot.id DESC
        LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
        `,
        dataParams
      ),
    ]);

    const t = totalsRes.rows[0];
    const totalOrders = Number(t?.total_orders || 0);

    res.json({
      items: rowsRes.rows.map((r) => ({
        id: r.id,
        orderNumber: r.order_number,
        customerName: r.customer_name,
        customerEmail: r.customer_email,
        mobileNumber: r.mobile_number,
        cityArea: r.city_area,
        paymentMethod: r.payment_method,
        paymentStatus: r.payment_status,
        orderStatus: r.order_status,
        amount: Number(r.effective_amount || 0),
        unitsCount: Number(r.units_count || 0),
        itemsSummary: r.items_summary || '',
        createdAt: r.created_at,
      })),
      totals: {
        totalOrders,
        validOrders: Number(t?.valid_orders || 0),
        totalRevenue: Number(t?.total_revenue || 0),
        totalUnits: Number(t?.total_units || 0),
      },
      pagination: {
        page,
        limit,
        total: totalOrders,
        totalPages: Math.max(1, Math.ceil(totalOrders / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/analytics/export?type=orders|products|categories|brands|daily&range=...
adminAnalyticsRouter.get('/export', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const f = resolveAnalyticsFilters(req);
    const rawType = typeof req.query.type === 'string' ? req.query.type.toLowerCase() : 'orders';
    const exportType = ['orders', 'products', 'categories', 'brands', 'daily'].includes(rawType)
      ? rawType
      : 'orders';

    const dateTag = f.from && f.to ? `${f.from}_to_${f.to}` : 'all-time';
    const filename = `auro-water-sales-${exportType}-${dateTag}.csv`;

    let lines: string[] = [];

    if (exportType === 'orders') {
      const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
      const params: unknown[] = [];
      const conditions: string[] = [];
      if (f.from) {
        params.push(f.from);
        conditions.push(`ot.created_at >= $${params.length}::date`);
      }
      if (f.to) {
        params.push(f.to);
        conditions.push(`ot.created_at < ($${params.length}::date + INTERVAL '1 day')`);
      }
      if (f.orderStatus) {
        params.push(f.orderStatus);
        conditions.push(`ot.order_status = $${params.length}`);
      }
      if (f.paymentMethod) {
        params.push(f.paymentMethod);
        conditions.push(`ot.payment_method = $${params.length}`);
      }
      if (f.paymentStatus) {
        params.push(f.paymentStatus);
        conditions.push(`ot.payment_status = $${params.length}`);
      }
      if (q) {
        params.push(`%${q}%`);
        const idx = params.length;
        conditions.push(
          `(ot.order_number ILIKE $${idx} OR ot.customer_name ILIKE $${idx} OR ot.mobile_number ILIKE $${idx} OR COALESCE(ot.city_area, '') ILIKE $${idx} OR COALESCE(ot.items_summary, '') ILIKE $${idx})`
        );
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const rowsRes = await query<{
        order_number: string;
        created_at: string;
        customer_name: string;
        customer_email: string | null;
        mobile_number: string;
        city_area: string;
        payment_method: string;
        payment_status: string;
        order_status: string;
        units_count: number;
        effective_amount: string;
        items_summary: string | null;
      }>(
        `
        WITH order_totals AS (
          SELECT
            o.id, o.order_number, o.customer_name, o.customer_email, o.mobile_number,
            o.city_area, o.payment_method, o.payment_status, o.order_status, o.created_at,
            COALESCE(o.subtotal_amount, SUM(oi.line_total), 0)::numeric(14,2) AS effective_amount,
            COALESCE(SUM(oi.quantity), 0)::int AS units_count,
            STRING_AGG(oi.product_name || ' x' || oi.quantity::text, ' | ' ORDER BY oi.id ASC) AS items_summary
          FROM orders o
          LEFT JOIN order_items oi ON oi.order_id = o.id
          GROUP BY o.id
        )
        SELECT order_number, created_at, customer_name, customer_email, mobile_number,
               city_area, payment_method, payment_status, order_status, units_count,
               effective_amount, items_summary
        FROM order_totals ot
        ${where}
        ORDER BY ot.created_at DESC
        `,
        params
      );

      lines.push(
        [
          'Order Number',
          'Date',
          'Customer Name',
          'Email',
          'Mobile',
          'City / Area',
          'Payment Method',
          'Payment Status',
          'Order Status',
          'Units',
          'Amount (INR)',
          'Items',
        ].join(',')
      );
      for (const r of rowsRes.rows) {
        lines.push(
          [
            r.order_number,
            new Date(r.created_at).toISOString().slice(0, 10),
            r.customer_name,
            r.customer_email || '',
            r.mobile_number,
            r.city_area,
            r.payment_method,
            r.payment_status,
            r.order_status,
            r.units_count,
            Number(r.effective_amount || 0).toFixed(2),
            r.items_summary || '',
          ]
            .map(csvCell)
            .join(',')
        );
      }
    } else if (exportType === 'products') {
      const params: unknown[] = [];
      const where = buildOrderWhere('o', f, params, { excludeCancelled: !f.orderStatus });
      const rowsRes = await query<{
        product_name: string;
        sku: string | null;
        category_name: string | null;
        brand_name: string | null;
        order_count: string;
        units_sold: string;
        revenue: string;
      }>(
        `
        SELECT
          MAX(COALESCE(p.name, oi.product_name)) AS product_name,
          MAX(COALESCE(oi.sku, p.sku)) AS sku,
          MAX(c.name) AS category_name,
          MAX(b.name) AS brand_name,
          COUNT(DISTINCT o.id)::text AS order_count,
          COALESCE(SUM(oi.quantity), 0)::text AS units_sold,
          COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0)::text AS revenue
        FROM order_items oi
        INNER JOIN orders o ON o.id = oi.order_id
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN categories c ON c.id = p.category_id
        LEFT JOIN brands b ON b.id = p.brand_id
        ${where}
        GROUP BY oi.product_id, COALESCE(p.slug, oi.product_slug)
        ORDER BY COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0) DESC, COALESCE(SUM(oi.quantity), 0) DESC
        `,
        params
      );
      lines.push(['Product', 'SKU', 'Category', 'Brand', 'Orders', 'Units Sold', 'Revenue (INR)'].join(','));
      for (const r of rowsRes.rows) {
        lines.push(
          [
            r.product_name,
            r.sku || '',
            r.category_name || '',
            r.brand_name || '',
            r.order_count,
            r.units_sold,
            Number(r.revenue || 0).toFixed(2),
          ]
            .map(csvCell)
            .join(',')
        );
      }
    } else if (exportType === 'categories') {
      const params: unknown[] = [];
      const where = buildOrderWhere('o', f, params, { excludeCancelled: !f.orderStatus });
      const rowsRes = await query<{
        category_name: string;
        orders: string;
        units_sold: string;
        revenue: string;
      }>(
        `
        SELECT
          COALESCE(c.name, 'Uncategorized') AS category_name,
          COUNT(DISTINCT o.id)::text AS orders,
          COALESCE(SUM(oi.quantity), 0)::text AS units_sold,
          COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0)::text AS revenue
        FROM order_items oi
        INNER JOIN orders o ON o.id = oi.order_id
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN categories c ON c.id = p.category_id
        ${where}
        GROUP BY c.id, c.name
        ORDER BY COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0) DESC, COALESCE(SUM(oi.quantity), 0) DESC
        `,
        params
      );
      lines.push(['Category', 'Orders', 'Units Sold', 'Revenue (INR)'].join(','));
      for (const r of rowsRes.rows) {
        lines.push(
          [r.category_name, r.orders, r.units_sold, Number(r.revenue || 0).toFixed(2)]
            .map(csvCell)
            .join(',')
        );
      }
    } else if (exportType === 'brands') {
      const params: unknown[] = [];
      const where = buildOrderWhere('o', f, params, { excludeCancelled: !f.orderStatus });
      const rowsRes = await query<{
        brand_name: string;
        orders: string;
        units_sold: string;
        revenue: string;
      }>(
        `
        SELECT
          COALESCE(b.name, 'Other') AS brand_name,
          COUNT(DISTINCT o.id)::text AS orders,
          COALESCE(SUM(oi.quantity), 0)::text AS units_sold,
          COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0)::text AS revenue
        FROM order_items oi
        INNER JOIN orders o ON o.id = oi.order_id
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN brands b ON b.id = p.brand_id
        ${where}
        GROUP BY b.id, b.name
        ORDER BY COALESCE(SUM(COALESCE(oi.line_total, oi.unit_price * oi.quantity, 0)), 0) DESC, COALESCE(SUM(oi.quantity), 0) DESC
        `,
        params
      );
      lines.push(['Brand', 'Orders', 'Units Sold', 'Revenue (INR)'].join(','));
      for (const r of rowsRes.rows) {
        lines.push(
          [r.brand_name, r.orders, r.units_sold, Number(r.revenue || 0).toFixed(2)]
            .map(csvCell)
            .join(',')
        );
      }
    } else {
      // daily summary
      const params: unknown[] = [];
      const where = buildOrderWhere('ot', f, params, { excludeCancelled: !f.orderStatus });
      const rowsRes = await query<{
        day: string;
        orders: string;
        units_sold: string;
        revenue: string;
        paid_revenue: string;
      }>(
        `
        WITH ${EFFECTIVE_ORDER_AMOUNT_CTE}
        SELECT
          TO_CHAR(DATE(ot.created_at), 'YYYY-MM-DD') AS day,
          COUNT(*)::text AS orders,
          COALESCE(SUM(ot.units_count), 0)::text AS units_sold,
          COALESCE(SUM(ot.effective_amount), 0)::text AS revenue,
          COALESCE(SUM(ot.effective_amount) FILTER (WHERE ot.payment_status = 'paid'), 0)::text AS paid_revenue
        FROM order_totals ot
        ${where}
        GROUP BY 1
        ORDER BY 1 DESC
        `,
        params
      );
      lines.push(['Date', 'Orders', 'Units Sold', 'Gross Revenue (INR)', 'Paid Revenue (INR)'].join(','));
      for (const r of rowsRes.rows) {
        lines.push(
          [
            r.day,
            r.orders,
            r.units_sold,
            Number(r.revenue || 0).toFixed(2),
            Number(r.paid_revenue || 0).toFixed(2),
          ]
            .map(csvCell)
            .join(',')
        );
      }
    }

    const csvContent = `\uFEFF${lines.join('\r\n')}`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(csvContent);
  } catch (err) {
    next(err);
  }
});
