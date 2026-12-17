/**
 * What the onramp needs from whoever collects the bolivianos. The QR gateway is the real one (`qr-collector.ts`);
 * tests use a scripted collector. The collector reports what the provider said, as raw as it can: it never fills in an
 * amount, a currency, a reference or a beneficiary the provider did not send. Deciding whether that is enough is the
 * onramp's job, and "not enough" is a review, never an assumption.
 */
export interface FiatCollection {
  provider: string;
  /** What the bank shows for this collection; the Core evidence `reference`. */
  reference: string;
  /** Opaque, stable name of the bank account the money must land in. */
  beneficiaryRef: string;
  /** Our id of the collection, to ask the provider about it. */
  collectionId: string;
  /** Last instant the provider will still accept this payment. */
  expiresAt: string;
}

/** A payment as the provider reports it. `null` = the provider did not say; never defaulted. */
export interface ReportedPayment {
  /** Bolivianos in cents. */
  amountMinor: string | null;
  currency: string | null;
  /** The bank's own transaction reference, the one used to deduplicate payments. */
  bankReference: string | null;
  beneficiaryRef: string | null;
  /** ISO instant, already normalised from the provider's local time; null when it cannot be read. */
  paidAt: string | null;
}

export type FiatCheck =
  | { kind: "pending" }
  | { kind: "closed"; reason: string }
  | { kind: "paid"; payment: ReportedPayment }
  /** The provider could not be asked now: nothing changes, it is asked again. */
  | { kind: "unavailable" };

export interface FiatCollector {
  /** Issues the single-use bank QR for exactly `amountMinor` BOB. Idempotent by `orderId`. */
  issue(i: { tenantId: string; orderId: string; amountMinor: string; description: string; expiresAt: Date }): Promise<FiatCollection>;
  /** Asks the issuing provider (authenticated), never trusting a callback body. */
  check(c: { collectionId: string }): Promise<FiatCheck>;
}
