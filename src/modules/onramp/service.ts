import { randomUUID } from "node:crypto";
import { parseId } from "tilcai-core/contracts";
import { PAYMENT_API_SCHEMA, sameAsset } from "tilcai-core/payments";
import {
  computeFee,
  onrampObligation,
  parseOnrampOrder,
  parseOnrampOrderInput,
  parseOnrampQuote,
  parseOnrampQuoteInput,
  type OnrampQuote,
} from "tilcai-core/onramp";
import type { VaultDisbursement } from "tilcai-core/vault";
import { iso, type Clock } from "../../shared/clock.ts";
import { DomainError } from "../../shared/errors.ts";
import type { Logger } from "../../shared/log.ts";
import type { EventSink } from "../monitor/domain.ts";
import type { FxService } from "../fx/service.ts";
import type { VaultRouter } from "../vault/router.ts";
import type { VaultRepository } from "../vault/repository.ts";
import { asCollection, centsToDecimal, changedEvidence, judgePayment, statusOf, type OrderRecord, type OrderView, type ReviewReason } from "./domain.ts";
import type { FiatCollector } from "./ports.ts";
import { StaleOrderError, type SqliteOnrampRepository } from "./repository.ts";

export interface OnrampDeps {
  repo: SqliteOnrampRepository;
  fx: Pick<FxService, "quote">;
  router: Pick<VaultRouter, "forAdmission" | "forIdentity">;
  vaults: Pick<VaultRepository, "get" | "pendingAtomic">;
  /** Absent when no QR provider is configured: quotes can be asked, orders cannot be placed. */
  collector: FiatCollector | null;
  clock: Clock;
  log: Logger;
  events: EventSink;
  options: {
    /** TilcAI service fee in basis points. Optipagos pays 0 unless another commercial fee was agreed expressly. */
    feeBps: number;
    quoteTtlMs: number;
    /** Off: a verified payment waits (obligation DELIVER, visible) and nothing is sent to the vault. */
    autoDelivery: boolean;
    pollMs: number;
  };
}

export type OrderResult = { httpStatus: 200 | 201; replayed: boolean; view: OrderView };

const MAX_BOB_CENTS = 99_999_999_999n;
/** A quote with less than this left cannot become an order: the QR needs at least a minute of life. */
const MIN_ORDER_MARGIN_MS = 90_000;
const MIN_QR_MS = 60_000;
/** The QR may be paid a little after its end while the bank settles: it is only given up on after this. */
const EXPIRY_GRACE_MS = 60_000;
const MAX_BACKOFF_MS = 300_000;

/**
 * BOB→USDC. A quote fixes the price; an order takes a USDC hold on the tenant's own vault, then a single-use bank QR for
 * exactly the quoted bolivianos; a verified payment becomes one vault payout, tied to this order and to the vault the
 * quote named. Money is only ever promised against what is already held: the hold comes before the QR, the payout only
 * after the provider confirmed the payment, and anything the provider cannot prove goes to review instead of being
 * assumed. Whether the bolivianos can be given back is not decided here (INF-03b): an order that cannot deliver stays
 * visible as an obligation.
 */
export class OnrampService {
  constructor(private readonly d: OnrampDeps) {}

  private now(): Date {
    return this.d.clock.now();
  }

  // ── Quote ────────────────────────────────────────────────────────────────

