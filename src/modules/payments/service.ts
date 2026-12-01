import { PoolConnection, withTransaction } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { invoicesService } from '../invoices/service';
import { notificationsService } from '../notifications/service';
import { ordersRepository } from '../orders/repository';
import { paymentGateway } from './gateway';
import { paymentsRepository } from './repository';
import { upiPayLink } from './upi';
import { WebhookPayload } from './validation';
import { env } from '../../config/env';

const rupees = (v: string) => `₹${v}`;

/** The order's payment, locked, checked to be a UPI payment still waiting. */
async function lockUpiPayment(conn: PoolConnection, ctx: Ctx, orderId: number, forCustomer: boolean) {
  const order = await ordersRepository.findForUpdate(conn, ctx.shopId, orderId);
  if (!order || (forCustomer && order.customer_id !== ctx.customerId)) throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
  const payment = await paymentsRepository.findForUpdateByOrderId(conn, ctx.shopId, orderId);
  if (!payment) throw new AppError(404, 'No payment record for this order', 'PAYMENT_NOT_FOUND');
  if (payment.channel !== 'UPI') throw new AppError(409, 'This order is not paid by UPI', 'NOT_UPI');
  if (payment.status === 'PAID') throw new AppError(409, 'This order has already been paid', 'ALREADY_PAID');
  if (order.status === 'CANCELLED') throw new AppError(409, 'This order was cancelled', 'ORDER_CANCELLED');
  return { order, payment };
}

