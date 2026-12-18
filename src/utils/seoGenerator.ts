import { Pool } from 'pg';
import { getPool } from '../db/pool';
import { invalidateCatalogueCache } from './catalogueCache';

export interface SeoSpecItem {
  group: string;
  key: string;
  value: string;
}

export interface SeoVariantItem {
  label: string;
  sku: string | null;
  unitPrice: number | null;
}

export interface SeoProductSource {
  id: number;
  name: string;
  slug: string;
  sku: string | null;
  modelNumber: string | null;
  categoryName: string;
  brandName: string;
  shortDescription: string | null;
  description: string | null;
  useCases: string[];
  availabilityStatus: string;
  unitPrice: number | null;
  warrantyDetails: string | null;
  serviceDetails: string | null;
  specs: SeoSpecItem[];
  variants: SeoVariantItem[];
}

export interface GeneratedSeoAeoGeo {
  metaTitle: string;
  metaDescription: string;
  geoSummary: string;
  geoRegions: string;
  geoKeyFacts: string[];
  faqItems: Array<{ question: string; answer: string }>;
}

const PRIORITY_SPEC_KEYS = [
  'PURIFICATION CAPACITY',
  'TREATMENT FLOW',
  'FLOW RATE',
  'MAX FLOW RATE',
  'MAX. FLOW RATE',
  'STORAGE CAPACITY',
  'TECHNOLOGY',
  'MAX.OPERATION TDS',
  'WORKING TDS',
  'INLET WATER TDS',
  'SALT REJECTION',
  'TREATED WATER QUALITY',
  'HP',
  'POWER',
  'STAGE',
  'LPH',
  'OZONE OUTPUT',
  'WATT',
  'RESIN QUANTITY',
  'SIZE',
  'DIMENSIONS IN MM',
  'DIMENSION',
  'PIPE SIZE',
  'MOUNTING',
  'VESSEL MOUTH',
  'PRESSURE RATING',
  'PRESSURE LIMIT',
  'WORKING PRESSURE',
  'OPERATING PRESSURE',
  'RANGE',
  'OPENING',
  'MATERIAL',
  'MOC',
  'PACKING SIZE',
  'MESH SIZE',
  'QUANTITY OF POLYPHOSPHATE',
  'VENDING METHOD',
  'VENDING  METHOD',
  'FILTERATION',
  'SUITABLE FOR',
  'APPLICATION',
  'USED IN',
  'COUNTRY OF ORIGIN',
];

