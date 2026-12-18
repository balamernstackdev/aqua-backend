import fs from 'fs';
import path from 'path';
import { parse } from 'csv-parse/sync';
import { closePool, getDirectPool } from '../db/pool';
import { sanitizeText, slugify } from '../utils/sanitize';

export interface CsvProductRow {
  name: string;
  slug?: string;
  sku?: string;
  model_number?: string;
  category_slug?: string;
  category_name: string;
  brand_slug?: string;
  brand_name: string;
  short_description?: string;
  description?: string;
  use_cases?: string;
  availability_status?: string;
  warranty_details?: string;
  service_details?: string;
  image_url?: string;
  image_alt?: string;
  unit_price?: string;
  specifications?: string;
  is_featured?: string;
  is_sample?: string;
}

const BRAND_LOGO_MAP: Record<string, string> = {
  misty: '/images/brands/misty.webp',
  chrome: '/images/brands/chrome.webp',
  merlin: '/images/brands/merlin.webp',
  wave: '/images/brands/wave.webp',
};

const CATEGORY_METADATA: Record<
  string,
  { shortDescription: string; description: string; imageUrl: string; imageAlt: string; displayOrder: number }
> = {
  'domestic-ro-systems': {
    shortDescription: 'Wall-mounted, under-sink, and high-output residential reverse osmosis units.',
    description:
      'Browse domestic RO systems ranging from compact 12 LPH kitchen models to 80 LPH light-commercial drinking water units.',
    imageUrl: '/images/cat-domestic.webp',
    imageAlt: 'Domestic RO water purification system',
    displayOrder: 1,
  },
  'domestic-water-purifiers': {
    shortDescription: 'Electric UV/UF purifiers and non-electric gravity purifiers for homes.',
    description:
      'Explore electric UV, UF, and non-electric gravity water purifiers suited for low-TDS municipal water and countertop installations.',
    imageUrl: '/images/cat-domestic.webp',
    imageAlt: 'Domestic electric and gravity water purifiers',
    displayOrder: 2,
  },
  'domestic-spares-filters': {
    shortDescription: 'Spun cartridges, inline filters, RO membranes, pumps, SMPS, and housings.',
    description:
      'Replacement domestic filtration consumables and electrical spares including 10-inch sediment cartridges, carbon blocks, membranes, booster pumps, solenoid valves, and pre-filter housings.',
    imageUrl: '/images/cat-spares.webp',
    imageAlt: 'Domestic water purifier filters and spare parts',
    displayOrder: 3,
  },
  'commercial-industrial-ro': {
    shortDescription: 'Skid-mounted RO water plants from 100 LPH to 8000 LPH for institutions and industry.',
    description:
      'Commercial and industrial reverse osmosis water treatment plants engineered for offices, schools, hotels, hospitals, and manufacturing facilities.',
    imageUrl: '/images/cat-industrial.webp',
    imageAlt: 'Commercial and industrial reverse osmosis water plant',
    displayOrder: 4,
  },
  'industrial-spares-membranes': {
    shortDescription: '4040/8040 membranes, FRP vessels, high-pressure pumps, dosing kits, and panels.',
    description:
      'Industrial RO plant components including 4040 and 8040 membrane elements, FRP housings, vertical multistage pumps, dosing pumps, control panels, and flow instrumentation.',
    imageUrl: '/images/cat-industrial-spares.jpg',
    imageAlt: 'Industrial RO membranes, FRP pressure vessel, and high-pressure pump',
    displayOrder: 5,
  },
  'water-dispensers': {
    shortDescription: 'Floor-standing, tabletop, bottleless dispensers, and stainless-steel water coolers.',
    description:
      'Hot, normal, and cold drinking water dispensers alongside stainless-steel commercial storage coolers for workplaces, schools, and clinics.',
    imageUrl: '/images/cat-dispensers.webp',
    imageAlt: 'Drinking water dispensers and commercial water coolers',
    displayOrder: 6,
  },
  'water-softeners-treatment': {
    shortDescription: 'Whole-house softeners, iron removal filters, sand/carbon vessels, and DM plants.',
    description:
      'Water treatment vessels and softening systems designed for hard borewell water, iron reduction, turbidity pre-treatment, and industrial demineralization.',
    imageUrl: '/images/cat-industrial.webp',
    imageAlt: 'Water softeners and pressure vessel treatment plants',
    displayOrder: 7,
  },
  'ultrafiltration-systems': {
    shortDescription: 'Domestic, whole-house, commercial, and industrial hollow-fiber UF skids.',
    description:
      'Ultrafiltration (UF) systems for point-of-use kitchens, whole-house sediment and microbial barrier filtration, and industrial RO pre-treatment.',
    imageUrl: '/images/cat-industrial.webp',
    imageAlt: 'Hollow-fiber ultrafiltration water systems',
    displayOrder: 8,
  },
};

