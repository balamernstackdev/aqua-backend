import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../db/pool';
import { sanitizeText } from '../utils/sanitize';
import { getOrLoadCatalogueCache } from '../utils/catalogueCache';

export const productsRouter = Router();

interface ProductListRow {
  id: number;
  name: string;
  slug: string;
  sku: string | null;
  model_number: string | null;
  short_description: string | null;
  unit_price: string | null;
  use_cases: string[];
  availability_status: string;
  is_featured: boolean;
  is_sample: boolean;
  created_at: string;
  category_id: number;
  category_name: string;
  category_slug: string;
  brand_id: number;
  brand_name: string;
  brand_slug: string;
  primary_image_url: string | null;
  primary_image_alt: string | null;
  specs_summary: string | null;
  variant_count: string;
  min_variant_price: string | null;
}

const SORT_MAP: Record<string, string> = {
  featured: 'p.is_featured DESC, p.name ASC',
  name_asc: 'p.name ASC',
  name_desc: 'p.name DESC',
  newest: 'p.created_at DESC, p.id DESC',
};

function tokenizeSearchQuery(rawQ: string): string[] {
  return rawQ
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6);
}

function appendProductSearchConditions(
  rawQ: string,
  params: unknown[],
  conditions: string[]
) {
  const tokens = tokenizeSearchQuery(rawQ);
  for (const token of tokens) {
    params.push(`%${token}%`);
    const idx = params.length;
    conditions.push(
      `(p.name ILIKE $${idx} OR p.short_description ILIKE $${idx} OR p.description ILIKE $${idx} OR p.sku ILIKE $${idx} OR p.model_number ILIKE $${idx} OR c.name ILIKE $${idx} OR b.name ILIKE $${idx} OR array_to_string(p.use_cases, ' ') ILIKE $${idx} OR EXISTS (SELECT 1 FROM product_specifications ps WHERE ps.product_id = p.id AND (ps.spec_key ILIKE $${idx} OR ps.spec_value ILIKE $${idx})))`
    );
  }
}

function mapProductListRow(row: ProductListRow) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    sku: row.sku,
    modelNumber: row.model_number,
    shortDescription: row.short_description,
    unitPrice: row.unit_price != null ? Number(row.unit_price) : null,
    variantCount: Number(row.variant_count || 0),
    minVariantPrice: row.min_variant_price != null ? Number(row.min_variant_price) : null,
    useCases: row.use_cases || [],
    specificationsSummary: row.specs_summary || '',
    availabilityStatus: row.availability_status,
    isFeatured: row.is_featured,
    isSample: row.is_sample,
    category: {
      id: row.category_id,
      name: row.category_name,
      slug: row.category_slug,
    },
    brand: {
      id: row.brand_id,
      name: row.brand_name,
      slug: row.brand_slug,
    },
    primaryImage: row.primary_image_url
      ? {
          url: row.primary_image_url,
          alt: row.primary_image_alt || row.name,
        }
      : null,
  };
}

