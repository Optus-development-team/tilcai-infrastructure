import type { DatabaseSync } from "node:sqlite";
import { parseOnrampQuote, type OnrampQuote } from "tilcai-core/onramp";
import { tx } from "../../db/sqlite.ts";
import { DomainError } from "../../shared/errors.ts";
import type { HoldState, OrderPhase, OrderRecord, ReviewRecord } from "./domain.ts";

type Row = Record<string, string | number | null>;
const json = <T>(v: string | number | null): T | null => (v === null ? null : (JSON.parse(String(v)) as T));
const text = (v: unknown) => (v === null ? null : JSON.stringify(v));

export class StaleOrderError extends Error {
  constructor() {
    super("order was changed by someone else");
  }
}

/** Fields an order may change after it was created. Everything else (quote, vault, amount, reference) is fixed. */
export type OrderPatch = Partial<
  Pick<
    OrderRecord,
    "phase" | "holdState" | "collectionId" | "collection" | "collectionExpiresAt" | "fiatEvidence" | "review" | "closeReason" | "disbursementId" | "deliveryAttempts" | "deliveryError" | "nextCheckAt"
  >
>;

export class SqliteOnrampRepository {
  constructor(private readonly db: DatabaseSync) {}

  insertQuote(q: OnrampQuote): void {
    this.db.prepare("INSERT INTO onramp_quotes(id,tenant_id,body,created_at,expires_at) VALUES(?,?,?,?,?)").run(q.id, q.tenantId, JSON.stringify(q), q.createdAt, q.expiresAt);
  }

  /** A quote is only visible to the tenant that asked for it. */
  quote(tenantId: string, id: string): OnrampQuote | undefined {
    const r = this.db.prepare("SELECT body FROM onramp_quotes WHERE id=? AND tenant_id=?").get(id, tenantId) as { body: string } | undefined;
    return r ? parseOnrampQuote(JSON.parse(r.body)) : undefined;
  }

  order(id: string): OrderRecord | undefined {
    const r = this.db.prepare("SELECT * FROM onramp_orders WHERE id=?").get(id) as Row | undefined;
    return r ? toOrder(r) : undefined;
  }

  byIdempotencyKey(tenantId: string, environment: string, key: string): OrderRecord | undefined {
    const r = this.db.prepare("SELECT * FROM onramp_orders WHERE tenant_id=? AND environment=? AND idempotency_key=?").get(tenantId, environment, key) as Row | undefined;
    return r ? toOrder(r) : undefined;
  }

  byExternalRef(tenantId: string, environment: string, ref: string): OrderRecord | undefined {
    const r = this.db.prepare("SELECT * FROM onramp_orders WHERE tenant_id=? AND environment=? AND external_ref=?").get(tenantId, environment, ref) as Row | undefined;
    return r ? toOrder(r) : undefined;
  }

  /**
   * USDC held by orders that have not got a payout yet, on one physical vault. `exceptOrderId` leaves out the order whose
   * own payout is being admitted: its hold is exactly the amount that payout takes.
   */
  held(v: { network: string; vault: string; asset: string }, exceptOrderId?: string): bigint {
    const rows = this.db
      .prepare("SELECT id,amount_atomic FROM onramp_orders WHERE network=? AND vault=? AND asset=? AND hold_state='HELD'")
      .all(v.network, v.vault.toLowerCase(), v.asset.toLowerCase()) as { id: string; amount_atomic: string }[];
    return rows.reduce((n, r) => (r.id === exceptOrderId ? n : n + BigInt(r.amount_atomic)), 0n);
  }

  /**
   * What the onramp contributes when the vault admits a payout, inside the vault's own admission transaction.
   * Only the order's delivery may turn its hold into a payout (`conversion`, which no HTTP caller can supply); a direct
   * payout never leaves out a hold, never takes the reference of an order that still holds, and never uses the
   * `onramp:` key namespace. Returns the USDC that other operations hold on the vault.
   */
  admissionHold(
    q: {
      tenantId: string;
      input: { externalRef: string; idempotencyKey: string; amountAtomic: string };
      identity: { environment: string; address: string; asset: { network: string; contract: string } };
    },
    conversion?: { orderId: string },
  ): bigint {
    const { identity: id, input } = q;
    const vault = { network: id.asset.network, vault: id.address, asset: id.asset.contract };
    if (conversion) {
      const o = this.order(conversion.orderId);
      const authorised =
        o !== undefined &&
        o.tenantId === q.tenantId &&
        o.environment === id.environment &&
        o.phase === "VERIFIED" &&
        o.holdState === "HELD" &&
        o.externalRef === input.externalRef &&
        input.idempotencyKey === `onramp:${o.id}` &&
        o.amountAtomic === input.amountAtomic &&
        o.network === vault.network &&
        o.vault === vault.vault.toLowerCase() &&
        o.asset === vault.asset.toLowerCase();
      if (!authorised) throw new DomainError("FORBIDDEN", "not an authorised delivery of a verified onramp order");
      return this.held(vault, o.id);
    }
    if (input.idempotencyKey.startsWith("onramp:")) throw new DomainError("INVALID_INPUT", "the onramp: idempotency namespace is reserved");
    const taken = this.db
      .prepare("SELECT 1 FROM onramp_orders WHERE tenant_id=? AND environment=? AND external_ref=? AND hold_state='HELD'")
      .get(q.tenantId, id.environment, input.externalRef);
    if (taken) throw new DomainError("DUPLICATE", "business reference held by an onramp order");
    return this.held(vault);
  }

