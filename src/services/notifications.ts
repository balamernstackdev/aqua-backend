import { query } from '../db/pool';
import { sendCustomerOrderEmail } from './mailer';

export type CustomerNotificationEventType =
  | 'order_placed'
  | 'payment_paid'
  | 'payment_failed'
  | 'payment_updated'
  | 'status_updated'
  | 'tracking_updated';

function prettyStatus(status: string): string {
  return status.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function buildStatusMessage(orderNumber: string, status: string): { title: string; message: string } {
  switch (status.toLowerCase()) {
    case 'confirmed':
      return {
        title: `Order Confirmed (${orderNumber})`,
        message: 'Your order has been confirmed and is being prepared for dispatch.',
      };
    case 'dispatched':
      return {
        title: `Order Dispatched (${orderNumber})`,
        message: 'Your order has been handed over to the courier and is on the way.',
      };
    case 'delivered':
      return {
        title: `Order Delivered (${orderNumber})`,
        message: 'Your order has been marked as delivered. Thank you for shopping with Auro Water!',
      };
    case 'cancelled':
      return {
        title: `Order Cancelled (${orderNumber})`,
        message: 'Your order has been cancelled. Contact our support team if you need assistance.',
      };
    default:
      return {
        title: `Order Update (${orderNumber})`,
        message: `Your order status is now ${prettyStatus(status)}.`,
      };
  }
}

async function insertNotificationRow(input: {
  userId: number | null;
  orderId: number;
  orderNumber: string;
  eventType: CustomerNotificationEventType;
  title: string;
  message: string;
}): Promise<void> {
  if (!input.userId || input.userId <= 0) return;
  try {
    await query(
      `
      INSERT INTO customer_notifications (user_id, order_id, order_number, event_type, title, message)
      VALUES ($1, $2, $3, $4, $5, $6)
      `,
      [
        input.userId,
        input.orderId,
        input.orderNumber,
        input.eventType,
        input.title.slice(0, 160),
        input.message,
      ]
    );
  } catch (err) {
    console.warn('[notifications] failed to persist customer notification:', (err as Error).message);
  }
}

function dispatchEmailSafely(payload: Parameters<typeof sendCustomerOrderEmail>[0]): void {
  void sendCustomerOrderEmail(payload).catch((err) => {
    console.warn('[notifications] failed to send customer order email:', (err as Error).message);
  });
}

export async function notifyOrderCreated(input: {
  userId: number | null;
  customerEmail: string | null;
  customerName: string;
  orderId: number;
  orderNumber: string;
  paymentMethod: 'cod' | 'b2b_invoice' | 'razorpay';
  paymentStatus: string;
  subtotalAmount: number | null;
}): Promise<void> {
  const methodLabel =
    input.paymentMethod === 'cod'
      ? 'Cash on Delivery (COD)'
      : input.paymentMethod === 'razorpay'
        ? 'Online (Razorpay)'
        : 'B2B Invoice';

  const title = `Order Placed (${input.orderNumber})`;
  const message =
    input.paymentMethod === 'cod'
      ? `We received your ${methodLabel} order. Our team will confirm dispatch shortly.`
      : input.paymentMethod === 'b2b_invoice'
        ? `We received your ${methodLabel} order. Our team will share the proforma invoice shortly.`
        : `We received your order. Complete payment to confirm dispatch.`;

  await insertNotificationRow({
    userId: input.userId,
    orderId: input.orderId,
    orderNumber: input.orderNumber,
    eventType: 'order_placed',
    title,
    message,
  });

  if (input.customerEmail) {
    dispatchEmailSafely({
      toEmail: input.customerEmail,
      customerName: input.customerName,
      orderNumber: input.orderNumber,
      subject: `Auro Water — ${title}`,
      heading: title,
      message,
      orderStatus: 'placed',
      paymentStatus: input.paymentStatus,
      subtotalAmount: input.subtotalAmount,
    });
  }
}

export async function notifyOrderPaymentEvent(input: {
  userId: number | null;
  customerEmail: string | null;
  customerName: string;
  orderId: number;
  orderNumber: string;
  outcome: 'paid' | 'failed';
  orderStatus: string;
  subtotalAmount: number | null;
  reason?: string | null;
}): Promise<void> {
  const isPaid = input.outcome === 'paid';
  const title = isPaid
    ? `Payment Confirmed (${input.orderNumber})`
    : `Payment Failed (${input.orderNumber})`;
  const message = isPaid
    ? 'Your online payment was verified and your order is confirmed for dispatch.'
    : input.reason
      ? `Your payment could not be completed: ${input.reason}`
      : 'Your payment could not be completed. Please retry or contact support.';

  await insertNotificationRow({
    userId: input.userId,
    orderId: input.orderId,
    orderNumber: input.orderNumber,
    eventType: isPaid ? 'payment_paid' : 'payment_failed',
    title,
    message,
  });

  if (input.customerEmail) {
    dispatchEmailSafely({
      toEmail: input.customerEmail,
      customerName: input.customerName,
      orderNumber: input.orderNumber,
      subject: `Auro Water — ${title}`,
      heading: title,
      message,
      orderStatus: input.orderStatus,
      paymentStatus: isPaid ? 'paid' : 'failed',
      subtotalAmount: input.subtotalAmount,
    });
  }
}

export interface OrderSnapshotForNotify {
  id: number;
  user_id: number | null;
  customer_email: string | null;
  customer_name: string;
  order_number: string;
  order_status: string;
  payment_status: string;
  courier_name: string | null;
  tracking_number: string | null;
  dispatch_notes: string | null;
  subtotal_amount: string | null;
}

export async function notifyOrderAdminChanges(
  prev: OrderSnapshotForNotify,
  next: {
    order_status: string;
    payment_status: string;
    courier_name: string | null;
    tracking_number: string | null;
    dispatch_notes: string | null;
  }
): Promise<void> {
  const statusChanged = prev.order_status !== next.order_status;
  const paymentChanged = prev.payment_status !== next.payment_status;
  const courierChanged = (prev.courier_name || '').trim() !== (next.courier_name || '').trim();
  const trackingChanged = (prev.tracking_number || '').trim() !== (next.tracking_number || '').trim();
  const notesChanged = (prev.dispatch_notes || '').trim() !== (next.dispatch_notes || '').trim();
  const hasTrackingInfo = Boolean(
    (next.courier_name || '').trim() ||
      (next.tracking_number || '').trim() ||
      (next.dispatch_notes || '').trim()
  );
  const trackingUpdated = (courierChanged || trackingChanged || notesChanged) && hasTrackingInfo;

  if (!statusChanged && !paymentChanged && !trackingUpdated) {
    return;
  }

  const messagesForEmail: string[] = [];
  let emailHeading = `Order Update (${prev.order_number})`;

  if (statusChanged) {
    const copy = buildStatusMessage(prev.order_number, next.order_status);
    emailHeading = copy.title;
    messagesForEmail.push(copy.message);
    await insertNotificationRow({
      userId: prev.user_id,
      orderId: prev.id,
      orderNumber: prev.order_number,
      eventType: 'status_updated',
      title: copy.title,
      message: copy.message,
    });
  }

  if (paymentChanged) {
    const payStatus = next.payment_status.toLowerCase();
    const eventType: CustomerNotificationEventType =
      payStatus === 'paid'
        ? 'payment_paid'
        : payStatus === 'failed'
          ? 'payment_failed'
          : 'payment_updated';
    const title =
      payStatus === 'paid'
        ? `Payment Received (${prev.order_number})`
        : payStatus === 'failed'
          ? `Payment Failed (${prev.order_number})`
          : `Payment Status Updated (${prev.order_number})`;
    const message =
      payStatus === 'paid'
        ? 'Your payment has been marked as paid.'
        : `Your payment status is now ${prettyStatus(next.payment_status)}.`;

    if (!statusChanged) emailHeading = title;
    messagesForEmail.push(message);
    await insertNotificationRow({
      userId: prev.user_id,
      orderId: prev.id,
      orderNumber: prev.order_number,
      eventType,
      title,
      message,
    });
  }

  if (trackingUpdated) {
    const parts: string[] = [];
    if (next.courier_name) parts.push(`Courier: ${next.courier_name}`);
    if (next.tracking_number) parts.push(`Tracking / AWB: ${next.tracking_number}`);
    if (parts.length === 0 && next.dispatch_notes) {
      parts.push(next.dispatch_notes);
    }
    const title = `Tracking Updated (${prev.order_number})`;
    const message = parts.join(' • ');
    if (!statusChanged && !paymentChanged) emailHeading = title;
    messagesForEmail.push(`Shipment details updated (${message}).`);
    await insertNotificationRow({
      userId: prev.user_id,
      orderId: prev.id,
      orderNumber: prev.order_number,
      eventType: 'tracking_updated',
      title,
      message,
    });
  }

  if (prev.customer_email) {
    dispatchEmailSafely({
      toEmail: prev.customer_email,
      customerName: prev.customer_name,
      orderNumber: prev.order_number,
      subject: `Auro Water — ${emailHeading}`,
      heading: emailHeading,
      message: messagesForEmail.join(' '),
      orderStatus: next.order_status,
      paymentStatus: next.payment_status,
      subtotalAmount: prev.subtotal_amount != null ? Number(prev.subtotal_amount) : null,
      courierName: next.courier_name,
      trackingNumber: next.tracking_number,
      dispatchNotes: next.dispatch_notes,
    });
  }
}
