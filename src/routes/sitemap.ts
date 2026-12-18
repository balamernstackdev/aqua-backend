import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../db/pool';

export const sitemapRouter = Router();
export const llmsRouter = Router();

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolvePublicSiteBaseUrl(req: Request): string {
  return (
    process.env.VITE_SITE_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    `${req.protocol}://${req.get('host')}`
  ).replace(/\/+$/, '');
}

sitemapRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const baseUrl = resolvePublicSiteBaseUrl(req);

    const [categoriesRes, brandsRes, productsRes] = await Promise.all([
      query<{ slug: string }>('SELECT slug FROM categories ORDER BY display_order ASC, name ASC'),
      query<{ slug: string }>('SELECT slug FROM brands ORDER BY name ASC'),
      query<{ slug: string; updated_at: string }>(
        'SELECT slug, updated_at FROM products WHERE is_active = TRUE ORDER BY id ASC'
      ),
    ]);

    const today = new Date().toISOString().split('T')[0];
    const entries = [
      { loc: `${baseUrl}/`, lastmod: today, changefreq: 'weekly', priority: '1.0' },
      { loc: `${baseUrl}/products`, lastmod: today, changefreq: 'daily', priority: '0.9' },
      { loc: `${baseUrl}/categories`, lastmod: today, changefreq: 'weekly', priority: '0.85' },
      { loc: `${baseUrl}/brands`, lastmod: today, changefreq: 'weekly', priority: '0.8' },
      { loc: `${baseUrl}/enquiry`, lastmod: today, changefreq: 'monthly', priority: '0.7' },
      { loc: `${baseUrl}/privacy-policy`, lastmod: today, changefreq: 'yearly', priority: '0.4' },
      { loc: `${baseUrl}/terms`, lastmod: today, changefreq: 'yearly', priority: '0.4' },
      { loc: `${baseUrl}/catalogue-notice`, lastmod: today, changefreq: 'yearly', priority: '0.4' },
      ...categoriesRes.rows.map((c) => ({
        loc: `${baseUrl}/categories/${c.slug}`,
        lastmod: today,
        changefreq: 'weekly',
        priority: '0.8',
      })),
      ...brandsRes.rows.map((b) => ({
        loc: `${baseUrl}/brands/${b.slug}`,
        lastmod: today,
        changefreq: 'weekly',
        priority: '0.75',
      })),
      ...productsRes.rows.map((p) => ({
        loc: `${baseUrl}/products/${p.slug}`,
        lastmod: p.updated_at ? new Date(p.updated_at).toISOString().split('T')[0] : today,
        changefreq: 'weekly',
        priority: '0.8',
      })),
    ];

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      entries
        .map(
          (e) =>
            `  <url>\n    <loc>${escapeXml(e.loc)}</loc>\n    <lastmod>${escapeXml(e.lastmod)}</lastmod>\n    <changefreq>${e.changefreq}</changefreq>\n    <priority>${e.priority}</priority>\n  </url>`
        )
        .join('\n') +
      `\n</urlset>\n`;

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send(xml);
  } catch (err) {
    next(err);
  }
});

