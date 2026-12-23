import { Router, Request, Response, NextFunction } from 'express';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { getPool, query } from '../db/pool';
import { requireAdmin } from '../middleware/auth';
import { sanitizeMultiline, sanitizeText, slugify } from '../utils/sanitize';
import { invalidateCatalogueCache } from '../utils/catalogueCache';
import { generateSeoAeoGeoForAllProducts } from '../utils/seoGenerator';
import { adminAnalyticsRouter } from './adminAnalytics';
import {
  clearRazorpayCredentials,
  getAllSiteSettings,
  getRuntimeIntegrationStatus,
  saveRazorpayCredentials,
  saveSiteSettingsSection,
  SETTINGS_SECTIONS,
  type SettingsSectionKey,
  testRazorpayConnection,
  validateAndSanitizeSection,
} from '../services/settings';
import { sendSmtpTestEmail } from '../services/mailer';
import { notifyOrderAdminChanges, type OrderSnapshotForNotify } from '../services/notifications';
import {
  getHomepageBanners,
  heroBannersPayloadSchema,
  saveHomepageBanners,
} from '../services/banners';

export const adminRouter = Router();
adminRouter.use(requireAdmin);
adminRouter.use('/analytics', adminAnalyticsRouter);
adminRouter.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        invalidateCatalogueCache();
      }
    });
  }
  next();
});

const AVAILABILITY_VALUES = ['in_stock', 'made_to_order', 'enquire', 'out_of_stock'] as const;

const imageInputSchema = z.object({
  url: z.string().trim().min(1).max(500),
  alt: z.string().trim().max(255).optional().default(''),
  isPrimary: z.boolean().optional().default(false),
});

const specInputSchema = z.object({
  group: z.string().trim().min(1).max(100).optional().default('General'),
  key: z.string().trim().min(1).max(120),
  value: z.string().trim().min(1).max(300),
});

const faqInputSchema = z.object({
  question: z.string().trim().min(3).max(300),
  answer: z.string().trim().min(3).max(1500),
});

const variantInputSchema = z.object({
  id: z.number().int().positive().optional(),
  sku: z.string().trim().max(100).nullable().optional().default(null),
  variantName: z.string().trim().max(160).nullable().optional().default(null),
  attributes: z.record(z.string(), z.string()).optional().default({}),
  unitPrice: z.number().min(0).max(99999999).nullable().optional().default(null),
  availabilityStatus: z.enum(AVAILABILITY_VALUES).optional().default('in_stock'),
  stockQuantity: z.number().int().min(0).max(1000000).nullable().optional().default(null),
  isDefault: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
  displayOrder: z.number().int().min(0).max(10000).optional().default(0),
});

const productUpsertSchema = z.object({
  name: z.string().trim().min(2, 'Product name is required.').max(200),
  slug: z.string().trim().max(220).optional().default(''),
  sku: z.string().trim().max(100).nullable().optional().default(null),
  modelNumber: z.string().trim().max(120).nullable().optional().default(null),
  categoryId: z.number().int().positive('Please select a category.'),
  brandId: z.number().int().positive('Please select a brand.'),
  shortDescription: z.string().trim().max(320).nullable().optional().default(null),
  description: z.string().trim().max(10000).nullable().optional().default(null),
  useCases: z.array(z.string().trim().min(1).max(100)).optional().default([]),
  availabilityStatus: z.enum(AVAILABILITY_VALUES).optional().default('in_stock'),
  unitPrice: z.number().min(0).max(99999999).nullable().optional().default(null),
  warrantyDetails: z.string().trim().max(2000).nullable().optional().default(null),
  serviceDetails: z.string().trim().max(2000).nullable().optional().default(null),
  isFeatured: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
  metaTitle: z.string().trim().max(200).nullable().optional().default(null),
  metaDescription: z.string().trim().max(320).nullable().optional().default(null),
  faqItems: z.array(faqInputSchema).optional().default([]),
  geoSummary: z.string().trim().max(1000).nullable().optional().default(null),
  geoRegions: z.string().trim().max(240).nullable().optional().default(null),
  geoKeyFacts: z.array(z.string().trim().min(1).max(300)).max(15).optional().default([]),
  images: z.array(imageInputSchema).optional(),
  specifications: z.array(specInputSchema).optional(),
  variants: z.array(variantInputSchema).optional(),
});

const productQuickPatchSchema = z.object({
  isActive: z.boolean().optional(),
  isFeatured: z.boolean().optional(),
  availabilityStatus: z.enum(AVAILABILITY_VALUES).optional(),
  unitPrice: z.number().min(0).max(99999999).nullable().optional(),
});

const categorySchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().max(140).optional().default(''),
  shortDescription: z.string().trim().max(280).nullable().optional().default(null),
  description: z.string().trim().max(5000).nullable().optional().default(null),
  imageUrl: z.string().trim().max(500).nullable().optional().default(null),
  imageAlt: z.string().trim().max(255).nullable().optional().default(null),
  displayOrder: z.number().int().min(0).max(10000).optional().default(0),
});

const brandSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().max(140).optional().default(''),
  description: z.string().trim().max(5000).nullable().optional().default(null),
  logoUrl: z.string().trim().max(500).nullable().optional().default(null),
  logoAlt: z.string().trim().max(255).nullable().optional().default(null),
  websiteUrl: z.string().trim().max(500).nullable().optional().default(null),
});

function handlePgConstraintError(err: unknown, res: Response): boolean {
  const pgErr = err as { code?: string; constraint?: string; detail?: string };
  if (pgErr?.code === '23505') {
    const constraint = pgErr.constraint || '';
    if (constraint.includes('slug')) {
      res.status(409).json({ error: 'A record with this slug already exists. Please use a unique slug.' });
      return true;
    }
    if (constraint.includes('sku')) {
      res.status(409).json({ error: 'This SKU is already assigned to another product or variant.' });
      return true;
    }
    res.status(409).json({ error: 'Duplicate unique value conflict.' });
    return true;
  }
  if (pgErr?.code === '23503') {
    res.status(400).json({ error: 'Referenced category, brand, or product does not exist.' });
    return true;
  }
  return false;
}

async function replaceProductImages(
  client: PoolClient,
  productId: number,
  productName: string,
  images: Array<z.infer<typeof imageInputSchema>>
) {
  await client.query('DELETE FROM product_images WHERE product_id = $1', [productId]);
  const clean = images.filter((img) => sanitizeText(img.url).length > 0);
  if (clean.length === 0) return;

  const hasPrimary = clean.some((img) => img.isPrimary);
  await client.query(
    `
    INSERT INTO product_images (product_id, image_url, alt_text, is_primary, display_order)
    SELECT $1, u.url, u.alt, u.is_primary, u.display_order
    FROM UNNEST($2::text[], $3::text[], $4::boolean[], $5::int[]) AS u(url, alt, is_primary, display_order)
    `,
    [
      productId,
      clean.map((img) => sanitizeText(img.url)),
      clean.map((img) => sanitizeText(img.alt || productName) || productName),
      clean.map((img, i) => (hasPrimary ? Boolean(img.isPrimary) : i === 0)),
      clean.map((_, i) => i),
    ]
  );
}

async function replaceProductSpecs(
  client: PoolClient,
  productId: number,
  specs: Array<z.infer<typeof specInputSchema>>
) {
  await client.query('DELETE FROM product_specifications WHERE product_id = $1', [productId]);
  if (specs.length === 0) return;

  await client.query(
    `
    INSERT INTO product_specifications (product_id, spec_group, spec_key, spec_value, display_order)
    SELECT $1, s.grp, s.key, s.val, s.display_order
    FROM UNNEST($2::text[], $3::text[], $4::text[], $5::int[]) AS s(grp, key, val, display_order)
    `,
    [
      productId,
      specs.map((sp) => sanitizeText(sp.group || 'General')),
      specs.map((sp) => sanitizeText(sp.key)),
      specs.map((sp) => sanitizeText(sp.value)),
      specs.map((_, i) => i),
    ]
  );
}

async function replaceProductVariants(
  client: PoolClient,
  productId: number,
  variants: Array<z.infer<typeof variantInputSchema>>
) {
  const existingRes = await client.query<{ id: number }>(
    'SELECT id FROM product_variants WHERE product_id = $1',
    [productId]
  );
  const existingIds = new Set(existingRes.rows.map((r) => r.id));
  const incomingIds = new Set(variants.map((v) => v.id).filter((id): id is number => Boolean(id)));

  // Delete removed variants (order_items.variant_id has ON DELETE SET NULL)
  for (const oldId of existingIds) {
    if (!incomingIds.has(oldId)) {
      await client.query('DELETE FROM product_variants WHERE id = $1 AND product_id = $2', [
        oldId,
        productId,
      ]);
    }
  }

  const hasDefault = variants.some((v) => v.isDefault);

  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    const cleanAttrs: Record<string, string> = {};
    for (const [k, val] of Object.entries(v.attributes || {})) {
      const ck = sanitizeText(k);
      const cv = sanitizeText(val);
      if (ck && cv) cleanAttrs[ck] = cv;
    }

    const cleanSku = v.sku && sanitizeText(v.sku) ? sanitizeText(v.sku) : null;
    const cleanName = v.variantName && sanitizeText(v.variantName) ? sanitizeText(v.variantName) : null;
    const isDefault = hasDefault ? Boolean(v.isDefault) : i === 0;
    const order = v.displayOrder ?? i;

    if (v.id && existingIds.has(v.id)) {
      await client.query(
        `
        UPDATE product_variants
        SET sku = $1, variant_name = $2, attributes = $3::jsonb, unit_price = $4,
            availability_status = $5, stock_quantity = $6, is_default = $7, is_active = $8,
            display_order = $9, updated_at = NOW()
        WHERE id = $10 AND product_id = $11
        `,
        [
          cleanSku,
          cleanName,
          JSON.stringify(cleanAttrs),
          v.unitPrice ?? null,
          v.availabilityStatus || 'in_stock',
          v.stockQuantity ?? 0,
          isDefault,
          v.isActive ?? true,
          order,
          v.id,
          productId,
        ]
      );
    } else {
      await client.query(
        `
        INSERT INTO product_variants (
          product_id, sku, variant_name, attributes, unit_price,
          availability_status, stock_quantity, is_default, is_active, display_order
        )
        VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)
        `,
        [
          productId,
          cleanSku,
          cleanName,
          JSON.stringify(cleanAttrs),
          v.unitPrice ?? null,
          v.availabilityStatus || 'in_stock',
          v.stockQuantity ?? 0,
          isDefault,
          v.isActive ?? true,
          order,
        ]
      );
    }
  }
}

