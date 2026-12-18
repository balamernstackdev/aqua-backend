import fs from 'fs';
import path from 'path';
import { closePool, getDirectPool } from '../db/pool';
import { hashPassword } from '../utils/auth';

interface JsonVariant {
  sku?: string;
  price?: number;
  attributes?: Record<string, string>;
}

interface JsonProduct {
  slug: string;
  variants?: JsonVariant[];
}

async function main() {
  const forceVariants = process.argv.includes('--force-variants');
  const pool = getDirectPool();
  const client = await pool.connect();

  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@gmail.com').trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin@123';
  const adminName = process.env.ADMIN_NAME || 'Auro Water Admin';

  const customerEmail = (process.env.SEED_CUSTOMER_EMAIL || 'customer@aurowater.in').trim().toLowerCase();
  const customerPassword = process.env.SEED_CUSTOMER_PASSWORD || 'Customer@2026';

  try {
    await client.query('BEGIN');

    // 1. Ensure Admin user exists with updated role & password
    const existingAdmin = await client.query<{ id: number }>(
      'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [adminEmail]
    );

    if (!existingAdmin.rows[0]) {
      await client.query(
        `
        INSERT INTO users (full_name, email, mobile_number, password_hash, role, account_type, city_area, is_active)
        VALUES ($1, $2, $3, $4, 'admin', 'b2b', 'Head Office', TRUE)
        `,
        [adminName, adminEmail, '+91 9800000001', hashPassword(adminPassword)]
      );
      console.log(`[seed-admin] Created admin account: ${adminEmail}`);
    } else {
      await client.query(
        "UPDATE users SET password_hash = $1, role = 'admin', is_active = TRUE, updated_at = NOW() WHERE id = $2",
        [hashPassword(adminPassword), existingAdmin.rows[0].id]
      );
      console.log(`[seed-admin] Updated existing admin account: ${adminEmail}`);
    }

    // 2. Ensure sample Customer user exists
    const existingCustomer = await client.query<{ id: number }>(
      'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [customerEmail]
    );

    if (!existingCustomer.rows[0]) {
      await client.query(
        `
        INSERT INTO users (full_name, email, mobile_number, password_hash, role, account_type, city_area, is_active)
        VALUES ($1, $2, $3, $4, 'customer', 'individual', 'Mumbai', TRUE)
        `,
        ['Auro Customer', customerEmail, '+91 9800000002', hashPassword(customerPassword)]
      );
      console.log(`[seed-admin] Created sample customer account: ${customerEmail}`);
    }

    // Commit admin & sample customer accounts immediately so logins work without waiting for variant sync
    await client.query('COMMIT');
    if (process.argv.includes('--users-only')) {
      return;
    }
    await client.query('BEGIN');

    // 3. Sync variants from frontend/src/data/sampleCatalogue.json
    const jsonPath = path.resolve(__dirname, '../../../frontend/src/data/sampleCatalogue.json');
    if (fs.existsSync(jsonPath)) {
      const catalogue = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as JsonProduct[];
      let syncedProducts = 0;
      let syncedVariants = 0;

      for (const item of catalogue) {
        if (!Array.isArray(item.variants) || item.variants.length === 0) continue;

        const prodRes = await client.query<{ id: number }>(
          'SELECT id FROM products WHERE slug = $1 LIMIT 1',
          [item.slug]
        );
        const productId = prodRes.rows[0]?.id;
        if (!productId) continue;

        const existingVars = await client.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM product_variants WHERE product_id = $1',
          [productId]
        );
        const hasVars = Number(existingVars.rows[0]?.count || 0) > 0;
        if (hasVars && !forceVariants) continue;

        if (forceVariants) {
          await client.query('DELETE FROM product_variants WHERE product_id = $1', [productId]);
        }

        for (let i = 0; i < item.variants.length; i++) {
          const v = item.variants[i];
          const attrs = v.attributes || {};
          const variantName = Object.entries(attrs)
            .map(([k, val]) => `${k}: ${val}`)
            .join(' / ');

            await client.query(
              `
              INSERT INTO product_variants (
                product_id, sku, variant_name, attributes, unit_price,
                availability_status, is_default, is_active, display_order
              )
              VALUES ($1, $2, $3, $4::jsonb, $5, 'in_stock', $6, TRUE, $7)
              ON CONFLICT (sku) DO UPDATE SET
                product_id = EXCLUDED.product_id,
                variant_name = EXCLUDED.variant_name,
                attributes = EXCLUDED.attributes,
                unit_price = EXCLUDED.unit_price,
                is_default = EXCLUDED.is_default,
                is_active = TRUE,
                display_order = EXCLUDED.display_order,
                updated_at = NOW()
              `,
              [
                productId,
                v.sku || null,
                variantName || null,
                JSON.stringify(attrs),
                typeof v.price === 'number' ? v.price : null,
                i === 0,
                i,
              ]
            );
          syncedVariants++;
        }
        syncedProducts++;
      }

      console.log(
        `[seed-admin] Synced ${syncedVariants} variants across ${syncedProducts} products.`
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await closePool();
  }
}

main().catch((err) => {
  console.error('[seed-admin] failed:', err);
  process.exit(1);
});
