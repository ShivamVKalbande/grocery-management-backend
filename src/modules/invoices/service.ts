import { PoolConnection } from '../../config/database';
import { addMoney } from '../../utils/decimal';
import { savedVsMrp, stepsOf } from '../pricing/engine';
import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { ordersRepository } from '../orders/repository';
import { shopsRepository } from '../shops/repository';
import { invoicesRepository } from './repository';

export const invoicesService = {
  /**
   * Called from payments/service.ts inside the same transaction that marks a
   * payment PAID, so an invoice can never exist for an unpaid order and a
   * payment can never be marked PAID without one being generated.
   */
  async generateForOrder(conn: PoolConnection, shopId: number, orderId: number, amount: string): Promise<{ id: number; invoiceNumber: string }> {
    const existing = await invoicesRepository.findByOrderId(shopId, orderId);
    if (existing) return { id: existing.id, invoiceNumber: existing.invoice_number };

    const shopCode = await invoicesRepository.lockShopForInvoiceNumber(conn, shopId);
    const seq = (await invoicesRepository.countInvoices(conn, shopId)) + 1;
    const invoiceNumber = `${shopCode}-INV-${String(seq).padStart(6, '0')}`;

    const id = await invoicesRepository.create(conn, shopId, orderId, invoiceNumber, amount);
    return { id, invoiceNumber };
  },

  async getOne(ctx: Ctx, orderId: number) {
    const order = await ordersRepository.findById(ctx.shopId, orderId);
    if (!order) throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
    if (ctx.role === 'CUSTOMER' && order.customer_id !== ctx.customerId) {
      throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
    }

    const invoice = await invoicesRepository.findByOrderId(ctx.shopId, orderId);
    if (!invoice) {
      throw new AppError(404, 'Invoice not yet generated — payment has not been confirmed for this order', 'INVOICE_NOT_FOUND');
    }

    const shop = await shopsRepository.findById(ctx.shopId);
    const items = await ordersRepository.getItems(ctx.shopId, orderId);

    return {
      invoiceNumber: invoice.invoice_number,
      amount: invoice.amount,
      createdAt: invoice.created_at,
      shop: shop ? { name: shop.name, address: shop.address, phone: shop.phone } : null,
      order: { id: order.id, orderNumber: order.order_number, createdAt: order.created_at },
      customer: order.customer_name ? { name: order.customer_name, mobile: order.customer_mobile ?? null } : null,
      items: items.map((i) => ({
        productName: i.product_name,
        productNameHi: i.product_name_hi ?? null,
        productNameMr: i.product_name_mr ?? null,
        unit: i.product_unit,
        quantity: i.quantity,
        unitPrice: i.unit_price,
        // Old stock first at its own price: "1 × ₹80, 1 × ₹85". Absent when the line was one price.
        ...(stepsOf(i.price_steps) ? { priceSteps: stepsOf(i.price_steps)!.map((st) => ({ quantity: st.quantity, unitPrice: st.unitPrice, total: st.total })) } : {}),
        listPrice: i.list_price, // normal price per unit; differs from unitPrice when a quantity price applied
        mrp: i.mrp,
        discount: i.discount,
        discountSource: i.discount_source,
        lineTotal: i.line_total,
      })),
      subtotal: order.subtotal,
      discountTotal: order.discount_total,
      grandTotal: order.grand_total,
      mrpSavings: items.reduce((acc, i) => addMoney(acc, savedVsMrp(i.mrp, i.quantity, i.line_total)), '0.00'),
    };
  },
};
