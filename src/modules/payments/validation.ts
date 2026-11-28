import { z } from 'zod';

/**
 * Generic stub payload shape — adapt this when you wire a real gateway.
 * Razorpay's actual webhook body nests this under payload.payment.entity /
 * payload.order.entity with its own field names; parse whatever the real
 * gateway sends into this same {gatewayOrderId, status} shape before handing
 * it to paymentsService.handleWebhook, so the rest of the flow never changes.
 */
export const webhookPayloadSchema = z.object({
  gatewayOrderId: z.string().min(1),
  status: z.enum(['PAID', 'FAILED']),
});
export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;