// GET /api/admin/overview?days=30
adminRouter.get('/overview', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawDays = Number(req.query.days);
    const days = rawDays === 7 || rawDays === 90 ? rawDays : 30;

    const [
      countsRes,
      recentOrdersRes,
      recentEnquiriesRes,
      recentProductsRes,
      activitySeriesRes,
    ] = await Promise.all([
      query<{
        total_products: string;
        active_products: string;
        total_variants: string;
        total_categories: string;
        total_brands: string;
        total_orders: string;
        pending_orders: string;
        total_revenue: string;
        total_enquiries: string;
        new_enquiries: string;
        total_b2b: string;
        total_customers: string;
        total_admins: string;
        seo_configured_products: string;
        sample_products_count: string;
      }>(`
        SELECT
          (SELECT COUNT(*) FROM products)::text AS total_products,
          (SELECT COUNT(*) FROM products WHERE is_active = TRUE)::text AS active_products,
          (SELECT COUNT(*) FROM product_variants)::text AS total_variants,
          (SELECT COUNT(*) FROM categories)::text AS total_categories,
          (SELECT COUNT(*) FROM brands)::text AS total_brands,
          (SELECT COUNT(*) FROM orders WHERE NOT (payment_method = 'razorpay' AND payment_status IN ('pending', 'failed', 'cancelled')))::text AS total_orders,
          (SELECT COUNT(*) FROM orders WHERE order_status IN ('placed', 'confirmed') AND NOT (payment_method = 'razorpay' AND payment_status IN ('pending', 'failed', 'cancelled')))::text AS pending_orders,
          (SELECT COALESCE(SUM(subtotal_amount), 0) FROM orders WHERE order_status <> 'cancelled' AND NOT (payment_method = 'razorpay' AND payment_status IN ('pending', 'failed', 'cancelled')))::text AS total_revenue,
          (SELECT COUNT(*) FROM enquiries)::text AS total_enquiries,
          (SELECT COUNT(*) FROM enquiries WHERE status = 'new')::text AS new_enquiries,
          (SELECT COUNT(*) FROM b2b_service_requests)::text AS total_b2b,
          (SELECT COUNT(*) FROM users WHERE role = 'customer')::text AS total_customers,
          (SELECT COUNT(*) FROM users WHERE role = 'admin')::text AS total_admins,
          (
            SELECT COUNT(*) FROM products
            WHERE COALESCE(NULLIF(TRIM(meta_title), ''), NULL) IS NOT NULL
               OR COALESCE(NULLIF(TRIM(meta_description), ''), NULL) IS NOT NULL
               OR COALESCE(NULLIF(TRIM(geo_summary), ''), NULL) IS NOT NULL
               OR COALESCE(NULLIF(TRIM(geo_regions), ''), NULL) IS NOT NULL
               OR jsonb_array_length(COALESCE(faq_items, '[]'::jsonb)) > 0
               OR jsonb_array_length(COALESCE(geo_key_facts, '[]'::jsonb)) > 0
          )::text AS seo_configured_products,
          (SELECT COUNT(*) FROM products WHERE is_sample = TRUE)::text AS sample_products_count
      `),
      query<{
        id: number;
        order_number: string;
        customer_name: string;
        order_status: string;
        payment_status: string;
        subtotal_amount: string | null;
        created_at: string;
      }>(`
        SELECT id, order_number, customer_name, order_status, payment_status, subtotal_amount, created_at
        FROM orders
        WHERE NOT (payment_method = 'razorpay' AND payment_status IN ('pending', 'failed', 'cancelled'))
        ORDER BY created_at DESC
        LIMIT 5
      `),
      query<{
        id: number;
        name: string;
        city_area: string;
        intended_use: string;
        product_name_snapshot: string | null;
        product_slug: string | null;
        product_image_url: string | null;
        status: string;
        created_at: string;
      }>(`
        SELECT
          e.id,
          e.name,
          e.city_area,
          e.intended_use,
          COALESCE(e.product_name_snapshot, prod.product_name) AS product_name_snapshot,
          prod.product_slug,
          prod.image_url AS product_image_url,
          e.status,
          e.created_at
        FROM enquiries e
        LEFT JOIN LATERAL (
          SELECT
            p.name AS product_name,
            p.slug AS product_slug,
            img.image_url
          FROM products p
          LEFT JOIN LATERAL (
            SELECT pi.image_url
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
        ORDER BY e.created_at DESC
        LIMIT 5
      `),
      query<{
        id: number;
        name: string;
        slug: string;
        is_active: boolean;
        is_sample: boolean;
        availability_status: string;
        updated_at: string;
        category_name: string;
        brand_name: string;
        primary_image_url: string | null;
        primary_image_alt: string | null;
      }>(`
        SELECT
          p.id,
          p.name,
          p.slug,
          p.is_active,
          p.is_sample,
          p.availability_status,
          p.updated_at,
          c.name AS category_name,
          b.name AS brand_name,
          img.image_url AS primary_image_url,
          img.alt_text AS primary_image_alt
        FROM products p
        INNER JOIN categories c ON c.id = p.category_id
        INNER JOIN brands b ON b.id = p.brand_id
        LEFT JOIN LATERAL (
          SELECT pi.image_url, pi.alt_text
          FROM product_images pi
          WHERE pi.product_id = p.id
          ORDER BY pi.is_primary DESC, pi.display_order ASC, pi.id ASC
          LIMIT 1
        ) img ON TRUE
        ORDER BY p.updated_at DESC, p.id DESC
        LIMIT 5
      `),
      query<{
        day: string;
        enquiries_count: string;
        orders_count: string;
      }>(
        `
        WITH day_series AS (
          SELECT generate_series(
            CURRENT_DATE - ($1::int - 1) * INTERVAL '1 day',
            CURRENT_DATE,
            INTERVAL '1 day'
          )::date AS day
        ),
        daily_enquiries AS (
          SELECT DATE(created_at) AS day, COUNT(*)::int AS cnt
          FROM enquiries
          WHERE created_at >= CURRENT_DATE - ($1::int - 1) * INTERVAL '1 day'
          GROUP BY DATE(created_at)
        ),
        daily_orders AS (
          SELECT DATE(created_at) AS day, COUNT(*)::int AS cnt
          FROM orders
          WHERE created_at >= CURRENT_DATE - ($1::int - 1) * INTERVAL '1 day'
            AND NOT (payment_method = 'razorpay' AND payment_status IN ('pending', 'failed', 'cancelled'))
          GROUP BY DATE(created_at)
        )
        SELECT
          TO_CHAR(ds.day, 'YYYY-MM-DD') AS day,
          COALESCE(de.cnt, 0)::text AS enquiries_count,
          COALESCE(do_tbl.cnt, 0)::text AS orders_count
        FROM day_series ds
        LEFT JOIN daily_enquiries de ON de.day = ds.day
        LEFT JOIN daily_orders do_tbl ON do_tbl.day = ds.day
        ORDER BY ds.day ASC
        `,
        [days]
      ),
    ]);

    const c = countsRes.rows[0];
    res.json({
      days,
      stats: {
        totalProducts: Number(c.total_products),
        activeProducts: Number(c.active_products),
        totalVariants: Number(c.total_variants),
        totalCategories: Number(c.total_categories),
        totalBrands: Number(c.total_brands),
        totalOrders: Number(c.total_orders),
        pendingOrders: Number(c.pending_orders),
        totalRevenue: Number(c.total_revenue),
        totalEnquiries: Number(c.total_enquiries),
        newEnquiries: Number(c.new_enquiries),
        totalB2b: Number(c.total_b2b),
        totalCustomers: Number(c.total_customers),
        totalAdmins: Number(c.total_admins),
        seoConfiguredProducts: Number(c.seo_configured_products),
        sampleProductsCount: Number(c.sample_products_count),
      },
      activitySeries: activitySeriesRes.rows.map((row) => ({
        date: row.day,
        enquiries: Number(row.enquiries_count),
        orders: Number(row.orders_count),
      })),
      recentOrders: recentOrdersRes.rows.map((o) => ({
        id: o.id,
        orderNumber: o.order_number,
        customerName: o.customer_name,
        orderStatus: o.order_status,
        paymentStatus: o.payment_status,
        subtotalAmount: o.subtotal_amount != null ? Number(o.subtotal_amount) : null,
        createdAt: o.created_at,
      })),
      recentEnquiries: recentEnquiriesRes.rows.map((e) => ({
        id: e.id,
        name: e.name,
        cityArea: e.city_area,
        intendedUse: e.intended_use,
        productName: e.product_name_snapshot,
        productSlug: e.product_slug,
        productImageUrl: e.product_image_url,
        status: e.status,
        createdAt: e.created_at,
      })),
      recentProducts: recentProductsRes.rows.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        categoryName: p.category_name,
        brandName: p.brand_name,
        imageUrl: p.primary_image_url,
        imageAlt: p.primary_image_alt || p.name,
        isActive: p.is_active,
        isSample: p.is_sample,
        availabilityStatus: p.availability_status,
        updatedAt: p.updated_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// ==================== PRODUCTS ====================

// GET /api/admin/products
adminRouter.get('/products', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const categoryId = Number(req.query.categoryId) || 0;
    const brandId = Number(req.query.brandId) || 0;
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(p.product_code ILIKE $${idx} OR p.name ILIKE $${idx} OR p.slug ILIKE $${idx} OR p.sku ILIKE $${idx} OR p.model_number ILIKE $${idx})`
      );
    }
    if (categoryId > 0) {
      params.push(categoryId);
      conditions.push(`p.category_id = $${params.length}`);
    }
    if (brandId > 0) {
      params.push(brandId);
      conditions.push(`p.brand_id = $${params.length}`);
    }
    if (status === 'active') {
      conditions.push('p.is_active = TRUE');
    } else if (status === 'inactive') {
      conditions.push('p.is_active = FALSE');
    } else if (status === 'featured') {
      conditions.push('p.is_featured = TRUE');
    }
    if (req.query.featured === 'true') {
      conditions.push('p.is_featured = TRUE');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM products p ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0]?.total || 0);

    const rowsRes = await query<{
      id: number;
      product_code: string | null;
      name: string;
      slug: string;
      sku: string | null;
      model_number: string | null;
      unit_price: string | null;
      availability_status: string;
      is_featured: boolean;
      is_active: boolean;
      is_sample: boolean;
      updated_at: string;
      category_id: number;
      category_name: string;
      brand_id: number;
      brand_name: string;
      primary_image_url: string | null;
      variant_count: string;
      spec_count: string;
    }>(
      `
      SELECT
        p.id, p.product_code, p.name, p.slug, p.sku, p.model_number, p.unit_price,
        p.availability_status, p.is_featured, p.is_active, p.is_sample, p.updated_at,
        c.id AS category_id, c.name AS category_name,
        b.id AS brand_id, b.name AS brand_name,
        img.image_url AS primary_image_url,
        (SELECT COUNT(*)::text FROM product_variants pv WHERE pv.product_id = p.id) AS variant_count,
        (SELECT COUNT(*)::text FROM product_specifications ps WHERE ps.product_id = p.id) AS spec_count
      FROM products p
      INNER JOIN categories c ON c.id = p.category_id
      INNER JOIN brands b ON b.id = p.brand_id
      LEFT JOIN LATERAL (
        SELECT pi.image_url
        FROM product_images pi
        WHERE pi.product_id = p.id
        ORDER BY pi.is_primary DESC, pi.display_order ASC, pi.id ASC
        LIMIT 1
      ) img ON TRUE
      ${whereClause}
      ORDER BY p.updated_at DESC, p.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `,
      [...params, limit, offset]
    );

    res.json({
      items: rowsRes.rows.map((r) => ({
        id: r.id,
        productCode: r.product_code,
        name: r.name,
        slug: r.slug,
        sku: r.sku,
        modelNumber: r.model_number,
        unitPrice: r.unit_price != null ? Number(r.unit_price) : null,
        availabilityStatus: r.availability_status,
        isFeatured: r.is_featured,
        isActive: r.is_active,
        isSample: r.is_sample,
        updatedAt: r.updated_at,
        category: { id: r.category_id, name: r.category_name },
        brand: { id: r.brand_id, name: r.brand_name },
        primaryImageUrl: r.primary_image_url,
        variantCount: Number(r.variant_count || 0),
        specCount: Number(r.spec_count || 0),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/products/:id
adminRouter.get('/products/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid product ID.' });
      return;
    }

    const [prodRes, imagesRes, specsRes, variantsRes] = await Promise.all([
      query<{
        id: number;
        product_code: string | null;
        name: string;
        slug: string;
        sku: string | null;
        model_number: string | null;
        category_id: number;
        category_name: string;
        category_slug: string;
        brand_id: number;
        brand_name: string;
        brand_slug: string;
        short_description: string | null;
        description: string | null;
        use_cases: string[];
        availability_status: string;
        unit_price: string | null;
        warranty_details: string | null;
        service_details: string | null;
        is_featured: boolean;
        is_active: boolean;
        is_sample: boolean;
        meta_title: string | null;
        meta_description: string | null;
        faq_items: Array<{ question: string; answer: string }> | null;
        geo_summary: string | null;
        geo_regions: string | null;
        geo_key_facts: string[] | null;
        created_at: string;
        updated_at: string;
      }>(
        `
        SELECT
          p.*,
          c.name AS category_name,
          c.slug AS category_slug,
          b.name AS brand_name,
          b.slug AS brand_slug
        FROM products p
        INNER JOIN categories c ON c.id = p.category_id
        INNER JOIN brands b ON b.id = p.brand_id
        WHERE p.id = $1
        LIMIT 1
        `,
        [id]
      ),
      query<{ id: number; image_url: string; alt_text: string; is_primary: boolean; display_order: number }>(
        'SELECT id, image_url, alt_text, is_primary, display_order FROM product_images WHERE product_id = $1 ORDER BY is_primary DESC, display_order ASC, id ASC',
        [id]
      ),
      query<{ id: number; spec_group: string; spec_key: string; spec_value: string; display_order: number }>(
        'SELECT id, spec_group, spec_key, spec_value, display_order FROM product_specifications WHERE product_id = $1 ORDER BY display_order ASC, id ASC',
        [id]
      ),
      query<{
        id: number;
        sku: string | null;
        variant_name: string | null;
        attributes: Record<string, string>;
        unit_price: string | null;
        availability_status: string;
        stock_quantity: number | null;
        is_default: boolean;
        is_active: boolean;
        display_order: number;
      }>(
        'SELECT id, sku, variant_name, attributes, unit_price, availability_status, stock_quantity, is_default, is_active, display_order FROM product_variants WHERE product_id = $1 ORDER BY is_default DESC, display_order ASC, id ASC',
        [id]
      ),
    ]);

    const p = prodRes.rows[0];
    if (!p) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    res.json({
      product: {
        id: p.id,
        productCode: p.product_code,
        name: p.name,
        slug: p.slug,
        sku: p.sku,
        modelNumber: p.model_number,
        categoryId: p.category_id,
        categoryName: p.category_name,
        categorySlug: p.category_slug,
        brandId: p.brand_id,
        brandName: p.brand_name,
        brandSlug: p.brand_slug,
        shortDescription: p.short_description,
        description: p.description,
        useCases: p.use_cases || [],
        availabilityStatus: p.availability_status,
        unitPrice: p.unit_price != null ? Number(p.unit_price) : null,
        warrantyDetails: p.warranty_details,
        serviceDetails: p.service_details,
        isFeatured: p.is_featured,
        isActive: p.is_active,
        isSample: p.is_sample,
        metaTitle: p.meta_title,
        metaDescription: p.meta_description,
        faqItems: Array.isArray(p.faq_items) ? p.faq_items : [],
        geoSummary: p.geo_summary,
        geoRegions: p.geo_regions,
        geoKeyFacts: Array.isArray(p.geo_key_facts) ? p.geo_key_facts : [],
        createdAt: p.created_at,
        updatedAt: p.updated_at,
        images: imagesRes.rows.map((img) => ({
          id: img.id,
          url: img.image_url,
          alt: img.alt_text,
          isPrimary: img.is_primary,
        })),
        specifications: specsRes.rows.map((s) => ({
          id: s.id,
          group: s.spec_group,
          key: s.spec_key,
          value: s.spec_value,
        })),
        variants: variantsRes.rows.map((v) => ({
          id: v.id,
          sku: v.sku,
          variantName: v.variant_name,
          attributes: v.attributes || {},
          unitPrice: v.unit_price != null ? Number(v.unit_price) : null,
          availabilityStatus: v.availability_status,
          stockQuantity: v.stock_quantity,
          isDefault: v.is_default,
          isActive: v.is_active,
          displayOrder: v.display_order,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/products/generate-seo
adminRouter.post(
  '/products/generate-seo',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const overwrite = Boolean(req.body?.overwrite);
      const result = await generateSeoAeoGeoForAllProducts({
        overwrite,
        pool: getPool(),
      });
      res.json({
        success: true,
        overwrite,
        ...result,
      });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/admin/products
adminRouter.post('/products', async (req: Request, res: Response, next: NextFunction) => {
  const parsed = productUpsertSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid product payload.',
      issues: parsed.error.issues,
    });
    return;
  }

  const d = parsed.data;
  const cleanName = sanitizeText(d.name);
  const cleanSlug = slugify(d.slug || cleanName);
  if (!cleanSlug) {
    res.status(400).json({ error: 'Could not derive a valid URL slug.' });
    return;
  }

  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const insertRes = await client.query<{ id: number; slug: string; product_code: string }>(
      `
      INSERT INTO products (
        name, slug, sku, model_number, category_id, brand_id,
        short_description, description, use_cases, availability_status,
        unit_price, warranty_details, service_details,
        is_featured, is_active, is_sample,
        meta_title, meta_description, faq_items,
        geo_summary, geo_regions, geo_key_facts
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, FALSE, $16, $17, $18::jsonb, $19, $20, $21::jsonb)
      RETURNING id, slug, product_code
      `,
      [
        cleanName,
        cleanSlug,
        d.sku ? sanitizeText(d.sku) : null,
        d.modelNumber ? sanitizeText(d.modelNumber) : null,
        d.categoryId,
        d.brandId,
        d.shortDescription ? sanitizeText(d.shortDescription) : null,
        d.description ? sanitizeMultiline(d.description) : null,
        d.useCases.map((u) => sanitizeText(u)).filter(Boolean),
        d.availabilityStatus,
        d.unitPrice ?? null,
        d.warrantyDetails ? sanitizeMultiline(d.warrantyDetails) : null,
        d.serviceDetails ? sanitizeMultiline(d.serviceDetails) : null,
        d.isFeatured,
        d.isActive,
        d.metaTitle ? sanitizeText(d.metaTitle) : null,
        d.metaDescription ? sanitizeText(d.metaDescription) : null,
        JSON.stringify(
          (d.faqItems || []).map((f) => ({
            question: sanitizeText(f.question),
            answer: sanitizeMultiline(f.answer),
          }))
        ),
        d.geoSummary ? sanitizeMultiline(d.geoSummary) : null,
        d.geoRegions ? sanitizeText(d.geoRegions) : null,
        JSON.stringify((d.geoKeyFacts || []).map((fact) => sanitizeText(fact)).filter(Boolean)),
      ]
    );

    const productId = insertRes.rows[0].id;
    if (d.images) {
      await replaceProductImages(client, productId, cleanName, d.images);
    }
    if (d.specifications) {
      await replaceProductSpecs(client, productId, d.specifications);
    }
    if (d.variants) {
      await replaceProductVariants(client, productId, d.variants);
    }

    await client.query('COMMIT');
    res.status(201).json({
      success: true,
      id: productId,
      productCode: insertRes.rows[0].product_code,
      slug: insertRes.rows[0].slug,
      message: 'Product created successfully.',
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (handlePgConstraintError(err, res)) return;
    next(err);
  } finally {
    client.release();
  }
});

// PATCH /api/admin/products/:id — full update or quick status/price patch
adminRouter.patch('/products/:id', async (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid product ID.' });
    return;
  }

  // Support lightweight quick patch (toggle active, featured, availability, unitPrice)
  const isFullPayload = typeof req.body?.name === 'string';
  if (!isFullPayload) {
    const quick = productQuickPatchSchema.safeParse(req.body);
    if (!quick.success) {
      res.status(400).json({ error: 'Invalid product update fields.' });
      return;
    }
    const qd = quick.data;
    const sets: string[] = ['updated_at = NOW()'];
    const vals: unknown[] = [];

    if (qd.isActive !== undefined) {
      vals.push(qd.isActive);
      sets.push(`is_active = $${vals.length}`);
    }
    if (qd.isFeatured !== undefined) {
      vals.push(qd.isFeatured);
      sets.push(`is_featured = $${vals.length}`);
    }
    if (qd.availabilityStatus !== undefined) {
      vals.push(qd.availabilityStatus);
      sets.push(`availability_status = $${vals.length}`);
    }
    if (qd.unitPrice !== undefined) {
      vals.push(qd.unitPrice);
      sets.push(`unit_price = $${vals.length}`);
    }

    if (vals.length === 0) {
      res.status(400).json({ error: 'No fields provided to update.' });
      return;
    }

    try {
      vals.push(id);
      const upd = await query<{ id: number }>(
        `UPDATE products SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id`,
        vals
      );
      if (!upd.rows[0]) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      res.json({ success: true, id, message: 'Product updated.' });
    } catch (err) {
      next(err);
    }
    return;
  }

  const parsed = productUpsertSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid product payload.',
      issues: parsed.error.issues,
    });
    return;
  }

  const d = parsed.data;
  const cleanName = sanitizeText(d.name);
  const cleanSlug = slugify(d.slug || cleanName);
  if (!cleanSlug) {
    res.status(400).json({ error: 'Could not derive a valid URL slug.' });
    return;
  }

  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const updRes = await client.query<{ id: number; slug: string }>(
      `
      UPDATE products
      SET
        name = $1,
        slug = $2,
        sku = $3,
        model_number = $4,
        category_id = $5,
        brand_id = $6,
        short_description = $7,
        description = $8,
        use_cases = $9,
        availability_status = $10,
        unit_price = $11,
        warranty_details = $12,
        service_details = $13,
        is_featured = $14,
        is_active = $15,
        meta_title = $16,
        meta_description = $17,
        faq_items = $18::jsonb,
        geo_summary = $19,
        geo_regions = $20,
        geo_key_facts = $21::jsonb,
        updated_at = NOW()
      WHERE id = $22
      RETURNING id, slug
      `,
      [
        cleanName,
        cleanSlug,
        d.sku ? sanitizeText(d.sku) : null,
        d.modelNumber ? sanitizeText(d.modelNumber) : null,
        d.categoryId,
        d.brandId,
        d.shortDescription ? sanitizeText(d.shortDescription) : null,
        d.description ? sanitizeMultiline(d.description) : null,
        d.useCases.map((u) => sanitizeText(u)).filter(Boolean),
        d.availabilityStatus,
        d.unitPrice ?? null,
        d.warrantyDetails ? sanitizeMultiline(d.warrantyDetails) : null,
        d.serviceDetails ? sanitizeMultiline(d.serviceDetails) : null,
        d.isFeatured,
        d.isActive,
        d.metaTitle ? sanitizeText(d.metaTitle) : null,
        d.metaDescription ? sanitizeText(d.metaDescription) : null,
        JSON.stringify(
          (d.faqItems || []).map((f) => ({
            question: sanitizeText(f.question),
            answer: sanitizeMultiline(f.answer),
          }))
        ),
        d.geoSummary ? sanitizeMultiline(d.geoSummary) : null,
        d.geoRegions ? sanitizeText(d.geoRegions) : null,
        JSON.stringify((d.geoKeyFacts || []).map((fact) => sanitizeText(fact)).filter(Boolean)),
        id,
      ]
    );

    if (!updRes.rows[0]) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    if (d.images) {
      await replaceProductImages(client, id, cleanName, d.images);
    }
    if (d.specifications) {
      await replaceProductSpecs(client, id, d.specifications);
    }
    if (d.variants) {
      await replaceProductVariants(client, id, d.variants);
    }

    await client.query('COMMIT');
    res.json({
      success: true,
      id,
      slug: updRes.rows[0].slug,
      message: 'Product updated successfully.',
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (handlePgConstraintError(err, res)) return;
    next(err);
  } finally {
    client.release();
  }
});

// DELETE /api/admin/products/:id (?hard=true deletes row, otherwise archives)
adminRouter.delete('/products/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid product ID.' });
      return;
    }
    const hard = req.query.hard === 'true';

    const result = hard
      ? await query<{ id: number }>('DELETE FROM products WHERE id = $1 RETURNING id', [id])
      : await query<{ id: number }>(
          'UPDATE products SET is_active = FALSE, updated_at = NOW() WHERE id = $1 RETURNING id',
          [id]
        );

    if (!result.rows[0]) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    res.json({
      success: true,
      message: hard ? 'Product permanently deleted.' : 'Product archived (hidden from storefront).',
    });
  } catch (err) {
    next(err);
  }
});

// ==================== VARIANTS ====================

// GET /api/admin/variants — list all product variants across the catalogue
adminRouter.get('/variants', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const productId = Number(req.query.productId) || 0;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(COALESCE(pv.variant_name, '') ILIKE $${idx} OR COALESCE(pv.sku, '') ILIKE $${idx} OR pv.attributes::text ILIKE $${idx} OR p.name ILIKE $${idx} OR p.slug ILIKE $${idx})`
      );
    }
    if (productId > 0) {
      params.push(productId);
      conditions.push(`pv.product_id = $${params.length}`);
    }
    if (status === 'active') {
      conditions.push('pv.is_active = TRUE');
    } else if (status === 'inactive') {
      conditions.push('pv.is_active = FALSE');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query<{ total: string }>(
      `
      SELECT COUNT(*)::text AS total
      FROM product_variants pv
      INNER JOIN products p ON p.id = pv.product_id
      ${whereClause}
      `,
      params
    );
    const total = Number(countRes.rows[0]?.total || 0);

    const rowsRes = await query<{
      id: number;
      product_id: number;
      product_name: string;
      product_slug: string;
      category_name: string;
      brand_name: string;
      sku: string | null;
      variant_name: string | null;
      attributes: Record<string, string>;
      unit_price: string | null;
      availability_status: string;
      stock_quantity: number | null;
      is_default: boolean;
      is_active: boolean;
      display_order: number;
      updated_at: string;
    }>(
      `
      SELECT
        pv.id, pv.product_id, p.name AS product_name, p.slug AS product_slug,
        c.name AS category_name, b.name AS brand_name,
        pv.sku, pv.variant_name, pv.attributes, pv.unit_price,
        pv.availability_status, pv.stock_quantity, pv.is_default, pv.is_active,
        pv.display_order, pv.updated_at
      FROM product_variants pv
      INNER JOIN products p ON p.id = pv.product_id
      INNER JOIN categories c ON c.id = p.category_id
      INNER JOIN brands b ON b.id = p.brand_id
      ${whereClause}
      ORDER BY p.name ASC, pv.is_default DESC, pv.display_order ASC, pv.id ASC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `,
      [...params, limit, offset]
    );

    res.json({
      items: rowsRes.rows.map((v) => ({
        id: v.id,
        productId: v.product_id,
        productName: v.product_name,
        productSlug: v.product_slug,
        categoryName: v.category_name,
        brandName: v.brand_name,
        sku: v.sku,
        variantName: v.variant_name,
        attributes: v.attributes || {},
        unitPrice: v.unit_price != null ? Number(v.unit_price) : null,
        availabilityStatus: v.availability_status,
        stockQuantity: v.stock_quantity,
        isDefault: v.is_default,
        isActive: v.is_active,
        displayOrder: v.display_order,
        updatedAt: v.updated_at,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/products/:productId/variants
adminRouter.get('/products/:productId/variants', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const productId = Number(req.params.productId);
    if (!Number.isInteger(productId) || productId <= 0) {
      res.status(400).json({ error: 'Invalid product ID.' });
      return;
    }

    const result = await query<{
      id: number;
      product_id: number;
      sku: string | null;
      variant_name: string | null;
      attributes: Record<string, string>;
      unit_price: string | null;
      availability_status: string;
      stock_quantity: number | null;
      is_default: boolean;
      is_active: boolean;
      display_order: number;
      created_at: string;
      updated_at: string;
    }>(
      `
      SELECT id, product_id, sku, variant_name, attributes, unit_price,
             availability_status, stock_quantity, is_default, is_active, display_order,
             created_at, updated_at
      FROM product_variants
      WHERE product_id = $1
      ORDER BY is_default DESC, display_order ASC, id ASC
      `,
      [productId]
    );

    res.json({
      items: result.rows.map((v) => ({
        id: v.id,
        productId: v.product_id,
        sku: v.sku,
        variantName: v.variant_name,
        attributes: v.attributes || {},
        unitPrice: v.unit_price != null ? Number(v.unit_price) : null,
        availabilityStatus: v.availability_status,
        stockQuantity: v.stock_quantity,
        isDefault: v.is_default,
        isActive: v.is_active,
        displayOrder: v.display_order,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/products/:productId/variants
adminRouter.post('/products/:productId/variants', async (req: Request, res: Response, next: NextFunction) => {
  const productId = Number(req.params.productId);
  if (!Number.isInteger(productId) || productId <= 0) {
    res.status(400).json({ error: 'Invalid product ID.' });
    return;
  }

  const parsed = variantInputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid variant data.' });
    return;
  }

  const d = parsed.data;
  const cleanAttrs: Record<string, string> = {};
  for (const [k, val] of Object.entries(d.attributes || {})) {
    const ck = sanitizeText(k);
    const cv = sanitizeText(val);
    if (ck && cv) cleanAttrs[ck] = cv;
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (d.isDefault) {
      await client.query('UPDATE product_variants SET is_default = FALSE WHERE product_id = $1', [productId]);
    }

    const ins = await client.query<{ id: number }>(
      `
      INSERT INTO product_variants (
        product_id, sku, variant_name, attributes, unit_price,
        availability_status, stock_quantity, is_default, is_active, display_order
      )
      VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)
      RETURNING id
      `,
      [
        productId,
        d.sku ? sanitizeText(d.sku) : null,
        d.variantName ? sanitizeText(d.variantName) : null,
        JSON.stringify(cleanAttrs),
        d.unitPrice ?? null,
        d.availabilityStatus,
        d.stockQuantity ?? 0,
        d.isDefault,
        d.isActive,
        d.displayOrder,
      ]
    );

    await client.query('COMMIT');
    res.status(201).json({ success: true, id: ins.rows[0].id, message: 'Variant created.' });
  } catch (err) {
    await client.query('ROLLBACK');
    if (handlePgConstraintError(err, res)) return;
    next(err);
  } finally {
    client.release();
  }
});

// GET /api/admin/variants/:id — load single variant details for edit form
adminRouter.get('/variants/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid variant ID.' });
      return;
    }

    const result = await query<{
      id: number;
      product_id: number;
      product_name: string;
      product_slug: string;
      category_name: string;
      brand_name: string;
      sku: string | null;
      variant_name: string | null;
      attributes: Record<string, string>;
      unit_price: string | null;
      availability_status: string;
      stock_quantity: number | null;
      is_default: boolean;
      is_active: boolean;
      display_order: number;
      updated_at: string;
    }>(
      `
      SELECT
        pv.id, pv.product_id, p.name AS product_name, p.slug AS product_slug,
        c.name AS category_name, b.name AS brand_name,
        pv.sku, pv.variant_name, pv.attributes, pv.unit_price,
        pv.availability_status, pv.stock_quantity, pv.is_default, pv.is_active,
        pv.display_order, pv.updated_at
      FROM product_variants pv
      JOIN products p ON p.id = pv.product_id
      JOIN categories c ON c.id = p.category_id
      JOIN brands b ON b.id = p.brand_id
      WHERE pv.id = $1
      LIMIT 1
      `,
      [id]
    );

    const v = result.rows[0];
    if (!v) {
      res.status(404).json({ error: 'Variant not found.' });
      return;
    }

    res.json({
      item: {
        id: v.id,
        productId: v.product_id,
        productName: v.product_name,
        productSlug: v.product_slug,
        categoryName: v.category_name,
        brandName: v.brand_name,
        sku: v.sku,
        variantName: v.variant_name,
        attributes: v.attributes || {},
        unitPrice: v.unit_price != null ? Number(v.unit_price) : null,
        availabilityStatus: v.availability_status,
        stockQuantity: v.stock_quantity,
        isDefault: v.is_default,
        isActive: v.is_active,
        displayOrder: v.display_order,
        updatedAt: v.updated_at,
      },
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/variants/:id
adminRouter.patch('/variants/:id', async (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid variant ID.' });
    return;
  }

  const parsed = variantInputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid variant data.' });
    return;
  }

  const d = parsed.data;
  const cleanAttrs: Record<string, string> = {};
  for (const [k, val] of Object.entries(d.attributes || {})) {
    const ck = sanitizeText(k);
    const cv = sanitizeText(val);
    if (ck && cv) cleanAttrs[ck] = cv;
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query<{ product_id: number }>(
      'SELECT product_id FROM product_variants WHERE id = $1 LIMIT 1',
      [id]
    );
    if (!existing.rows[0]) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Variant not found.' });
      return;
    }

    if (d.isDefault) {
      await client.query(
        'UPDATE product_variants SET is_default = FALSE WHERE product_id = $1 AND id <> $2',
        [existing.rows[0].product_id, id]
      );
    }

    await client.query(
      `
      UPDATE product_variants
      SET sku = $1, variant_name = $2, attributes = $3::jsonb, unit_price = $4,
          availability_status = $5, stock_quantity = $6, is_default = $7, is_active = $8,
          display_order = $9, updated_at = NOW()
      WHERE id = $10
      `,
      [
        d.sku ? sanitizeText(d.sku) : null,
        d.variantName ? sanitizeText(d.variantName) : null,
        JSON.stringify(cleanAttrs),
        d.unitPrice ?? null,
        d.availabilityStatus,
        d.stockQuantity ?? 0,
        d.isDefault,
        d.isActive,
        d.displayOrder,
        id,
      ]
    );

    await client.query('COMMIT');
    res.json({ success: true, id, message: 'Variant updated.' });
  } catch (err) {
    await client.query('ROLLBACK');
    if (handlePgConstraintError(err, res)) return;
    next(err);
  } finally {
    client.release();
  }
});

// DELETE /api/admin/variants/:id
adminRouter.delete('/variants/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid variant ID.' });
      return;
    }
    const del = await query<{ id: number }>(
      'DELETE FROM product_variants WHERE id = $1 RETURNING id',
      [id]
    );
    if (!del.rows[0]) {
      res.status(404).json({ error: 'Variant not found.' });
      return;
    }
    res.json({ success: true, message: 'Variant deleted.' });
  } catch (err) {
    next(err);
  }
});

// ==================== CATEGORIES ====================

adminRouter.get('/categories', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await query<{
      id: number;
      name: string;
      slug: string;
      short_description: string | null;
      description: string | null;
      image_url: string | null;
      image_alt: string | null;
      display_order: number;
      product_count: string;
    }>(`
      SELECT c.id, c.name, c.slug, c.short_description, c.description, c.image_url, c.image_alt, c.display_order,
             COUNT(p.id)::text AS product_count
      FROM categories c
      LEFT JOIN products p ON p.category_id = c.id
      GROUP BY c.id
      ORDER BY c.display_order ASC, c.name ASC
    `);

    res.json({
      items: result.rows.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        shortDescription: r.short_description,
        description: r.description,
        imageUrl: r.image_url,
        imageAlt: r.image_alt,
        displayOrder: r.display_order,
        productCount: Number(r.product_count || 0),
      })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/categories', async (req: Request, res: Response, next: NextFunction) => {
  const parsed = categorySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid category payload.' });
    return;
  }
  const d = parsed.data;
  const cleanName = sanitizeText(d.name);
  const cleanSlug = slugify(d.slug || cleanName);

  try {
    const ins = await query<{ id: number; slug: string }>(
      `
      INSERT INTO categories (name, slug, short_description, description, image_url, image_alt, display_order, is_sample)
      VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE)
      RETURNING id, slug
      `,
      [
        cleanName,
        cleanSlug,
        d.shortDescription ? sanitizeText(d.shortDescription) : null,
        d.description ? sanitizeMultiline(d.description) : null,
        d.imageUrl ? sanitizeText(d.imageUrl) : null,
        d.imageAlt ? sanitizeText(d.imageAlt) : cleanName,
        d.displayOrder,
      ]
    );
    res.status(201).json({ success: true, id: ins.rows[0].id, slug: ins.rows[0].slug });
  } catch (err) {
    if (handlePgConstraintError(err, res)) return;
    next(err);
  }
});

adminRouter.patch('/categories/:id', async (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid category ID.' });
    return;
  }
  const parsed = categorySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid category payload.' });
    return;
  }
  const d = parsed.data;
  const cleanName = sanitizeText(d.name);
  const cleanSlug = slugify(d.slug || cleanName);

  try {
    const upd = await query<{ id: number }>(
      `
      UPDATE categories
      SET name = $1, slug = $2, short_description = $3, description = $4,
          image_url = $5, image_alt = $6, display_order = $7, updated_at = NOW()
      WHERE id = $8
      RETURNING id
      `,
      [
        cleanName,
        cleanSlug,
        d.shortDescription ? sanitizeText(d.shortDescription) : null,
        d.description ? sanitizeMultiline(d.description) : null,
        d.imageUrl ? sanitizeText(d.imageUrl) : null,
        d.imageAlt ? sanitizeText(d.imageAlt) : cleanName,
        d.displayOrder,
        id,
      ]
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    if (handlePgConstraintError(err, res)) return;
    next(err);
  }
});

adminRouter.delete('/categories/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid category ID.' });
      return;
    }
    const prodCount = await query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM products WHERE category_id = $1',
      [id]
    );
    if (Number(prodCount.rows[0]?.count || 0) > 0) {
      res.status(409).json({
        error: 'Cannot delete this category because products are still assigned to it. Reassign or delete those products first.',
      });
      return;
    }
    const del = await query<{ id: number }>('DELETE FROM categories WHERE id = $1 RETURNING id', [id]);
    if (!del.rows[0]) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

