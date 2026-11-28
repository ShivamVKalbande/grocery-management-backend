import { canSeeCosts } from '../shops/costAccess';
import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { writeAuditLog } from '../audit/service';
import { inventoryService } from '../inventory/service';
import { productsService } from '../products/service';
import { signCommandToken, verifyCommandToken } from './commandToken';
import { parseCustomerSearch, parseVendorCommand } from './parser';
import { resolveOneProduct } from './productLookup';
import { convertQuantity } from './units';

type ResolvedCommand =
  | { action: 'ADD_PRODUCT'; name: string; unit: 'KG' | 'GRAM' | 'LITER' | 'ML' | 'PIECE'; purchasePrice: string | null; sellingPrice: string; stock: string }
  | { action: 'ADD_STOCK'; productId: number; quantity: string }
  | { action: 'REMOVE_STOCK'; productId: number; quantity: string; reason: 'DAMAGE' | 'EXPIRY' | 'MANUAL_REMOVE' }
  | { action: 'PRICE_UPDATE'; productId: number; newPrice: string };

export const voiceService = {
  /** Parses the command and, for anything that mutates data, returns a confirmation prompt + token instead of acting. */
  async interpretVendorCommand(ctx: Ctx, text: string) {
    const parsed = parseVendorCommand(text);
    if (!parsed.ok) {
      throw new AppError(400, parsed.error, 'VOICE_PARSE_ERROR');
    }
    const command = parsed.command;

    // Read-only: answered immediately, no confirmation needed.
    if (command.action === 'STOCK_QUERY') {
      const product = await resolveOneProduct(ctx.shopId, command.productName);
      const inv = await inventoryService.getForProduct(ctx, product.id);
      return {
        requiresConfirmation: false as const,
        message: `${product.name} stock is currently ${inv.currentStock} ${product.unit}.`,
        result: inv,
      };
    }

    if (command.action === 'ADD_PRODUCT') {
      const resolved: ResolvedCommand = {
        action: 'ADD_PRODUCT',
        name: command.name,
        unit: command.unit as 'KG' | 'GRAM' | 'LITER' | 'ML' | 'PIECE',
        purchasePrice: command.purchasePrice,
        sellingPrice: command.sellingPrice,
        stock: command.stock,
      };
      const costs = await canSeeCosts(ctx);
      if (costs && command.purchasePrice === null) {
        throw new AppError(400, `Please also say the purchase price (what you pay for it), so profit can be worked out. For example: "Add ${command.name}, 1 kg, purchase price 24 rupees, selling price 30 rupees, stock 50".`, 'VOICE_PARSE_ERROR');
      }
      if (!costs) {
        resolved.purchasePrice = null;
        // Staff who may not see costs: the purchase price is left for the owner or a manager to fill in.
        const preview = `Add product "${command.name}" (${command.unit}), selling price ₹${command.sellingPrice}, opening stock ${command.stock} ${command.unit}? The owner will fill in the purchase price.`;
        return { requiresConfirmation: true as const, preview, confirmationToken: signCommandToken(ctx.shopId, ctx.userId, resolved) };
      }
      const loss = Number(command.sellingPrice) < Number(command.purchasePrice) ? ' Warning: the selling price is below the purchase price.' : ''; // display only
      const preview = `Add product "${command.name}" (${command.unit}), purchase price ₹${command.purchasePrice}, selling price ₹${command.sellingPrice}, opening stock ${command.stock} ${command.unit}?${loss}`;
      return { requiresConfirmation: true as const, preview, confirmationToken: signCommandToken(ctx.shopId, ctx.userId, resolved) };
    }

    if (command.action === 'ADD_STOCK') {
      const product = await resolveOneProduct(ctx.shopId, command.productName);
      // "500 grams" of a product sold per kg becomes 0.500 KG here, before the preview, so what you confirm is what's saved.
      const quantity = convertQuantity(command.quantity, command.unit, product.unit);
      const resolved: ResolvedCommand = { action: 'ADD_STOCK', productId: product.id, quantity };
      const preview = `Add ${quantity} ${product.unit} ${product.name} to stock?`;
      return { requiresConfirmation: true as const, preview, confirmationToken: signCommandToken(ctx.shopId, ctx.userId, resolved) };
    }

    if (command.action === 'REMOVE_STOCK') {
      const product = await resolveOneProduct(ctx.shopId, command.productName);
      const quantity = convertQuantity(command.quantity, command.unit, product.unit);
      const resolved: ResolvedCommand = {
        action: 'REMOVE_STOCK',
        productId: product.id,
        quantity,
        reason: command.reason as 'DAMAGE' | 'EXPIRY' | 'MANUAL_REMOVE',
      };
      const preview = `Remove ${quantity} ${product.unit} ${product.name}? Reason: ${command.reason}`;
      return { requiresConfirmation: true as const, preview, confirmationToken: signCommandToken(ctx.shopId, ctx.userId, resolved) };
    }

    // PRICE_UPDATE
    const product = await resolveOneProduct(ctx.shopId, command.productName);
    const resolved: ResolvedCommand = { action: 'PRICE_UPDATE', productId: product.id, newPrice: command.newPrice };
    const preview = `Change ${product.name} price from ₹${product.selling_price} to ₹${command.newPrice}?`;
    return { requiresConfirmation: true as const, preview, confirmationToken: signCommandToken(ctx.shopId, ctx.userId, resolved) };
  },

  /** Executes a previously-confirmed command. Never called directly from parsed text — always via a signed token. */
  async confirm(ctx: Ctx, token: string) {
    let resolved: ResolvedCommand;
    try {
      resolved = verifyCommandToken<ResolvedCommand>(token, ctx.shopId, ctx.userId);
    } catch {
      throw new AppError(400, 'This confirmation has expired or is invalid — please repeat the voice command', 'INVALID_CONFIRMATION');
    }

    switch (resolved.action) {
      case 'ADD_PRODUCT': {
        const productCode = `VOICE-${resolved.name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').slice(0, 30)}-${Date.now().toString().slice(-5)}`;
        const created = await productsService.create(ctx, {
          productCode,
          name: resolved.name,
          unit: resolved.unit,
          purchasePrice: resolved.purchasePrice ?? undefined,
          sellingPrice: resolved.sellingPrice,
          minStockThreshold: '0',
          openingStock: resolved.stock,
          status: 'ACTIVE',
          isAvailable: true,
        });
        await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'VOICE_ADD_PRODUCT', entityType: 'PRODUCT', entityId: created.id, newValues: resolved });
        return { action: resolved.action, result: created };
      }
      case 'ADD_STOCK': {
        const result = await inventoryService.adjust(ctx, resolved.productId, { type: 'MANUAL_ADD', quantity: resolved.quantity, reason: 'Added via voice command' });
        await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'VOICE_ADD_STOCK', entityType: 'PRODUCT', entityId: resolved.productId, newValues: resolved });
        return { action: resolved.action, result };
      }
      case 'REMOVE_STOCK': {
        const result = await inventoryService.adjust(ctx, resolved.productId, { type: resolved.reason, quantity: resolved.quantity, reason: 'Removed via voice command' });
        await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'VOICE_REMOVE_STOCK', entityType: 'PRODUCT', entityId: resolved.productId, newValues: resolved });
        return { action: resolved.action, result };
      }
      case 'PRICE_UPDATE': {
        const result = await productsService.update(ctx, resolved.productId, { sellingPrice: resolved.newPrice });
        await writeAuditLog({ shopId: ctx.shopId, userId: ctx.userId, action: 'VOICE_PRICE_UPDATE', entityType: 'PRODUCT', entityId: resolved.productId, newValues: resolved });
        return { action: resolved.action, result };
      }
    }
  },

  /** Read-only, shop-scoped, no confirmation step — same guarantee as the regular product search endpoint. */
  async customerSearch(ctx: Ctx, text: string) {
    const term = parseCustomerSearch(text);
    const results = await productsService.list(ctx, { page: 1, limit: 10, q: term });
    return { query: term, ...results };
  },
};
