import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "ponder:registry";

/**
 * Regression coverage for #488: a queued cancellation (`isQueuedCancellation` /
 * `pendingCancellation` = true) is emitted while the investor still has an approved but
 * unclaimed epoch. Its `pendingAmount` is the on-chain `userOrder.pending`, which is only
 * reduced at claim time, so it must not overwrite the indexer-side pending amount.
 *
 * The handlers run against an in-memory stand-in for the entity services so the full
 * approve → queued cancellation → approve → claim sequence can be replayed.
 */

type PendingRow = { pending: bigint; queued: bigint };
type OrderRow = { account: string; index: number; approved: bigint };

const store = vi.hoisted(() => ({
  pendingRedeem: new Map<string, { pending: bigint; queued: bigint }>(),
  pendingInvest: new Map<string, { pending: bigint; queued: bigint }>(),
  redeemOrders: [] as { account: string; index: number; approved: bigint }[],
  investOrders: [] as { account: string; index: number; approved: bigint }[],
}));

vi.mock("../../../src/helpers/multiMapper", () => ({ multiMapper: () => undefined }));
vi.mock("../../../src/helpers/snapshotter", () => ({ snapshotter: async () => undefined }));
vi.mock("../../../src/config/basin", () => ({ loadBasinConfig: () => null }));
vi.mock("../../../src/helpers/basinReconciliation", () => ({
  linkBasinRedeemOrderToEpoch: async () => undefined,
}));
vi.mock("../../../src/helpers/logger", () => ({
  logEvent: () => undefined,
  serviceLog: () => undefined,
  serviceError: () => undefined,
  expandInlineObject: () => "",
}));

vi.mock("../../../src/services", () => {
  /** Pending order backed by the in-memory store, keyed by account. */
  class FakePendingOrder {
    /** Binds the row to its table and account. */
    constructor(
      private readonly table: Map<string, { pending: bigint; queued: bigint }>,
      private readonly kind: "Assets" | "Shares",
      private readonly account: string,
      private readonly row: { pending: bigint; queued: bigint }
    ) {}
    /** Returns the row in the shape of the real service's `read()`. */
    read() {
      return {
        account: this.account,
        [`pending${this.kind}Amount`]: this.row.pending,
        [`queued${this.kind}Amount`]: this.row.queued,
      };
    }
    /** Sets the pending amount. */
    updatePendingAmount(amount: bigint) {
      this.row.pending = amount;
      return this;
    }
    /** Sets the queued amount. */
    updateQueuedAmount(amount: bigint) {
      this.row.queued = amount;
      return this;
    }
    /** Persists the row, or removes it when both amounts are zero. */
    async saveOrClear() {
      if (this.row.pending === 0n && this.row.queued === 0n) this.table.delete(this.account);
      else this.table.set(this.account, { ...this.row });
      return this;
    }
  }

  /** Builds the static surface of a pending-order service over one store table. */
  const pendingService = (
    table: Map<string, { pending: bigint; queued: bigint }>,
    kind: "Assets" | "Shares"
  ) => ({
    getOrInit: async (_ctx: unknown, key: { account: string }) =>
      new FakePendingOrder(table, kind, key.account, {
        ...(table.get(key.account) ?? { pending: 0n, queued: 0n }),
      }),
    query: async () =>
      [...table.entries()]
        .filter(([, row]) => row.pending > 0n)
        .map(([account, row]) => new FakePendingOrder(table, kind, account, { ...row })),
  });

  /** Builds the static surface of an order service that records approved orders. */
  const orderService = (rows: { account: string; index: number; approved: bigint }[]) => ({
    insert: async (_ctx: unknown, key: { account: string; index: number }) => {
      const row = { account: key.account, index: Number(key.index), approved: 0n };
      return {
        approve(amount: bigint) {
          row.approved = amount;
          return this;
        },
        async save() {
          rows.push(row);
          return this;
        },
      };
    },
  });

  /** Chainable no-op for the epoch-outstanding aggregates. */
  const outstanding = () => {
    const self = {
      updatePendingAmount: () => self,
      increaseQueuedAmount: () => self,
      saveOrClear: async () => self,
    };
    return self;
  };

  return {
    BlockchainService: { getCentrifugeId: async () => "1" },
    AccountService: {
      getOrInit: async (_ctx: unknown, key: { address: string }) => ({
        read: () => ({ address: key.address }),
      }),
    },
    PendingRedeemOrderService: pendingService(store.pendingRedeem, "Shares"),
    PendingInvestOrderService: pendingService(store.pendingInvest, "Assets"),
    RedeemOrderService: orderService(store.redeemOrders),
    InvestOrderService: orderService(store.investOrders),
    EpochOutstandingRedeemService: { getOrInit: async () => outstanding() },
    EpochOutstandingInvestService: { getOrInit: async () => outstanding() },
    EpochRedeemOrderService: { upsert: async () => undefined },
    EpochInvestOrderService: { upsert: async () => undefined },
    HoldingEscrowService: { query: async () => [] },
    AssetRegistrationService: {},
    TokenService: {},
  };
});