function cleanStr(val: string | null | undefined): string {
  return String(val || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateAtWord(text: string, maxLen: number): string {
  const clean = cleanStr(text);
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const base = lastSpace > Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${base.replace(/[.,;:\-–—\s]+$/, '')}…`;
}

function formatInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

function humanAvailability(status: string): string {
  switch (status) {
    case 'in_stock':
      return 'In Stock';
    case 'made_to_order':
      return 'Made to Order';
    case 'enquire':
      return 'Confirm on Enquiry';
    case 'out_of_stock':
      return 'Currently Unavailable';
    default:
      return 'Available on Order';
  }
}

function formatSpecLabel(rawKey: string): string {
  const cleaned = cleanStr(rawKey).replace(/_/g, ' ');
  if (!cleaned) return '';
  if (cleaned === cleaned.toUpperCase() && cleaned.length > 4) {
    return cleaned
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .replace(/\bTds\b/g, 'TDS')
      .replace(/\bLph\b/g, 'LPH')
      .replace(/\bGpd\b/g, 'GPD')
      .replace(/\bMoc\b/g, 'MOC')
      .replace(/\bHp\b/g, 'HP')
      .replace(/\bUv\b/g, 'UV')
      .replace(/\bUf\b/g, 'UF')
      .replace(/\bRo\b/g, 'RO')
      .replace(/\bMpv\b/g, 'MPV')
      .replace(/\bSv\b/g, 'SV')
      .replace(/\bFr\b/g, 'FR')
      .replace(/\bSmps\b/g, 'SMPS')
      .replace(/\bObr\b/g, 'OBR')
      .replace(/\bPh\b/g, 'pH');
  }
  return cleaned;
}

function pickKeySpecs(specs: SeoSpecItem[], limit = 6): SeoSpecItem[] {
  const seen = new Set<string>();
  const normalized = specs
    .map((s) => ({
      group: cleanStr(s.group),
      key: cleanStr(s.key),
      value: cleanStr(s.value),
      upper: cleanStr(s.key).toUpperCase(),
    }))
    .filter((s) => {
      if (!s.key || !s.value || s.value === '-' || s.upper === 'BRAND' || s.upper === 'MODEL') {
        return false;
      }
      if (seen.has(s.upper)) return false;
      seen.add(s.upper);
      return true;
    });

  const priorityRank = new Map(PRIORITY_SPEC_KEYS.map((k, idx) => [k, idx]));
  normalized.sort((a, b) => {
    const ra = priorityRank.get(a.upper) ?? 999;
    const rb = priorityRank.get(b.upper) ?? 999;
    return ra - rb;
  });

  return normalized.slice(0, limit).map(({ group, key, value }) => ({ group, key, value }));
}

export function buildProductSeoAeoGeo(product: SeoProductSource): GeneratedSeoAeoGeo {
  const name = cleanStr(product.name);
  const brand = cleanStr(product.brandName);
  const cat = cleanStr(product.categoryName);
  const sku = cleanStr(product.sku);
  const model = cleanStr(product.modelNumber);
  const shortDesc = cleanStr(product.shortDescription);
  const fullDesc = cleanStr(product.description);
  const availLabel = humanAvailability(product.availabilityStatus);

  const brandAlreadyInName =
    Boolean(brand) && name.toLowerCase().includes(brand.toLowerCase());

  // 1. SEO Meta Title (<= 200 chars, clean SERP structure)
  const titleParts = [
    name,
    !brandAlreadyInName && brand && brand !== 'Misty' ? `by ${brand}` : '',
    cat ? `| ${cat}` : '',
    '— Auro Water',
  ].filter(Boolean);
  let metaTitle = titleParts.join(' ');
  if (metaTitle.length > 195) {
    metaTitle = truncateAtWord(`${name} | ${cat} — Auro Water`, 195);
  }

  // 2. SEO Meta Description (<= 320 chars)
  const priceText =
    product.unitPrice != null && product.unitPrice > 0
      ? `Price: ${formatInr(product.unitPrice)} (Incl. GST).`
      : '';
  const descBase =
    shortDesc ||
    `${name} (${brand}) under ${cat} at Auro Water.`;
  const descParts = [
    descBase.endsWith('.') ? descBase : `${descBase}.`,
    priceText,
    sku ? `SKU: ${sku}.` : '',
    'Order online with COD & Razorpay across India.',
  ].filter(Boolean);
  const metaDescription = truncateAtWord(descParts.join(' '), 315);

  // 3. GEO Summary & Regions
  const topSpecs = pickKeySpecs(product.specs, 6);
  const inlineSpecSnippet = topSpecs
    .slice(0, 3)
    .map((s) => `${formatSpecLabel(s.key)}: ${s.value}`)
    .join('; ');

  const geoSentence1 = `${name} is a ${cat.toLowerCase()} product from ${brand}${
    sku ? ` (SKU: ${sku})` : ''
  }${model && model.toLowerCase() !== name.toLowerCase() ? `, model ${model}` : ''}.`;
  const geoSentence2 = shortDesc
    ? shortDesc.endsWith('.')
      ? shortDesc
      : `${shortDesc}.`
    : '';
  const geoSentence3 = [
    inlineSpecSnippet ? `Key parameters include ${inlineSpecSnippet}.` : '',
    product.unitPrice != null && product.unitPrice > 0
      ? `Listed at ${formatInr(product.unitPrice)} (${availLabel}) with Cash on Delivery and Razorpay online checkout via Auro Water (Ultra Groups, Madurai).`
      : `Availability status: ${availLabel}; supplied with COD and guidance support by Auro Water (Ultra Groups, Madurai).`,
  ]
    .filter(Boolean)
    .join(' ');

  const geoSummary = truncateAtWord(
    [geoSentence1, geoSentence2, geoSentence3].filter(Boolean).join(' '),
    950
  );
  const geoRegions = 'Pan-India Dispatch from Madurai, Tamil Nadu';

  // 4. GEO Key Facts (4 to 6 factual bullets, each <= 280 chars)
  const geoKeyFacts: string[] = [];
  geoKeyFacts.push(
    truncateAtWord(
      `Product Identity: ${name} | Brand: ${brand} | Category: ${cat}${
        sku ? ` | SKU: ${sku}` : ''
      }${model && model.toLowerCase() !== name.toLowerCase() ? ` | Model: ${model}` : ''}`,
      280
    )
  );

  if (topSpecs.length > 0) {
    const specLine = topSpecs
      .slice(0, 4)
      .map((s) => `${formatSpecLabel(s.key)}: ${s.value}`)
      .join(' | ');
    geoKeyFacts.push(truncateAtWord(`Technical Specs: ${specLine}`, 280));
  }

  if (product.variants.length > 0) {
    const variantSnippet = product.variants
      .slice(0, 4)
      .map((v) =>
        `${v.label}${v.sku ? ` (${v.sku})` : ''}${
          v.unitPrice != null && v.unitPrice > 0 ? ` — ${formatInr(v.unitPrice)}` : ''
        }`
      )
      .join('; ');
    geoKeyFacts.push(
      truncateAtWord(
        `Configurations (${product.variants.length}): ${variantSnippet}`,
        280
      )
    );
  }

  if (product.useCases.length > 0) {
    geoKeyFacts.push(
      truncateAtWord(`Recommended Use Cases: ${product.useCases.slice(0, 4).join(', ')}`, 280)
    );
  }

  geoKeyFacts.push(
    truncateAtWord(
      `Pricing & Ordering: ${
        product.unitPrice != null && product.unitPrice > 0
          ? `${formatInr(product.unitPrice)} (Incl. GST)`
          : 'Confirm on enquiry'
      } | Status: ${availLabel} | Payment: Cash on Delivery (COD) & Razorpay`,
      280
    )
  );

  // 5. AEO FAQs (3 to 4 product-specific Q&As)
  const faqItems: Array<{ question: string; answer: string }> = [];

  const q1Answer =
    fullDesc && fullDesc.length > shortDesc.length
      ? fullDesc
      : shortDesc || `${name} by ${brand} is supplied under ${cat}.`;
  faqItems.push({
    question: truncateAtWord(`What is ${name} used for?`, 280),
    answer: truncateAtWord(
      `${q1Answer}${
        product.useCases.length > 0
          ? ` Ideal applications: ${product.useCases.slice(0, 4).join(', ')}.`
          : ''
      }`,
      1400
    ),
  });

  if (topSpecs.length > 0) {
    const specSummary = topSpecs
      .map((s) => `${formatSpecLabel(s.key)}: ${s.value}`)
      .join('; ');
    faqItems.push({
      question: truncateAtWord(`What are the technical specifications of ${name}?`, 280),
      answer: truncateAtWord(
        `Key specifications for ${name}${brand ? ` (${brand})` : ''}${
          sku ? `, SKU ${sku}` : ''
        }: ${specSummary}.`,
        1400
      ),
    });
  }

  if (product.variants.length > 0) {
    const varSummary = product.variants
      .map((v) =>
        `${v.label}${v.sku ? ` [SKU ${v.sku}]` : ''}${
          v.unitPrice != null && v.unitPrice > 0 ? ` (${formatInr(v.unitPrice)})` : ''
        }`
      )
      .join('; ');
    faqItems.push({
      question: truncateAtWord(`What configurations or variants are available for ${name}?`, 280),
      answer: truncateAtWord(
        `${name} is offered in ${product.variants.length} configuration${
          product.variants.length === 1 ? '' : 's'
        }: ${varSummary}.`,
        1400
      ),
    });
  } else {
    const appSpec = product.specs.find((s) =>
      ['USED IN', 'SUITABLE FOR', 'APPLICATION'].includes(cleanStr(s.key).toUpperCase())
    );
    if (product.useCases.length > 0 || appSpec || product.warrantyDetails || product.serviceDetails) {
      const appVal = appSpec
        ? cleanStr(appSpec.value)
            .replace(/^USED\s+FOR\s+/i, '')
            .replace(/^SUITABLE\s+FOR\s+/i, 'suitable for ')
        : '';
      const formattedApp =
        appVal && appVal === appVal.toUpperCase() ? appVal.toLowerCase() : appVal;
      const compatParts = [
        product.useCases.length > 0
          ? `${name} is recommended for ${product.useCases.slice(0, 4).join(', ')}.`
          : '',
        formattedApp ? `Typical usage: ${formattedApp.replace(/\.$/, '')}.` : '',
        product.warrantyDetails ? `Warranty: ${cleanStr(product.warrantyDetails)}.` : '',
        product.serviceDetails ? `Service: ${cleanStr(product.serviceDetails)}.` : '',
      ].filter(Boolean);
      if (compatParts.length > 0) {
        faqItems.push({
          question: truncateAtWord(`Where can ${name} be used or installed?`, 280),
          answer: truncateAtWord(compatParts.join(' '), 1400),
        });
      }
    }
  }

  faqItems.push({
    question: truncateAtWord(`What is the price and how can I order ${name} from Auro Water?`, 280),
    answer: truncateAtWord(
      `${name}${sku ? ` (SKU: ${sku})` : ''} is ${
        product.unitPrice != null && product.unitPrice > 0
          ? `listed at ${formatInr(product.unitPrice)} (inclusive of GST)`
          : 'available on enquiry confirmation'
      } with status "${availLabel}". You can order directly with Cash on Delivery (COD) or online Razorpay payment through Auro Water (Ultra Groups, Madurai), or request technical guidance before ordering.`,
      1400
    ),
  });

  return {
    metaTitle,
    metaDescription,
    geoSummary,
    geoRegions,
    geoKeyFacts,
    faqItems,
  };
}

export async function generateSeoAeoGeoForAllProducts(options?: {
  overwrite?: boolean;
  pool?: Pool;
}): Promise<{ processed: number; updated: number; skipped: number }> {
  const overwrite = Boolean(options?.overwrite);
  const pool = options?.pool ?? getPool();

  const [prodRes, specRes, varRes] = await Promise.all([
    pool.query<{
      id: number;
      name: string;
      slug: string;
      sku: string | null;
      model_number: string | null;
      category_name: string;
      brand_name: string;
      short_description: string | null;
      description: string | null;
      use_cases: string[] | null;
      availability_status: string;
      unit_price: string | null;
      warranty_details: string | null;
      service_details: string | null;
      meta_title: string | null;
      meta_description: string | null;
      geo_summary: string | null;
      geo_regions: string | null;
      faq_items: unknown;
      geo_key_facts: unknown;
    }>(`
      SELECT
        p.id, p.name, p.slug, p.sku, p.model_number,
        c.name AS category_name, b.name AS brand_name,
        p.short_description, p.description, p.use_cases,
        p.availability_status, p.unit_price, p.warranty_details, p.service_details,
        p.meta_title, p.meta_description, p.geo_summary, p.geo_regions,
        p.faq_items, p.geo_key_facts
      FROM products p
      INNER JOIN categories c ON c.id = p.category_id
      INNER JOIN brands b ON b.id = p.brand_id
      ORDER BY p.id ASC
    `),
    pool.query<{
      product_id: number;
      spec_group: string;
      spec_key: string;
      spec_value: string;
    }>(`
      SELECT product_id, spec_group, spec_key, spec_value
      FROM product_specifications
      ORDER BY product_id ASC, display_order ASC, id ASC
    `),
    pool.query<{
      product_id: number;
      variant_name: string | null;
      attributes: Record<string, string> | null;
      sku: string | null;
      unit_price: string | null;
    }>(`
      SELECT product_id, variant_name, attributes, sku, unit_price
      FROM product_variants
      WHERE is_active = TRUE
      ORDER BY product_id ASC, is_default DESC, display_order ASC, id ASC
    `),
  ]);

  const specsByProd = new Map<number, SeoSpecItem[]>();
  for (const s of specRes.rows) {
    if (!specsByProd.has(s.product_id)) specsByProd.set(s.product_id, []);
    specsByProd.get(s.product_id)!.push({
      group: s.spec_group,
      key: s.spec_key,
      value: s.spec_value,
    });
  }

  const varsByProd = new Map<number, SeoVariantItem[]>();
  for (const v of varRes.rows) {
    if (!varsByProd.has(v.product_id)) varsByProd.set(v.product_id, []);
    const attrText = Object.entries(v.attributes || {})
      .map(([k, val]) => `${k}: ${val}`)
      .join(', ');
    const label = cleanStr(v.variant_name) || cleanStr(attrText) || cleanStr(v.sku) || 'Standard';
    varsByProd.get(v.product_id)!.push({
      label,
      sku: v.sku,
      unitPrice: v.unit_price != null ? Number(v.unit_price) : null,
    });
  }

  const ids: number[] = [];
  const metaTitles: string[] = [];
  const metaDescriptions: string[] = [];
  const geoSummaries: string[] = [];
  const geoRegionsList: string[] = [];
  const geoKeyFactsList: string[] = [];
  const faqItemsList: string[] = [];
  let skipped = 0;

  for (const p of prodRes.rows) {
    const existingFaqs = Array.isArray(p.faq_items) ? p.faq_items : [];
    const existingFacts = Array.isArray(p.geo_key_facts) ? p.geo_key_facts : [];
    const hasMetaTitle = Boolean(cleanStr(p.meta_title));
    const hasMetaDesc = Boolean(cleanStr(p.meta_description));
    const hasGeoSummary = Boolean(cleanStr(p.geo_summary));
    const hasGeoRegions = Boolean(cleanStr(p.geo_regions));
    const hasFaqs = existingFaqs.length > 0;
    const hasFacts = existingFacts.length > 0;

    if (
      !overwrite &&
      hasMetaTitle &&
      hasMetaDesc &&
      hasGeoSummary &&
      hasGeoRegions &&
      hasFaqs &&
      hasFacts
    ) {
      skipped++;
      continue;
    }

    const generated = buildProductSeoAeoGeo({
      id: p.id,
      name: p.name,
      slug: p.slug,
      sku: p.sku,
      modelNumber: p.model_number,
      categoryName: p.category_name,
      brandName: p.brand_name,
      shortDescription: p.short_description,
      description: p.description,
      useCases: Array.isArray(p.use_cases) ? p.use_cases : [],
      availabilityStatus: p.availability_status,
      unitPrice: p.unit_price != null ? Number(p.unit_price) : null,
      warrantyDetails: p.warranty_details,
      serviceDetails: p.service_details,
      specs: specsByProd.get(p.id) || [],
      variants: varsByProd.get(p.id) || [],
    });

    ids.push(p.id);
    metaTitles.push(overwrite || !hasMetaTitle ? generated.metaTitle : cleanStr(p.meta_title));
    metaDescriptions.push(
      overwrite || !hasMetaDesc ? generated.metaDescription : cleanStr(p.meta_description)
    );
    geoSummaries.push(
      overwrite || !hasGeoSummary ? generated.geoSummary : cleanStr(p.geo_summary)
    );
    geoRegionsList.push(
      overwrite || !hasGeoRegions ? generated.geoRegions : cleanStr(p.geo_regions)
    );
    geoKeyFactsList.push(
      JSON.stringify(overwrite || !hasFacts ? generated.geoKeyFacts : existingFacts)
    );
    faqItemsList.push(
      JSON.stringify(overwrite || !hasFaqs ? generated.faqItems : existingFaqs)
    );
  }

  if (ids.length > 0) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `
        UPDATE products AS p
        SET
          meta_title = u.meta_title,
          meta_description = u.meta_description,
          geo_summary = u.geo_summary,
          geo_regions = u.geo_regions,
          geo_key_facts = u.geo_key_facts::jsonb,
          faq_items = u.faq_items::jsonb,
          updated_at = NOW()
        FROM UNNEST(
          $1::int[],
          $2::text[],
          $3::text[],
          $4::text[],
          $5::text[],
          $6::text[],
          $7::text[]
        ) AS u(id, meta_title, meta_description, geo_summary, geo_regions, geo_key_facts, faq_items)
        WHERE p.id = u.id
        `,
        [
          ids,
          metaTitles,
          metaDescriptions,
          geoSummaries,
          geoRegionsList,
          geoKeyFactsList,
          faqItemsList,
        ]
      );
      await client.query('COMMIT');
      invalidateCatalogueCache();
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    processed: prodRes.rows.length,
    updated: ids.length,
    skipped,
  };
}
