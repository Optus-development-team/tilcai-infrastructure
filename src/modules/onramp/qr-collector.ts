import { createHash } from "node:crypto";
import { DomainError } from "../../shared/errors.ts";
import type { Clock } from "../../shared/clock.ts";
import type { CollectionRepository } from "../qrcollect/repository.ts";
import type { ProviderId } from "../qrcollect/domain.ts";
import type { QrCollectionService } from "../qrcollect/service.ts";
import { centsToDecimal } from "./domain.ts";
import type { FiatCheck, FiatCollection, FiatCollector, ReportedPayment } from "./ports.ts";

/** A stable, opaque name for a bank account: comparable, and never the account number itself. */
export const beneficiaryRef = (provider: string, account: string): string => `${provider}:${createHash("sha256").update(account).digest("hex").slice(0, 16)}`;

const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
/** Baneco sends Bolivia local time without a zone; Bolivia is UTC−4 all year. */
const LOCAL = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(:\d\d)?)$/;

/** The payment time as an ISO instant, or null when the provider's text cannot be read with certainty (a date alone is not an instant). */
export function paymentInstant(text: string | null): string | null {
  if (!text) return null;
  const local = LOCAL.exec(text);
  const candidate = ISO_Z.test(text) ? text : local ? `${local[1]}T${local[2]!.length === 5 ? `${local[2]}:00` : local[2]}-04:00` : null;
  if (!candidate) return null;
  const t = Date.parse(candidate);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/**
 * The real collector: bank QRs through the QR gateway, and the payment read straight from the issuing provider with an
 * authenticated status query. The gateway's own `refresh` is deliberately not used: it fills a missing amount and payment
 * time with the QR's own, and the onramp must not accept a payment the provider did not describe.
 */
export class QrFiatCollector implements FiatCollector {
  constructor(private readonly d: { qr: QrCollectionService; repo: Pick<CollectionRepository, "get">; clock: Clock }) {}

  async issue(i: { tenantId: string; orderId: string; amountMinor: string; description: string; expiresAt: Date }): Promise<FiatCollection> {
    const ttl = Math.floor((i.expiresAt.getTime() - this.d.clock.now().getTime()) / 1000);
    const c = await this.d.qr.create({
      tenantId: i.tenantId,
      amount: centsToDecimal(i.amountMinor),
      description: i.description,
      // Stable per order: asking twice returns the same QR.
      reference: i.orderId,
      expiresInSeconds: ttl,
      singleUse: true,
      modifyAmount: false,
    });
    const account = this.d.qr.provider_(c.provider)?.beneficiaryAccount?.();
    if (!account) throw new DomainError("SERVICE_UNAVAILABLE", `provider ${c.provider} cannot name the account it credits`);
    return { provider: c.provider, reference: c.providerReference, beneficiaryRef: beneficiaryRef(c.provider, account), collectionId: c.id, expiresAt: c.expiresAt };
  }

  async check(c: { collectionId: string }): Promise<FiatCheck> {
    const stored = this.d.repo.get(c.collectionId);
    const provider = stored ? this.d.qr.provider_(stored.provider) : undefined;
    if (!stored || !provider) return { kind: "unavailable" };
    let status;
    try {
      status = await provider.status(stored.providerRef);
    } catch {
      return { kind: "unavailable" };
    }
    if (status.state === "PENDING") return { kind: "pending" };
    if (status.state !== "PAID") return { kind: "closed", reason: status.state };
    const p = status.payment;
    const account = p?.beneficiaryAccount ?? null;
    const payment: ReportedPayment = {
      amountMinor: p?.amountCents == null ? null : String(p.amountCents),
      currency: p?.currency ?? null,
      bankReference: p?.bankReference ?? null,
      beneficiaryRef: account ? beneficiaryRef(stored.provider as ProviderId, account) : null,
      paidAt: paymentInstant(p?.paidAt ?? null),
    };
    return { kind: "paid", payment };
  }
}
