import express, { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { paymentsController } from './controller';

const router = Router();

// No authMiddleware here by design — the caller is the payment gateway, not a logged-in
// user. Trust is established entirely by the signature check inside the controller,
// which is why this needs the raw body rather than the globally-applied express.json().
router.post('/', express.raw({ type: 'application/json' }), asyncHandler(paymentsController.webhook));

export default router;
