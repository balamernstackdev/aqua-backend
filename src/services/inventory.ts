import type { PoolClient } from 'pg';
import { getPool } from '../db/pool';
import { sanitizeText } from '../utils/sanitize';

export type InventoryMovementType =
  | 'receive'
  | 'reduce'
  | 'adjustment'
  | 'order_deduct'
  | 'order_restore';

export type ManualInventoryOperation = 'receive' | 'reduce' | 'adjustment';

export interface InventoryAdjustmentInput {
  productId: number;
  variantId?: number | null;
  operation: ManualInventoryOperation;
  quantity: number;
  reason: string;
  lowStockThreshold?: number | null;
  adminUserId: number;
  idempotencyKey?: string | null;
}

export interface InventoryAdjustmentResult {
  movementId: number;
  productId: number;
  variantId: number | null;
  movementType: InventoryMovementType;
  previousQuantity: number;
  newQuantity: number;
  quantityChange: number;
  lowStockThreshold: number;
  availabilityStatus: string;
  duplicate: boolean;
}

export class InventoryError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'InventoryError';
    this.statusCode = statusCode;
  }
}

/**
 * Keeps availability_status aligned with tracked stock quantity while preserving
 * non-stock statuses ('made_to_order', 'enquire').
 */
function resolveSyncedAvailability(currentStatus: string, newQuantity: number): string {
  if (currentStatus === 'made_to_order' || currentStatus === 'enquire') {
    return currentStatus;
  }
  return newQuantity > 0 ? 'in_stock' : 'out_of_stock';
}

/**
 * When a variant's stock/availability changes, roll up the parent product's
 * availability_status if it is stock-driven ('in_stock' / 'out_of_stock').
 */
async function syncParentProductAvailabilityFromVariants(
  client: PoolClient,
  productId: number
): Promise<void> {
  const parentRes = await client.query<{ availability_status: string }>(
    'SELECT availability_status FROM products WHERE id = $1 FOR UPDATE',
    [productId]
  );
  const parent = parentRes.rows[0];
  if (!parent) return;
  if (parent.availability_status === 'made_to_order' || parent.availability_status === 'enquire') {
    return;
  }

  const aggRes = await client.query<{ total_stock: string; active_variants: string }>(
    `
    SELECT
      COALESCE(SUM(stock_quantity), 0)::text AS total_stock,
      COUNT(*)::text AS active_variants
    FROM product_variants
    WHERE product_id = $1 AND is_active = TRUE
    `,
    [productId]
  );
  const activeVariants = Number(aggRes.rows[0]?.active_variants || 0);
  if (activeVariants === 0) return;

  const totalStock = Number(aggRes.rows[0]?.total_stock || 0);
  const nextStatus = totalStock > 0 ? 'in_stock' : 'out_of_stock';
  if (nextStatus !== parent.availability_status) {
    await client.query(
      'UPDATE products SET availability_status = $1, updated_at = NOW() WHERE id = $2',
      [nextStatus, productId]
    );
  }
}

/**
 * Transactional stock update for receiving stock, reducing stock, or manual quantity adjustment.
 * Uses row-level FOR UPDATE locks and optional idempotency keys to prevent duplicate submissions
 * or negative stock races.
 */
