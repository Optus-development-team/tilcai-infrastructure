import { parseAtomicAmountString } from "tilcai-core/payments";
import type { FiatPaymentEvidence, OnrampOrder, OnrampQuote } from "tilcai-core/onramp";
import type { VaultDisbursement } from "tilcai-core/vault";
import type { FiatCollection, ReportedPayment } from "./ports.ts";

/**
 * Where an order is. `fiatStatus` of Core is derived from it:
 *   RESERVED, OPEN → PENDING · VERIFIED → VERIFIED · REVIEW → REVIEW · CLOSED → PENDING (never paid, hold released).
 * RESERVED is the short window between taking the USDC hold and having a QR; it is never shown as an order.
 */
export type OrderPhase = "RESERVED" | "OPEN" | "VERIFIED" | "REVIEW" | "CLOSED";
export type HoldState = "HELD" | "CONSUMED" | "RELEASED";

export type ReviewReason =
  | "EVIDENCE_UNAVAILABLE"
  | "BENEFICIARY_MISMATCH"
  | "PARTIAL_PAYMENT"
  | "EXCESS_PAYMENT"
  | "LATE_PAYMENT"
  | "EARLY_PAYMENT"
  | "FUTURE_PAYMENT_TIME"
  | "DUPLICATE_BANK_REFERENCE"
  | "PAYMENT_NOT_CONFIRMED"
  | "EVIDENCE_CHANGED";

export interface ReviewRecord {
  reason: ReviewReason;
  /** What was missing or different, without account data. */
  detail: string;
  observedAmountMinor: string | null;
  bankReference: string | null;
  at: string;
}

export interface OrderRecord {
  id: string;
  tenantId: string;
  environment: "testnet" | "mainnet";
  externalRef: string;
  idempotencyKey: string;
  quoteId: string;
  /** The physical vault the hold is taken on. EVM addresses lower-case. */
  network: string;
  vault: string;
  asset: string;
  amountAtomic: string;
  holdState: HoldState;
  phase: OrderPhase;
  collectionId: string | null;
  collection: { provider: string; reference: string; beneficiaryRef: string } | null;
  collectionExpiresAt: string | null;
  fiatEvidence: FiatPaymentEvidence | null;
  review: ReviewRecord | null;
  closeReason: string | null;
  disbursementId: string | null;
  deliveryAttempts: number;
  deliveryError: string | null;
  nextCheckAt: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export type OrderStatus = "AWAITING_PAYMENT" | "CLOSED" | "REVIEW" | "DELIVERY_PENDING" | "DELIVERING" | "DELIVERED" | "DELIVERY_FAILED";

export interface OrderView {
  order: OnrampOrder;
  obligation: ReturnType<typeof import("tilcai-core/onramp").onrampObligation>;
  status: OrderStatus;
  review: ReviewRecord | null;
  closeReason: string | null;
  delivery: { attempts: number; lastError: string | null } | null;
}

export interface QuoteView {
  quote: OnrampQuote;
}

export type Verdict = { ok: true; evidence: FiatPaymentEvidence } | { ok: false; review: Omit<ReviewRecord, "at"> };

/**
 * Whether what the provider reported is enough to treat the order as paid. Everything Core's VERIFIED order requires is
 * checked here, and every doubt is a review: the amount must be the quote's exactly (a partial or an excess payment is
 * somebody's money to give back, not an order), it must have arrived while the quote was firm, in BOB, to this order's
 * beneficiary, with a bank reference nobody used before. Nothing absent is assumed.
 */
export function judgePayment(args: {
  orderId: string;
  quote: OnrampQuote;
  collection: { provider: string; reference: string; beneficiaryRef: string };
  payment: ReportedPayment;
  now: Date;
  /** The order that already used this bank reference, if any. */
  referenceUsedBy: string | null;
}): Verdict {
  const { quote, collection, payment, now } = args;
  const review = (reason: ReviewReason, detail: string) =>
    ({ ok: false, review: { reason, detail, observedAmountMinor: payment.amountMinor, bankReference: payment.bankReference } }) as const;
  const missing = (["amountMinor", "currency", "bankReference", "beneficiaryRef", "paidAt"] as const).filter((k) => payment[k] === null);
  if (missing.length > 0) return review("EVIDENCE_UNAVAILABLE", `the provider did not report: ${missing.join(", ")}`);
  const amountMinor = payment.amountMinor!;
  if (!/^[1-9][0-9]{0,18}$/.test(amountMinor)) return review("EVIDENCE_UNAVAILABLE", "the reported amount is not a positive integer");
  if (payment.currency !== "BOB") return review("EVIDENCE_UNAVAILABLE", "the reported currency is not BOB");
  if (payment.beneficiaryRef !== collection.beneficiaryRef) return review("BENEFICIARY_MISMATCH", "the money landed on another beneficiary");
  if (args.referenceUsedBy !== null && args.referenceUsedBy !== args.orderId) return review("DUPLICATE_BANK_REFERENCE", "the bank reference already belongs to another order");
  if (BigInt(amountMinor) < BigInt(quote.fiatAmountMinor)) return review("PARTIAL_PAYMENT", "less than the quoted amount was paid");
  if (BigInt(amountMinor) > BigInt(quote.fiatAmountMinor)) return review("EXCESS_PAYMENT", "more than the quoted amount was paid");
  const paid = Date.parse(payment.paidAt!);
  if (paid > now.getTime()) return review("FUTURE_PAYMENT_TIME", "the reported payment time is in the future");
  if (paid < Date.parse(quote.createdAt)) return review("EARLY_PAYMENT", "the payment predates the quote");
  if (paid > Date.parse(quote.expiresAt)) return review("LATE_PAYMENT", "the payment arrived after the quote expired");
  return {
    ok: true,
    evidence: {
      provider: collection.provider,
      reference: collection.reference,
      orderId: args.orderId,
      amountMinor: parseAtomicAmountString(amountMinor),
      currency: "BOB",
      beneficiaryRef: collection.beneficiaryRef,
      paidAt: new Date(paid).toISOString(),
      verifiedAt: now.toISOString(),
    },
  };
}

const EVIDENCE_KEYS = ["provider", "reference", "orderId", "amountMinor", "currency", "beneficiaryRef", "paidAt"] as const;

/** The first field of the evidence the provider shows now that differs from the one stored at verification, if any. */
export function changedEvidence(stored: FiatPaymentEvidence, now: FiatPaymentEvidence): string | null {
  return EVIDENCE_KEYS.find((k) => stored[k] !== now[k]) ?? null;
}

export const asCollection =(c: FiatCollection) => ({ provider: c.provider, reference: c.reference, beneficiaryRef: c.beneficiaryRef });

/** Bolivianos in cents as the QR gateway takes them: a decimal string with two decimals. */
export function centsToDecimal(cents: string): string {
  const n = BigInt(cents);
  return `${n / 100n}.${(n % 100n).toString().padStart(2, "0")}`;
}

export function statusOf(o: OrderRecord, d: VaultDisbursement | null): OrderStatus {
  if (o.phase === "REVIEW") return "REVIEW";
  if (o.phase === "CLOSED") return "CLOSED";
  if (o.phase !== "VERIFIED") return "AWAITING_PAYMENT";
  if (!d) return "DELIVERY_PENDING";
  return d.status === "SETTLED" ? "DELIVERED" : d.status === "FAILED" ? "DELIVERY_FAILED" : "DELIVERING";
}
