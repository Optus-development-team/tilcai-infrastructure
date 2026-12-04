import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { parseVaultDisburseInput } from "tilcai-core/vault";
import type { OnrampQuote } from "tilcai-core/onramp";
import { loadEnv } from "../../src/config/env.ts";
import { networks } from "../../src/config/networks.ts";
import { openDatabase } from "../../src/db/sqlite.ts";
import { DomainError } from "../../src/shared/errors.ts";
import { silentLogger } from "../../src/shared/log.ts";
import { SqliteBusinessVaultAdmin } from "../../src/modules/tenants/business-vaults.ts";
import { resolveActiveVaultIdentity } from "../../src/modules/tenants/business-vault-identity.ts";
import { SqliteTenantRegistry } from "../../src/modules/tenants/registry.ts";
import type { TenantId } from "../../src/modules/tenants/ports.ts";
import { FxService } from "../../src/modules/fx/service.ts";
import { ReadOnlyVaultSubmitter } from "../../src/modules/vault/read-only-submitter.ts";
import { SqliteVaultRepository } from "../../src/modules/vault/repository.ts";
import { VaultRouter } from "../../src/modules/vault/router.ts";
import { VaultDisbursementService } from "../../src/modules/vault/service.ts";
import type { MonitorEventType, NewMonitorEvent } from "../../src/modules/monitor/domain.ts";
import { SubmissionRejected } from "../../src/modules/crosschain/ports.ts";
import { SqliteOnrampRepository } from "../../src/modules/onramp/repository.ts";
import { OnrampService } from "../../src/modules/onramp/service.ts";
import type { FiatCheck, FiatCollection, FiatCollector, ReportedPayment } from "../../src/modules/onramp/ports.ts";
import { FakeClock } from "../support/fakes.ts";
import { BUYER, ENABLED_VAULT_POLICY, FakeVault, FakeVaultSubmitter } from "../support/vault-fakes.ts";

// INF-12 · BOB→USDC: cotización firme, reserva de USDC antes del QR, evidencia fiat verificada y un solo payout por orden.
// Cadena, relayer, proveedor de cobro y cotizaciones son dobles; direcciones sintéticas: no se mueve dinero.
export const fuji = networks(loadEnv({})).avalancheFuji;
export const ASSET_ID = `${fuji.id}/erc20:${fuji.usdc.address.toLowerCase()}`;
export const ADDRESS = (n: number) => `0x${"0".repeat(38)}${n.toString(16).padStart(2, "0")}` as const;
export const EVIDENCE = { source: "unit-test", reference: "fictitious administrative registration" };
export const code = (c: string) => (e: unknown) => {
  assert.ok(e instanceof DomainError, `expected DomainError, got ${String(e)}`);
  assert.equal(e.contract.code, c);
  return true;
};
export const SCHEMA = "tilcai-payments-v2";
export const BENEFICIARY = "baneco:0123456789abcdef";

/** Un proveedor guionado: dice lo que el test le manda decir y recuerda con qué reserva se le pidió cada QR. */
export class FakeCollector implements FiatCollector {
  issued: string[] = [];
  collections = new Map<string, FiatCollection>();
  states = new Map<string, FiatCheck>();
  failIssue = false;
  heldAtIssue: bigint[] = [];
  constructor(private readonly heldNow: () => bigint) {}
  async issue(i: { orderId: string; expiresAt: Date }): Promise<FiatCollection> {
    this.heldAtIssue.push(this.heldNow());
    if (this.failIssue) throw new Error("provider down");
    this.issued.push(i.orderId);
    const existing = this.collections.get(i.orderId);
    if (existing) return existing;
    const n = this.collections.size + 1;
    const c = { provider: "baneco", reference: String(100_000_000 + n), beneficiaryRef: BENEFICIARY, collectionId: `qrc_${n}`, expiresAt: i.expiresAt.toISOString() };
    this.collections.set(i.orderId, c);
    return c;
  }
  async check(c: { collectionId: string }): Promise<FiatCheck> {
    return this.states.get(c.collectionId) ?? { kind: "pending" };
  }
}

