import { Request, Response } from 'express';
import { AppError } from '../../middleware/error.middleware';
import { parseId, requireContext } from '../../utils/params';
import { paymentGateway } from './gateway';
import { paymentsService } from './service';
import { customerPaidSchema, webhookPayloadSchema } from './validation';

export const paymentsController = {
  async initiate(req: Request, res: Response) {
    res.json(await paymentsService.initiate(requireContext(req), parseId(req.params.orderId, 'orderId')));
  },

  async upiDetails(req: Request, res: Response) {
    res.json(await paymentsService.upiDetails(requireContext(req), parseId(req.params.orderId, 'orderId')));
  },

  async customerSaysPaid(req: Request, res: Response) {
    const { reference } = customerPaidSchema.parse(req.body ?? {});
    res.json(await paymentsService.customerSaysPaid(requireContext(req), parseId(req.params.orderId, 'orderId'), reference));
  },

  async confirmUpi(req: Request, res: Response) {
    res.json(await paymentsService.confirmUpi(requireContext(req), parseId(req.params.orderId, 'orderId')));
  },

  async upiNotReceived(req: Request, res: Response) {
    res.json(await paymentsService.upiNotReceived(requireContext(req), parseId(req.params.orderId, 'orderId')));
  },

  async upiWaiting(req: Request, res: Response) {
    res.json(await paymentsService.upiWaiting(requireContext(req)));
  },

  async markCashPaid(req: Request, res: Response) {
    res.json(await paymentsService.markCashPaid(requireContext(req), parseId(req.params.orderId, 'orderId')));
  },

  /**
   * req.body here is a raw Buffer — this route is mounted with express.raw(),
   * not express.json(), specifically so the signature can be verified against
   * the exact bytes the gateway signed. Re-stringifying a parsed JSON object
   * is not guaranteed to byte-match what was signed, so never parse-then-verify.
   */
  async webhook(req: Request, res: Response) {
    const rawBody = (req.body as Buffer).toString('utf8');
    const signature = req.header('x-webhook-signature'); // Razorpay's real header is x-razorpay-signature — adjust when you swap gateways

    if (!paymentGateway.verifyWebhookSignature(rawBody, signature)) {
      throw new AppError(400, 'Invalid webhook signature', 'INVALID_SIGNATURE');
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      throw new AppError(400, 'Malformed webhook body', 'MALFORMED_BODY');
    }

    const payload = webhookPayloadSchema.parse(parsedBody);
    await paymentsService.handleWebhook(payload);

    // Gateways retry on anything but a 2xx, so always acknowledge once signature + parsing succeed,
    // even for a gatewayOrderId we don't recognize (handled as a no-op inside handleWebhook).
    res.status(200).json({ received: true });
  },
};