// GET /api/products?q=&category=&brand=&featured=&sort=&page=&limit=
productsRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawQ = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const categorySlug = typeof req.query.category === 'string' ? sanitizeText(req.query.category) : '';
    const brandSlug = typeof req.query.brand === 'string' ? sanitizeText(req.query.brand) : '';
    const featured = req.query.featured === 'true';
    const sortKey = typeof req.query.sort === 'string' && SORT_MAP[req.query.sort] ? req.query.sort : 'featured';
    const page = Math.max(1, Math.min(1000, Number(req.query.page) || 1));
    const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || 12));
    const offset = (page - 1) * limit;

    const conditions: string[] = ['p.is_active = TRUE'];
    const params: unknown[] = [];

    if (rawQ) {
      appendProductSearchConditions(rawQ, params, conditions);
    }

    const categorySlugs = categorySlug.split(',').map((s) => s.trim()).filter(Boolean);
    if (categorySlugs.length === 1) {
      params.push(categorySlugs[0]);
      conditions.push(`c.slug = $${params.length}`);
    } else if (categorySlugs.length > 1) {
      params.push(categorySlugs);
      conditions.push(`c.slug = ANY($${params.length}::text[])`);
    }

    const brandSlugs = brandSlug.split(',').map((s) => s.trim()).filter(Boolean);
    if (brandSlugs.length === 1) {
      params.push(brandSlugs[0]);
      conditions.push(`b.slug = $${params.length}`);
    } else if (brandSlugs.length > 1) {
      params.push(brandSlugs);
      conditions.push(`b.slug = ANY($${params.length}::text[])`);
    }

    if (featured) {
      conditions.push('p.is_featured = TRUE');
    }

    const whereClause = conditions.join(' AND ');
    const cacheKey = `products:list:${JSON.stringify({
      q: rawQ,
      category: categorySlug,
      brand: brandSlug,
      featured,
      sort: sortKey,
      page,
      limit,
    })}`;

    const payload = await getOrLoadCatalogueCache(cacheKey, async () => {
      const listParams = [...params, limit, offset];
      const limitIdx = params.length + 1;
      const offsetIdx = params.length + 2;

      const [countResult, rowsResult] = await Promise.all([
        query<{ total: string }>(
          `
          SELECT COUNT(*)::text AS total
          FROM products p
          INNER JOIN categories c ON c.id = p.category_id
          INNER JOIN brands b ON b.id = p.brand_id
          WHERE ${whereClause}
          `,
          params
        ),
        query<ProductListRow>(
          `
          SELECT
            p.id,
            p.name,
            p.slug,
            p.sku,
            p.model_number,
            p.short_description,
            p.unit_price,
            p.use_cases,
            p.availability_status,
            p.is_featured,
            p.is_sample,
            p.created_at,
            c.id AS category_id,
            c.name AS category_name,
            c.slug AS category_slug,
            b.id AS brand_id,
            b.name AS brand_name,
            b.slug AS brand_slug,
            img.image_url AS primary_image_url,
            img.alt_text AS primary_image_alt,
            sp.specs_summary,
            COALESCE(var.variant_count, 0)::text AS variant_count,
            var.min_variant_price
          FROM products p
          INNER JOIN categories c ON c.id = p.category_id
          INNER JOIN brands b ON b.id = p.brand_id
          LEFT JOIN (
            SELECT DISTINCT ON (pi.product_id) pi.product_id, pi.image_url, pi.alt_text
            FROM product_images pi
            ORDER BY pi.product_id, pi.is_primary DESC, pi.display_order ASC, pi.id ASC
          ) img ON img.product_id = p.id
          LEFT JOIN (
            SELECT ps.product_id, STRING_AGG(ps.spec_key || ' ' || ps.spec_value, ' ') AS specs_summary
            FROM product_specifications ps
            GROUP BY ps.product_id
          ) sp ON sp.product_id = p.id
          LEFT JOIN (
            SELECT pv.product_id, COUNT(*)::int AS variant_count, MIN(pv.unit_price)::text AS min_variant_price
            FROM product_variants pv
            WHERE pv.is_active = TRUE
            GROUP BY pv.product_id
          ) var ON var.product_id = p.id
          WHERE ${whereClause}
          ORDER BY ${SORT_MAP[sortKey]}
          LIMIT $${limitIdx} OFFSET $${offsetIdx}
          `,
          listParams
        ),
      ]);

      const total = Number(countResult.rows[0]?.total || 0);
      const items = rowsResult.rows.map(mapProductListRow);

      return {
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          hasMore: offset + items.length < total,
        },
        filters: {
          q: rawQ || null,
          category: categorySlug || null,
          brand: brandSlug || null,
          sort: sortKey,
        },
      };
    });

    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

