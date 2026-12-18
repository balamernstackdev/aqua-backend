import { Router, Request, Response, NextFunction } from 'express';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { getPool, query } from '../db/pool';
import { requireAdmin } from '../middleware/auth';
import { sanitizeMultiline, sanitizeText, slugify } from '../utils/sanitize';
import { invalidateCatalogueCache } from '../utils/catalogueCache';
import { generateSeoAeoGeoForAllProducts } from '../utils/seoGenerator';

export const adminRouter = Router();
adminRouter.use(requireAdmin);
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
          v.stockQuantity ?? null,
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
          v.stockQuantity ?? null,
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
          (SELECT COUNT(*) FROM orders)::text AS total_orders,
          (SELECT COUNT(*) FROM orders WHERE order_status IN ('placed', 'confirmed'))::text AS pending_orders,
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
        ORDER BY created_at DESC
        LIMIT 5
      `),
      query<{
        id: number;
        name: string;
        city_area: string;
        intended_use: string;
        product_name_snapshot: string | null;
        status: string;
        created_at: string;
      }>(`
        SELECT id, name, city_area, intended_use, product_name_snapshot, status, created_at
        FROM enquiries
        ORDER BY created_at DESC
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
        `(p.name ILIKE $${idx} OR p.slug ILIKE $${idx} OR p.sku ILIKE $${idx} OR p.model_number ILIKE $${idx})`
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
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM products p ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0]?.total || 0);

    const rowsRes = await query<{
      id: number;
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
        p.id, p.name, p.slug, p.sku, p.model_number, p.unit_price,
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

    const prodRes = await query<{
      id: number;
      name: string;
      slug: string;
      sku: string | null;
      model_number: string | null;
      category_id: number;
      brand_id: number;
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
    }>('SELECT * FROM products WHERE id = $1 LIMIT 1', [id]);

    const p = prodRes.rows[0];
    if (!p) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    const [imagesRes, specsRes, variantsRes] = await Promise.all([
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

    res.json({
      product: {
        id: p.id,
        name: p.name,
        slug: p.slug,
        sku: p.sku,
        modelNumber: p.model_number,
        categoryId: p.category_id,
        brandId: p.brand_id,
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

    const insertRes = await client.query<{ id: number; slug: string }>(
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
        d.stockQuantity ?? null,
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
        d.stockQuantity ?? null,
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
        o.payment_method, o.payment_status, o.order_status, o.subtotal_amount, o.currency, o.notes, o.created_at,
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
      res.status(400).json({ error: 'Invalid order status values.' });
      return;
    }
    const d = parsed.data;
    const sets: string[] = ['updated_at = NOW()'];
    const vals: unknown[] = [];

    if (d.orderStatus !== undefined) {
      vals.push(d.orderStatus);
      sets.push(`order_status = $${vals.length}`);
    }
    if (d.paymentStatus !== undefined) {
      vals.push(d.paymentStatus);
      sets.push(`payment_status = $${vals.length}`);
    }
    if (d.notes !== undefined) {
      vals.push(d.notes ? sanitizeMultiline(d.notes) : null);
      sets.push(`notes = $${vals.length}`);
    }

    if (vals.length === 0) {
      res.status(400).json({ error: 'No fields provided to update.' });
      return;
    }

    vals.push(id);
    const upd = await query<{ id: number }>(
      `UPDATE orders SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id`,
      vals
    );
    if (!upd.rows[0]) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    res.json({ success: true, id });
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
      conditions.push(`status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(
        `(name ILIKE $${idx} OR mobile_number ILIKE $${idx} OR city_area ILIKE $${idx} OR COALESCE(product_name_snapshot, '') ILIKE $${idx} OR COALESCE(message, '') ILIKE $${idx})`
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
    }>(`SELECT * FROM enquiries ${where} ORDER BY created_at DESC LIMIT 150`, params);

    res.json({
      items: result.rows.map((e) => ({
        id: e.id,
        name: e.name,
        mobileNumber: e.mobile_number,
        cityArea: e.city_area,
        intendedUse: e.intended_use,
        productId: e.product_id,
        productName: e.product_name_snapshot,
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

adminRouter.get('/users', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const roleFilter = typeof req.query.role === 'string' ? req.query.role : '';
    const accountTypeFilter = typeof req.query.accountType === 'string' ? req.query.accountType : '';
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      conditions.push(`(u.full_name ILIKE $${idx} OR u.email ILIKE $${idx} OR u.mobile_number ILIKE $${idx})`);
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
      LEFT JOIN orders o ON o.user_id = u.id
      ${where}
      GROUP BY u.id
      ORDER BY u.created_at DESC
      LIMIT 150
      `,
      params
    );

    res.json({
      items: result.rows.map((u) => ({
        id: u.id,
        fullName: u.full_name,
        email: u.email,
        mobileNumber: u.mobile_number,
        role: u.role,
        accountType: u.account_type,
        companyName: u.company_name,
        cityArea: u.city_area,
        isActive: u.is_active,
        orderCount: Number(u.order_count || 0),
        createdAt: u.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

const userPatchSchema = z.object({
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