  async createQuote(tenantId: string, body: unknown): Promise<OnrampQuote> {
    let input;
    try {
      input = parseOnrampQuoteInput(body);
    } catch {
      throw new DomainError("INVALID_INPUT");
    }
    if (input.asset.family !== "evm") throw new DomainError("NETWORK_OR_ASSET", "only EVM tenant vaults are supported");
    // The tenant's own ACTIVE registry vault: no global fallback. A caller cannot name another tenant's vault.
    const service = await this.d.router.forAdmission(tenantId, input.asset);
    const vault = service.identity;
    if (vault.vaultId !== input.vaultId || !sameAsset(input.asset, vault.asset)) throw new DomainError("INVALID_INPUT", "vault/asset not registered");
    if (vault.asset.decimals !== 6) throw new DomainError("NETWORK_OR_ASSET", "the onramp prices USDC with 6 decimals");
    service.assertAdmissible();
    const to = service.normalizeRecipient(input.to);
    if (BigInt(input.fiatAmountMinor) > MAX_BOB_CENTS) throw new DomainError("INVALID_INPUT", "fiat amount too large");

    const fx = await this.d.fx.quote(centsToDecimal(input.fiatAmountMinor), "BOB", "USDC");
    const gross = fx.outputAmountAtomic;
    const feeBps = this.d.options.feeBps;
    const fee = computeFee(gross, feeBps);
    const net = BigInt(gross) - BigInt(fee);
    if (net <= 0n) throw new DomainError("INVALID_INPUT", "amount below fee and output precision");
    const now = this.now();
    // A rate observed a moment ahead of this clock still has to precede the quote.
    const createdAt = new Date(Math.max(now.getTime(), Date.parse(fx.rates.observedAt)));
    const expiresAt = new Date(Math.min(createdAt.getTime() + this.d.options.quoteTtlMs, Date.parse(fx.rates.expiresAt)));
    if (expiresAt.getTime() - createdAt.getTime() < 2 * MIN_ORDER_MARGIN_MS) throw new DomainError("SERVICE_UNAVAILABLE", "exchange rate too close to expiry");
    let quote: OnrampQuote;
    try {
      quote = parseOnrampQuote({
        schema: PAYMENT_API_SCHEMA,
        id: parseId("onrampQuote", `onramp_quote_${randomUUID()}`),
        tenantId,
        vault,
        to,
        fiatCurrency: "BOB",
        fiatAmountMinor: input.fiatAmountMinor,
        grossAtomic: gross,
        feePolicy: { rule: "CEIL_BPS", feeBps, version: 1 },
        feeAtomic: fee,
        netAtomic: net.toString(),
        rate: { value: fx.rateBobPerUsdc, source: fx.rates.source, observedAt: fx.rates.observedAt },
        createdAt: iso(createdAt),
        expiresAt: iso(expiresAt),
      });
    } catch {
      throw new DomainError("QUOTE_INVALID");
    }
    this.d.repo.insertQuote(quote);
    return quote;
  }

  // ── Order ────────────────────────────────────────────────────────────────

  async createOrder(tenantId: string, body: unknown): Promise<OrderResult> {
    let input;
    try {
      input = parseOnrampOrderInput(body);
    } catch {
      throw new DomainError("INVALID_INPUT");
    }
    const quote = this.d.repo.quote(tenantId, input.quoteId);
    if (!quote) throw new DomainError("NOT_FOUND");
    const environment = quote.vault.environment;

    const replay = async (o: OrderRecord): Promise<OrderResult> => {
      if (o.quoteId !== input.quoteId || o.externalRef !== input.externalRef) throw new DomainError("IDEMPOTENCY_CONFLICT");
      return { httpStatus: 200, replayed: true, view: this.view(await this.ensureCollection(o)) };
    };
    const existing = this.d.repo.byIdempotencyKey(tenantId, environment, input.idempotencyKey);
    if (existing) return replay(existing);
    if (this.d.repo.byExternalRef(tenantId, environment, input.externalRef)) throw new DomainError("DUPLICATE", "business reference already used");
    if (Date.parse(quote.expiresAt) - this.now().getTime() < MIN_ORDER_MARGIN_MS) throw new DomainError("QUOTE_EXPIRED");

    const service = await this.d.router.forAdmission(tenantId, quote.vault.asset);
    const active = service.identity;
    // The quote named an exact vault version: if it was rotated since, the quote is not honoured.
    if (active.vaultId !== quote.vault.vaultId || active.version !== quote.vault.version || active.address.toLowerCase() !== quote.vault.address.toLowerCase())
      throw new DomainError("VAULT_IDENTITY_MISMATCH");
    service.assertAdmissible();
    let status;
    try {
      status = await service.status();
    } catch {
      throw new DomainError("SERVICE_UNAVAILABLE");
    }
    const net = BigInt(quote.netAtomic);
    const at = iso(this.now());
    const rec: OrderRecord = {
      id: parseId("onrampOrder", `onramp_order_${randomUUID()}`),
      tenantId,
      environment,
      externalRef: input.externalRef,
      idempotencyKey: input.idempotencyKey,
      quoteId: quote.id,
      network: quote.vault.asset.network,
      vault: quote.vault.address.toLowerCase(),
      asset: quote.vault.asset.contract.toLowerCase(),
      amountAtomic: quote.netAtomic,
      holdState: "HELD",
      phase: "RESERVED",
      collectionId: null,
      collection: null,
      collectionExpiresAt: null,
      fiatEvidence: null,
      review: null,
      closeReason: null,
      disbursementId: null,
      deliveryAttempts: 0,
      deliveryError: null,
      nextCheckAt: at,
      createdAt: at,
      updatedAt: at,
      revision: 0,
    };
    try {
      // The hold comes first: no QR exists for an amount the vault could not pay.
      this.d.repo.insertOrder(rec, (heldByOrders) => {
        if (!status.operatorIsRelayer) throw new DomainError("SERVICE_UNAVAILABLE");
        if (status.paused) throw new DomainError("PAUSED");
        const held = this.d.vaults.pendingAtomic(quote.vault.address, quote.vault.asset.network, quote.vault.asset) + heldByOrders;
        if (net > status.maxPerDisbursementAtomic || net + held > status.availableTodayAtomic) throw new DomainError("PAYMENT_LIMIT");
        if (net + held > status.balanceAtomic) throw new DomainError("VAULT_CAPACITY");
      });
    } catch (e) {
      if (String(e).includes("UNIQUE")) {
        const concurrent = this.d.repo.byIdempotencyKey(tenantId, environment, input.idempotencyKey);
        if (concurrent) return replay(concurrent);
        throw new DomainError("DUPLICATE", "quote or business reference already used");
      }
      throw e;
    }
    const placed = await this.ensureCollection(rec);
    return { httpStatus: 201, replayed: false, view: this.view(placed) };
  }