// ==================== BRANDS ====================

adminRouter.get('/brands', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await query<{
      id: number;
      name: string;
      slug: string;
      description: string | null;
      logo_url: string | null;
      logo_alt: string | null;
      website_url: string | null;
      product_count: string;
    }>(`
      SELECT b.id, b.name, b.slug, b.description, b.logo_url, b.logo_alt, b.website_url,
             COUNT(p.id)::text AS product_count
      FROM brands b
      LEFT JOIN products p ON p.brand_id = b.id
      GROUP BY b.id
      ORDER BY b.name ASC
    `);

    res.json({
      items: result.rows.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        description: r.description,
        logoUrl: r.logo_url,
        logoAlt: r.logo_alt,
        websiteUrl: r.website_url,
        productCount: Number(r.product_count || 0),
      })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/brands', async (req: Request, res: Response, next: NextFunction) => {
  const parsed = brandSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid brand payload.' });
    return;
  }
  const d = parsed.data;
  const cleanName = sanitizeText(d.name);
  const cleanSlug = slugify(d.slug || cleanName);

  try {
    const ins = await query<{ id: number; slug: string }>(
      `
      INSERT INTO brands (name, slug, description, logo_url, logo_alt, website_url, is_sample)
      VALUES ($1, $2, $3, $4, $5, $6, FALSE)
      RETURNING id, slug
      `,
      [
        cleanName,
        cleanSlug,
        d.description ? sanitizeMultiline(d.description) : null,
        d.logoUrl ? sanitizeText(d.logoUrl) : null,
        d.logoAlt ? sanitizeText(d.logoAlt) : cleanName,
        d.websiteUrl ? sanitizeText(d.websiteUrl) : null,
      ]
    );
    res.status(201).json({ success: true, id: ins.rows[0].id, slug: ins.rows[0].slug });
  } catch (err) {
    if (handlePgConstraintError(err, res)) return;
    next(err);
  }
});