export const paymentsService = {
  /**
   * The customer's "Pay by UPI" screen: the UPI link (and its text for a QR code) built here from the
   * shop's UPI ID and the order's own amount. Nothing about who gets paid or how much comes from the phone.
   */
  async upiDetails(ctx: Ctx, orderId: number) {
    if (ctx.role !== 'CUSTOMER') throw new AppError(403, 'Only the customer who placed the order pays for it', 'FORBIDDEN');
    return withTransaction(async (conn) => {
      const { order, payment } = await lockUpiPayment(conn, ctx, orderId, true);
      const shop = await paymentsRepository.shopUpi(ctx.shopId);
      if (!shop.upiId) {
        throw new AppError(409, 'The shop has stopped taking UPI for now. Pay at the counter when you collect your order.', 'UPI_NOT_SET_UP');
      }
      const note = `Order ${order.order_number}`;
      return {
        orderNumber: order.order_number,
        amount: payment.amount,
        upiId: shop.upiId,
        payeeName: shop.payeeName,
        note,
        upiLink: upiPayLink({ upiId: shop.upiId, payeeName: shop.payeeName, amount: payment.amount, note }),
        customerPaidAt: payment.customer_paid_at,
        customerRef: payment.customer_ref,
      };
    });
  },

  /**
   * The customer says "I have paid". This does NOT mark anything paid: it tells the shop to look for the
   * money in their UPI app. Saying it again just updates the reference.
   */
  async customerSaysPaid(ctx: Ctx, orderId: number, reference: string | null) {
    if (ctx.role !== 'CUSTOMER') throw new AppError(403, 'Only the customer who placed the order can say they paid', 'FORBIDDEN');
    const { order, payment } = await withTransaction(async (conn) => {
      const locked = await lockUpiPayment(conn, ctx, orderId, true);
      await paymentsRepository.setCustomerPaid(conn, locked.payment.id, reference);
      await writeAuditLog(
        { shopId: ctx.shopId, userId: ctx.userId, action: 'UPI_CUSTOMER_SAYS_PAID', entityType: 'ORDER', entityId: orderId, newValues: { reference } },
        conn
      );
      return locked;
    });
    notificationsService.notifyVendor(
      ctx.shopId,
      'UPI_TO_CHECK',
      'Check your UPI app',
      `The customer says they paid ${rupees(payment.amount)} for order ${order.order_number}${reference ? ` (UPI ref ${reference})` : ''}. Check that it arrived, then tap Payment received.`
    );
    return { status: 'PENDING' as const, customerPaidAt: new Date(), customerRef: reference };
  },

  /** Owner or manager saw the money arrive in the shop's UPI app. The only way a UPI payment becomes PAID. */
  async confirmUpi(ctx: Ctx, orderId: number) {
    const { order, invoiceNumber, amount } = await withTransaction(async (conn) => {
      const { order, payment } = await lockUpiPayment(conn, ctx, orderId, false);
      await paymentsRepository.confirm(conn, payment.id, ctx.userId);
      const invoice = await invoicesService.generateForOrder(conn, ctx.shopId, orderId, payment.amount);
      await writeAuditLog(
        {
          shopId: ctx.shopId,
          userId: ctx.userId,
          action: 'PAYMENT_RECEIVED_UPI',
          entityType: 'ORDER',
          entityId: orderId,
          newValues: { amount: payment.amount, customerRef: payment.customer_ref, customerHadSaidPaid: !!payment.customer_paid_at, invoiceNumber: invoice.invoiceNumber },
        },
        conn
      );
      return { order, invoiceNumber: invoice.invoiceNumber, amount: payment.amount };
    });
    notificationsService.notifyCustomer(ctx.shopId, order.customer_id, 'PAYMENT_CONFIRMATION', 'Payment received', `The shop has received your ${rupees(amount)} for order ${order.order_number}.`);
    return { status: 'PAID' as const, invoiceNumber };
  },

  /** The money isn't in the shop's UPI app. The customer is told to check, pay again, or pay at the counter. */
  async upiNotReceived(ctx: Ctx, orderId: number) {
    const { order, payment } = await withTransaction(async (conn) => {
      const locked = await lockUpiPayment(conn, ctx, orderId, false);
      if (!locked.payment.customer_paid_at) {
        throw new AppError(409, 'The customer has not said they paid yet', 'NOTHING_TO_CHECK');
      }
      await paymentsRepository.clearCustomerPaid(conn, locked.payment.id);
      await writeAuditLog(
        { shopId: ctx.shopId, userId: ctx.userId, action: 'UPI_NOT_RECEIVED', entityType: 'ORDER', entityId: orderId, oldValues: { customerRef: locked.payment.customer_ref } },
        conn
      );
      return locked;
    });
    notificationsService.notifyCustomer(
      ctx.shopId,
      order.customer_id,
      'PAYMENT_NOT_RECEIVED',
      'Payment not received yet',
      `The shop could not find your ${rupees(payment.amount)} for order ${order.order_number}. Check your UPI app: if the money left your account, show the shop the payment. Otherwise pay again, or pay at the counter.`
    );
    return { status: 'PENDING' as const };
  },

  /** "Payments to check": UPI orders not confirmed yet, the ones the customer says they paid first. */
  async upiWaiting(ctx: Ctx) {
    const rows = await paymentsRepository.upiWaiting(ctx.shopId);
    return {
      data: rows.map((r) => ({
        orderId: Number(r.order_id),
        orderNumber: r.order_number,
        orderStatus: r.order_status,
        amount: r.amount,
        customer: { name: r.customer_name, mobile: r.customer_mobile },
        customerPaidAt: r.customer_paid_at,
        customerRef: r.customer_ref,
        placedAt: r.created_at,
      })),
    };
  },

  /**
   * Creates (or re-creates, if a previous attempt failed) a gateway order for
   * an ONLINE payment. The frontend uses the returned keyId/gatewayOrderId to
   * open the gateway's own checkout UI — we never collect card/UPI details
   * ourselves, and we never mark anything PAID from this call.
   */
  async initiate(ctx: Ctx, orderId: number) {
    if (ctx.role !== 'CUSTOMER') {
      throw new AppError(403, 'Only the customer who placed the order can initiate payment', 'FORBIDDEN');
    }

    return withTransaction(async (conn) => {
      const order = await ordersRepository.findForUpdate(conn, ctx.shopId, orderId);
      if (!order || order.customer_id !== ctx.customerId) {
        throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
      }

      const payment = await paymentsRepository.findForUpdateByOrderId(conn, ctx.shopId, orderId);
      if (!payment) throw new AppError(404, 'No payment record for this order', 'PAYMENT_NOT_FOUND');
      if (payment.method !== 'ONLINE') {
        throw new AppError(409, 'This order was placed for cash payment, not online', 'WRONG_PAYMENT_METHOD');
      }
      if (payment.status === 'PAID') {
        throw new AppError(409, 'This order has already been paid', 'ALREADY_PAID');
      }
      if (payment.channel === 'UPI') {
        throw new AppError(409, "This order is paid by UPI straight to the shop. Use the order's Pay by UPI button.", 'USE_UPI');
      }
      if (!env.payments.gatewayEnabled) {
        throw new AppError(409, 'Card and netbanking payments are not switched on', 'GATEWAY_OFF');
      }

      const gatewayOrder = await paymentGateway.createOrder({
        amount: payment.amount,
        currency: 'INR',
        receipt: order.order_number,
      });

      await paymentsRepository.setGatewayOrderId(conn, payment.id, gatewayOrder.gatewayOrderId);

      await writeAuditLog(
        { shopId: ctx.shopId, userId: ctx.userId, action: 'PAYMENT_INITIATED', entityType: 'ORDER', entityId: orderId, newValues: gatewayOrder },
        conn
      );

      return gatewayOrder;
    });
  },

  /** Staff/owner/manager confirm cash was physically collected. This is the only way a CASH payment becomes PAID. */
  async markCashPaid(ctx: Ctx, orderId: number) {
    await withTransaction(async (conn) => {
      const payment = await paymentsRepository.findForUpdateByOrderId(conn, ctx.shopId, orderId);
      if (!payment) throw new AppError(404, 'No payment record for this order', 'PAYMENT_NOT_FOUND');
      if (payment.status === 'PAID') {
        throw new AppError(409, 'This order has already been marked paid', 'ALREADY_PAID');
      }
      // A UPI order the customer pays in cash at the counter instead. Not a gateway order: the gateway
      // could still report it paid later, and the customer would have paid twice.
      const switchedFromUpi = payment.method === 'ONLINE' && payment.channel === 'UPI';
      if (payment.method !== 'CASH' && !switchedFromUpi) {
        throw new AppError(409, 'This order was placed for online payment, not cash', 'WRONG_PAYMENT_METHOD');
      }
      if (switchedFromUpi && payment.customer_paid_at) {
        throw new AppError(409, 'The customer says they already paid this by UPI. Check your UPI app first: tap Payment received, or Not received.', 'CUSTOMER_SAYS_PAID');
      }
      if (switchedFromUpi) await paymentsRepository.switchToCash(conn, payment.id);

      await paymentsRepository.confirm(conn, payment.id, ctx.userId);
      const invoice = await invoicesService.generateForOrder(conn, ctx.shopId, orderId, payment.amount);

      await writeAuditLog(
        {
          shopId: ctx.shopId,
          userId: ctx.userId,
          action: 'PAYMENT_RECEIVED_CASH',
          entityType: 'ORDER',
          entityId: orderId,
          newValues: { invoiceNumber: invoice.invoiceNumber, ...(switchedFromUpi ? { switchedFrom: 'UPI' } : {}) },
        },
        conn
      );
    });

    const order = await ordersRepository.findById(ctx.shopId, orderId);
    notificationsService.notifyVendor(ctx.shopId, 'PAYMENT_RECEIVED', 'Cash payment received', `Order ${order?.order_number ?? `#${orderId}`} marked paid (cash).`);
    if (order) {
      notificationsService.notifyCustomer(ctx.shopId, order.customer_id, 'PAYMENT_CONFIRMATION', 'Payment confirmed', `Your payment for order ${order.order_number} has been received.`);
    }

    return { status: 'PAID' as const };
  },

  /**
   * The ONLY place an ONLINE payment is ever marked PAID. Signature
   * verification happens in the controller before this is called — never
   * trust a request here without it already having passed that check.
   * Idempotent: a gateway retrying the same webhook after we've already
   * processed it is a no-op, not an error.
   */
  async handleWebhook(payload: WebhookPayload): Promise<void> {
    await withTransaction(async (conn) => {
      const payment = await paymentsRepository.findForUpdateByGatewayOrderId(conn, payload.gatewayOrderId);
      if (!payment) {
        // Gateway sent us an order id we don't recognize. Log and drop rather than error,
        // since erroring just makes the gateway retry a request we can never fulfill.
        return;
      }
      if (payment.status !== 'PENDING') {
        return; // already processed — idempotent no-op
      }

      await paymentsRepository.updateStatus(conn, payment.id, payload.status);

      if (payload.status === 'PAID') {
        await invoicesService.generateForOrder(conn, payment.shop_id, payment.order_id, payment.amount);
      }

      const order = await ordersRepository.findById(payment.shop_id, payment.order_id);
      if (payload.status === 'PAID') {
        notificationsService.notifyVendor(payment.shop_id, 'PAYMENT_RECEIVED', 'Online payment received', `Order ${order?.order_number ?? `#${payment.order_id}`} paid online.`);
        if (order) notificationsService.notifyCustomer(payment.shop_id, order.customer_id, 'PAYMENT_CONFIRMATION', 'Payment confirmed', `Your payment for order ${order.order_number} has been received.`);
      }

      await writeAuditLog(
        {
          shopId: payment.shop_id,
          userId: null, // triggered by the gateway, not a logged-in user
          action: payload.status === 'PAID' ? 'PAYMENT_CONFIRMED_WEBHOOK' : 'PAYMENT_FAILED_WEBHOOK',
          entityType: 'ORDER',
          entityId: payment.order_id,
          newValues: payload,
        },
        conn
      );
    });
  },
};