function parseBool(value?: string, fallback = false): boolean {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parseAvailability(value?: string): string {
  const valid = new Set(['in_stock', 'made_to_order', 'enquire', 'out_of_stock']);
  const v = (value || 'enquire').trim().toLowerCase();
  return valid.has(v) ? v : 'enquire';
}

export async function importCatalogueCsv(
  filePath: string,
  options: { clearSamples?: boolean; syncExact?: boolean } = {}
) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`CSV file not found: ${resolved}`);
  }

  const content = fs.readFileSync(resolved, 'utf8');
  const records = resolved.toLowerCase().endsWith('.json')
    ? (JSON.parse(content) as CsvProductRow[])
    : (parse(content, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
      }) as CsvProductRow[]);

  console.log(`[import-csv] parsed ${records.length} rows from ${resolved}`);

  const uniqueCategories = new Map<
    string,
    {
      name: string;
      slug: string;
      shortDescription: string;
      description: string;
      imageUrl: string;
      imageAlt: string;
      displayOrder: number;
      isSample: boolean;
    }
  >();

  const uniqueBrands = new Map<
    string,
    {
      name: string;
      slug: string;
      description: string;
      logoUrl: string | null;
      logoAlt: string;
      isSample: boolean;
    }
  >();

  const normalizedProducts: Array<{
    name: string;
    slug: string;
    sku: string | null;
    modelNumber: string | null;
    categorySlug: string;
    brandSlug: string;
    shortDescription: string | null;
    description: string | null;
    useCases: string[];
    availabilityStatus: string;
    warrantyDetails: string | null;
    serviceDetails: string | null;
    unitPrice: number | null;
    isFeatured: boolean;
    isSample: boolean;
    images: Array<{ url: string; alt: string; isPrimary: boolean; order: number }>;
    specs: Array<{ group: string; key: string; value: string; order: number }>;
  }> = [];

  for (const row of records) {
    const name = sanitizeText(row.name || '');
    const categoryName = sanitizeText(row.category_name || '');
    const brandName = sanitizeText(row.brand_name || '');
    if (!name || !categoryName || !brandName) continue;

    const isSample = parseBool(row.is_sample, false);
    const isFeatured = parseBool(row.is_featured, false);
    const productSlug = slugify(row.slug || name);
    const categorySlug = slugify(row.category_slug || categoryName);
    const brandSlug = slugify(row.brand_slug || brandName);

    const catMeta = CATEGORY_METADATA[categorySlug];
    if (!uniqueCategories.has(categorySlug)) {
      uniqueCategories.set(categorySlug, {
        name: categoryName,
        slug: categorySlug,
        shortDescription:
          catMeta?.shortDescription || `Browse ${categoryName} listed in the Auro Water catalogue.`,
        description:
          catMeta?.description || `Explore ${categoryName} available for enquiry through Auro Water.`,
        imageUrl: catMeta?.imageUrl || '/images/cat-domestic.webp',
        imageAlt: catMeta?.imageAlt || categoryName,
        displayOrder: catMeta?.displayOrder || 99,
        isSample,
      });
    } else if (!isSample) {
      uniqueCategories.get(categorySlug)!.isSample = false;
    }

    if (!uniqueBrands.has(brandSlug)) {
      uniqueBrands.set(brandSlug, {
        name: brandName,
        slug: brandSlug,
        description: isSample
          ? `Sample catalogue brand placeholder (${brandName}). Replace with verified brand details when importing real inventory.`
          : `Browse ${brandName} water purification systems and spares available at Auro Water.`,
        logoUrl: BRAND_LOGO_MAP[brandSlug] || null,
        logoAlt: brandName,
        isSample,
      });
    } else if (!isSample) {
      uniqueBrands.get(brandSlug)!.isSample = false;
    }

    const useCases = (row.use_cases || '')
      .split('|')
      .map((u) => sanitizeText(u))
      .filter(Boolean);

    const imageUrls = (row.image_url || '/images/cat-domestic.webp')
      .split('|')
      .map((u) => sanitizeText(u))
      .filter(Boolean);
    const primaryAlt = sanitizeText(row.image_alt || name);

    const specs: Array<{ group: string; key: string; value: string; order: number }> = [];
    if (row.specifications) {
      let order = 0;
      for (const spec of row.specifications.split('|').map((s) => s.trim()).filter(Boolean)) {
        const eqIdx = spec.indexOf('=');
        if (eqIdx === -1) continue;
        const left = spec.slice(0, eqIdx).trim();
        const value = sanitizeText(spec.slice(eqIdx + 1));
        const colonIdx = left.indexOf(':');
        const group =
          colonIdx !== -1 ? sanitizeText(left.slice(0, colonIdx)) || 'General' : 'General';
        const key = colonIdx !== -1 ? sanitizeText(left.slice(colonIdx + 1)) : sanitizeText(left);
        if (key && value) {
          specs.push({
            group: group.slice(0, 100),
            key: key.slice(0, 120),
            value: value.slice(0, 300),
            order: order++,
          });
        }
      }
    }

    normalizedProducts.push({
      name,
      slug: productSlug,
      sku: row.sku ? sanitizeText(row.sku) : null,
      modelNumber: row.model_number ? sanitizeText(row.model_number) : null,
      categorySlug,
      brandSlug,
      shortDescription: row.short_description ? sanitizeText(row.short_description) : null,
      description: row.description ? sanitizeText(row.description) : null,
      useCases,
      availabilityStatus: parseAvailability(row.availability_status),
      warrantyDetails: row.warranty_details ? sanitizeText(row.warranty_details) : null,
      serviceDetails: row.service_details ? sanitizeText(row.service_details) : null,
      unitPrice: row.unit_price && !Number.isNaN(Number(row.unit_price)) ? Number(row.unit_price) : null,
      isFeatured,
      isSample,
      images: imageUrls.map((url, idx) => ({
        url,
        alt: idx === 0 ? primaryAlt : `${name} - view ${idx + 1}`,
        isPrimary: idx === 0,
        order: idx,
      })),
      specs,
    });
  }

  const pool = getDirectPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    if (options.clearSamples) {
      console.log('[import-csv] clearing existing sample records...');
      await client.query('DELETE FROM products WHERE is_sample = TRUE');
      await client.query(
        'DELETE FROM categories WHERE is_sample = TRUE AND id NOT IN (SELECT DISTINCT category_id FROM products)'
      );
      await client.query(
        'DELETE FROM brands WHERE is_sample = TRUE AND id NOT IN (SELECT DISTINCT brand_id FROM products)'
      );
    }

    // 1. Bulk upsert categories
    const cats = Array.from(uniqueCategories.values());
    const catRes = await client.query<{ id: number; slug: string }>(
      `
      INSERT INTO categories (name, slug, short_description, description, image_url, image_alt, display_order, is_sample)
      SELECT * FROM UNNEST(
        $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::boolean[]
      )
      ON CONFLICT (slug) DO UPDATE SET
        name = EXCLUDED.name,
        short_description = COALESCE(EXCLUDED.short_description, categories.short_description),
        description = COALESCE(EXCLUDED.description, categories.description),
        image_url = COALESCE(EXCLUDED.image_url, categories.image_url),
        image_alt = COALESCE(EXCLUDED.image_alt, categories.image_alt),
        display_order = EXCLUDED.display_order,
        is_sample = CASE WHEN EXCLUDED.is_sample = FALSE THEN FALSE ELSE categories.is_sample END,
        updated_at = NOW()
      RETURNING id, slug
      `,
      [
        cats.map((c) => c.name),
        cats.map((c) => c.slug),
        cats.map((c) => c.shortDescription),
        cats.map((c) => c.description),
        cats.map((c) => c.imageUrl),
        cats.map((c) => c.imageAlt),
        cats.map((c) => c.displayOrder),
        cats.map((c) => c.isSample),
      ]
    );
    const catIdBySlug = new Map(catRes.rows.map((r) => [r.slug, r.id]));

    // 2. Bulk upsert brands
    const brands = Array.from(uniqueBrands.values());
    const brandRes = await client.query<{ id: number; slug: string }>(
      `
      INSERT INTO brands (name, slug, description, logo_url, logo_alt, is_sample)
      SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[])
      ON CONFLICT (slug) DO UPDATE SET
        name = EXCLUDED.name,
        description = EXCLUDED.description,
        logo_url = COALESCE(EXCLUDED.logo_url, brands.logo_url),
        logo_alt = EXCLUDED.logo_alt,
        is_sample = CASE WHEN EXCLUDED.is_sample = FALSE THEN FALSE ELSE brands.is_sample END,
        updated_at = NOW()
      RETURNING id, slug
      `,
      [
        brands.map((b) => b.name),
        brands.map((b) => b.slug),
        brands.map((b) => b.description),
        brands.map((b) => b.logoUrl),
        brands.map((b) => b.logoAlt),
        brands.map((b) => b.isSample),
      ]
    );
    const brandIdBySlug = new Map(brandRes.rows.map((r) => [r.slug, r.id]));

    // 3. Bulk upsert products via JSON payload (preserves text[] use_cases cleanly)
    const productPayloads = normalizedProducts.map((p) => ({
      name: p.name,
      slug: p.slug,
      sku: p.sku,
      model_number: p.modelNumber,
      category_id: catIdBySlug.get(p.categorySlug)!,
      brand_id: brandIdBySlug.get(p.brandSlug)!,
      short_description: p.shortDescription,
      description: p.description,
      use_cases: p.useCases,
      availability_status: p.availabilityStatus,
      warranty_details: p.warrantyDetails,
      service_details: p.serviceDetails,
      unit_price: p.unitPrice,
      is_featured: p.isFeatured,
      is_sample: p.isSample,
    }));

    const prodRes = await client.query<{ id: number; slug: string }>(
      `
      INSERT INTO products (
        name, slug, sku, model_number, category_id, brand_id,
        short_description, description, use_cases, availability_status,
        warranty_details, service_details, unit_price, is_featured, is_sample, is_active
      )
      SELECT
        r.name, r.slug, r.sku, r.model_number, r.category_id, r.brand_id,
        r.short_description, r.description, r.use_cases, r.availability_status,
        r.warranty_details, r.service_details, r.unit_price, r.is_featured, r.is_sample, TRUE
      FROM jsonb_to_recordset($1::jsonb) AS r(
        name text,
        slug text,
        sku text,
        model_number text,
        category_id int,
        brand_id int,
        short_description text,
        description text,
        use_cases text[],
        availability_status text,
        warranty_details text,
        service_details text,
        unit_price numeric,
        is_featured boolean,
        is_sample boolean
      )
      ON CONFLICT (slug) DO UPDATE SET
        name = EXCLUDED.name,
        sku = EXCLUDED.sku,
        model_number = EXCLUDED.model_number,
        category_id = EXCLUDED.category_id,
        brand_id = EXCLUDED.brand_id,
        short_description = EXCLUDED.short_description,
        description = EXCLUDED.description,
        use_cases = EXCLUDED.use_cases,
        availability_status = EXCLUDED.availability_status,
        warranty_details = EXCLUDED.warranty_details,
        service_details = EXCLUDED.service_details,
        unit_price = EXCLUDED.unit_price,
        is_featured = EXCLUDED.is_featured,
        is_sample = EXCLUDED.is_sample,
        is_active = TRUE,
        updated_at = NOW()
      RETURNING id, slug
      `,
      [JSON.stringify(productPayloads)]
    );
    const prodIdBySlug = new Map(prodRes.rows.map((r) => [r.slug, r.id]));
    const importedProductIds = prodRes.rows.map((r) => r.id);

    // 4. Bulk replace images for imported products
    await client.query('DELETE FROM product_images WHERE product_id = ANY($1::int[])', [
      importedProductIds,
    ]);

    const imgProdIds: number[] = [];
    const imgUrls: string[] = [];
    const imgAlts: string[] = [];
    const imgPrimaries: boolean[] = [];
    const imgOrders: number[] = [];

    for (const p of normalizedProducts) {
      const pid = prodIdBySlug.get(p.slug);
      if (!pid) continue;
      for (const img of p.images) {
        imgProdIds.push(pid);
        imgUrls.push(img.url);
        imgAlts.push(img.alt);
        imgPrimaries.push(img.isPrimary);
        imgOrders.push(img.order);
      }
    }

    if (imgProdIds.length > 0) {
      await client.query(
        `
        INSERT INTO product_images (product_id, image_url, alt_text, is_primary, display_order)
        SELECT * FROM UNNEST($1::int[], $2::text[], $3::text[], $4::boolean[], $5::int[])
        `,
        [imgProdIds, imgUrls, imgAlts, imgPrimaries, imgOrders]
      );
    }

    // 5. Bulk replace specifications for imported products
    await client.query('DELETE FROM product_specifications WHERE product_id = ANY($1::int[])', [
      importedProductIds,
    ]);

    const specProdIds: number[] = [];
    const specGroups: string[] = [];
    const specKeys: string[] = [];
    const specValues: string[] = [];
    const specOrders: number[] = [];

    for (const p of normalizedProducts) {
      const pid = prodIdBySlug.get(p.slug);
      if (!pid) continue;
      for (const sp of p.specs) {
        specProdIds.push(pid);
        specGroups.push(sp.group);
        specKeys.push(sp.key);
        specValues.push(sp.value);
        specOrders.push(sp.order);
      }
    }

    if (specProdIds.length > 0) {
      await client.query(
        `
        INSERT INTO product_specifications (product_id, spec_group, spec_key, spec_value, display_order)
        SELECT * FROM UNNEST($1::int[], $2::text[], $3::text[], $4::text[], $5::int[])
        `,
        [specProdIds, specGroups, specKeys, specValues, specOrders]
      );
    }

    if (options.syncExact) {
      await client.query('DELETE FROM products WHERE NOT (id = ANY($1::int[]))', [
        importedProductIds,
      ]);
      await client.query(
        'DELETE FROM categories WHERE id NOT IN (SELECT DISTINCT category_id FROM products)'
      );
      await client.query(
        'DELETE FROM brands WHERE id NOT IN (SELECT DISTINCT brand_id FROM products)'
      );
    }

    await client.query('COMMIT');
    console.log(
      `[import-csv] successfully imported/updated ${normalizedProducts.length} products, ${cats.length} categories, ${brands.length} brands.`
    );
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// CLI entry point
if (require.main === module) {
  const args = process.argv.slice(2);
  const fileIdx = args.indexOf('--file');
  const filePath =
    fileIdx !== -1 && args[fileIdx + 1]
      ? args[fileIdx + 1]
      : path.resolve(__dirname, '../../../database/data/sample_catalogue.csv');
  const clearSamples = args.includes('--clear-samples');
  const syncExact = args.includes('--sync-exact');

  importCatalogueCsv(filePath, { clearSamples, syncExact })
    .then(() => closePool())
    .catch(async (err) => {
      console.error('[import-csv] failed:', err);
      await closePool();
      process.exit(1);
    });
}