  get(tenantId: string, id: string): OrderView {
    const o = this.d.repo.order(id);
    // Another tenant's order is indistinguishable from one that does not exist.
    if (!o || o.tenantId !== tenantId) throw new DomainError("NOT_FOUND");
    return this.view(o);
  }

  // ── Worker ───────────────────────────────────────────────────────────────

  /** Issues pending QRs, asks the provider about open ones and delivers verified payments. One order failing never stops the rest. */
  async processDue(limit = 20): Promise<number> {
    if (!this.d.collector) return 0;
    let n = 0;
    for (const o of this.d.repo.due(iso(this.now()), limit)) {
      try {
        await this.step(o);
        n++;
      } catch (e) {
        if (e instanceof StaleOrderError) continue;
        this.d.log.error("onramp order pass failed", { order: o.id, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
        this.reschedule(o, o.deliveryAttempts);
      }
    }
    return n;
  }

  private async step(o: OrderRecord): Promise<void> {
    const quote = this.quoteOf(o);
    if (o.phase === "RESERVED") {
      if (Date.parse(quote.expiresAt) - this.now().getTime() < MIN_QR_MS) return void this.close(o, "QUOTE_EXPIRED_BEFORE_QR");
      await this.ensureCollection(o);
    } else if (o.phase === "OPEN") {
      await this.checkOpen(o, quote);
    } else if (o.phase === "VERIFIED") {
      await this.deliver(o, quote);
    }
  }

  private async ensureCollection(o: OrderRecord): Promise<OrderRecord> {
    if (o.collection) return o;
    if (o.phase !== "RESERVED") return o;
    if (!this.d.collector) throw new DomainError("SERVICE_UNAVAILABLE", "no fiat collector configured");
    const quote = this.quoteOf(o);
    if (Date.parse(quote.expiresAt) - this.now().getTime() < MIN_QR_MS) {
      this.close(o, "QUOTE_EXPIRED_BEFORE_QR");
      throw new DomainError("QUOTE_EXPIRED");
    }
    let c;
    try {
      c = await this.d.collector.issue({
        tenantId: o.tenantId,
        orderId: o.id,
        amountMinor: quote.fiatAmountMinor,
        description: `Compra USDC ${o.id}`,
        expiresAt: new Date(quote.expiresAt),
      });
    } catch (e) {
      // The hold stays: the same idempotency key (or the worker) asks for the QR again; it is released when the quote lapses.
      this.d.log.warn("onramp QR could not be issued", { order: o.id, error: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
      throw new DomainError("SERVICE_UNAVAILABLE");
    }
    return this.d.repo.update(o, { phase: "OPEN", collectionId: c.collectionId, collection: asCollection(c), collectionExpiresAt: c.expiresAt, nextCheckAt: iso(new Date(this.now().getTime() + this.d.options.pollMs)) }, iso(this.now()));
  }

  private async checkOpen(o: OrderRecord, quote: OnrampQuote): Promise<void> {
    const result = await this.d.collector!.check({ collectionId: o.collectionId! });
    const now = this.now();
    if (result.kind === "unavailable") return void this.reschedule(o, 0);
    if (result.kind === "closed") return void this.close(o, result.reason);
    if (result.kind === "pending") {
      // The bank can still take the payment a little after the QR's end: only then is the hold given back.
      if (o.collectionExpiresAt && now.getTime() > Date.parse(o.collectionExpiresAt) + EXPIRY_GRACE_MS) return void this.close(o, "EXPIRED");
      return void this.reschedule(o, 0);
    }
    const payment = result.payment;
    const collection = o.collection!;
    const owner = payment.bankReference ? this.d.repo.referenceOwner(collection.provider, payment.bankReference) : null;
    const verdict = judgePayment({ orderId: o.id, quote, collection, payment, now, referenceUsedBy: owner });
    if (!verdict.ok) return void this.review(o, verdict.review.reason, verdict.review.detail, verdict.review.observedAmountMinor, verdict.review.bankReference);
    const claimed = this.d.repo.claimBankReference(collection.provider, payment.bankReference!, o.id, iso(now));
    if (claimed !== o.id) return void this.review(o, "DUPLICATE_BANK_REFERENCE", "the bank reference already belongs to another order", payment.amountMinor, payment.bankReference);
    this.d.repo.update(o, { phase: "VERIFIED", fiatEvidence: verdict.evidence, nextCheckAt: iso(now) }, iso(now));
  }

  private async deliver(o: OrderRecord, quote: OnrampQuote): Promise<void> {
    // Off: the obligation stays visible, nothing is sent, and it is looked at again later.
    if (!this.d.options.autoDelivery) return void this.reschedule(o, 4);
    const collection = o.collection!;
    // The payment must still stand when the USDC goes out: a reversed or withdrawn payment is a review, not a delivery.
    const result = await this.d.collector!.check({ collectionId: o.collectionId! });
    if (result.kind === "unavailable") return void this.reschedule(o, o.deliveryAttempts);
    if (result.kind !== "paid") return void this.review(o, "PAYMENT_NOT_CONFIRMED", "the provider no longer confirms the payment", null, null);
    // ...and it must be the payment that was verified: same judgement as at verification, then the same evidence.
    const payment = result.payment;
    const owner = payment.bankReference ? this.d.repo.referenceOwner(collection.provider, payment.bankReference) : null;
    const verdict = judgePayment({ orderId: o.id, quote, collection, payment, now: this.now(), referenceUsedBy: owner });
    if (!verdict.ok) return void this.review(o, verdict.review.reason, verdict.review.detail, verdict.review.observedAmountMinor, verdict.review.bankReference);
    const changed = !o.fiatEvidence ? "stored evidence" : owner !== o.id ? "bankReference" : changedEvidence(o.fiatEvidence, verdict.evidence);
    if (changed) return void this.review(o, o.fiatEvidence ? "EVIDENCE_CHANGED" : "EVIDENCE_UNAVAILABLE", `the evidence is not the one verified: ${changed}`, payment.amountMinor, payment.bankReference);
    // The vault the quote named, also if it was rotated out since; its own policy and capacity apply.
    const service = this.d.router.forIdentity(quote.vault, o.tenantId, "full");
    let created;
    try {
      created = await service.create(
        {
          schema: PAYMENT_API_SCHEMA,
          vaultId: quote.vault.vaultId,
          asset: quote.vault.asset,
          to: quote.to,
          amountAtomic: quote.netAtomic,
          externalRef: o.externalRef,
          // One stable key per order: a crash and a retry find the same payout, never a second one.
          idempotencyKey: `onramp:${o.id}`,
        },
        o.tenantId,
        // The vault leaves this order's own hold out of its capacity; nothing a client sends can say so.
        { orderId: o.id },
      );
    } catch (e) {
      const code = e instanceof DomainError ? e.contract.code : "INTERNAL_ERROR";
      const attempts = o.deliveryAttempts + 1;
      const next = this.d.repo.update(o, { deliveryAttempts: attempts, deliveryError: code, nextCheckAt: iso(new Date(this.now().getTime() + this.backoff(attempts))) }, iso(this.now()));
      if (attempts === 1 || attempts % 10 === 0)
        this.d.events.emit({
          type: "onramp.delivery_stalled",
          severity: "error",
          subject: next.id,
          summary: `Paid onramp order ${next.id} cannot be delivered yet: ${code}`,
          data: { orderId: next.id, code, attempts },
        });
      return;
    }
    this.d.repo.update(o, { disbursementId: created.disbursement.id, holdState: "CONSUMED", deliveryError: null, nextCheckAt: iso(this.now()) }, iso(this.now()));
  }

  // ── State changes ────────────────────────────────────────────────────────

  private close(o: OrderRecord, reason: string): void {
    this.d.repo.update(o, { phase: "CLOSED", holdState: "RELEASED", closeReason: reason.slice(0, 80) }, iso(this.now()));
  }

  /** Money may have arrived, so the hold stays; a person (or INF-03b) decides what happens to the bolivianos. */
  private review(o: OrderRecord, reason: ReviewReason, detail: string, observedAmountMinor: string | null, bankReference: string | null): void {
    const at = iso(this.now());
    const next = this.d.repo.update(o, { phase: "REVIEW", review: { reason, detail, observedAmountMinor, bankReference, at } }, at);
    this.d.events.emit({
      type: "onramp.order_review",
      severity: "warning",
      subject: next.id,
      summary: `Onramp order ${next.id} needs review: ${reason}`,
      data: { orderId: next.id, reason, observedAmountMinor, bankReference },
    });
  }

  private backoff(attempts: number): number {
    return Math.min(this.d.options.pollMs * 2 ** Math.min(attempts, 16), MAX_BACKOFF_MS);
  }
  private reschedule(o: OrderRecord, attempts: number): void {
    try {
      this.d.repo.update(o, { nextCheckAt: iso(new Date(this.now().getTime() + (attempts === 0 ? this.d.options.pollMs : this.backoff(attempts)))) }, iso(this.now()));
    } catch (e) {
      if (!(e instanceof StaleOrderError)) throw e;
    }
  }

  // ── Reads ────────────────────────────────────────────────────────────────

  private quoteOf(o: OrderRecord): OnrampQuote {
    const q = this.d.repo.quote(o.tenantId, o.quoteId);
    if (!q) throw new Error("order without its quote");
    return q;
  }

  private view(o: OrderRecord): OrderView {
    if (!o.collection) throw new DomainError(o.phase === "CLOSED" ? "QUOTE_EXPIRED" : "SERVICE_UNAVAILABLE", "order has no collection");
    const quote = this.quoteOf(o);
    const disbursement: VaultDisbursement | null = o.disbursementId ? (this.d.vaults.get(o.disbursementId) ?? null) : null;
    const order = parseOnrampOrder({
      id: o.id,
      externalRef: o.externalRef,
      quote,
      collection: o.collection,
      fiatEvidence: o.fiatEvidence,
      refundEvidence: null,
      fiatStatus: o.phase === "VERIFIED" ? "VERIFIED" : o.phase === "REVIEW" ? "REVIEW" : "PENDING",
      disbursement,
    });
    return {
      order,
      obligation: o.phase === "CLOSED" ? "NONE" : onrampObligation(order),
      status: statusOf(o, disbursement),
      review: o.review,
      closeReason: o.closeReason,
      delivery: o.phase === "VERIFIED" && !disbursement ? { attempts: o.deliveryAttempts, lastError: o.deliveryError } : null,
    };
  }
}