// GET /api/products/search?q=
// Live autocomplete endpoint searching products, brands, and categories in PostgreSQL.
productsRouter.get('/search', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawQ = typeof req.query.q === 'string' ? sanitizeText(req.query.q) : '';
    const tokens = tokenizeSearchQuery(rawQ);

    if (tokens.length === 0) {
      res.json({
        query: '',
        totalProducts: 0,
        products: [],
        brands: [],
        categories: [],
      });
      return;
    }

    const conditions: string[] = ['p.is_active = TRUE'];
    const params: unknown[] = [];
    appendProductSearchConditions(rawQ, params, conditions);
    const whereClause = conditions.join(' AND ');

    const prefixParam = `${rawQ}%`;
    const brandLikeParams: string[] = tokens.map((t) => `%${t}%`);
    const brandConditions = brandLikeParams
      .map((_, i) => `(b.name ILIKE $${i + 1} OR COALESCE(b.description, '') ILIKE $${i + 1})`)
      .join(' AND ');
    const categoryConditions = brandLikeParams
      .map((_, i) => `(c.name ILIKE $${i + 1} OR COALESCE(c.short_description, '') ILIKE $${i + 1})`)
      .join(' AND ');

    const productParams = [...params, prefixParam];
    const prefixIdx = productParams.length;

    const [countResult, productsResult, brandsResult, categoriesResult] = await Promise.all([
      query<{ total: string }>(
        `
        SELECT COUNT(*)::text AS total
        FROM products p
        INNER JOIN categories c ON c.id = p.category_id
        INNER JOIN brands b ON b.id = p.brand_id
        WHERE ${whereClause}
        `,
        params
      ),
      query<ProductListRow>(
        `
        SELECT
          p.id,
          p.name,
          p.slug,
          p.sku,
          p.model_number,
          p.short_description,
          p.unit_price,
          p.use_cases,
          p.availability_status,
          p.is_featured,
          p.is_sample,
          p.created_at,
          c.id AS category_id,
          c.name AS category_name,
          c.slug AS category_slug,
          b.id AS brand_id,
          b.name AS brand_name,
          b.slug AS brand_slug,
          img.image_url AS primary_image_url,
          img.alt_text AS primary_image_alt,
          ''::text AS specs_summary,
          COALESCE(var.variant_count, 0)::text AS variant_count,
          var.min_variant_price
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
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int AS variant_count, MIN(pv.unit_price)::text AS min_variant_price
          FROM product_variants pv
          WHERE pv.product_id = p.id AND pv.is_active = TRUE
        ) var ON TRUE
        WHERE ${whereClause}
        ORDER BY
          CASE
            WHEN p.name ILIKE $${prefixIdx} THEN 0
            WHEN COALESCE(p.sku, '') ILIKE $${prefixIdx} OR COALESCE(p.model_number, '') ILIKE $${prefixIdx} THEN 1
            WHEN b.name ILIKE $${prefixIdx} THEN 2
            ELSE 3
          END,
          p.is_featured DESC,
          p.name ASC
        LIMIT 8
        `,
        productParams
      ),
      query<{
        id: number;
        name: string;
        slug: string;
        logo_url: string | null;
        logo_alt: string | null;
        product_count: string;
      }>(
        `
        SELECT
          b.id,
          b.name,
          b.slug,
          b.logo_url,
          b.logo_alt,
          COUNT(p.id)::text AS product_count
        FROM brands b
        INNER JOIN products p ON p.brand_id = b.id AND p.is_active = TRUE
        WHERE (${brandConditions})
        GROUP BY b.id
        ORDER BY COUNT(p.id) DESC, b.name ASC
        LIMIT 4
        `,
        brandLikeParams
      ),
      query<{
        id: number;
        name: string;
        slug: string;
        image_url: string | null;
        image_alt: string | null;
        product_count: string;
      }>(
        `
        SELECT
          c.id,
          c.name,
          c.slug,
          c.image_url,
          c.image_alt,
          COUNT(p.id)::text AS product_count
        FROM categories c
        INNER JOIN products p ON p.category_id = c.id AND p.is_active = TRUE
        WHERE (${categoryConditions})
        GROUP BY c.id
        ORDER BY COUNT(p.id) DESC, c.name ASC
        LIMIT 4
        `,
        brandLikeParams
      ),
    ]);

    res.json({
      query: rawQ,
      totalProducts: Number(countResult.rows[0]?.total || 0),
      products: productsResult.rows.map(mapProductListRow),
      brands: brandsResult.rows.map((b) => ({
        id: b.id,
        name: b.name,
        slug: b.slug,
        logoUrl: b.logo_url,
        logoAlt: b.logo_alt || b.name,
        productCount: Number(b.product_count || 0),
      })),
      categories: categoriesResult.rows.map((c) => ({
        id: c.id,
        name: c.name,
        slug: c.slug,
        imageUrl: c.image_url,
        imageAlt: c.image_alt || c.name,
        productCount: Number(c.product_count || 0),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/products/:slug
productsRouter.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const slug = sanitizeText(String(req.params.slug || ''));
    if (!slug) {
      res.status(400).json({ error: 'Invalid product slug.' });
      return;
    }

    const payload = await getOrLoadCatalogueCache(`products:detail:${slug}`, async () => {
      const productResult = await query<{
        id: number;
        name: string;
        slug: string;
        sku: string | null;
        model_number: string | null;
        short_description: string | null;
        unit_price: string | null;
        description: string | null;
        use_cases: string[];
        availability_status: string;
        warranty_details: string | null;
        service_details: string | null;
        is_featured: boolean;
        is_sample: boolean;
        meta_title: string | null;
        meta_description: string | null;
        faq_items: Array<{ question: string; answer: string }> | null;
        geo_summary: string | null;
        geo_regions: string | null;
        geo_key_facts: string[] | null;
        created_at: string;
        updated_at: string;
        category_id: number;
        category_name: string;
        category_slug: string;
        brand_id: number;
        brand_name: string;
        brand_slug: string;
      }>(
        `
        SELECT
          p.id,
          p.name,
          p.slug,
          p.sku,
          p.model_number,
          p.short_description,
          p.unit_price,
          p.description,
          p.use_cases,
          p.availability_status,
          p.warranty_details,
          p.service_details,
          p.is_featured,
          p.is_sample,
          p.meta_title,
          p.meta_description,
          p.faq_items,
          p.geo_summary,
          p.geo_regions,
          p.geo_key_facts,
          p.created_at,
          p.updated_at,
          c.id AS category_id,
          c.name AS category_name,
          c.slug AS category_slug,
          b.id AS brand_id,
          b.name AS brand_name,
          b.slug AS brand_slug
        FROM products p
        INNER JOIN categories c ON c.id = p.category_id
        INNER JOIN brands b ON b.id = p.brand_id
        WHERE p.slug = $1 AND p.is_active = TRUE
        LIMIT 1
        `,
        [slug]
      );

      const row = productResult.rows[0];
      if (!row) {
        return null;
      }

      const [imagesResult, specsResult, variantsResult, relatedResult] = await Promise.all([
        query<{ id: number; image_url: string; alt_text: string; is_primary: boolean }>(
          `
          SELECT id, image_url, alt_text, is_primary
          FROM product_images
          WHERE product_id = $1
          ORDER BY is_primary DESC, display_order ASC, id ASC
          `,
          [row.id]
        ),
        query<{ id: number; spec_group: string; spec_key: string; spec_value: string }>(
          `
          SELECT id, spec_group, spec_key, spec_value
          FROM product_specifications
          WHERE product_id = $1
          ORDER BY display_order ASC, id ASC
          `,
          [row.id]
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
        }>(
          `
          SELECT id, sku, variant_name, attributes, unit_price, availability_status, stock_quantity, is_default
          FROM product_variants
          WHERE product_id = $1 AND is_active = TRUE
          ORDER BY is_default DESC, display_order ASC, id ASC
          `,
          [row.id]
        ),
        query<ProductListRow>(
          `
          SELECT
            p.id, p.name, p.slug, p.sku, p.model_number, p.short_description, p.unit_price,
            p.use_cases, p.availability_status, p.is_featured, p.is_sample, p.created_at,
            c.id AS category_id, c.name AS category_name, c.slug AS category_slug,
            b.id AS brand_id, b.name AS brand_name, b.slug AS brand_slug,
            img.image_url AS primary_image_url, img.alt_text AS primary_image_alt,
            NULL::text AS specs_summary,
            COALESCE(var.variant_count, 0)::text AS variant_count,
            var.min_variant_price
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
          LEFT JOIN LATERAL (
            SELECT COUNT(*)::int AS variant_count, MIN(pv.unit_price)::text AS min_variant_price
            FROM product_variants pv
            WHERE pv.product_id = p.id AND pv.is_active = TRUE
          ) var ON TRUE
          WHERE p.category_id = $1 AND p.id <> $2 AND p.is_active = TRUE
          ORDER BY p.is_featured DESC, p.name ASC
          LIMIT 4
          `,
          [row.category_id, row.id]
        ),
      ]);

      return {
        id: row.id,
        name: row.name,
        slug: row.slug,
        sku: row.sku,
        modelNumber: row.model_number,
        shortDescription: row.short_description,
        unitPrice: row.unit_price != null ? Number(row.unit_price) : null,
        description: row.description,
        useCases: row.use_cases || [],
        availabilityStatus: row.availability_status,
        warrantyDetails: row.warranty_details,
        serviceDetails: row.service_details,
        isFeatured: row.is_featured,
        isSample: row.is_sample,
        metaTitle: row.meta_title,
        metaDescription: row.meta_description,
        faqItems: Array.isArray(row.faq_items) ? row.faq_items : [],
        geoSummary: row.geo_summary,
        geoRegions: row.geo_regions,
        geoKeyFacts: Array.isArray(row.geo_key_facts) ? row.geo_key_facts : [],
        updatedAt: row.updated_at,
        category: {
          id: row.category_id,
          name: row.category_name,
          slug: row.category_slug,
        },
        brand: {
          id: row.brand_id,
          name: row.brand_name,
          slug: row.brand_slug,
        },
        images: imagesResult.rows.map((img) => ({
          id: img.id,
          url: img.image_url,
          alt: img.alt_text,
          isPrimary: img.is_primary,
        })),
        specifications: specsResult.rows.map((spec) => ({
          id: spec.id,
          group: spec.spec_group,
          key: spec.spec_key,
          value: spec.spec_value,
        })),
        variants: variantsResult.rows.map((v) => ({
          id: v.id,
          sku: v.sku || '',
          variantName: v.variant_name || undefined,
          price: v.unit_price != null ? Number(v.unit_price) : (row.unit_price != null ? Number(row.unit_price) : 0),
          unitPrice: v.unit_price != null ? Number(v.unit_price) : null,
          attributes: v.attributes || {},
          availabilityStatus: v.availability_status,
          stockQuantity: v.stock_quantity,
          isDefault: v.is_default,
        })),
        relatedProducts: relatedResult.rows.map((rel) => ({
          id: rel.id,
          name: rel.name,
          slug: rel.slug,
          sku: rel.sku,
          modelNumber: rel.model_number,
          shortDescription: rel.short_description,
          unitPrice: rel.unit_price != null ? Number(rel.unit_price) : null,
          useCases: rel.use_cases || [],
          availabilityStatus: rel.availability_status,
          isFeatured: rel.is_featured,
          isSample: rel.is_sample,
          category: {
            id: rel.category_id,
            name: rel.category_name,
            slug: rel.category_slug,
          },
          brand: {
            id: rel.brand_id,
            name: rel.brand_name,
            slug: rel.brand_slug,
          },
          primaryImage: rel.primary_image_url
            ? { url: rel.primary_image_url, alt: rel.primary_image_alt || rel.name }
            : null,
        })),
      };
    });

    if (!payload) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.json(payload);
  } catch (err) {
    next(err);
  }
});