adminRouter.patch('/brands/:id', async (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid brand ID.' });
    return;
  }
  const parsed = brandSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid brand payload.' });
    return;
  }
  const d = parsed.data;
  const cleanName = sanitizeText(d.name);
  const cleanSlug = slugify(d.slug || cleanName);

  try {
    const upd = await query<{ id: number }>(
      `
      UPDATE brands
      SET name = $1, slug = $2, description = $3, logo_url = $4, logo_alt = $5, website_url = $6, updated_at = NOW()
      WHERE id = $7
      RETURNING id
      `,
      [
        cleanName,
        cleanSlug,
        d.description ? sanitizeMultiline(d.description) : null,
        d.logoUrl ? sanitizeText(d.logoUrl) : null,
        d.logoAlt ? sanitizeText(d.logoAlt) : cleanName,
        d.websiteUrl ? sanitizeText(d.websiteUrl) : null,
        id,
      ]
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Brand not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    if (handlePgConstraintError(err, res)) return;
    next(err);
  }
});

adminRouter.delete('/brands/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid brand ID.' });
      return;
    }
    const prodCount = await query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM products WHERE brand_id = $1',
      [id]
    );
    if (Number(prodCount.rows[0]?.count || 0) > 0) {
      res.status(409).json({
        error: 'Cannot delete this brand because products are still assigned to it.',
      });
      return;
    }
    const del = await query<{ id: number }>('DELETE FROM brands WHERE id = $1 RETURNING id', [id]);
    if (!del.rows[0]) {
      res.status(404).json({ error: 'Brand not found.' });
      return;
    }
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

// ==================== ORDERS ====================

