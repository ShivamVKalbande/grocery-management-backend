import { z } from 'zod';
import { UPI_REF } from './upi';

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

/** "I have paid": the UPI reference is optional (many people won't find it), but must look like one. */
export const customerPaidSchema = z.object({
  reference: z
    .string()
    .trim()
    .max(30)
    .regex(UPI_REF, 'The UPI reference is the 12-digit number in your UPI app, under the payment')
    .optional()
    .nullable()
    .or(z.literal(''))
    .transform((v) => (v ? v : null)),
});
