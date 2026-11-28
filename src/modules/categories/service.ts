import { withTransaction } from '../../config/database';
import { AppError } from '../../middleware/error.middleware';
import { Ctx } from '../../utils/params';
import { categoriesRepository } from './repository';
import { CategoryInput } from './validation';

const notFound = () => new AppError(404, 'Category not found', 'CATEGORY_NOT_FOUND');

async function guardDuplicate<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw new AppError(409, 'A category with this name already exists in your shop', 'CATEGORY_EXISTS');
    }
    throw err;
  }
}

export const categoriesService = {
  async list(ctx: Ctx) {
    const rows = await categoriesRepository.list(ctx.shopId);
    return rows.map((r) => ({ id: r.id, name: r.name, productCount: Number(r.product_count ?? 0) }));
  },

  async create(ctx: Ctx, input: CategoryInput) {
    const id = await guardDuplicate(() => categoriesRepository.insert(ctx.shopId, input.name));
    return { id, name: input.name };
  },

  async rename(ctx: Ctx, id: number, input: CategoryInput) {
    const existing = await categoriesRepository.findById(ctx.shopId, id);
    if (!existing) throw notFound();
    await guardDuplicate(() => categoriesRepository.rename(ctx.shopId, id, input.name));
    return { id, name: input.name };
  },

  async remove(ctx: Ctx, id: number) {
    await withTransaction(async (conn) => {
      const existing = await categoriesRepository.findById(ctx.shopId, id, conn);
      if (!existing) throw notFound();
      const live = await categoriesRepository.countLiveProducts(conn, ctx.shopId, id);
      if (live > 0) {
        throw new AppError(409, `Category still has ${live} product(s). Move or delete them first.`, 'CATEGORY_NOT_EMPTY');
      }
      await categoriesRepository.detachDeletedProducts(conn, ctx.shopId, id);
      await categoriesRepository.remove(conn, ctx.shopId, id);
    });
  },
};
