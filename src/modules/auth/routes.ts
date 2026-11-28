import { Router } from 'express';
import { authController } from './controller';
import { asyncHandler } from '../../utils/asyncHandler';

const router = Router();

// Public routes — no auth/shopAuth middleware, by design.
router.post('/login', asyncHandler(authController.login));
router.post('/set-password', asyncHandler(authController.setPassword)); // first sign-in with a temporary password
router.post('/register', asyncHandler(authController.registerCustomer)); // shop-scoped customer signup
router.post('/refresh', asyncHandler(authController.refresh));

export default router;
