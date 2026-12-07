import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRole, shopAuthMiddleware } from '../../middleware/shopAuth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { productsBulkController as b } from './bulk';
import { missingNamesController } from './missingNames';
import { productsController as c } from './controller';
import { fromMasterController } from './fromMaster';

const router = Router();
router.use(authMiddleware, shopAuthMiddleware);

// Everyone who works in the shop can build the catalogue customers see; customers cannot.
const manage = requireRole('SHOP_OWNER', 'SHOP_MANAGER', 'SHOP_STAFF');

// Bulk import / export as CSV: owner and manager only (one file can change every product). Before '/:id'.
const bulk = requireRole('SHOP_OWNER', 'SHOP_MANAGER');
router.get('/export', bulk, asyncHandler(b.exportCsv)); // ?template=1 for an empty template with two examples
router.post('/import', bulk, asyncHandler(b.importCsv)); // { csv, apply: false } = check only; apply: true = save

// Pick items from the shared master list and add them with this shop's own prices and stock.
router.post('/from-master', manage, asyncHandler(fromMasterController.add));

router.get('/missing-names', bulk, asyncHandler(missingNamesController.list)); // owner/manager: Names to fill in
router.get('/', asyncHandler(c.list));           // staff + customers browse
router.get('/:id', asyncHandler(c.getOne));
router.post('/', manage, asyncHandler(c.create));
router.put('/:id', manage, asyncHandler(c.update));
router.delete('/:id', manage, asyncHandler(c.remove));

router.post('/:id/discounts', manage, asyncHandler(c.addDiscount));
router.delete('/:id/discounts/:discountId', manage, asyncHandler(c.removeDiscount));
router.post('/:id/waiting-price/start', manage, asyncHandler(c.startWaitingPrice)); // the new price starts now
router.delete('/:id/waiting-price', manage, asyncHandler(c.cancelWaitingPrice)); // keep today's price
router.put('/:id/price-tiers', manage, asyncHandler(c.setPriceTiers)); // quantity price slabs, whole set at once

export default router;