/** `db`: a database somebody else owns (the HTTP test's app context); otherwise a fresh one that closes with the test. */
export async function onrampWorld(t: TestContext, opts: { feeBps?: number; autoDelivery?: boolean } = {}, shared?: DatabaseSync) {
  const db = shared ?? openDatabase(":memory:");
  if (!shared) t.after(() => db.close());
  const clock = new FakeClock();
  const tenants = new SqliteTenantRegistry(db, clock);
  const registry = new SqliteBusinessVaultAdmin(db, clock);
  const t1 = (await tenants.createTenant({ name: "Tenant one fixture" })).id;
  const t2 = (await tenants.createTenant({ name: "Tenant two fixture" })).id;
  const t3 = (await tenants.createTenant({ name: "Tenant without vault" })).id;
  const chains = new Map<string, { vault: FakeVault; submitter: FakeVaultSubmitter }>();
  const chain = (address: string) => {
    if (!chains.has(address)) {
      const vault = new FakeVault(address as `0x${string}`);
      chains.set(address, { vault, submitter: new FakeVaultSubmitter(vault) });
    }
    return chains.get(address)!;
  };
  const onrampRepo = new SqliteOnrampRepository(db);
  const vaultRepo = new SqliteVaultRepository(db);
  const slot = (tenantId: TenantId) => ({ tenantId, environment: "testnet" as const, network: fuji.id, assetId: ASSET_ID });
  const router = new VaultRouter({
    repo: vaultRepo,
    resolve: (s) => resolveActiveVaultIdentity(registry, { ...s, tenantId: s.tenantId as TenantId }, fuji.usdc.decimals),
    build: (identity, tenantId, mode) => {
      const c = chain(identity.address);
      return new VaultDisbursementService({
        repo: new SqliteVaultRepository(db),
        vault: c.vault,
        submitter: mode === "inspect" ? new ReadOnlyVaultSubmitter() : c.submitter,
        network: fuji,
        identity,
        tenantId,
        clock,
        log: silentLogger,
        // Igual que la composición real: lo que retienen las órdenes sin payout cuenta contra este vault.
        heldElsewhere: ({ externalRef, identity: held }) => onrampRepo.held({ network: held.asset.network, vault: held.address, asset: held.asset.contract }, { tenantId, externalRef }),
        options: { pollMs: 1000, minConfirmations: 1 },
        policy: mode === "inspect" ? { ...ENABLED_VAULT_POLICY, admissionEnabled: false, submissionEnabled: false, resubmissionEnabled: false } : ENABLED_VAULT_POLICY,
      });
    },
    log: silentLogger,
  });
  const register = (tenantId: TenantId, n: number) => registry.addVault({ ...slot(tenantId), address: ADDRESS(n), evidence: EVIDENCE });
  const v1 = await register(t1, 0xa1);
  await register(t2, 0xb2);
  const identity = (tenantId: TenantId) => resolveActiveVaultIdentity(registry, slot(tenantId), fuji.usdc.decimals);
  // 7,00 BOB por USDC: 700 centavos = 1 USDC = 1_000_000 átomos. La cotización de mercado es la del servicio real.
  const fx = new FxService({
    providers: [{ id: "fixture", fetch: async () => ({ buyUsdcBob: "7.00000000", sellUsdcBob: "6.90000000", observedAt: clock.now().toISOString(), source: "fixture", basis: "unit-test" }) }],
    now: () => clock.t,
    cacheMs: 30_000,
    maxAgeMs: 900_000,
    cooldownMs: 1000,
    quoteTtlMs: 900_000,
  });
  const events: NewMonitorEvent[] = [];
  const collector = new FakeCollector(() => onrampRepo.held({ network: fuji.id, vault: ADDRESS(0xa1), asset: fuji.usdc.address }));
  const onramp = new OnrampService({
    repo: onrampRepo,
    fx,
    router,
    vaults: vaultRepo,
    collector,
    clock,
    log: silentLogger,
    events: { emit: (e) => void events.push(e) },
    options: { feeBps: opts.feeBps ?? 0, quoteTtlMs: 600_000, autoDelivery: opts.autoDelivery ?? true, pollMs: 1000 },
  });
  const quote = async (tenantId: TenantId, cents = "700", to: string = BUYER) => {
    const id = await identity(tenantId);
    return onramp.createQuote(tenantId, { schema: SCHEMA, vaultId: id.vaultId, asset: id.asset, to, fiatCurrency: "BOB", fiatAmountMinor: cents });
  };
  const input = (q: OnrampQuote, ref: string, key: string) => ({ schema: SCHEMA, quoteId: q.id, externalRef: ref, idempotencyKey: key });
  const order = (tenantId: TenantId, q: OnrampQuote, ref = "purchase:1", key = "key-onramp-0001") => onramp.createOrder(tenantId, input(q, ref, key));
  /** Lo que el proveedor reportaría de un pago correcto de la orden, con las diferencias que pida el test. */
  const pay = (orderId: string, q: OnrampQuote, over: Partial<ReportedPayment> = {}) => {
    const rec = onrampRepo.order(orderId)!;
    collector.states.set(rec.collectionId!, {
      kind: "paid",
      payment: { amountMinor: q.fiatAmountMinor, currency: "BOB", bankReference: `BANK-${orderId.slice(-8)}`, beneficiaryRef: BENEFICIARY, paidAt: clock.now().toISOString(), ...over },
    });
  };
  const cycle = async (ms = 5000) => {
    clock.advance(ms);
    await onramp.processDue();
    await router.processDue();
  };
  /** Solo el worker de órdenes (sin el del vault), para frenar el flujo entre dos pasos. */
  const tick = async (ms = 5000) => {
    clock.advance(ms);
    return onramp.processDue();
  };
  const settle = async (tenantId: TenantId, orderId: string, steps = 8) => {
    for (let i = 0; i < steps; i++) {
      if (onramp.get(tenantId, orderId).status === "DELIVERED") break;
      await cycle();
    }
    return onramp.get(tenantId, orderId);
  };
  const held = (n = 0xa1) => onrampRepo.held({ network: fuji.id, vault: ADDRESS(n), asset: fuji.usdc.address });
  const has = (type: MonitorEventType) => events.filter((e) => e.type === type);
  return { db, clock, registry, router, onramp, onrampRepo, vaultRepo, collector, events, has, t1, t2, t3, v1, chain, register, identity, quote, input, order, pay, cycle, tick, settle, held, slot };
}


export type OnrampWorld = Awaited<ReturnType<typeof onrampWorld>>;