  /**
   * The order and its hold are one insert. `admit` sees what the other orders hold and decides, inside the same
   * transaction, so two orders cannot both take the last USDC.
   */
  insertOrder(o: OrderRecord, admit: (heldByOthers: bigint) => void): void {
    tx(this.db, () => {
      admit(this.held({ network: o.network, vault: o.vault, asset: o.asset }));
      this.db
        .prepare(
          `INSERT INTO onramp_orders(id,tenant_id,environment,external_ref,idempotency_key,quote_id,network,vault,asset,amount_atomic,hold_state,phase,
             delivery_attempts,next_check_at,created_at,updated_at,revision)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,0)`,
        )
        .run(o.id, o.tenantId, o.environment, o.externalRef, o.idempotencyKey, o.quoteId, o.network, o.vault.toLowerCase(), o.asset.toLowerCase(), o.amountAtomic, o.holdState, o.phase, o.nextCheckAt, o.createdAt, o.updatedAt);
    });
  }

  /** Compare-and-set on `revision`: two passes can never both move the same order. */
  update(o: OrderRecord, patch: OrderPatch, now: string): OrderRecord {
    const next: OrderRecord = { ...o, ...patch, updatedAt: now, revision: o.revision + 1 };
    const r = this.db
      .prepare(
        `UPDATE onramp_orders SET phase=?,hold_state=?,collection_id=?,collection_json=?,collection_expires_at=?,fiat_evidence_json=?,review_json=?,close_reason=?,
           disbursement_id=?,delivery_attempts=?,delivery_error=?,next_check_at=?,updated_at=?,revision=? WHERE id=? AND revision=?`,
      )
      .run(next.phase, next.holdState, next.collectionId, text(next.collection), next.collectionExpiresAt, text(next.fiatEvidence), text(next.review), next.closeReason, next.disbursementId, next.deliveryAttempts, next.deliveryError, next.nextCheckAt, next.updatedAt, next.revision, o.id, o.revision);
    if (Number(r.changes) !== 1) throw new StaleOrderError();
    return next;
  }

  /** The order that already used this bank reference, recording it for `orderId` when it is new. */
  claimBankReference(provider: string, bankReference: string, orderId: string, now: string): string {
    this.db.prepare("INSERT OR IGNORE INTO onramp_fiat_payments(provider,bank_reference,order_id,recorded_at) VALUES(?,?,?,?)").run(provider, bankReference, orderId, now);
    return (this.db.prepare("SELECT order_id FROM onramp_fiat_payments WHERE provider=? AND bank_reference=?").get(provider, bankReference) as { order_id: string }).order_id;
  }

  referenceOwner(provider: string, bankReference: string): string | null {
    const r = this.db.prepare("SELECT order_id FROM onramp_fiat_payments WHERE provider=? AND bank_reference=?").get(provider, bankReference) as { order_id: string } | undefined;
    return r?.order_id ?? null;
  }

  /** Work for the worker: a QR to issue or to look at, or a verified payment still to deliver. Oldest first. */
  due(now: string, limit: number): OrderRecord[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM onramp_orders WHERE next_check_at <= ? AND (phase IN ('RESERVED','OPEN') OR (phase='VERIFIED' AND disbursement_id IS NULL))
           ORDER BY next_check_at LIMIT ?`,
        )
        .all(now, limit) as Row[]
    ).map(toOrder);
  }
}

function toOrder(r: Row): OrderRecord {
  return {
    id: r.id as string,
    tenantId: r.tenant_id as string,
    environment: r.environment as "testnet" | "mainnet",
    externalRef: r.external_ref as string,
    idempotencyKey: r.idempotency_key as string,
    quoteId: r.quote_id as string,
    network: r.network as string,
    vault: r.vault as string,
    asset: r.asset as string,
    amountAtomic: r.amount_atomic as string,
    holdState: r.hold_state as HoldState,
    phase: r.phase as OrderPhase,
    collectionId: (r.collection_id as string | null) ?? null,
    collection: json(r.collection_json),
    collectionExpiresAt: (r.collection_expires_at as string | null) ?? null,
    fiatEvidence: json(r.fiat_evidence_json),
    review: json<ReviewRecord>(r.review_json),
    closeReason: (r.close_reason as string | null) ?? null,
    disbursementId: (r.disbursement_id as string | null) ?? null,
    deliveryAttempts: r.delivery_attempts as number,
    deliveryError: (r.delivery_error as string | null) ?? null,
    nextCheckAt: r.next_check_at as string,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    revision: r.revision as number,
  };
}