const { updateRedeemRequest, approveRedeems, updateDepositRequest, approveDeposits } =
  await import("../../../src/handlers/batchRequestManagerHandlers");

const POOL_ID = 281474976720662n;
const SHARE_CLASS_ID = "0x00010000000027160000000000000003";
const ASSET_ID = 5192296858534827628530496329220097n;
const ALICE = "0x229d85bbdee9f4e5aeea0711f2d46608a70f9bcc";
const BOB = "0x5456000000000000000000000000000000005456";
const context = { chain: { id: 11155111, name: "ethereum" } } as unknown as Context;

let block = 0n;

/** Wraps event args in the minimal event envelope the handlers read. */
function evt<T>(args: Record<string, unknown>): T {
  block += 1n;
  return {
    args,
    block: { number: block, timestamp: 1_750_000_000n + block },
    transaction: { hash: `0x${"ab".repeat(32)}` },
    log: { logIndex: 0 },
  } as unknown as T;
}

type RedeemUpdate = Parameters<typeof updateRedeemRequest>[0]["event"];
type DepositUpdate = Parameters<typeof updateDepositRequest>[0]["event"];

/** v3_1 `batchRequestManager:UpdateRedeemRequest`. */
async function redeemUpdate(
  investor: string,
  pendingAmount: bigint,
  totalPendingAmount: bigint,
  queuedAmount: bigint,
  isQueuedCancellation: boolean
) {
  await updateRedeemRequest({
    context,
    event: evt<RedeemUpdate>({
      poolId: POOL_ID,
      shareClassId: SHARE_CLASS_ID,
      assetId: ASSET_ID,
      epochId: 0,
      investor,
      pendingAmount,
      totalPendingAmount,
      queuedAmount,
      isQueuedCancellation,
    }),
  });
}

/** v3_1 `batchRequestManager:ApproveRedeems`. */
async function redeemApprove(
  epochId: number,
  approvedShareAmount: bigint,
  pendingShareAmount: bigint
) {
  await approveRedeems({
    context,
    event: evt<Parameters<typeof approveRedeems>[0]["event"]>({
      poolId: POOL_ID,
      shareClassId: SHARE_CLASS_ID,
      assetId: ASSET_ID,
      epochId,
      approvedShareAmount,
      pendingShareAmount,
    }),
  });
}

/** v3_1 `batchRequestManager:UpdateDepositRequest`. */
async function depositUpdate(
  investor: string,
  pendingAmount: bigint,
  totalPendingAmount: bigint,
  queuedAmount: bigint,
  isQueuedCancellation: boolean
) {
  await updateDepositRequest({
    context,
    event: evt<DepositUpdate>({
      poolId: POOL_ID,
      shareClassId: SHARE_CLASS_ID,
      assetId: ASSET_ID,
      epochId: 0,
      investor,
      pendingAmount,
      totalPendingAmount,
      queuedAmount,
      isQueuedCancellation,
    }),
  });
}

/** v3_1 `batchRequestManager:ApproveDeposits`. */
async function depositApprove(
  epochId: number,
  approvedAssetAmount: bigint,
  pendingAssetAmount: bigint
) {
  await approveDeposits({
    context,
    event: evt<Parameters<typeof approveDeposits>[0]["event"]>({
      poolId: POOL_ID,
      shareClassId: SHARE_CLASS_ID,
      assetId: ASSET_ID,
      epochId,
      approvedAssetAmount,
      approvedPoolAmount: approvedAssetAmount,
      pendingAssetAmount,
    }),
  });
}

/** Orders recorded for one epoch, as `{ account: approved }`. */
function ordersFor(rows: OrderRow[], index: number) {
  return Object.fromEntries(
    rows.filter((r) => r.index === index).map((r) => [r.account, r.approved])
  );
}

/** Current indexer-side pending row for an account, if any. */
function pendingOf(table: Map<string, PendingRow>, account: string) {
  return table.get(account);
}

beforeEach(() => {
  store.pendingRedeem.clear();
  store.pendingInvest.clear();
  store.redeemOrders.length = 0;
  store.investOrders.length = 0;
});