adminRouter.get('/orders', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const paymentStatus = typeof req.query.paymentStatus === 'string' ? req.query.paymentStatus : '';
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status) {
      params.push(status);
      conditions.push(`o.order_status = $${params.length}`);
    }
    if (paymentStatus) {
      params.push(paymentStatus);
      conditions.push(`o.payment_status = $${params.length}`);
    } else {
      conditions.push(`NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))`);
    }
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(o.order_number ILIKE $${idx} OR o.customer_name ILIKE $${idx} OR o.mobile_number ILIKE $${idx} OR o.city_area ILIKE $${idx})`
      );
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rowsRes = await query<{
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
      razorpay_order_id: string | null;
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
      item_count: string;
      items_preview: Array<{
        productName: string;
        variantLabel: string | null;
        sku: string | null;
        quantity: number;
      }> | null;
    }>(
      `
      SELECT
        o.id, o.order_number, o.user_id, o.customer_name, o.customer_email, o.mobile_number,
        o.shipping_address, o.city_area, o.pincode, o.company_name, o.gst_number,
        o.payment_method, o.payment_status, o.order_status, o.subtotal_amount, o.currency, o.notes,
        o.courier_name, o.tracking_number, o.dispatch_notes,
        o.confirmed_at, o.dispatched_at, o.delivered_at, o.cancelled_at, o.created_at,
        COALESCE(SUM(oi.quantity), 0)::text AS item_count,
        COALESCE(
          JSON_AGG(
            JSON_BUILD_OBJECT(
              'productName', oi.product_name,
              'variantLabel', oi.variant_label,
              'sku', oi.sku,
              'quantity', oi.quantity
            )
            ORDER BY oi.id ASC
          ) FILTER (WHERE oi.id IS NOT NULL),
          '[]'::json
        ) AS items_preview
      FROM orders o
      LEFT JOIN order_items oi ON oi.order_id = o.id
      ${where}
      GROUP BY o.id
      ORDER BY o.created_at DESC
      LIMIT 100
      `,
      params
    );

    res.json({
      items: rowsRes.rows.map((o) => ({
        id: o.id,
        orderNumber: o.order_number,
        userId: o.user_id,
        customerName: o.customer_name,
        customerEmail: o.customer_email,
        mobileNumber: o.mobile_number,
        shippingAddress: o.shipping_address,
        cityArea: o.city_area,
        pincode: o.pincode,
        companyName: o.company_name,
        gstNumber: o.gst_number,
        paymentMethod: o.payment_method,
        paymentStatus: o.payment_status,
        orderStatus: o.order_status,
        subtotalAmount: o.subtotal_amount != null ? Number(o.subtotal_amount) : null,
        currency: o.currency,
        notes: o.notes,
        courierName: o.courier_name,
        trackingNumber: o.tracking_number,
        dispatchNotes: o.dispatch_notes,
        confirmedAt: o.confirmed_at,
        dispatchedAt: o.dispatched_at,
        deliveredAt: o.delivered_at,
        cancelledAt: o.cancelled_at,
        itemCount: Number(o.item_count || 0),
        itemsPreview: Array.isArray(o.items_preview) ? o.items_preview : [],
        createdAt: o.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/orders/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid order ID.' });
      return;
    }

    const orderRes = await query<{
      id: number;
      order_number: string;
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
      razorpay_order_id: string | null;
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
    }>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [id]);

    const o = orderRes.rows[0];
    if (!o) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    const itemsRes = await query<{
      id: number;
      product_id: number | null;
      variant_id: number | null;
      variant_label: string | null;
      product_slug: string;
      resolved_slug: string;
      product_name: string;
      sku: string | null;
      quantity: number;
      unit_price: string | null;
      line_total: string | null;
      product_image_url: string | null;
      product_image_alt: string | null;
    }>(
      `
      SELECT
        oi.*,
        COALESCE(p.slug, oi.product_slug) AS resolved_slug,
        pi.image_url AS product_image_url,
        pi.alt_text AS product_image_alt
      FROM order_items oi
      LEFT JOIN products p
        ON (oi.product_id IS NOT NULL AND p.id = oi.product_id)
        OR (oi.product_id IS NULL AND p.slug = oi.product_slug)
      LEFT JOIN LATERAL (
        SELECT image_url, alt_text
        FROM product_images
        WHERE product_id = p.id
        ORDER BY is_primary DESC, display_order ASC, id ASC
        LIMIT 1
      ) pi ON true
      WHERE oi.order_id = $1
      ORDER BY oi.id ASC
      `,
      [id]
    );

    res.json({
      order: {
        id: o.id,
        orderNumber: o.order_number,
        customerName: o.customer_name,
        customerEmail: o.customer_email,
        mobileNumber: o.mobile_number,
        shippingAddress: o.shipping_address,
        cityArea: o.city_area,
        pincode: o.pincode,
        companyName: o.company_name,
        gstNumber: o.gst_number,
        paymentMethod: o.payment_method,
        paymentStatus: o.payment_status,
        orderStatus: o.order_status,
        subtotalAmount: o.subtotal_amount != null ? Number(o.subtotal_amount) : null,
        currency: o.currency,
        notes: o.notes,
        razorpayOrderId: o.razorpay_order_id,
        razorpayPaymentId: o.razorpay_payment_id,
        paidAt: o.paid_at,
        courierName: o.courier_name,
        trackingNumber: o.tracking_number,
        dispatchNotes: o.dispatch_notes,
        confirmedAt: o.confirmed_at,
        dispatchedAt: o.dispatched_at,
        deliveredAt: o.delivered_at,
        cancelledAt: o.cancelled_at,
        createdAt: o.created_at,
        items: itemsRes.rows.map((it) => ({
          id: it.id,
          productId: it.product_id,
          variantId: it.variant_id,
          variantLabel: it.variant_label,
          productSlug: it.resolved_slug,
          productName: it.product_name,
          productImageUrl: it.product_image_url,
          productImageAlt: it.product_image_alt || it.product_name,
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

const orderPatchSchema = z.object({
  orderStatus: z.enum(['placed', 'confirmed', 'dispatched', 'delivered', 'cancelled']).optional(),
  paymentStatus: z.enum(['pending', 'cod_due', 'paid', 'failed', 'cancelled']).optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  courierName: z.string().trim().max(120).nullable().optional(),
  trackingNumber: z.string().trim().max(120).nullable().optional(),
  dispatchNotes: z.string().trim().max(1000).nullable().optional(),
});

adminRouter.patch('/orders/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid order ID.' });
      return;
    }
    const parsed = orderPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid order dispatch or status values.' });
      return;
    }
    const d = parsed.data;
    const sets: string[] = ['updated_at = NOW()'];
    const vals: unknown[] = [];

    if (d.orderStatus !== undefined) {
      vals.push(d.orderStatus);
      sets.push(`order_status = $${vals.length}`);
      if (d.orderStatus === 'confirmed') {
        sets.push('confirmed_at = COALESCE(confirmed_at, NOW())');
      } else if (d.orderStatus === 'dispatched') {
        sets.push('confirmed_at = COALESCE(confirmed_at, NOW())');
        sets.push('dispatched_at = COALESCE(dispatched_at, NOW())');
      } else if (d.orderStatus === 'delivered') {
        sets.push('confirmed_at = COALESCE(confirmed_at, NOW())');
        sets.push('dispatched_at = COALESCE(dispatched_at, NOW())');
        sets.push('delivered_at = COALESCE(delivered_at, NOW())');
      } else if (d.orderStatus === 'cancelled') {
        sets.push('cancelled_at = COALESCE(cancelled_at, NOW())');
      }
    }
    if (d.paymentStatus !== undefined) {
      vals.push(d.paymentStatus);
      sets.push(`payment_status = $${vals.length}`);
      if (d.paymentStatus === 'paid') {
        sets.push('paid_at = COALESCE(paid_at, NOW())');
      }
    }
    if (d.notes !== undefined) {
      vals.push(d.notes ? sanitizeMultiline(d.notes) : null);
      sets.push(`notes = $${vals.length}`);
    }
    if (d.courierName !== undefined) {
      vals.push(d.courierName ? sanitizeText(d.courierName) : null);
      sets.push(`courier_name = $${vals.length}`);
    }
    if (d.trackingNumber !== undefined) {
      vals.push(d.trackingNumber ? sanitizeText(d.trackingNumber) : null);
      sets.push(`tracking_number = $${vals.length}`);
    }
    if (d.dispatchNotes !== undefined) {
      vals.push(d.dispatchNotes ? sanitizeMultiline(d.dispatchNotes) : null);
      sets.push(`dispatch_notes = $${vals.length}`);
    }

    if (vals.length === 0) {
      res.status(400).json({ error: 'No fields provided to update.' });
      return;
    }

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const prevRes = await client.query<OrderSnapshotForNotify>(
        `SELECT id, user_id, customer_email, customer_name, order_number,
                order_status, payment_status, courier_name, tracking_number,
                dispatch_notes, subtotal_amount
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [id]
      );
      const prevRow = prevRes.rows[0];
      if (!prevRow) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'Order not found.' });
        return;
      }

      vals.push(id);
      const upd = await client.query<{
        id: number;
        order_status: string;
        payment_status: string;
        notes: string | null;
        courier_name: string | null;
        tracking_number: string | null;
        dispatch_notes: string | null;
        confirmed_at: string | null;
        dispatched_at: string | null;
        delivered_at: string | null;
        cancelled_at: string | null;
        paid_at: string | null;
      }>(
        `UPDATE orders SET ${sets.join(', ')} WHERE id = $${vals.length}
         RETURNING id, order_status, payment_status, notes, courier_name, tracking_number,
                   dispatch_notes, confirmed_at, dispatched_at, delivered_at, cancelled_at, paid_at`,
        vals
      );
      const row = upd.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'Order not found.' });
        return;
      }

      await client.query('COMMIT');

      void notifyOrderAdminChanges(prevRow, {
        order_status: row.order_status,
        payment_status: row.payment_status,
        courier_name: row.courier_name,
        tracking_number: row.tracking_number,
        dispatch_notes: row.dispatch_notes,
      });

      res.json({
        success: true,
        id: row.id,
        order: {
          orderStatus: row.order_status,
          paymentStatus: row.payment_status,
          notes: row.notes,
          courierName: row.courier_name,
          trackingNumber: row.tracking_number,
          dispatchNotes: row.dispatch_notes,
          confirmedAt: row.confirmed_at,
          dispatchedAt: row.dispatched_at,
          deliveredAt: row.delivered_at,
          cancelledAt: row.cancelled_at,
          paidAt: row.paid_at,
        },
      });
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// ==================== ENQUIRIES & B2B ====================

