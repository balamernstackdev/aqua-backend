import { z } from 'zod';
import { query } from '../db/pool';

export interface HeroBannerItem {
  id: string;
  headlineTop: string;
  headlineAccent: string;
  description: string;
  imageUrl: string;
  imageAlt: string;
  primaryCtaLabel: string;
  primaryCtaTo: string;
  secondaryCtaLabel: string;
  secondaryCtaTo: string;
  isActive: boolean;
  displayOrder: number;
}

export const DEFAULT_HERO_BANNERS: HeroBannerItem[] = [
  {
    id: 'better-water',
    headlineTop: 'Better Water,',
    headlineAccent: 'Made Simple',
    description:
      'Reliable, high-performance water purifiers for homes, businesses and industry.',
    imageUrl: '/images/hero-banner-1.webp',
    imageAlt: 'Auro Water domestic RO purifiers and water treatment systems',
    primaryCtaLabel: 'Explore Home Purifiers',
    primaryCtaTo: '/categories/domestic-ro-systems',
    secondaryCtaLabel: 'Commercial Solutions',
    secondaryCtaTo: '/categories/commercial-industrial-ro',
    isActive: true,
    displayOrder: 0,
  },
  {
    id: 'commercial-ro',
    headlineTop: 'Commercial RO,',
    headlineAccent: 'Built to Scale',
    description:
      'High-capacity 100–8000 LPH RO plants, pre-treatment vessels and industrial membranes.',
    imageUrl: '/images/hero-banner-2.webp',
    imageAlt: 'Auro Water commercial skid-mounted and stainless steel RO purification plants',
    primaryCtaLabel: 'Explore Commercial RO',
    primaryCtaTo: '/categories/commercial-industrial-ro',
    secondaryCtaLabel: 'Get Product Guidance',
    secondaryCtaTo: '/enquiry',
    isActive: true,
    displayOrder: 1,
  },
  {
    id: 'spares-filters',
    headlineTop: 'Genuine Spares,',
    headlineAccent: 'Always Ready',
    description:
      'Standard 10" and 20" filter cartridges, housings, RO membranes, pumps and fittings.',
    imageUrl: '/images/hero-banner-9.jpg',
    imageAlt:
      'Auro Water pleated sediment cartridges, filter cartridges, housing spanner wrench, and blue filter housing',
    primaryCtaLabel: 'Shop Spares & Filters',
    primaryCtaTo: '/categories/domestic-spares-filters',
    secondaryCtaLabel: 'Industrial Spares',
    secondaryCtaTo: '/categories/industrial-spares-membranes',
    isActive: true,
    displayOrder: 2,
  },
  {
    id: 'water-dispensers',
    headlineTop: 'Drinking Water,',
    headlineAccent: 'On Demand',
    description:
      'Stainless steel water dispensers and coolers for offices, schools, clinics and campuses.',
    imageUrl: '/images/hero-banner-6.webp',
    imageAlt: 'Auro Water stainless steel drinking water coolers and commercial water dispensers',
    primaryCtaLabel: 'Explore Dispensers',
    primaryCtaTo: '/categories/water-dispensers',
    secondaryCtaLabel: 'Get Product Guidance',
    secondaryCtaTo: '/enquiry',
    isActive: true,
    displayOrder: 3,
  },
  {
    id: 'connectors-fittings',
    headlineTop: 'Precision Fittings,',
    headlineAccent: 'Built to Last',
    description:
      'Metal and brass quick-connect RO adapters, elbows and mounting hardware for every build.',
    imageUrl: '/images/hero-banner-10.jpg',
    imageAlt:
      'Auro Water metal and brass quick-connect RO connectors, elbow fittings, bolts, and washers',
    primaryCtaLabel: 'Shop Industrial Spares',
    primaryCtaTo: '/categories/industrial-spares-membranes',
    secondaryCtaLabel: 'Browse All Products',
    secondaryCtaTo: '/products',
    isActive: true,
    displayOrder: 4,
  },
];

const safeImageUrlSchema = z
  .string()
  .trim()
  .min(1, 'Banner image is required.')
  .max(1_500_000, 'Banner image is too large. Please upload a smaller image.')
  .refine(
    (val) =>
      val.startsWith('/') ||
      val.startsWith('https://') ||
      val.startsWith('http://') ||
      val.startsWith('data:image/'),
    'Image must be a relative path (/images/...), http(s) URL, or uploaded image.'
  );