describe("updateRedeemRequest with a queued cancellation (#488)", () => {
  const SHARES = 57195121951219512195n;

  it("does not create a phantom RedeemOrder in the next epoch", async () => {
    await redeemUpdate(ALICE, SHARES, SHARES, 0n, false);
    await redeemApprove(17, SHARES, 0n);
    expect(ordersFor(store.redeemOrders, 17)).toEqual({ [ALICE]: SHARES });
    expect(pendingOf(store.pendingRedeem, ALICE)).toBeUndefined();

    // Cancellation requested before claiming epoch 17: queued on-chain, stale pending.
    await redeemUpdate(ALICE, SHARES, 0n, 0n, true);
    expect(pendingOf(store.pendingRedeem, ALICE)?.pending ?? 0n).toBe(0n);

    await redeemUpdate(BOB, 10n ** 18n, 10n ** 18n, 0n, false);
    await redeemApprove(18, 10n ** 18n, 0n);
    expect(ordersFor(store.redeemOrders, 18)).toEqual({ [BOB]: 10n ** 18n });

    // Claim of epoch 17 applies the queued cancellation and clears the queue.
    await redeemUpdate(ALICE, 0n, 0n, 0n, false);
    expect(pendingOf(store.pendingRedeem, ALICE)).toBeUndefined();
    expect(store.redeemOrders.filter((r) => r.account === ALICE)).toHaveLength(1);
  });

  it("keeps the unapproved remainder of a partial approval, not the stale on-chain pending", async () => {
    await redeemUpdate(ALICE, 100n, 100n, 0n, false);
    await redeemApprove(1, 50n, 50n);
    expect(pendingOf(store.pendingRedeem, ALICE)?.pending).toBe(50n);

    await redeemUpdate(ALICE, 100n, 50n, 0n, true);
    expect(pendingOf(store.pendingRedeem, ALICE)?.pending).toBe(50n);

    // The remainder still takes part in the next epoch on-chain until the claim.
    await redeemApprove(2, 50n, 0n);
    expect(ordersFor(store.redeemOrders, 2)).toEqual({ [ALICE]: 50n });
  });

  it("honours the v3 `pendingCancellation` argument name", async () => {
    await redeemUpdate(ALICE, 100n, 100n, 0n, false);
    await redeemApprove(1, 100n, 0n);
    await updateRedeemRequest({
      context,
      event: evt<RedeemUpdate>({
        poolId: POOL_ID,
        scId: SHARE_CLASS_ID,
        payoutAssetId: ASSET_ID,
        epoch: 2,
        investor: ALICE,
        pendingUserShareAmount: 100n,
        pendingTotalShareAmount: 0n,
        queuedUserShareAmount: 0n,
        pendingCancellation: true,
      }),
    });
    expect(pendingOf(store.pendingRedeem, ALICE)?.pending ?? 0n).toBe(0n);
  });

  it("still applies pending updates that are not queued cancellations", async () => {
    await redeemUpdate(ALICE, 100n, 100n, 0n, false);
    expect(pendingOf(store.pendingRedeem, ALICE)?.pending).toBe(100n);

    // Immediate (non-queued) cancellation.
    await redeemUpdate(ALICE, 0n, 0n, 0n, false);
    expect(pendingOf(store.pendingRedeem, ALICE)).toBeUndefined();

    // Queued increase: pending untouched, queue recorded.
    await redeemUpdate(ALICE, 40n, 40n, 0n, false);
    await redeemUpdate(ALICE, 40n, 40n, 25n, false);
    expect(pendingOf(store.pendingRedeem, ALICE)).toEqual({ pending: 40n, queued: 25n });
  });
});

describe("updateDepositRequest with a queued cancellation (#488)", () => {
  it("does not create a phantom InvestOrder in the next epoch", async () => {
    await depositUpdate(ALICE, 1_000_000n, 1_000_000n, 0n, false);
    await depositApprove(5, 1_000_000n, 0n);
    expect(pendingOf(store.pendingInvest, ALICE)).toBeUndefined();

    await depositUpdate(ALICE, 1_000_000n, 0n, 0n, true);
    expect(pendingOf(store.pendingInvest, ALICE)?.pending ?? 0n).toBe(0n);

    await depositUpdate(BOB, 2_000_000n, 2_000_000n, 0n, false);
    await depositApprove(6, 2_000_000n, 0n);
    expect(ordersFor(store.investOrders, 6)).toEqual({ [BOB]: 2_000_000n });
  });
});
