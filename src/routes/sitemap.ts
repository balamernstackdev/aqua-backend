import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../db/pool';

export const sitemapRouter = Router();

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

sitemapRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const baseUrl = (
      process.env.VITE_SITE_URL ||
      process.env.NEXT_PUBLIC_SITE_URL ||
      `${req.protocol}://${req.get('host')}`
    ).replace(/\/+$/, '');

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