const safeRouteSchema = z
  .string()
  .trim()
  .max(300)
  .refine(
    (val) => !val || val.startsWith('/') || val.startsWith('https://') || val.startsWith('http://'),
    'Link must start with / or https://'
  );

export const heroBannerItemSchema = z.object({
  id: z.string().trim().min(1).max(80),
  headlineTop: z.string().trim().min(1, 'Headline is required.').max(100),
  headlineAccent: z.string().trim().max(100).default(''),
  description: z.string().trim().max(320).default(''),
  imageUrl: safeImageUrlSchema,
  imageAlt: z.string().trim().max(220).default('Auro Water banner'),
  primaryCtaLabel: z.string().trim().min(1, 'Primary button label is required.').max(60),
  primaryCtaTo: safeRouteSchema.refine((v) => v.length > 0, 'Primary button link is required.'),
  secondaryCtaLabel: z.string().trim().max(60).default(''),
  secondaryCtaTo: safeRouteSchema.default(''),
  isActive: z.boolean().default(true),
  displayOrder: z.number().int().min(0).max(999).default(0),
});

export const heroBannersPayloadSchema = z.object({
  banners: z.array(heroBannerItemSchema).min(1, 'At least one banner is required.').max(15),
});

const BANNER_SECTION_KEY = 'homepage_banners';

export async function getHomepageBanners(activeOnly = false): Promise<{
  items: HeroBannerItem[];
  updatedAt: string | null;
}> {
  try {
    const res = await query<{ settings: { banners?: unknown }; updated_at: string }>(
      `SELECT settings, updated_at FROM site_settings WHERE section = $1`,
      [BANNER_SECTION_KEY]
    );
    const row = res.rows[0];
    if (row && row.settings && Array.isArray(row.settings.banners)) {
      const parsed = z.array(heroBannerItemSchema).safeParse(row.settings.banners);
      if (parsed.success && parsed.data.length > 0) {
        const sorted = [...parsed.data].sort((a, b) => a.displayOrder - b.displayOrder);
        return {
          items: activeOnly ? sorted.filter((b) => b.isActive) : sorted,
          updatedAt: row.updated_at,
        };
      }
    }
  } catch (err) {
    console.warn('[banners] Falling back to default banners:', (err as Error).message);
  }

  return {
    items: activeOnly ? DEFAULT_HERO_BANNERS.filter((b) => b.isActive) : DEFAULT_HERO_BANNERS,
    updatedAt: null,
  };
}

export async function saveHomepageBanners(
  banners: HeroBannerItem[],
  actor: { id: number; fullName?: string | null; email?: string | null }
): Promise<{ items: HeroBannerItem[]; updatedAt: string }> {
  const normalized = banners.map((b, idx) => ({
    ...b,
    displayOrder: idx,
  }));

  const prevRes = await query<{ settings: Record<string, unknown> }>(
    `SELECT settings FROM site_settings WHERE section = $1`,
    [BANNER_SECTION_KEY]
  );
  const previousCount = Array.isArray(prevRes.rows[0]?.settings?.banners)
    ? (prevRes.rows[0].settings.banners as unknown[]).length
    : DEFAULT_HERO_BANNERS.length;

  const payload = { banners: normalized };
  const upsertRes = await query<{ updated_at: string }>(
    `INSERT INTO site_settings (section, settings, updated_at, updated_by_user_id)
     VALUES ($1, $2::jsonb, NOW(), $3)
     ON CONFLICT (section)
     DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW(), updated_by_user_id = EXCLUDED.updated_by_user_id
     RETURNING updated_at`,
    [BANNER_SECTION_KEY, JSON.stringify(payload), actor.id]
  );

  // Record lightweight audit entry (omit large base64 data URLs from audit log)
  await query(
    `INSERT INTO site_settings_audit (section, previous_settings, new_settings, changed_by_user_id)
     VALUES ($1, $2::jsonb, $3::jsonb, $4)`,
    [
      BANNER_SECTION_KEY,
      JSON.stringify({ bannerCount: previousCount }),
      JSON.stringify({
        bannerCount: normalized.length,
        activeCount: normalized.filter((b) => b.isActive).length,
      }),
      actor.id,
    ]
  );

  return {
    items: normalized,
    updatedAt: upsertRes.rows[0]?.updated_at || new Date().toISOString(),
  };
}
