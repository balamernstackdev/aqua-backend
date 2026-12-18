import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../db/pool';
import { sanitizeText } from '../utils/sanitize';
import { getOrLoadCatalogueCache } from '../utils/catalogueCache';

export const categoriesRouter = Router();

// GET /api/categories
categoriesRouter.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const payload = await getOrLoadCatalogueCache('categories:list', async () => {
      const result = await query<{
        id: number;
        name: string;
        slug: string;
        short_description: string | null;
        description: string | null;
        image_url: string | null;
        image_alt: string | null;
        display_order: number;
        is_sample: boolean;
        product_count: string;
      }>(
        `
        SELECT
          c.id,
          c.name,
          c.slug,
          c.short_description,
          c.description,
          c.image_url,
          c.image_alt,
          c.display_order,
          c.is_sample,
          COUNT(p.id) FILTER (WHERE p.is_active = TRUE)::text AS product_count
        FROM categories c
        LEFT JOIN products p ON p.category_id = c.id
        GROUP BY c.id
        ORDER BY c.display_order ASC, c.name ASC
        `
      );

      return {
        items: result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          slug: row.slug,
          shortDescription: row.short_description,
          description: row.description,
          imageUrl: row.image_url,
          imageAlt: row.image_alt || row.name,
          displayOrder: row.display_order,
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

// GET /api/categories/:slug
categoriesRouter.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const slug = sanitizeText(String(req.params.slug || ''));
    const payload = await getOrLoadCatalogueCache(`categories:detail:${slug}`, async () => {
      const categoryResult = await query<{
        id: number;
        name: string;
        slug: string;
        short_description: string | null;
        description: string | null;
        image_url: string | null;
        image_alt: string | null;
        is_sample: boolean;
      }>(
        `
        SELECT id, name, slug, short_description, description, image_url, image_alt, is_sample
        FROM categories
        WHERE slug = $1
        LIMIT 1
        `,
        [slug]
      );

      const cat = categoryResult.rows[0];
      if (!cat) {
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
        brand_id: number;
        brand_name: string;
        brand_slug: string;
        primary_image_url: string | null;
        primary_image_alt: string | null;
      }>(
        `
        SELECT
          p.id, p.name, p.slug, p.sku, p.model_number, p.short_description, p.unit_price,
          p.availability_status, p.is_featured, p.is_sample,
          b.id AS brand_id, b.name AS brand_name, b.slug AS brand_slug,
          img.image_url AS primary_image_url, img.alt_text AS primary_image_alt
        FROM products p
        INNER JOIN brands b ON b.id = p.brand_id
        LEFT JOIN (
          SELECT DISTINCT ON (pi.product_id) pi.product_id, pi.image_url, pi.alt_text
          FROM product_images pi
          ORDER BY pi.product_id, pi.is_primary DESC, pi.display_order ASC, pi.id ASC
        ) img ON img.product_id = p.id
        WHERE p.category_id = $1 AND p.is_active = TRUE
        ORDER BY p.is_featured DESC, p.name ASC
        `,
        [cat.id]
      );

      return {
        id: cat.id,
        name: cat.name,
        slug: cat.slug,
        shortDescription: cat.short_description,
        description: cat.description,
        imageUrl: cat.image_url,
        imageAlt: cat.image_alt || cat.name,
        isSample: cat.is_sample,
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
          category: { id: cat.id, name: cat.name, slug: cat.slug },
          brand: { id: p.brand_id, name: p.brand_name, slug: p.brand_slug },
          primaryImage: p.primary_image_url
            ? { url: p.primary_image_url, alt: p.primary_image_alt || p.name }
            : null,
        })),
      };
    });

    if (!payload) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }

    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
    res.json(payload);
  } catch (err) {
    next(err);
  }
});
