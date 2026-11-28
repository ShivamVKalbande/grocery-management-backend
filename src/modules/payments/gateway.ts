import crypto from 'crypto';
import { env } from '../../config/env';

export interface GatewayOrder {
  gatewayOrderId: string;
  amount: string; // same value handed in, echoed back for the frontend's convenience
  currency: string;
  keyId: string; // public key the frontend's checkout SDK needs
}

/**
 * Abstracts the payment gateway (Razorpay, Cashfree, ...) behind one interface,
 * the same way the spec asks for VoiceService to abstract STT providers.
 * Swap RazorpayGateway's body for the real SDK calls when you have live
 * credentials; nothing in payments/service.ts needs to change.
 */
export interface PaymentGateway {
  createOrder(params: { amount: string; currency: string; receipt: string }): Promise<GatewayOrder>;
  /** Verifies a webhook's signature against the raw request body. Always check this before trusting a payload. */
  verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean;
}

/**
 * STUB — createOrder() does not call out to Razorpay; it fabricates an id so the
 * rest of the flow (storing gateway_order_id, webhook verification, invoice
 * generation) is fully wired and testable before you have live API keys.
 * Replace the body of createOrder with:
 *   const order = await razorpayClient.orders.create({ amount: paiseInt, currency, receipt });
 *   return { gatewayOrderId: order.id, amount: params.amount, currency, keyId: env.payments.gatewayKeyId };
 * verifyWebhookSignature() already implements Razorpay's actual HMAC-SHA256 scheme
 * (hex digest of the raw body, keyed by the webhook secret) — that part needs no change.
 */
export class RazorpayGateway implements PaymentGateway {
  async createOrder(params: { amount: string; currency: string; receipt: string }): Promise<GatewayOrder> {
    const gatewayOrderId = `stub_order_${params.receipt}_${Date.now()}`;
    return { gatewayOrderId, amount: params.amount, currency: params.currency, keyId: env.payments.gatewayKeyId };
  }

  verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
    if (!signature || !env.payments.webhookSecret) return false;
    const expected = crypto.createHmac('sha256', env.payments.webhookSecret).update(rawBody).digest('hex');
    // Constant-time compare so this can't be timed to leak the expected signature byte by byte.
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
}

export const paymentGateway: PaymentGateway = new RazorpayGateway();
