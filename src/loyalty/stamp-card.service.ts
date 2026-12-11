import {
  BadRequestException,
  Injectable,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';

const APP_ID = 'default';

export type StampCardPublic = {
  enabled: boolean;
  stampsRequired: number;
  title: string;
  subtitle: string;
  stamps: number;
  stampsTowardReward: number;
  freeDrinkAvailable: boolean;
  /** True when a free drink is already attached to an open (not completed) order. */
  freeDrinkPending: boolean;
  freeDrinksEarned: number;
};

const ACTIVE_ORDER_STATUSES = [
  'RECEIVED',
  'PREPARING',
  'READY_FOR_PICKUP',
] as const;

@Injectable()
export class StampCardService {
  constructor(private readonly prisma: PrismaService) {}

  async getConfig() {
    const row = await this.prisma.appConfig.upsert({
      where: { id: APP_ID },
      create: { id: APP_ID },
      update: {},
    });
    return {
      enabled: row.stampCardEnabled,
      stampsRequired: Math.max(1, row.stampCardRequired || 8),
      title: row.stampCardTitle?.trim() || 'Stamp Card',
      subtitle:
        row.stampCardSubtitle?.trim() ||
        'Collect 8 drinks on the app — the 9th is free',
    };
  }

  async updateConfig(input: {
    enabled?: boolean;
    stampsRequired?: number;
    title?: string | null;
    subtitle?: string | null;
  }) {
    const data: Prisma.AppConfigUpdateInput = {};
    if (typeof input.enabled === 'boolean') data.stampCardEnabled = input.enabled;
    if (typeof input.stampsRequired === 'number') {
      if (input.stampsRequired < 1 || input.stampsRequired > 50) {
        throw new BadRequestException('Stamps required must be between 1 and 50');
      }
      data.stampCardRequired = input.stampsRequired;
    }
    if (input.title !== undefined) data.stampCardTitle = input.title?.trim() || null;
    if (input.subtitle !== undefined) {
      data.stampCardSubtitle = input.subtitle?.trim() || null;
    }
    const row = await this.prisma.appConfig.upsert({
      where: { id: APP_ID },
      create: {
        id: APP_ID,
        stampCardEnabled: input.enabled ?? true,
        stampCardRequired: input.stampsRequired ?? 8,
        stampCardTitle: input.title?.trim() || 'Stamp Card',
        stampCardSubtitle:
          input.subtitle?.trim() ||
          'Collect 8 drinks on the app — the 9th is free',
      },
      update: data,
    });
    return {
      enabled: row.stampCardEnabled,
      stampsRequired: row.stampCardRequired,
      title: row.stampCardTitle,
      subtitle: row.stampCardSubtitle,
      updatedAt: row.updatedAt,
    };
  }

  private async getOrCreateCard(customerId: string) {
    return this.prisma.customerStampCard.upsert({
      where: { customerId },
      create: { customerId },
      update: {},
    });
  }

  async getCustomerView(customerId: string): Promise<StampCardPublic> {
    const [config, card, pendingRedeem] = await Promise.all([
      this.getConfig(),
      this.getOrCreateCard(customerId),
      // Only kitchen-active orders hold a redeem. Declined/cancelled must not
      // permanently block the free drink or leave the card stuck at N/N.
      this.prisma.order.count({
        where: {
          customerId,
          redeemedStampReward: true,
          stampApplied: false,
          status: { in: [...ACTIVE_ORDER_STATUSES] },
        },
      }),
    ]);
    const stampsTowardReward = Math.min(card.stamps, config.stampsRequired);
    const freeDrinkPending = pendingRedeem > 0;
    const freeDrinkAvailable =
      config.enabled &&
      card.stamps >= config.stampsRequired &&
      !freeDrinkPending;

    return {
      enabled: config.enabled,
      stampsRequired: config.stampsRequired,
      title: config.title,
      subtitle: config.subtitle,
      stamps: card.stamps,
      stampsTowardReward,
      freeDrinkAvailable,
      freeDrinkPending,
      freeDrinksEarned: card.freeDrinksEarned,
    };
  }

  /** Highest single-unit price among lines — that amount becomes free. */
  pickFreeDrinkDiscount(
    lines: { unit: Prisma.Decimal; total: Prisma.Decimal }[],
  ): Prisma.Decimal {
    if (!lines.length) return new Prisma.Decimal(0);
    return lines.reduce(
      (best, line) => (line.unit.greaterThan(best) ? line.unit : best),
      lines[0].unit,
    );
  }

  async assertCanRedeem(customerId: string) {
    const view = await this.getCustomerView(customerId);
    if (!view.enabled) {
      throw new BadRequestException('Stamp card rewards are disabled');
    }
    if (!view.freeDrinkAvailable) {
      throw new BadRequestException(
        'No free drink available yet — keep collecting stamps',
      );
    }
    return view;
  }

  /**
   * Stamps from order lines: quantity × product.stampsAwarded (default 1 if
   * the product was removed). Matches admin “stamps linked to product”.
   */
  private stampsFromItems(
    items: {
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal;
      product: { stampsAwarded: number } | null;
    }[],
  ): { total: number; freeUnitStamps: number } {
    let total = 0;
    let freeUnitStamps = 1;
    let bestUnit = new Prisma.Decimal(-1);

    for (const item of items) {
      const qty = Math.max(0, item.quantity | 0);
      const perUnit = Math.max(0, item.product?.stampsAwarded ?? 1);
      total += qty * perUnit;
      if (item.unitPriceSnapshot.greaterThan(bestUnit)) {
        bestUnit = item.unitPriceSnapshot;
        freeUnitStamps = perUnit;
      }
    }

    return { total, freeUnitStamps };
  }

  /**
   * Called when order becomes COMPLETED.
   * Avoids short interactive transactions (Railway latency often exceeds 5s).
   */
  async applyOnOrderCompleted(order: {
    id: string;
    customerId: string;
    redeemedStampReward: boolean;
    stampApplied: boolean;
  }) {
    if (order.stampApplied) return;

    const config = await this.getConfig();

    // Atomically claim this order so retries / double-completes can't double-stamp.
    const claimed = await this.prisma.order.updateMany({
      where: { id: order.id, stampApplied: false },
      data: { stampApplied: true },
    });
    if (claimed.count === 0) return;

    if (!config.enabled) return;

    try {
      // Prefer per-product stampsAwarded; fall back to 1-per-unit so older
      // published APKs / DBs without that column still reset correctly.
      const items = await this.loadOrderStampItems(order.id);
      const { total, freeUnitStamps } = this.stampsFromItems(items);
      // A redeemed free drink does not earn its product stamps; other lines still do.
      const earned = order.redeemedStampReward
        ? Math.max(0, total - freeUnitStamps)
        : total;

      await this.getOrCreateCard(order.customerId);

      if (order.redeemedStampReward) {
        const card = await this.prisma.customerStampCard.findUniqueOrThrow({
          where: { customerId: order.customerId },
        });
        // Spend one full reward cycle, then add any other stamps from this order.
        // Example: 8/8 + free redeem → 0, then +earned from extra paid items.
        const afterRedeem = Math.max(0, card.stamps - config.stampsRequired);
        await this.prisma.customerStampCard.update({
          where: { customerId: order.customerId },
          data: {
            stamps: afterRedeem + earned,
            lifetimeStamps: { increment: earned },
            freeDrinksEarned: { increment: 1 },
          },
        });
      } else if (earned > 0) {
        await this.prisma.customerStampCard.update({
          where: { customerId: order.customerId },
          data: {
            stamps: { increment: earned },
            lifetimeStamps: { increment: earned },
          },
        });
      }
    } catch (err) {
      // Allow a later retry (idempotent COMPLETED path) to re-apply.
      await this.prisma.order.updateMany({
        where: { id: order.id, stampApplied: true },
        data: { stampApplied: false },
      });
      throw err;
    }
  }

  /** Load line stamps with safe fallback for older schemas / published apps. */
  private async loadOrderStampItems(orderId: string): Promise<
    {
      quantity: number;
      unitPriceSnapshot: Prisma.Decimal;
      product: { stampsAwarded: number } | null;
    }[]
  > {
    try {
      return await this.prisma.orderItem.findMany({
        where: { orderId },
        select: {
          quantity: true,
          unitPriceSnapshot: true,
          product: { select: { stampsAwarded: true } },
        },
      });
    } catch {
      const legacy = await this.prisma.orderItem.findMany({
        where: { orderId },
        select: { quantity: true, unitPriceSnapshot: true },
      });
      return legacy.map((row) => ({
        quantity: row.quantity,
        unitPriceSnapshot: row.unitPriceSnapshot,
        product: { stampsAwarded: 1 },
      }));
    }
  }

  /**
   * Admin repair for stuck cards on already-published APKs.
   * Uses the same loyalty fields old clients already poll.
   */
  async adminResetCard(
    customerId: string,
    opts?: { stamps?: number; applyStuckCompleted?: boolean },
  ) {
    const customer = await this.prisma.user.findFirst({
      where: { id: customerId, role: Role.CUSTOMER },
      select: { id: true },
    });
    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    // 1) Finish completed free-drink orders that never applied (real reset).
    if (opts?.applyStuckCompleted !== false) {
      const stuck = await this.prisma.order.findMany({
        where: {
          customerId,
          redeemedStampReward: true,
          stampApplied: false,
          status: 'COMPLETED',
        },
        select: {
          id: true,
          customerId: true,
          redeemedStampReward: true,
          stampApplied: true,
        },
      });
      for (const order of stuck) {
        await this.applyOnOrderCompleted(order);
      }
    }

    // 2) Release redeem holds on declined/other terminal orders so
    // GET /loyalty/stamp-card (used by published APKs) unblocks again.
    await this.prisma.order.updateMany({
      where: {
        customerId,
        redeemedStampReward: true,
        stampApplied: false,
        status: { notIn: [...ACTIVE_ORDER_STATUSES, 'COMPLETED'] },
      },
      data: { stampApplied: true },
    });

    const nextStamps =
      typeof opts?.stamps === 'number' && Number.isFinite(opts.stamps)
        ? Math.max(0, Math.trunc(opts.stamps))
        : 0;

    await this.getOrCreateCard(customerId);
    await this.prisma.customerStampCard.update({
      where: { customerId },
      data: { stamps: nextStamps },
    });

    return this.getCustomerView(customerId);
  }

  /**
   * Admin: customers who earned free drinks + recent free-drink orders.
   */
  async listRedemptions(limit = 50) {
    const take = Math.min(100, Math.max(1, Math.trunc(limit) || 50));
    const [orders, leaders] = await Promise.all([
      this.prisma.order.findMany({
        where: { redeemedStampReward: true },
        orderBy: { createdAt: 'desc' },
        take,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          freeDrinkDiscount: true,
          stampApplied: true,
          createdAt: true,
          statusChangedAt: true,
          customer: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
            },
          },
        },
      }),
      this.prisma.customerStampCard.findMany({
        where: { freeDrinksEarned: { gt: 0 } },
        orderBy: { freeDrinksEarned: 'desc' },
        take,
        select: {
          freeDrinksEarned: true,
          stamps: true,
          lifetimeStamps: true,
          updatedAt: true,
          customer: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
            },
          },
        },
      }),
    ]);

    return {
      redemptions: orders.map((o) => ({
        orderId: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        freeDrinkDiscount: Number(o.freeDrinkDiscount),
        stampApplied: o.stampApplied,
        createdAt: o.createdAt,
        completedAt:
          o.status === 'COMPLETED' ? o.statusChangedAt : null,
        customer: o.customer,
      })),
      customers: leaders.map((row) => ({
        customerId: row.customer.id,
        name: row.customer.name,
        email: row.customer.email,
        phone: row.customer.phone,
        freeDrinksEarned: row.freeDrinksEarned,
        stamps: row.stamps,
        lifetimeStamps: row.lifetimeStamps,
        updatedAt: row.updatedAt,
      })),
    };
  }
}

@Module({
  providers: [StampCardService],
  exports: [StampCardService],
})
export class StampCardModule {}
