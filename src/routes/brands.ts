import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../db/pool';
import { sanitizeText } from '../utils/sanitize';
import { getOrLoadCatalogueCache } from '../utils/catalogueCache';

export const brandsRouter = Router();

// GET /api/brands
brandsRouter.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const payload = await getOrLoadCatalogueCache('brands:list', async () => {
      const result = await query<{
        id: number;
        name: string;
        slug: string;
        description: string | null;
        logo_url: string | null;
        logo_alt: string | null;
        is_sample: boolean;
        product_count: string;
      }>(
        `
        SELECT
          b.id,
          b.name,
          b.slug,
          b.description,
          b.logo_url,
          b.logo_alt,
          b.is_sample,
          COUNT(p.id) FILTER (WHERE p.is_active = TRUE)::text AS product_count
        FROM brands b
        LEFT JOIN products p ON p.brand_id = b.id
        GROUP BY b.id
        ORDER BY b.name ASC
        `
      );

      return {
        items: result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          slug: row.slug,
          description: row.description,
          logoUrl: row.logo_url,
          logoAlt: row.logo_alt || row.name,
          isSample: row.is_sample,
          productCount: Number(row.product_count || 0),
        })),
      };
    });

    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

// GET /api/brands/:slug
brandsRouter.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const slug = sanitizeText(String(req.params.slug || ''));
    const payload = await getOrLoadCatalogueCache(`brands:detail:${slug}`, async () => {
      const brandResult = await query<{
        id: number;
        name: string;
        slug: string;
        description: string | null;
        logo_url: string | null;
        logo_alt: string | null;
        is_sample: boolean;
      }>(
        `
        SELECT id, name, slug, description, logo_url, logo_alt, is_sample
        FROM brands
        WHERE slug = $1
        LIMIT 1
        `,
        [slug]
      );

      const brand = brandResult.rows[0];
      if (!brand) {
        return null;
      }

      const productsResult = await query<{
        id: number;
        name: string;
        slug: string;
        sku: string | null;
        model_number: string | null;
        short_description: string | null;
        unit_price: string | null;
        availability_status: string;
        is_featured: boolean;
        is_sample: boolean;
        category_id: number;
        category_name: string;
        category_slug: string;
        primary_image_url: string | null;
        primary_image_alt: string | null;
      }>(
        `
        SELECT
          p.id, p.name, p.slug, p.sku, p.model_number, p.short_description, p.unit_price,
          p.availability_status, p.is_featured, p.is_sample,
          c.id AS category_id, c.name AS category_name, c.slug AS category_slug,
          img.image_url AS primary_image_url, img.alt_text AS primary_image_alt
        FROM products p
        INNER JOIN categories c ON c.id = p.category_id
        LEFT JOIN (
          SELECT DISTINCT ON (pi.product_id) pi.product_id, pi.image_url, pi.alt_text
          FROM product_images pi
          ORDER BY pi.product_id, pi.is_primary DESC, pi.display_order ASC, pi.id ASC
        ) img ON img.product_id = p.id
        WHERE p.brand_id = $1 AND p.is_active = TRUE
        ORDER BY p.is_featured DESC, p.name ASC
        `,
        [brand.id]
      );

      return {
        id: brand.id,
        name: brand.name,
        slug: brand.slug,
        description: brand.description,
        logoUrl: brand.logo_url,
        logoAlt: brand.logo_alt || brand.name,
        isSample: brand.is_sample,
        products: productsResult.rows.map((p) => ({
          id: p.id,
          name: p.name,
          slug: p.slug,
          sku: p.sku,
          modelNumber: p.model_number,
          shortDescription: p.short_description,
          unitPrice: p.unit_price != null ? Number(p.unit_price) : null,
          availabilityStatus: p.availability_status,
          isFeatured: p.is_featured,
          isSample: p.is_sample,
          category: { id: p.category_id, name: p.category_name, slug: p.category_slug },
          brand: { id: brand.id, name: brand.name, slug: brand.slug },
          primaryImage: p.primary_image_url
            ? { url: p.primary_image_url, alt: p.primary_image_alt || p.name }
            : null,
        })),
      };
    });

    if (!payload) {
      res.status(404).json({ error: 'Brand not found.' });
      return;
    }

    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.json(payload);
  } catch (err) {
    next(err);
  }
});