export async function applyInventoryAdjustment(
  input: InventoryAdjustmentInput
): Promise<InventoryAdjustmentResult> {
  const cleanReason = sanitizeText(input.reason);
  if (cleanReason.length < 3) {
    throw new InventoryError('Please provide a reason (at least 3 characters).', 400);
  }
  if (!Number.isInteger(input.quantity)) {
    throw new InventoryError('Quantity must be a whole number.', 400);
  }
  if ((input.operation === 'receive' || input.operation === 'reduce') && input.quantity <= 0) {
    throw new InventoryError('Quantity must be greater than zero.', 400);
  }
  if (input.operation === 'adjustment' && input.quantity < 0) {
    throw new InventoryError('Stock quantity cannot be negative.', 400);
  }
  if (
    input.lowStockThreshold !== undefined &&
    input.lowStockThreshold !== null &&
    (!Number.isInteger(input.lowStockThreshold) || input.lowStockThreshold < 0)
  ) {
    throw new InventoryError('Low-stock threshold must be a non-negative whole number.', 400);
  }

  const cleanIdempotencyKey = input.idempotencyKey
    ? sanitizeText(input.idempotencyKey).slice(0, 120)
    : null;

  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Idempotency guard: if this exact submission already succeeded, return the recorded result.
    if (cleanIdempotencyKey) {
      const existingMov = await client.query<{
        id: number;
        product_id: number;
        variant_id: number | null;
        movement_type: InventoryMovementType;
        previous_quantity: number;
        new_quantity: number;
        quantity_change: number;
      }>(
        `
        SELECT id, product_id, variant_id, movement_type, previous_quantity, new_quantity, quantity_change
        FROM inventory_movements
        WHERE idempotency_key = $1
        LIMIT 1
        `,
        [cleanIdempotencyKey]
      );

      if (existingMov.rows[0]) {
        const m = existingMov.rows[0];
        let currentThreshold = 5;
        let currentAvail = 'in_stock';
        if (m.variant_id) {
          const vRow = await client.query<{
            low_stock_threshold: number;
            availability_status: string;
          }>(
            'SELECT low_stock_threshold, availability_status FROM product_variants WHERE id = $1',
            [m.variant_id]
          );
          if (vRow.rows[0]) {
            currentThreshold = vRow.rows[0].low_stock_threshold;
            currentAvail = vRow.rows[0].availability_status;
          }
        } else {
          const pRow = await client.query<{
            low_stock_threshold: number;
            availability_status: string;
          }>(
            'SELECT low_stock_threshold, availability_status FROM products WHERE id = $1',
            [m.product_id]
          );
          if (pRow.rows[0]) {
            currentThreshold = pRow.rows[0].low_stock_threshold;
            currentAvail = pRow.rows[0].availability_status;
          }
        }
        await client.query('COMMIT');
        return {
          movementId: m.id,
          productId: m.product_id,
          variantId: m.variant_id,
          movementType: m.movement_type,
          previousQuantity: m.previous_quantity,
          newQuantity: m.new_quantity,
          quantityChange: m.quantity_change,
          lowStockThreshold: currentThreshold,
          availabilityStatus: currentAvail,
          duplicate: true,
        };
      }
    }

    const targetVariantId =
      input.variantId && Number.isInteger(input.variantId) && input.variantId > 0
        ? input.variantId
        : null;

    let previousQuantity = 0;
    let currentThreshold = 5;
    let currentAvailability = 'in_stock';

    if (targetVariantId) {
      const varRes = await client.query<{
        id: number;
        product_id: number;
        stock_quantity: number;
        low_stock_threshold: number;
        availability_status: string;
      }>(
        `
        SELECT id, product_id, stock_quantity, low_stock_threshold, availability_status
        FROM product_variants
        WHERE id = $1 AND product_id = $2
        FOR UPDATE
        `,
        [targetVariantId, input.productId]
      );
      const row = varRes.rows[0];
      if (!row) {
        throw new InventoryError('Product variant not found.', 404);
      }
      previousQuantity = Number(row.stock_quantity || 0);
      currentThreshold = Number(row.low_stock_threshold ?? 5);
      currentAvailability = row.availability_status;
    } else {
      const prodRes = await client.query<{
        id: number;
        stock_quantity: number;
        low_stock_threshold: number;
        availability_status: string;
      }>(
        `
        SELECT id, stock_quantity, low_stock_threshold, availability_status
        FROM products
        WHERE id = $1
        FOR UPDATE
        `,
        [input.productId]
      );
      const row = prodRes.rows[0];
      if (!row) {
        throw new InventoryError('Product not found.', 404);
      }
      previousQuantity = Number(row.stock_quantity || 0);
      currentThreshold = Number(row.low_stock_threshold ?? 5);
      currentAvailability = row.availability_status;
    }

    let newQuantity = previousQuantity;
    let quantityChange = 0;

    if (input.operation === 'receive') {
      quantityChange = input.quantity;
      newQuantity = previousQuantity + input.quantity;
    } else if (input.operation === 'reduce') {
      if (previousQuantity - input.quantity < 0) {
        throw new InventoryError(
          `Cannot reduce by ${input.quantity}. Only ${previousQuantity} unit(s) currently available.`,
          400
        );
      }
      quantityChange = -input.quantity;
      newQuantity = previousQuantity - input.quantity;
    } else {
      // manual adjustment to exact quantity
      newQuantity = input.quantity;
      quantityChange = newQuantity - previousQuantity;
    }

    const nextThreshold =
      input.lowStockThreshold !== undefined && input.lowStockThreshold !== null
        ? input.lowStockThreshold
        : currentThreshold;

    const nextAvailability = resolveSyncedAvailability(currentAvailability, newQuantity);

    if (targetVariantId) {
      await client.query(
        `
        UPDATE product_variants
        SET
          stock_quantity = $1,
          low_stock_threshold = $2,
          availability_status = $3,
          updated_at = NOW()
        WHERE id = $4
        `,
        [newQuantity, nextThreshold, nextAvailability, targetVariantId]
      );
      await syncParentProductAvailabilityFromVariants(client, input.productId);
    } else {
      await client.query(
        `
        UPDATE products
        SET
          stock_quantity = $1,
          low_stock_threshold = $2,
          availability_status = $3,
          updated_at = NOW()
        WHERE id = $4
        `,
        [newQuantity, nextThreshold, nextAvailability, input.productId]
      );
    }

    const movRes = await client.query<{ id: number }>(
      `
      INSERT INTO inventory_movements (
        product_id,
        variant_id,
        movement_type,
        quantity_change,
        previous_quantity,
        new_quantity,
        reason,
        admin_user_id,
        idempotency_key
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING id
      `,
      [
        input.productId,
        targetVariantId,
        input.operation,
        quantityChange,
        previousQuantity,
        newQuantity,
        cleanReason,
        input.adminUserId,
        cleanIdempotencyKey,
      ]
    );

    await client.query('COMMIT');

    return {
      movementId: movRes.rows[0].id,
      productId: input.productId,
      variantId: targetVariantId,
      movementType: input.operation,
      previousQuantity,
      newQuantity,
      quantityChange,
      lowStockThreshold: nextThreshold,
      availabilityStatus: nextAvailability,
      duplicate: false,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Deducts inventory for an order inside an existing transaction (or its own transaction).
 * Idempotent via `orders.inventory_deducted_at` — safe against double deductions.
 * Triggered when an order becomes 'confirmed' (Razorpay payment verification or Admin status update)
 * or jumps directly to 'dispatched'/'delivered'.
 */
export async function deductInventoryForOrder(
  client: PoolClient,
  orderId: number,
  options: { adminUserId?: number | null; reasonPrefix?: string } = {}
): Promise<{ deductedItems: number; skipped: boolean }> {
  const orderRes = await client.query<{
    id: number;
    order_number: string;
    inventory_deducted_at: string | null;
  }>(
    'SELECT id, order_number, inventory_deducted_at FROM orders WHERE id = $1 FOR UPDATE',
    [orderId]
  );

  const order = orderRes.rows[0];
  if (!order || order.inventory_deducted_at) {
    return { deductedItems: 0, skipped: true };
  }

  const itemsRes = await client.query<{
    id: number;
    product_id: number | null;
    variant_id: number | null;
    quantity: number;
  }>(
    `
    SELECT id, product_id, variant_id, quantity
    FROM order_items
    WHERE order_id = $1
    ORDER BY id ASC
    `,
    [orderId]
  );

  let deductedItems = 0;
  const reason = `${options.reasonPrefix || 'Order confirmed'} (${order.order_number})`;

  for (const item of itemsRes.rows) {
    if (!item.product_id || item.quantity <= 0) continue;

    if (item.variant_id) {
      const vRes = await client.query<{
        stock_quantity: number;
        availability_status: string;
      }>(
        'SELECT stock_quantity, availability_status FROM product_variants WHERE id = $1 FOR UPDATE',
        [item.variant_id]
      );
      const vRow = vRes.rows[0];
      if (!vRow) continue;

      const prevQty = Number(vRow.stock_quantity || 0);
      const deductAmt = Math.min(prevQty, item.quantity);
      const newQty = prevQty - deductAmt;

      if (deductAmt > 0) {
        const nextAvail = resolveSyncedAvailability(vRow.availability_status, newQty);
        await client.query(
          `
          UPDATE product_variants
          SET stock_quantity = $1, availability_status = $2, updated_at = NOW()
          WHERE id = $3
          `,
          [newQty, nextAvail, item.variant_id]
        );
        await syncParentProductAvailabilityFromVariants(client, item.product_id);

        await client.query(
          `
          INSERT INTO inventory_movements (
            product_id, variant_id, movement_type, quantity_change,
            previous_quantity, new_quantity, reason, order_id, admin_user_id, idempotency_key
          )
          VALUES ($1, $2, 'order_deduct', $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (idempotency_key) DO NOTHING
          `,
          [
            item.product_id,
            item.variant_id,
            -deductAmt,
            prevQty,
            newQty,
            reason,
            orderId,
            options.adminUserId ?? null,
            `order_deduct:${orderId}:${item.id}`,
          ]
        );
        deductedItems += 1;
      }
    } else {
      const pRes = await client.query<{
        stock_quantity: number;
        availability_status: string;
      }>(
        'SELECT stock_quantity, availability_status FROM products WHERE id = $1 FOR UPDATE',
        [item.product_id]
      );
      const pRow = pRes.rows[0];
      if (!pRow) continue;

      const prevQty = Number(pRow.stock_quantity || 0);
      const deductAmt = Math.min(prevQty, item.quantity);
      const newQty = prevQty - deductAmt;

      if (deductAmt > 0) {
        const nextAvail = resolveSyncedAvailability(pRow.availability_status, newQty);
        await client.query(
          `
          UPDATE products
          SET stock_quantity = $1, availability_status = $2, updated_at = NOW()
          WHERE id = $3
          `,
          [newQty, nextAvail, item.product_id]
        );

        await client.query(
          `
          INSERT INTO inventory_movements (
            product_id, variant_id, movement_type, quantity_change,
            previous_quantity, new_quantity, reason, order_id, admin_user_id, idempotency_key
          )
          VALUES ($1, NULL, 'order_deduct', $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (idempotency_key) DO NOTHING
          `,
          [
            item.product_id,
            -deductAmt,
            prevQty,
            newQty,
            reason,
            orderId,
            options.adminUserId ?? null,
            `order_deduct:${orderId}:${item.id}`,
          ]
        );
        deductedItems += 1;
      }
    }
  }

  await client.query(
    'UPDATE orders SET inventory_deducted_at = NOW(), inventory_restored_at = NULL WHERE id = $1',
    [orderId]
  );

  return { deductedItems, skipped: false };
}

/**
 * Restores previously deducted stock when an order is cancelled.
 * Only restores exact quantities that were recorded as `order_deduct` movements for this order,
 * and is idempotent via `orders.inventory_restored_at`.
 */
export async function restoreInventoryForOrder(
  client: PoolClient,
  orderId: number,
  options: { adminUserId?: number | null; reasonPrefix?: string } = {}
): Promise<{ restoredItems: number; skipped: boolean }> {
  const orderRes = await client.query<{
    id: number;
    order_number: string;
    inventory_deducted_at: string | null;
    inventory_restored_at: string | null;
  }>(
    `
    SELECT id, order_number, inventory_deducted_at, inventory_restored_at
    FROM orders
    WHERE id = $1
    FOR UPDATE
    `,
    [orderId]
  );

  const order = orderRes.rows[0];
  if (!order || !order.inventory_deducted_at || order.inventory_restored_at) {
    return { restoredItems: 0, skipped: true };
  }

  const deductedRes = await client.query<{
    id: number;
    product_id: number;
    variant_id: number | null;
    quantity_change: number;
  }>(
    `
    SELECT id, product_id, variant_id, quantity_change
    FROM inventory_movements
    WHERE order_id = $1 AND movement_type = 'order_deduct'
    ORDER BY id ASC
    `,
    [orderId]
  );

  let restoredItems = 0;
  const reason = `${options.reasonPrefix || 'Order cancelled — stock restored'} (${order.order_number})`;

  for (const mov of deductedRes.rows) {
    const restoreQty = Math.abs(Number(mov.quantity_change || 0));
    if (restoreQty <= 0) continue;

    if (mov.variant_id) {
      const vRes = await client.query<{
        stock_quantity: number;
        availability_status: string;
      }>(
        'SELECT stock_quantity, availability_status FROM product_variants WHERE id = $1 FOR UPDATE',
        [mov.variant_id]
      );
      const vRow = vRes.rows[0];
      if (!vRow) continue;

      const prevQty = Number(vRow.stock_quantity || 0);
      const newQty = prevQty + restoreQty;
      const nextAvail = resolveSyncedAvailability(vRow.availability_status, newQty);

      await client.query(
        `
        UPDATE product_variants
        SET stock_quantity = $1, availability_status = $2, updated_at = NOW()
        WHERE id = $3
        `,
        [newQty, nextAvail, mov.variant_id]
      );
      await syncParentProductAvailabilityFromVariants(client, mov.product_id);

      await client.query(
        `
        INSERT INTO inventory_movements (
          product_id, variant_id, movement_type, quantity_change,
          previous_quantity, new_quantity, reason, order_id, admin_user_id, idempotency_key
        )
        VALUES ($1, $2, 'order_restore', $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (idempotency_key) DO NOTHING
        `,
        [
          mov.product_id,
          mov.variant_id,
          restoreQty,
          prevQty,
          newQty,
          reason,
          orderId,
          options.adminUserId ?? null,
          `order_restore:${orderId}:${mov.id}`,
        ]
      );
      restoredItems += 1;
    } else {
      const pRes = await client.query<{
        stock_quantity: number;
        availability_status: string;
      }>(
        'SELECT stock_quantity, availability_status FROM products WHERE id = $1 FOR UPDATE',
        [mov.product_id]
      );
      const pRow = pRes.rows[0];
      if (!pRow) continue;

      const prevQty = Number(pRow.stock_quantity || 0);
      const newQty = prevQty + restoreQty;
      const nextAvail = resolveSyncedAvailability(pRow.availability_status, newQty);

      await client.query(
        `
        UPDATE products
        SET stock_quantity = $1, availability_status = $2, updated_at = NOW()
        WHERE id = $3
        `,
        [newQty, nextAvail, mov.product_id]
      );

      await client.query(
        `
        INSERT INTO inventory_movements (
          product_id, variant_id, movement_type, quantity_change,
          previous_quantity, new_quantity, reason, order_id, admin_user_id, idempotency_key
        )
        VALUES ($1, NULL, 'order_restore', $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (idempotency_key) DO NOTHING
        `,
        [
          mov.product_id,
          restoreQty,
          prevQty,
          newQty,
          reason,
          orderId,
          options.adminUserId ?? null,
          `order_restore:${orderId}:${mov.id}`,
        ]
      );
      restoredItems += 1;
    }
  }

  await client.query('UPDATE orders SET inventory_restored_at = NOW() WHERE id = $1', [orderId]);
  return { restoredItems, skipped: false };
}