adminRouter.get('/enquiries', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status) {
      params.push(status);
      conditions.push(`e.status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(e.name ILIKE $${idx} OR e.mobile_number ILIKE $${idx} OR e.city_area ILIKE $${idx} OR COALESCE(e.product_name_snapshot, '') ILIKE $${idx} OR COALESCE(e.message, '') ILIKE $${idx})`
      );
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await query<{
      id: number;
      name: string;
      mobile_number: string;
      city_area: string;
      intended_use: string;
      product_id: number | null;
      product_name_snapshot: string | null;
      message: string | null;
      source_page: string | null;
      status: string;
      created_at: string;
      resolved_product_id: number | null;
      product_slug: string | null;
      product_image_url: string | null;
      product_image_alt: string | null;
      product_category_name: string | null;
      product_category_slug: string | null;
      product_brand_name: string | null;
      product_sku: string | null;
      product_model_number: string | null;
      product_unit_price: string | null;
      product_availability_status: string | null;
      product_short_description: string | null;
    }>(
      `
      SELECT
        e.id,
        e.name,
        e.mobile_number,
        e.city_area,
        e.intended_use,
        e.product_id,
        COALESCE(e.product_name_snapshot, prod.product_name) AS product_name_snapshot,
        e.message,
        e.source_page,
        e.status,
        e.created_at,
        prod.product_id AS resolved_product_id,
        prod.product_slug,
        prod.image_url AS product_image_url,
        prod.image_alt AS product_image_alt,
        prod.category_name AS product_category_name,
        prod.category_slug AS product_category_slug,
        prod.brand_name AS product_brand_name,
        prod.sku AS product_sku,
        prod.model_number AS product_model_number,
        prod.unit_price AS product_unit_price,
        prod.availability_status AS product_availability_status,
        prod.short_description AS product_short_description
      FROM enquiries e
      LEFT JOIN LATERAL (
        SELECT
          p.id AS product_id,
          p.name AS product_name,
          p.slug AS product_slug,
          p.sku,
          p.model_number,
          p.unit_price,
          p.availability_status,
          p.short_description,
          c.name AS category_name,
          c.slug AS category_slug,
          b.name AS brand_name,
          img.image_url,
          img.image_alt
        FROM products p
        INNER JOIN categories c ON c.id = p.category_id
        INNER JOIN brands b ON b.id = p.brand_id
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
      ${where}
      ORDER BY e.created_at DESC
      LIMIT 150
      `,
      params
    );

    res.json({
      items: result.rows.map((e) => ({
        id: e.id,
        name: e.name,
        mobileNumber: e.mobile_number,
        cityArea: e.city_area,
        intendedUse: e.intended_use,
        productId: e.product_id ?? e.resolved_product_id,
        productName: e.product_name_snapshot,
        productSlug: e.product_slug,
        productImageUrl: e.product_image_url,
        productImageAlt: e.product_image_alt,
        productCategoryName: e.product_category_name,
        productCategorySlug: e.product_category_slug,
        productBrandName: e.product_brand_name,
        productSku: e.product_sku,
        productModelNumber: e.product_model_number,
        productUnitPrice: e.product_unit_price != null ? Number(e.product_unit_price) : null,
        productAvailabilityStatus: e.product_availability_status,
        productShortDescription: e.product_short_description,
        message: e.message,
        sourcePage: e.source_page,
        status: e.status,
        createdAt: e.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/enquiries/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid enquiry ID.' });
      return;
    }

    const result = await query<{
      id: number;
      name: string;
      mobile_number: string;
      city_area: string;
      intended_use: string;
      product_id: number | null;
      product_name_snapshot: string | null;
      message: string | null;
      source_page: string | null;
      status: string;
      created_at: string;
      resolved_product_id: number | null;
      product_slug: string | null;
      product_image_url: string | null;
      product_image_alt: string | null;
      product_category_name: string | null;
      product_category_slug: string | null;
      product_brand_name: string | null;
      product_sku: string | null;
      product_model_number: string | null;
      product_unit_price: string | null;
      product_availability_status: string | null;
      product_short_description: string | null;
    }>(
      `
      SELECT
        e.id,
        e.name,
        e.mobile_number,
        e.city_area,
        e.intended_use,
        e.product_id,
        COALESCE(e.product_name_snapshot, prod.product_name) AS product_name_snapshot,
        e.message,
        e.source_page,
        e.status,
        e.created_at,
        prod.product_id AS resolved_product_id,
        prod.product_slug,
        prod.image_url AS product_image_url,
        prod.image_alt AS product_image_alt,
        prod.category_name AS product_category_name,
        prod.category_slug AS product_category_slug,
        prod.brand_name AS product_brand_name,
        prod.sku AS product_sku,
        prod.model_number AS product_model_number,
        prod.unit_price AS product_unit_price,
        prod.availability_status AS product_availability_status,
        prod.short_description AS product_short_description
      FROM enquiries e
      LEFT JOIN LATERAL (
        SELECT
          p.id AS product_id,
          p.name AS product_name,
          p.slug AS product_slug,
          p.sku,
          p.model_number,
          p.unit_price,
          p.availability_status,
          p.short_description,
          c.name AS category_name,
          c.slug AS category_slug,
          b.name AS brand_name,
          img.image_url,
          img.image_alt
        FROM products p
        INNER JOIN categories c ON c.id = p.category_id
        INNER JOIN brands b ON b.id = p.brand_id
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
      WHERE e.id = $1
      LIMIT 1
      `,
      [id]
    );

    const e = result.rows[0];
    if (!e) {
      res.status(404).json({ error: 'Enquiry not found.' });
      return;
    }

    res.json({
      enquiry: {
        id: e.id,
        name: e.name,
        mobileNumber: e.mobile_number,
        cityArea: e.city_area,
        intendedUse: e.intended_use,
        productId: e.product_id ?? e.resolved_product_id,
        productName: e.product_name_snapshot,
        productSlug: e.product_slug,
        productImageUrl: e.product_image_url,
        productImageAlt: e.product_image_alt,
        productCategoryName: e.product_category_name,
        productCategorySlug: e.product_category_slug,
        productBrandName: e.product_brand_name,
        productSku: e.product_sku,
        productModelNumber: e.product_model_number,
        productUnitPrice: e.product_unit_price != null ? Number(e.product_unit_price) : null,
        productAvailabilityStatus: e.product_availability_status,
        productShortDescription: e.product_short_description,
        message: e.message,
        sourcePage: e.source_page,
        status: e.status,
        createdAt: e.created_at,
      },
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/enquiries/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    const status = String(req.body?.status || '');
    if (!['new', 'contacted', 'qualified', 'closed'].includes(status)) {
      res.status(400).json({ error: 'Invalid enquiry status.' });
      return;
    }
    const upd = await query<{ id: number }>(
      'UPDATE enquiries SET status = $1 WHERE id = $2 RETURNING id',
      [status, id]
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Enquiry not found.' });
      return;
    }
    res.json({ success: true, id, status });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/enquiries/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid enquiry ID.' });
      return;
    }
    const del = await query<{ id: number }>('DELETE FROM enquiries WHERE id = $1 RETURNING id', [id]);
    if (!del.rows[0]) {
      res.status(404).json({ error: 'Enquiry not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/b2b-requests', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(company_name ILIKE $${idx} OR contact_name ILIKE $${idx} OR mobile_number ILIKE $${idx} OR email ILIKE $${idx} OR city_area ILIKE $${idx})`
      );
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await query<{
      id: number;
      company_name: string;
      contact_name: string;
      mobile_number: string;
      email: string;
      city_area: string;
      gst_number: string | null;
      service_type: string;
      capacity_requirement: string | null;
      message: string | null;
      status: string;
      created_at: string;
    }>(`SELECT * FROM b2b_service_requests ${where} ORDER BY created_at DESC LIMIT 150`, params);

    res.json({
      items: result.rows.map((r) => ({
        id: r.id,
        companyName: r.company_name,
        contactName: r.contact_name,
        mobileNumber: r.mobile_number,
        email: r.email,
        cityArea: r.city_area,
        gstNumber: r.gst_number,
        serviceType: r.service_type,
        capacityRequirement: r.capacity_requirement,
        message: r.message,
        status: r.status,
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/b2b-requests/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    const status = String(req.body?.status || '');
    if (!['new', 'in_review', 'quoted', 'closed'].includes(status)) {
      res.status(400).json({ error: 'Invalid B2B request status.' });
      return;
    }
    const upd = await query<{ id: number }>(
      'UPDATE b2b_service_requests SET status = $1 WHERE id = $2 RETURNING id',
      [status, id]
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'B2B request not found.' });
      return;
    }
    res.json({ success: true, id, status });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/b2b-requests/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid B2B request ID.' });
      return;
    }
    const del = await query<{ id: number }>(
      'DELETE FROM b2b_service_requests WHERE id = $1 RETURNING id',
      [id]
    );
    if (!del.rows[0]) {
      res.status(404).json({ error: 'B2B request not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});

// ==================== USERS ====================

function maskEmailAddress(email: string): string {
  const parts = email.split('@');
  if (parts.length !== 2) return '***';
  const [local, domain] = parts;
  if (local.length <= 2) {
    return `${local[0] || '*'}***@${domain}`;
  }
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}

function maskPhoneNumber(phone: string): string {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length <= 4) return '••••';
  const last4 = digits.slice(-4);
  const maskedDigits = '•'.repeat(Math.max(4, digits.length - 4));
  if (trimmed.startsWith('+')) {
    const ccMatch = trimmed.match(/^(\+\d{1,3})\s*/);
    if (ccMatch && digits.length > ccMatch[1].length - 1 + 4) {
      const restLen = digits.length - (ccMatch[1].length - 1) - 4;
      return `${ccMatch[1]} ${'•'.repeat(Math.max(4, restLen))}${last4}`;
    }
  }
  return `${maskedDigits}${last4}`;
}

adminRouter.get('/users', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const roleFilter = typeof req.query.role === 'string' ? req.query.role : '';
    const accountTypeFilter = typeof req.query.accountType === 'string' ? req.query.accountType : '';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(u.full_name ILIKE $${idx} OR u.email ILIKE $${idx} OR u.mobile_number ILIKE $${idx} OR COALESCE(u.company_name, '') ILIKE $${idx})`
      );
    }
    if (roleFilter === 'customer' || roleFilter === 'admin') {
      params.push(roleFilter);
      conditions.push(`u.role = $${params.length}`);
    }
    if (accountTypeFilter === 'individual' || accountTypeFilter === 'b2b') {
      params.push(accountTypeFilter);
      conditions.push(`u.account_type = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM users u ${where}`,
      params
    );
    const total = Number(countRes.rows[0]?.total || 0);

    const result = await query<{
      id: number;
      full_name: string;
      email: string;
      mobile_number: string;
      role: 'customer' | 'admin';
      account_type: 'individual' | 'b2b';
      company_name: string | null;
      city_area: string | null;
      is_active: boolean;
      created_at: string;
      order_count: string;
    }>(
      `
      SELECT u.id, u.full_name, u.email, u.mobile_number, u.role, u.account_type,
             u.company_name, u.city_area, u.is_active, u.created_at,
             COUNT(o.id)::text AS order_count
      FROM users u
      LEFT JOIN orders o
        ON o.user_id = u.id
        AND NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))
      ${where}
      GROUP BY u.id
      ORDER BY u.created_at DESC, u.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `,
      [...params, limit, offset]
    );

    res.json({
      items: result.rows.map((u) => ({
        id: u.id,
        fullName: u.full_name,
        email: maskEmailAddress(u.email),
        mobileNumber: maskPhoneNumber(u.mobile_number),
        role: u.role,
        accountType: u.account_type,
        companyName: u.company_name,
        cityArea: u.city_area,
        isActive: u.is_active,
        orderCount: Number(u.order_count || 0),
        createdAt: u.created_at,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/users/:id
adminRouter.get('/users/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid customer ID.' });
      return;
    }

    const userRes = await query<{
      id: number;
      full_name: string;
      email: string;
      mobile_number: string;
      role: 'customer' | 'admin';
      account_type: 'individual' | 'b2b';
      company_name: string | null;
      gst_number: string | null;
      city_area: string | null;
      is_active: boolean;
      created_at: string;
      updated_at: string;
    }>(
      `
      SELECT id, full_name, email, mobile_number, role, account_type,
             company_name, gst_number, city_area, is_active, created_at, updated_at
      FROM users
      WHERE id = $1
      LIMIT 1
      `,
      [id]
    );

    const u = userRes.rows[0];
    if (!u) {
      res.status(404).json({ error: 'Customer account not found.' });
      return;
    }

    const [ordersRes, addressesRes, enquiriesRes, b2bRes] = await Promise.all([
      query<{
        id: number;
        order_number: string;
        order_status: string;
        payment_method: string;
        payment_status: string;
        subtotal_amount: string | null;
        currency: string;
        city_area: string;
        pincode: string;
        created_at: string;
        item_count: string;
        items_preview: Array<{
          productName: string;
          productSlug: string;
          variantLabel: string | null;
          sku: string | null;
          quantity: number;
          unitPrice: number | null;
          lineTotal: number | null;
        }>;
      }>(
        `
        SELECT
          o.id,
          o.order_number,
          o.order_status,
          o.payment_method,
          o.payment_status,
          o.subtotal_amount,
          o.currency,
          o.city_area,
          o.pincode,
          o.created_at,
          COALESCE(SUM(oi.quantity), 0)::text AS item_count,
          COALESCE(
            JSON_AGG(
              JSON_BUILD_OBJECT(
                'productName', oi.product_name,
                'productSlug', oi.product_slug,
                'variantLabel', oi.variant_label,
                'sku', oi.sku,
                'quantity', oi.quantity,
                'unitPrice', oi.unit_price,
                'lineTotal', oi.line_total
              )
              ORDER BY oi.id ASC
            ) FILTER (WHERE oi.id IS NOT NULL),
            '[]'::json
          ) AS items_preview
        FROM orders o
        LEFT JOIN order_items oi ON oi.order_id = o.id
        WHERE o.user_id = $1
          AND NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))
        GROUP BY o.id
        ORDER BY o.created_at DESC, o.id DESC
        LIMIT 50
        `,
        [id]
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
        LIMIT 30
        `,
        [id]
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
        ORDER BY created_at DESC, id DESC
        LIMIT 30
        `,
        [id]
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
        ORDER BY created_at DESC, id DESC
        LIMIT 30
        `,
        [id]
      ),
    ]);

    const orders = ordersRes.rows.map((o) => {
      const itemsPreview = Array.isArray(o.items_preview) ? o.items_preview : [];
      const computedSubtotal = itemsPreview.reduce(
        (sum, it) =>
          sum +
          (it.lineTotal != null
            ? Number(it.lineTotal)
            : it.unitPrice != null
              ? Number(it.unitPrice) * Number(it.quantity || 1)
              : 0),
        0
      );
      const amount =
        o.subtotal_amount != null
          ? Number(o.subtotal_amount)
          : computedSubtotal > 0
            ? computedSubtotal
            : null;

      return {
        id: o.id,
        orderNumber: o.order_number,
        orderStatus: o.order_status,
        paymentMethod: o.payment_method,
        paymentStatus: o.payment_status,
        subtotalAmount: amount,
        currency: o.currency,
        cityArea: o.city_area,
        pincode: o.pincode,
        itemCount: Number(o.item_count || 0),
        itemsPreview: itemsPreview.map((it) => ({
          productName: it.productName,
          productSlug: it.productSlug,
          variantLabel: it.variantLabel ?? null,
          sku: it.sku ?? null,
          quantity: Number(it.quantity || 1),
          unitPrice: it.unitPrice != null ? Number(it.unitPrice) : null,
          lineTotal: it.lineTotal != null ? Number(it.lineTotal) : null,
        })),
        createdAt: o.created_at,
      };
    });

    const totalSpent = orders.reduce(
      (sum, o) =>
        o.orderStatus !== 'cancelled' && o.subtotalAmount != null ? sum + o.subtotalAmount : sum,
      0
    );

    res.json({
      customer: {
        id: u.id,
        fullName: u.full_name,
        email: u.email,
        maskedEmail: maskEmailAddress(u.email),
        mobileNumber: u.mobile_number,
        maskedMobileNumber: maskPhoneNumber(u.mobile_number),
        role: u.role,
        accountType: u.account_type,
        companyName: u.company_name,
        gstNumber: u.gst_number,
        cityArea: u.city_area,
        isActive: u.is_active,
        createdAt: u.created_at,
        updatedAt: u.updated_at,
        stats: {
          orderCount: orders.length,
          totalSpent,
          addressCount: addressesRes.rows.length,
          enquiryCount: enquiriesRes.rows.length,
          b2bRequestCount: b2bRes.rows.length,
        },
        orders,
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
        enquiries: enquiriesRes.rows.map((e) => ({
          id: e.id,
          productName: e.product_name_snapshot,
          intendedUse: e.intended_use,
          cityArea: e.city_area,
          status: e.status,
          message: e.message,
          createdAt: e.created_at,
        })),
        b2bRequests: b2bRes.rows.map((b) => ({
          id: b.id,
          companyName: b.company_name,
          serviceType: b.service_type,
          capacityRequirement: b.capacity_requirement,
          status: b.status,
          createdAt: b.created_at,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

const userPatchSchema = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  cityArea: z.string().trim().max(140).nullable().optional(),
  companyName: z.string().trim().max(160).nullable().optional(),
  gstNumber: z.string().trim().max(30).nullable().optional(),
  role: z.enum(['customer', 'admin']).optional(),
  accountType: z.enum(['individual', 'b2b']).optional(),
  isActive: z.boolean().optional(),
});

adminRouter.patch('/users/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }

    const parsed = userPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid user update fields.' });
      return;
    }
    const d = parsed.data;

    // Guard against removing the last active admin or locking oneself out
    if (d.role === 'customer' || d.isActive === false) {
      const targetRes = await query<{ role: string; is_active: boolean }>(
        'SELECT role, is_active FROM users WHERE id = $1 LIMIT 1',
        [id]
      );
      const target = targetRes.rows[0];
      if (!target) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      if (target.role === 'admin' && target.is_active) {
        const adminCountRes = await query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM users WHERE role = 'admin' AND is_active = TRUE"
        );
        if (Number(adminCountRes.rows[0]?.count || 0) <= 1) {
          res.status(400).json({
            error: 'Cannot demote or deactivate the only active administrator account.',
          });
          return;
        }
      }
    }

    const sets: string[] = ['updated_at = NOW()'];
    const vals: unknown[] = [];
    if (d.fullName !== undefined) {
      vals.push(sanitizeText(d.fullName));
      sets.push(`full_name = $${vals.length}`);
    }
    if (d.cityArea !== undefined) {
      vals.push(d.cityArea ? sanitizeText(d.cityArea) : null);
      sets.push(`city_area = $${vals.length}`);
    }
    if (d.companyName !== undefined) {
      vals.push(d.companyName ? sanitizeText(d.companyName) : null);
      sets.push(`company_name = $${vals.length}`);
    }
    if (d.gstNumber !== undefined) {
      vals.push(d.gstNumber ? sanitizeText(d.gstNumber) : null);
      sets.push(`gst_number = $${vals.length}`);
    }
    if (d.role !== undefined) {
      vals.push(d.role);
      sets.push(`role = $${vals.length}`);
    }
    if (d.accountType !== undefined) {
      vals.push(d.accountType);
      sets.push(`account_type = $${vals.length}`);
    }
    if (d.isActive !== undefined) {
      vals.push(d.isActive);
      sets.push(`is_active = $${vals.length}`);
    }

    if (vals.length === 0) {
      res.status(400).json({ error: 'No fields provided to update.' });
      return;
    }

    vals.push(id);
    const upd = await query<{ id: number }>(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id`,
      vals
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});

// ==================== PERSISTENT ADMIN SETTINGS ====================

adminRouter.get('/settings', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const payload = await getAllSiteSettings();
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/settings/razorpay/test', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const keyId = typeof req.body?.keyId === 'string' ? req.body.keyId : undefined;
    const keySecret = typeof req.body?.keySecret === 'string' ? req.body.keySecret : undefined;
    const result = await testRazorpayConnection({ keyId, keySecret });
    if (!result.ok) {
      res.status(400).json({
        success: false,
        mode: result.mode,
        maskedKeyId: result.maskedKeyId,
        source: result.source,
        error: result.message,
      });
      return;
    }
    res.json({
      success: true,
      mode: result.mode,
      maskedKeyId: result.maskedKeyId,
      source: result.source,
      message: result.message,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/settings/razorpay', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const keyId = typeof req.body?.keyId === 'string' ? req.body.keyId : '';
    const keySecret = typeof req.body?.keySecret === 'string' ? req.body.keySecret : undefined;
    const runtime = await saveRazorpayCredentials(keyId, keySecret, req.authUser!.id);
    res.json({
      success: true,
      runtime,
      message: 'Razorpay credentials updated successfully.',
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('Razorpay Key ID') || err.message.includes('Razorpay Key Secret'))
    ) {
      res.status(400).json({ error: err.message });
      return;
    }
    next(err);
  }
});

adminRouter.delete('/settings/razorpay', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const runtime = await clearRazorpayCredentials(req.authUser!.id);
    res.json({
      success: true,
      runtime,
      message: 'Custom Razorpay credentials cleared. Reverted to server environment variables.',
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/settings/:section', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawSection = String(req.params.section || '').trim();
    if (!SETTINGS_SECTIONS.includes(rawSection as SettingsSectionKey)) {
      res.status(400).json({ error: 'Unknown settings section.' });
      return;
    }
    const section = rawSection as SettingsSectionKey;
    const validated = validateAndSanitizeSection(section, req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error, fieldErrors: validated.fieldErrors });
      return;
    }

    const saved = await saveSiteSettingsSection(section, validated.data, req.authUser!.id);
    const runtime = await getRuntimeIntegrationStatus();
    res.json({
      success: true,
      section: saved.section,
      settings: saved.settings,
      meta: saved.meta,
      runtime,
      message: 'Settings saved successfully.',
    });
  } catch (err) {
    next(err);
  }
});

// ==================== PRODUCT REVIEWS & TESTIMONIALS ====================

const adminCreateReviewSchema = z.object({
  productId: z.number().int().positive(),
  reviewerName: z.string().trim().min(2).max(120),
  reviewerLocation: z.string().trim().max(120).nullable().optional().default(null),
  rating: z.number().int().min(1).max(5),
  title: z.string().trim().max(160).nullable().optional().default(null),
  comment: z.string().trim().min(5).max(2000),
  status: z.enum(['pending', 'approved', 'rejected']).optional().default('approved'),
  isTestimonial: z.boolean().optional().default(false),
  isVerifiedPurchase: z.boolean().optional().default(false),
  adminNote: z.string().trim().max(500).nullable().optional().default(null),
});

const adminPatchReviewSchema = z.object({
  reviewerName: z.string().trim().min(2).max(120).optional(),
  reviewerLocation: z.string().trim().max(120).nullable().optional(),
  rating: z.number().int().min(1).max(5).optional(),
  title: z.string().trim().max(160).nullable().optional(),
  comment: z.string().trim().min(5).max(2000).optional(),
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  isTestimonial: z.boolean().optional(),
  isVerifiedPurchase: z.boolean().optional(),
  adminNote: z.string().trim().max(500).nullable().optional(),
});

adminRouter.get('/reviews', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const testimonial = typeof req.query.testimonial === 'string' ? req.query.testimonial.trim() : '';
    const productId = Number(req.query.productId || 0);
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status && ['pending', 'approved', 'rejected'].includes(status)) {
      params.push(status);
      conditions.push(`r.status = $${params.length}`);
    }
    if (testimonial === 'true') {
      conditions.push(`r.is_testimonial = TRUE`);
    }
    if (Number.isInteger(productId) && productId > 0) {
      params.push(productId);
      conditions.push(`r.product_id = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(r.reviewer_name ILIKE $${idx} OR COALESCE(r.reviewer_location, '') ILIKE $${idx} OR COALESCE(r.title, '') ILIKE $${idx} OR r.comment ILIKE $${idx} OR p.name ILIKE $${idx})`
      );
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [listRes, statsRes] = await Promise.all([
      query<{
        id: string;
        product_id: number;
        product_name: string;
        product_slug: string;
        product_image_url: string | null;
        reviewer_name: string;
        reviewer_location: string | null;
        rating: number;
        title: string | null;
        comment: string;
        status: string;
        is_testimonial: boolean;
        is_verified_purchase: boolean;
        admin_note: string | null;
        created_at: string;
      }>(
        `
        SELECT
          r.id::text,
          r.product_id,
          p.name AS product_name,
          p.slug AS product_slug,
          pi.image_url AS product_image_url,
          r.reviewer_name,
          r.reviewer_location,
          r.rating,
          r.title,
          r.comment,
          r.status,
          r.is_testimonial,
          r.is_verified_purchase,
          r.admin_note,
          r.created_at
        FROM product_reviews r
        INNER JOIN products p ON p.id = r.product_id
        LEFT JOIN LATERAL (
          SELECT image_url
          FROM product_images
          WHERE product_id = p.id
          ORDER BY is_primary DESC, display_order ASC, id ASC
          LIMIT 1
        ) pi ON TRUE
        ${where}
        ORDER BY
          CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END ASC,
          r.created_at DESC,
          r.id DESC
        LIMIT 200
        `,
        params
      ),
      query<{
        total: string;
        pending: string;
        approved: string;
        rejected: string;
        testimonials: string;
      }>(
        `
        SELECT
          COUNT(*)::text AS total,
          COUNT(*) FILTER (WHERE status = 'pending')::text AS pending,
          COUNT(*) FILTER (WHERE status = 'approved')::text AS approved,
          COUNT(*) FILTER (WHERE status = 'rejected')::text AS rejected,
          COUNT(*) FILTER (WHERE is_testimonial = TRUE AND status = 'approved')::text AS testimonials
        FROM product_reviews
        `
      ),
    ]);

    const s = statsRes.rows[0];
    res.json({
      stats: {
        total: Number(s?.total || 0),
        pending: Number(s?.pending || 0),
        approved: Number(s?.approved || 0),
        rejected: Number(s?.rejected || 0),
        testimonials: Number(s?.testimonials || 0),
      },
      items: listRes.rows.map((r) => ({
        id: Number(r.id),
        productId: r.product_id,
        productName: r.product_name,
        productSlug: r.product_slug,
        productImageUrl: r.product_image_url,
        reviewerName: r.reviewer_name,
        reviewerLocation: r.reviewer_location,
        rating: Number(r.rating),
        title: r.title,
        comment: r.comment,
        status: r.status,
        isTestimonial: r.is_testimonial,
        isVerifiedPurchase: r.is_verified_purchase,
        adminNote: r.admin_note,
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/reviews', async (req: Request, res: Response, next: NextFunction) => {
  const parsed = adminCreateReviewSchema.safeParse({
    ...req.body,
    productId: Number(req.body?.productId),
    rating: Number(req.body?.rating),
  });
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid review payload.' });
    return;
  }

  const d = parsed.data;
  try {
    const prodCheck = await query<{ id: number }>('SELECT id FROM products WHERE id = $1 LIMIT 1', [
      d.productId,
    ]);
    if (!prodCheck.rows[0]) {
      res.status(404).json({ error: 'Selected product was not found.' });
      return;
    }

    const ins = await query<{ id: string }>(
      `
      INSERT INTO product_reviews (
        product_id, reviewer_name, reviewer_location, rating, title, comment,
        status, is_testimonial, is_verified_purchase, admin_note
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING id::text
      `,
      [
        d.productId,
        sanitizeText(d.reviewerName),
        d.reviewerLocation ? sanitizeText(d.reviewerLocation) : null,
        d.rating,
        d.title ? sanitizeText(d.title) : null,
        sanitizeMultiline(d.comment),
        d.status,
        d.isTestimonial,
        d.isVerifiedPurchase,
        d.adminNote ? sanitizeMultiline(d.adminNote) : null,
      ]
    );

    res.status(201).json({ success: true, id: Number(ins.rows[0].id) });
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/reviews/:id', async (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid review ID.' });
    return;
  }

  const rawBody = { ...req.body };
  if (rawBody.rating !== undefined) rawBody.rating = Number(rawBody.rating);
  const parsed = adminPatchReviewSchema.safeParse(rawBody);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid review update payload.' });
    return;
  }

  const d = parsed.data;
  const sets: string[] = ['updated_at = NOW()'];
  const vals: unknown[] = [];

  if (d.reviewerName !== undefined) {
    vals.push(sanitizeText(d.reviewerName));
    sets.push(`reviewer_name = $${vals.length}`);
  }
  if (d.reviewerLocation !== undefined) {
    vals.push(d.reviewerLocation ? sanitizeText(d.reviewerLocation) : null);
    sets.push(`reviewer_location = $${vals.length}`);
  }
  if (d.rating !== undefined) {
    vals.push(d.rating);
    sets.push(`rating = $${vals.length}`);
  }
  if (d.title !== undefined) {
    vals.push(d.title ? sanitizeText(d.title) : null);
    sets.push(`title = $${vals.length}`);
  }
  if (d.comment !== undefined) {
    vals.push(sanitizeMultiline(d.comment));
    sets.push(`comment = $${vals.length}`);
  }
  if (d.status !== undefined) {
    vals.push(d.status);
    sets.push(`status = $${vals.length}`);
  }
  if (d.isTestimonial !== undefined) {
    vals.push(d.isTestimonial);
    sets.push(`is_testimonial = $${vals.length}`);
  }
  if (d.isVerifiedPurchase !== undefined) {
    vals.push(d.isVerifiedPurchase);
    sets.push(`is_verified_purchase = $${vals.length}`);
  }
  if (d.adminNote !== undefined) {
    vals.push(d.adminNote ? sanitizeMultiline(d.adminNote) : null);
    sets.push(`admin_note = $${vals.length}`);
  }

  if (vals.length === 0) {
    res.status(400).json({ error: 'No fields provided to update.' });
    return;
  }

  try {
    vals.push(id);
    const upd = await query<{ id: string }>(
      `UPDATE product_reviews SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id::text`,
      vals
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Review not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/reviews/:id', async (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid review ID.' });
    return;
  }
  try {
    const del = await query<{ id: string }>(
      'DELETE FROM product_reviews WHERE id = $1 RETURNING id::text',
      [id]
    );
    if (!del.rows[0]) {
      res.status(404).json({ error: 'Review not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});

// ==================== COUPONS & DISCOUNTS ====================

const couponAdminSchema = z.object({
  code: z
    .string()
    .trim()
    .min(2, 'Coupon code must be at least 2 characters.')
    .max(40)
    .transform((v) => v.toUpperCase().replace(/[^A-Z0-9_-]/g, '')),
  description: z.string().trim().max(240).nullable().optional().default(null),
  discountType: z.enum(['percentage', 'fixed']),
  discountValue: z.number().positive('Discount value must be greater than zero.'),
  minOrderAmount: z.number().min(0).optional().default(0),
  maxDiscountAmount: z.number().positive().nullable().optional().default(null),
  usageLimit: z.number().int().positive().nullable().optional().default(null),
  perUserLimit: z.number().int().positive().nullable().optional().default(null),
  categoryId: z.number().int().positive().nullable().optional().default(null),
  productId: z.number().int().positive().nullable().optional().default(null),
  startsAt: z.string().trim().nullable().optional().default(null),
  expiresAt: z.string().trim().nullable().optional().default(null),
  isActive: z.boolean().optional().default(true),
});

async function resolveCouponScope(
  categoryId: number | null | undefined,
  productId: number | null | undefined
): Promise<{ categoryId: number | null; productId: number | null; error?: string }> {
  const cleanCatId = categoryId != null && categoryId > 0 ? categoryId : null;
  const cleanProdId = productId != null && productId > 0 ? productId : null;

  if (cleanProdId != null) {
    const pRes = await query<{ id: number; category_id: number }>(
      'SELECT id, category_id FROM products WHERE id = $1 LIMIT 1',
      [cleanProdId]
    );
    const prod = pRes.rows[0];
    if (!prod) {
      return { categoryId: null, productId: null, error: 'Selected product was not found.' };
    }
    const prodCatId = Number(prod.category_id);
    if (cleanCatId != null && cleanCatId !== prodCatId) {
      return {
        categoryId: null,
        productId: null,
        error: 'Selected product does not belong to the selected category.',
      };
    }
    return { categoryId: prodCatId, productId: Number(prod.id) };
  }

  if (cleanCatId != null) {
    const cRes = await query<{ id: number }>(
      'SELECT id FROM categories WHERE id = $1 LIMIT 1',
      [cleanCatId]
    );
    if (!cRes.rows[0]) {
      return { categoryId: null, productId: null, error: 'Selected category was not found.' };
    }
    return { categoryId: Number(cRes.rows[0].id), productId: null };
  }

  return { categoryId: null, productId: null };
}

function parseOptionalIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

adminRouter.get('/coupons', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (status === 'active') {
      conditions.push(`cp.is_active = TRUE AND (cp.expires_at IS NULL OR cp.expires_at >= NOW())`);
    } else if (status === 'inactive') {
      conditions.push(`cp.is_active = FALSE`);
    } else if (status === 'expired') {
      conditions.push(`cp.expires_at IS NOT NULL AND cp.expires_at < NOW()`);
    }
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(cp.code ILIKE $${idx} OR COALESCE(cp.description, '') ILIKE $${idx} OR COALESCE(c.name, '') ILIKE $${idx} OR COALESCE(p.name, '') ILIKE $${idx})`
      );
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [listRes, statsRes] = await Promise.all([
      query<{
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
        category_name: string | null;
        product_id: number | null;
        product_name: string | null;
        starts_at: string | null;
        expires_at: string | null;
        is_active: boolean;
        created_at: string;
        updated_at: string;
      }>(
        `
        SELECT cp.id::text, cp.code, cp.description, cp.discount_type, cp.discount_value,
               cp.min_order_amount, cp.max_discount_amount, cp.usage_limit, cp.used_count,
               cp.per_user_limit, cp.category_id, c.name AS category_name,
               cp.product_id, p.name AS product_name,
               cp.starts_at, cp.expires_at, cp.is_active, cp.created_at, cp.updated_at
        FROM coupons cp
        LEFT JOIN categories c ON c.id = cp.category_id
        LEFT JOIN products p ON p.id = cp.product_id
        ${where}
        ORDER BY cp.created_at DESC, cp.id DESC
        LIMIT 200
        `,
        params
      ),
      query<{
        total: string;
        active: string;
        expired: string;
        total_redemptions: string;
      }>(
        `
        SELECT
          COUNT(*)::text AS total,
          COUNT(*) FILTER (WHERE is_active = TRUE AND (expires_at IS NULL OR expires_at >= NOW()))::text AS active,
          COUNT(*) FILTER (WHERE expires_at IS NOT NULL AND expires_at < NOW())::text AS expired,
          COALESCE(SUM(used_count), 0)::text AS total_redemptions
        FROM coupons
        `
      ),
    ]);

    const s = statsRes.rows[0];
    res.json({
      stats: {
        total: Number(s?.total || 0),
        active: Number(s?.active || 0),
        expired: Number(s?.expired || 0),
        totalRedemptions: Number(s?.total_redemptions || 0),
      },
      items: listRes.rows.map((c) => ({
        id: Number(c.id),
        code: c.code,
        description: c.description,
        discountType: c.discount_type,
        discountValue: Number(c.discount_value),
        minOrderAmount: Number(c.min_order_amount || 0),
        maxDiscountAmount: c.max_discount_amount != null ? Number(c.max_discount_amount) : null,
        usageLimit: c.usage_limit,
        usedCount: Number(c.used_count || 0),
        perUserLimit: c.per_user_limit,
        categoryId: c.category_id != null ? Number(c.category_id) : null,
        categoryName: c.category_name || null,
        productId: c.product_id != null ? Number(c.product_id) : null,
        productName: c.product_name || null,
        startsAt: c.starts_at,
        expiresAt: c.expires_at,
        isActive: c.is_active,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/coupons', async (req: Request, res: Response, next: NextFunction) => {
  const raw = { ...req.body };
  raw.discountValue = Number(raw.discountValue);
  raw.minOrderAmount = raw.minOrderAmount === '' || raw.minOrderAmount == null ? 0 : Number(raw.minOrderAmount);
  raw.maxDiscountAmount =
    raw.maxDiscountAmount === '' || raw.maxDiscountAmount == null
      ? null
      : Number(raw.maxDiscountAmount);
  raw.usageLimit = raw.usageLimit === '' || raw.usageLimit == null ? null : Number(raw.usageLimit);
  raw.perUserLimit =
    raw.perUserLimit === '' || raw.perUserLimit == null ? null : Number(raw.perUserLimit);
  raw.categoryId =
    raw.categoryId === '' || raw.categoryId == null ? null : Number(raw.categoryId);
  raw.productId =
    raw.productId === '' || raw.productId == null ? null : Number(raw.productId);

  const parsed = couponAdminSchema.safeParse(raw);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid coupon payload.' });
    return;
  }

  const d = parsed.data;
  if (d.code.length < 2) {
    res.status(400).json({ error: 'Coupon code must contain at least 2 alphanumeric characters.' });
    return;
  }
  if (d.discountType === 'percentage' && d.discountValue > 100) {
    res.status(400).json({ error: 'Percentage discount cannot exceed 100%.' });
    return;
  }

  const startsAtIso = parseOptionalIsoDate(d.startsAt);
  const expiresAtIso = parseOptionalIsoDate(d.expiresAt);
  if (startsAtIso && expiresAtIso && new Date(expiresAtIso) <= new Date(startsAtIso)) {
    res.status(400).json({ error: 'Expiry date must be after start date.' });
    return;
  }

  try {
    const scope = await resolveCouponScope(d.categoryId, d.productId);
    if (scope.error) {
      res.status(400).json({ error: scope.error });
      return;
    }

    const ins = await query<{ id: string }>(
      `
      INSERT INTO coupons (
        code, description, discount_type, discount_value, min_order_amount,
        max_discount_amount, usage_limit, per_user_limit, category_id, product_id,
        starts_at, expires_at, is_active
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING id::text
      `,
      [
        d.code,
        d.description ? sanitizeText(d.description) : null,
        d.discountType,
        d.discountValue,
        d.minOrderAmount,
        d.maxDiscountAmount,
        d.usageLimit,
        d.perUserLimit,
        scope.categoryId,
        scope.productId,
        startsAtIso,
        expiresAtIso,
        d.isActive,
      ]
    );
    res.status(201).json({ success: true, id: Number(ins.rows[0].id), code: d.code });
  } catch (err) {
    if (handlePgConstraintError(err, res)) return;
    next(err);
  }
});

adminRouter.patch('/coupons/:id', async (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid coupon ID.' });
    return;
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // Support lightweight status toggle
  if (Object.keys(body).length === 1 && typeof body.isActive === 'boolean') {
    try {
      const upd = await query<{ id: string }>(
        'UPDATE coupons SET is_active = $1, updated_at = NOW() WHERE id = $2 RETURNING id::text',
        [body.isActive, id]
      );
      if (!upd.rows[0]) {
        res.status(404).json({ error: 'Coupon not found.' });
        return;
      }
      res.json({ success: true, id });
    } catch (err) {
      next(err);
    }
    return;
  }

  const raw = { ...body };
  raw.discountValue = Number(raw.discountValue);
  raw.minOrderAmount = raw.minOrderAmount === '' || raw.minOrderAmount == null ? 0 : Number(raw.minOrderAmount);
  raw.maxDiscountAmount =
    raw.maxDiscountAmount === '' || raw.maxDiscountAmount == null
      ? null
      : Number(raw.maxDiscountAmount);
  raw.usageLimit = raw.usageLimit === '' || raw.usageLimit == null ? null : Number(raw.usageLimit);
  raw.perUserLimit =
    raw.perUserLimit === '' || raw.perUserLimit == null ? null : Number(raw.perUserLimit);
  raw.categoryId =
    raw.categoryId === '' || raw.categoryId == null ? null : Number(raw.categoryId);
  raw.productId =
    raw.productId === '' || raw.productId == null ? null : Number(raw.productId);

  const parsed = couponAdminSchema.safeParse(raw);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid coupon update payload.' });
    return;
  }

  const d = parsed.data;
  if (d.code.length < 2) {
    res.status(400).json({ error: 'Coupon code must contain at least 2 alphanumeric characters.' });
    return;
  }
  if (d.discountType === 'percentage' && d.discountValue > 100) {
    res.status(400).json({ error: 'Percentage discount cannot exceed 100%.' });
    return;
  }

  const startsAtIso = parseOptionalIsoDate(d.startsAt);
  const expiresAtIso = parseOptionalIsoDate(d.expiresAt);
  if (startsAtIso && expiresAtIso && new Date(expiresAtIso) <= new Date(startsAtIso)) {
    res.status(400).json({ error: 'Expiry date must be after start date.' });
    return;
  }

  try {
    const scope = await resolveCouponScope(d.categoryId, d.productId);
    if (scope.error) {
      res.status(400).json({ error: scope.error });
      return;
    }

    const upd = await query<{ id: string }>(
      `
      UPDATE coupons
      SET code = $1, description = $2, discount_type = $3, discount_value = $4,
          min_order_amount = $5, max_discount_amount = $6, usage_limit = $7,
          per_user_limit = $8, category_id = $9, product_id = $10,
          starts_at = $11, expires_at = $12, is_active = $13,
          updated_at = NOW()
      WHERE id = $14
      RETURNING id::text
      `,
      [
        d.code,
        d.description ? sanitizeText(d.description) : null,
        d.discountType,
        d.discountValue,
        d.minOrderAmount,
        d.maxDiscountAmount,
        d.usageLimit,
        d.perUserLimit,
        scope.categoryId,
        scope.productId,
        startsAtIso,
        expiresAtIso,
        d.isActive,
        id,
      ]
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Coupon not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    if (handlePgConstraintError(err, res)) return;
    next(err);
  }
});

adminRouter.delete('/coupons/:id', async (req: Request, res: Response, next: NextFunction) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid coupon ID.' });
    return;
  }
  try {
    const del = await query<{ id: string }>(
      'DELETE FROM coupons WHERE id = $1 RETURNING id::text',
      [id]
    );
    if (!del.rows[0]) {
      res.status(404).json({ error: 'Coupon not found.' });
      return;
    }
    res.json({ success: true, id });
  } catch (err) {
    next(err);
  }
});



adminRouter.post('/settings/test-email', async (req: Request, res: Response) => {
  try {
    const rawTo = typeof req.body?.to === 'string' ? sanitizeText(req.body.to) : '';
    const recipient = rawTo || req.authUser?.email || '';
    if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      res.status(400).json({ error: 'Please enter a valid recipient email address.' });
      return;
    }

    const result = await sendSmtpTestEmail(recipient);
    res.json({
      success: true,
      recipient,
      messageId: result.messageId,
      message: `Test email sent to ${recipient}.`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'SMTP test failed.';
    res.status(400).json({ error: msg });
  }
});

// ==================== HOMEPAGE BANNERS ====================

adminRouter.get('/banners', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await getHomepageBanners(false);
    res.json({ items: data.items, updatedAt: data.updatedAt });
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/banners', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = heroBannersPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      res.status(400).json({
        error: firstIssue?.message || 'Invalid banner configuration.',
      });
      return;
    }

    const saved = await saveHomepageBanners(parsed.data.banners, {
      id: req.authUser!.id,
      fullName: req.authUser!.fullName,
      email: req.authUser!.email,
    });
    res.json({
      success: true,
      items: saved.items,
      updatedAt: saved.updatedAt,
      message: 'Homepage banners saved successfully.',
    });
  } catch (err) {
    next(err);
  }
});