// GET /llms.txt — Concise Generative Engine Optimization (GEO) discovery index
llmsRouter.get('/llms.txt', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const baseUrl = resolvePublicSiteBaseUrl(req);
    const [categoriesRes, brandsRes, featuredRes] = await Promise.all([
      query<{ name: string; slug: string; short_description: string | null; product_count: string }>(
        `
        SELECT c.name, c.slug, c.short_description, COUNT(p.id)::text AS product_count
        FROM categories c
        LEFT JOIN products p ON p.category_id = c.id AND p.is_active = TRUE
        GROUP BY c.id
        ORDER BY c.display_order ASC, c.name ASC
        `
      ),
      query<{ name: string; slug: string; product_count: string }>(
        `
        SELECT b.name, b.slug, COUNT(p.id)::text AS product_count
        FROM brands b
        LEFT JOIN products p ON p.brand_id = b.id AND p.is_active = TRUE
        GROUP BY b.id
        HAVING COUNT(p.id) > 0
        ORDER BY COUNT(p.id) DESC, b.name ASC
        LIMIT 25
        `
      ),
      query<{
        name: string;
        slug: string;
        short_description: string | null;
        geo_summary: string | null;
        unit_price: string | null;
      }>(
        `
        SELECT name, slug, short_description, geo_summary, unit_price
        FROM products
        WHERE is_active = TRUE
          AND (
            is_featured = TRUE
            OR COALESCE(NULLIF(TRIM(geo_summary), ''), NULL) IS NOT NULL
          )
        ORDER BY is_featured DESC, id ASC
        LIMIT 30
        `
      ),
    ]);

    const lines: string[] = [
      '# Auro Water (Ultra Groups)',
      '',
      '> Water purification, domestic RO systems, commercial & industrial RO plants (100–8000 LPH), water softeners, ultrafiltration systems, dispensers, and genuine filtration spares across India. Supports online Razorpay checkout and Cash on Delivery (COD).',
      '',
      '## Key Pages',
      `- [Home](${baseUrl}/): Featured water treatment categories, systems, and buying guidance.`,
      `- [All Products](${baseUrl}/products): Searchable and filterable product catalogue.`,
      `- [Categories](${baseUrl}/categories): Structured product categories.`,
      `- [Brands](${baseUrl}/brands): Supported water purification and component brands.`,
      `- [Get Product Guidance](${baseUrl}/enquiry): Technical sizing & spares guidance form.`,
      `- [Full Catalogue for LLMs](${baseUrl}/llms-full.txt): Complete markdown product reference with specifications, GEO summaries, and FAQs.`,
      `- [XML Sitemap](${baseUrl}/sitemap.xml): Live index of all public URLs.`,
      '',
      '## Product Categories',
      ...categoriesRes.rows.map(
        (c) =>
          `- [${c.name}](${baseUrl}/categories/${c.slug}) (${c.product_count} products)${
            c.short_description ? `: ${c.short_description}` : ''
          }`
      ),
      '',
      '## Top Brands',
      ...brandsRes.rows.map(
        (b) => `- [${b.name}](${baseUrl}/brands/${b.slug}) (${b.product_count} products)`
      ),
    ];

    if (featuredRes.rows.length > 0) {
      lines.push('', '## Highlighted & GEO-Curated Products');
      for (const p of featuredRes.rows) {
        const pricePart = p.unit_price != null ? ` — ₹${Number(p.unit_price).toLocaleString('en-IN')}` : '';
        const summary = (p.geo_summary || p.short_description || '').replace(/\s+/g, ' ').trim();
        lines.push(
          `- [${p.name}](${baseUrl}/products/${p.slug})${pricePart}${summary ? `: ${summary}` : ''}`
        );
      }
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(lines.join('\n') + '\n');
  } catch (err) {
    next(err);
  }
});

// GET /llms-full.txt — Full factual product dossier for Generative Engine Optimization (GEO)
llmsRouter.get('/llms-full.txt', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const baseUrl = resolvePublicSiteBaseUrl(req);
    const productsRes = await query<{
      name: string;
      slug: string;
      sku: string | null;
      model_number: string | null;
      short_description: string | null;
      unit_price: string | null;
      availability_status: string;
      category_name: string;
      brand_name: string;
      geo_summary: string | null;
      geo_regions: string | null;
      geo_key_facts: string[] | null;
      faq_items: Array<{ question: string; answer: string }> | null;
    }>(
      `
      SELECT
        p.name, p.slug, p.sku, p.model_number, p.short_description, p.unit_price,
        p.availability_status, c.name AS category_name, b.name AS brand_name,
        p.geo_summary, p.geo_regions, p.geo_key_facts, p.faq_items
      FROM products p
      INNER JOIN categories c ON c.id = p.category_id
      INNER JOIN brands b ON b.id = p.brand_id
      WHERE p.is_active = TRUE
      ORDER BY p.is_featured DESC, c.display_order ASC, p.name ASC
      `
    );

    const lines: string[] = [
      '# Auro Water — Complete Product & Technical Reference',
      '',
      `Canonical Site: ${baseUrl}`,
      `Total Active Products: ${productsRes.rows.length}`,
      'Ordering: Cash on Delivery (COD) and Razorpay Online Payments (INR).',
      '',
    ];

    for (const p of productsRes.rows) {
      lines.push(`## ${p.name}`);
      lines.push(`- URL: ${baseUrl}/products/${p.slug}`);
      lines.push(`- Category: ${p.category_name} | Brand: ${p.brand_name}`);
      if (p.sku) lines.push(`- SKU: ${p.sku}`);
      if (p.model_number) lines.push(`- Model: ${p.model_number}`);
      if (p.unit_price != null) {
        lines.push(`- Price: ₹${Number(p.unit_price).toLocaleString('en-IN')}`);
      }
      lines.push(`- Availability: ${p.availability_status}`);
      if (p.geo_regions) lines.push(`- Service Regions: ${p.geo_regions}`);
      const summary = p.geo_summary || p.short_description;
      if (summary) lines.push(`- Summary: ${summary.replace(/\s+/g, ' ').trim()}`);
      if (Array.isArray(p.geo_key_facts) && p.geo_key_facts.length > 0) {
        lines.push('- Key Facts:');
        for (const fact of p.geo_key_facts) {
          lines.push(`  - ${fact}`);
        }
      }
      if (Array.isArray(p.faq_items) && p.faq_items.length > 0) {
        lines.push('- FAQs:');
        for (const faq of p.faq_items) {
          lines.push(`  - Q: ${faq.question}`);
          lines.push(`    A: ${faq.answer}`);
        }
      }
      lines.push('');
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(lines.join('\n'));
  } catch (err) {
    next(err);
  }
});
