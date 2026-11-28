import { withTransaction } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { invoicesService } from '../invoices/service';
import { notificationsService } from '../notifications/service';
import { ordersRepository } from '../orders/repository';
import { paymentGateway } from './gateway';
import { paymentsRepository } from './repository';
import { WebhookPayload } from './validation';

export const paymentsService = {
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
      if (payment.method !== 'CASH') {
        throw new AppError(409, 'This order was placed for online payment, not cash', 'WRONG_PAYMENT_METHOD');
      }
      if (payment.status === 'PAID') {
        throw new AppError(409, 'This order has already been marked paid', 'ALREADY_PAID');
      }

      await paymentsRepository.updateStatus(conn, payment.id, 'PAID');
      const invoice = await invoicesService.generateForOrder(conn, ctx.shopId, orderId, payment.amount);

      await writeAuditLog(
        {
          shopId: ctx.shopId,
          userId: ctx.userId,
          action: 'PAYMENT_RECEIVED_CASH',
          entityType: 'ORDER',
          entityId: orderId,
          newValues: { invoiceNumber: invoice.invoiceNumber },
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
