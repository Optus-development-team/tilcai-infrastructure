import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { parseVaultDisburseInput, type VaultIdentity } from "tilcai-core/vault";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { loadEnv } from "../../src/config/env.ts";
import { networks } from "../../src/config/networks.ts";
import { openDatabase } from "../../src/db/sqlite.ts";
import { DomainError } from "../../src/shared/errors.ts";
import { silentLogger } from "../../src/shared/log.ts";
import { SqliteBusinessVaultAdmin } from "../../src/modules/tenants/business-vaults.ts";
import { resolveActiveVaultIdentity } from "../../src/modules/tenants/business-vault-identity.ts";
import { SqliteTenantRegistry } from "../../src/modules/tenants/registry.ts";
import { LEGACY_TENANT_ID, type TenantId } from "../../src/modules/tenants/ports.ts";
import { SqliteVaultRepository } from "../../src/modules/vault/repository.ts";
import { VaultRouter, type VaultMode } from "../../src/modules/vault/router.ts";
import { ReadOnlyVaultSubmitter } from "../../src/modules/vault/read-only-submitter.ts";
import { DISABLED_VAULT_POLICY, VaultDisbursementService } from "../../src/modules/vault/service.ts";
import { FakeClock } from "../support/fakes.ts";
import { BUYER, ENABLED_VAULT_POLICY, FakeVault, FakeVaultSubmitter } from "../support/vault-fakes.ts";

// INF-04 · enrutado del vault por identidad completa (tenant/vaultId/versión/dirección/activo) con dobles de cadena y relayer.
// Direcciones sintéticas: ningún vault real ni fondos.
const fuji = networks(loadEnv({})).avalancheFuji;
const ASSET_ID = `${fuji.id}/erc20:${fuji.usdc.address.toLowerCase()}`;
const ADDRESS = (n: number) => `0x${"0".repeat(38)}${n.toString(16).padStart(2, "0")}` as const;
const EVIDENCE = { source: "unit-test", reference: "fictitious administrative registration" };
const code = (c: string) => (e: unknown) => { assert.ok(e instanceof DomainError); assert.equal(e.contract.code, c); return true; };

/** Router sobre una base compartida: un FakeVault/relayer por dirección física, como el adaptador real por vault. */
async function world(t: TestContext, opts: { relayer?: boolean; policy?: typeof ENABLED_VAULT_POLICY } = {}) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const clock = new FakeClock();
  const tenants = new SqliteTenantRegistry(db, clock);
  const registry = new SqliteBusinessVaultAdmin(db, clock);
  const t1 = (await tenants.createTenant({ name: "Tenant one fixture" })).id;
  const t2 = (await tenants.createTenant({ name: "Tenant two fixture" })).id;
  const chains = new Map<string, { vault: FakeVault; submitter: FakeVaultSubmitter }>();
  const chain = (address: string) => {
    if (!chains.has(address)) { const vault = new FakeVault(address as `0x${string}`); chains.set(address, { vault, submitter: new FakeVaultSubmitter(vault) }); }
    return chains.get(address)!;
  };
  const built: Array<{ tenantId: string; address: string; mode: VaultMode }> = [];
  const slot = (tenantId: TenantId) => ({ tenantId, environment: "testnet" as const, network: fuji.id, assetId: ASSET_ID });
  const router = new VaultRouter({
    repo: new SqliteVaultRepository(db),
    resolve: (s) => resolveActiveVaultIdentity(registry, { ...s, tenantId: s.tenantId as TenantId }, fuji.usdc.decimals),
    build: (identity, tenantId, mode) => {
      built.push({ tenantId, address: identity.address, mode });
      if (mode === "full" && opts.relayer === false) return undefined;
      const c = chain(identity.address);
      const closed = mode === "inspect" ? { ...ENABLED_VAULT_POLICY, admissionEnabled: false, submissionEnabled: false, resubmissionEnabled: false } : (opts.policy ?? ENABLED_VAULT_POLICY);
      return new VaultDisbursementService({
        repo: new SqliteVaultRepository(db), vault: c.vault, submitter: mode === "inspect" ? new ReadOnlyVaultSubmitter() : c.submitter,
        network: fuji, identity, tenantId, policy: closed, clock, log: silentLogger, options: { pollMs: 1000, minConfirmations: 1 },
      });
    },
    log: silentLogger,
  });
  const register = (tenantId: TenantId, n: number) => registry.addVault({ ...slot(tenantId), address: ADDRESS(n), evidence: EVIDENCE });
  const identity = (tenantId: TenantId) => resolveActiveVaultIdentity(registry, slot(tenantId), fuji.usdc.decimals);
  const request = (id: VaultIdentity, key: string, ref: string) => parseVaultDisburseInput({
    schema: "tilcai-payments-v2", vaultId: id.vaultId, asset: id.asset, to: BUYER, amountAtomic: "10500000", externalRef: ref, idempotencyKey: key,
  });
  const admit = async (tenantId: TenantId, key: string, ref: string) => {
    const id = await identity(tenantId);
    const svc = await router.forAdmission(tenantId, id.asset);
    return (await svc.create(request(id, key, ref), tenantId)).disbursement;
  };
  const cycle = async () => { clock.advance(61_000); return router.processDue(); };
  return { db, clock, registry, router, t1, t2, register, identity, admit, cycle, chain, built, request, slot };
}

test("un tenant sin vault en el registro no cae en el vault de otro: se rechaza sin construir ningún servicio", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  await assert.rejects(w.router.forAdmission(w.t2, { family: "evm", network: fuji.id, contract: fuji.usdc.address }), code("INVALID_INPUT"));
  assert.equal(w.built.length, 0);
  await assert.rejects(w.router.forAdmission(w.t1, { family: "stellar", network: "stellar:testnet", contract: "CX" } as never), code("INVALID_INPUT"));
});

test("dos tenants, dos vaults: cada pago se admite, se envía y se concilia solo por el vault propio", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  await w.register(w.t2, 0xb2);
  const d1 = await w.admit(w.t1, "key-tenant-one", "purchase:1");
  const d2 = await w.admit(w.t2, "key-tenant-two", "purchase:1");
  assert.equal(d1.vault.address, ADDRESS(0xa1));
  assert.equal(d2.vault.address, ADDRESS(0xb2));
  assert.notEqual(d1.vault.vaultId, d2.vault.vaultId);
  await w.cycle();
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 1, "el relayer del vault A envía solo el pago A");
  assert.equal(w.chain(ADDRESS(0xb2)).submitter.submits.length, 1);
  await w.cycle();
  for (const [tenant, d] of [[w.t1, d1], [w.t2, d2]] as const) {
    const done = w.router.mustGet(d.id, tenant);
    assert.equal(done.status, "SETTLED");
    assert.equal(done.attempts.length, 1);
  }
  assert.throws(() => w.router.mustGet(d1.id, w.t2), code("NOT_FOUND"), "otro tenant no ve la obligación");
});

test("un servicio no admite, procesa ni concilia pagos de otro tenant ni de otro vault de la misma red", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  await w.register(w.t2, 0xb2);
  const d1 = await w.admit(w.t1, "key-tenant-one", "purchase:1");
  const d2 = await w.admit(w.t2, "key-tenant-two", "purchase:1");
  const svc1 = await w.router.forAdmission(w.t1, d1.vault.asset);
  const id2 = await w.identity(w.t2);
  await assert.rejects(svc1.create(w.request(id2, "key-cross", "purchase:9"), w.t2), code("FORBIDDEN"), "el servicio del tenant uno no admite al dos");
  w.clock.advance(61_000);
  assert.equal(await svc1.processDue(20), 1, "solo cuenta su propia cola");
  assert.equal(w.chain(ADDRESS(0xb2)).submitter.submits.length, 0, "el pago del tenant dos sigue intacto");
  await assert.rejects(svc1.step(w.router.mustGet(d2.id, w.t2)), code("SERVICE_UNAVAILABLE"), "step comprueba la identidad completa");
  // La misma dirección bajo otra versión del mismo vault lógico tampoco sirve.
  const wrongVersion = new VaultDisbursementService({
    repo: new SqliteVaultRepository(w.db), vault: w.chain(ADDRESS(0xa1)).vault, submitter: w.chain(ADDRESS(0xa1)).submitter, network: fuji,
    identity: { ...(await w.identity(w.t1)), version: 9 }, tenantId: w.t1, policy: ENABLED_VAULT_POLICY, clock: w.clock, log: silentLogger,
    options: { pollMs: 1000, minConfirmations: 1 },
  });
  await assert.rejects(wrongVersion.step(w.router.mustGet(d1.id, w.t1)), code("SERVICE_UNAVAILABLE"));
  w.clock.advance(61_000);
  assert.equal(await wrongVersion.processDue(20), 0, "listDue filtra también por versión");
});

test("tras rotar, el vault retirado se concilia con su adaptador original y las altas nuevas van al vault nuevo", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  const old = await w.admit(w.t1, "key-before-rotation", "purchase:1");
  await w.registry.retireVault(v1.id);
  await w.register(w.t1, 0xa2);
  const fresh = await w.admit(w.t1, "key-after-rotation", "purchase:2");
  assert.equal(old.vault.version, 1);
  assert.equal(fresh.vault.version, 2);
  assert.equal(fresh.vault.vaultId, old.vault.vaultId);
  await w.cycle();
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 1, "el vault retirado envía su pago pendiente");
  assert.equal(w.chain(ADDRESS(0xa2)).submitter.submits.length, 1);
  await w.cycle();
  assert.equal(w.router.mustGet(old.id, w.t1).status, "SETTLED");
  assert.equal(w.router.mustGet(fresh.id, w.t1).status, "SETTLED");
});

test("el runtime sin relayer para esa red: no admite ni concilia, pero lectura e inspección funcionan sin enviar", async (t) => {
  const w = await world(t, { relayer: false });
  await w.register(w.t1, 0xa1);
  const id = await w.identity(w.t1);
  await assert.rejects(w.router.forAdmission(w.t1, id.asset), code("SERVICE_UNAVAILABLE"));
  // Una obligación admitida antes por otro proceso con relayer, leída ahora desde un runtime sin él.
  const c = w.chain(ADDRESS(0xa1));
  const full = new VaultDisbursementService({
    repo: new SqliteVaultRepository(w.db), vault: c.vault, submitter: c.submitter, network: fuji, identity: id, tenantId: w.t1,
    policy: ENABLED_VAULT_POLICY, clock: w.clock, log: silentLogger, options: { pollMs: 1000, minConfirmations: 1 },
  });
  const d = (await full.create(w.request(id, "key-readonly", "purchase:1"), w.t1)).disbursement;
  const reader = w.router.forObligation(d, "inspect");
  const after = await reader.step(d, true);
  assert.equal(after.attempts.length, 0, "la inspección no inicia ningún intento");
  await assert.rejects(reader.step(w.router.mustGet(d.id, w.t1), false), code("SERVICE_UNAVAILABLE"), "un reconcile no puede iniciar el primer envío: SUBMIT cerrado");
  assert.equal(w.router.mustGet(d.id, w.t1).attempts.length, 0);
  assert.equal(c.submitter.submits.length, 0);
  await assert.rejects(reader.create(w.request(id, "key-new", "purchase:2"), w.t1), (e: unknown) => e instanceof DomainError);
  // El worker de este runtime no puede servir esa red: no lanza ni envía.
  w.clock.advance(61_000);
  assert.equal(await w.router.processDue(), 0);
  assert.equal(c.submitter.submits.length, 0);
});

test("parar el envío nuevo no oculta un intento aceptado ni autoriza reenviar por timeout", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  const c = w.chain(ADDRESS(0xa1));
  c.submitter.autoMine = false;
  const d = await w.admit(w.t1, "key-accepted", "purchase:1");
  await w.cycle();
  assert.equal(c.submitter.submits.length, 1);
  const accepted = w.router.mustGet(d.id, w.t1);
  assert.equal(accepted.attempts.at(-1)!.state, "ACCEPTED");
  // Se cierra el envío: el servicio de inspección ve el intento tal cual y nunca reenvía.
  const reader = w.router.forObligation(accepted, "inspect");
  for (let i = 0; i < 3; i++) { w.clock.advance(61_000); await reader.step(w.router.mustGet(d.id, w.t1), false); }
  const still = w.router.mustGet(d.id, w.t1);
  assert.equal(still.attempts.length, 1, "sin reenvío");
  assert.equal(still.attempts.at(-1)!.state, "ACCEPTED", "el intento aceptado sigue visible");
  assert.equal(c.submitter.submits.length, 1);
  // Cuando la cadena lo confirma, la conciliación del servicio completo lo cierra sin enviar de nuevo.
  c.submitter.mine("evm-1");
  await w.cycle();
  assert.equal(w.router.mustGet(d.id, w.t1).status, "SETTLED");
  assert.equal(c.submitter.submits.length, 1);
});

test("un tenant sin política propia queda cerrado: no admite aunque tenga vault registrado", async (t) => {
  const w = await world(t, { policy: DISABLED_VAULT_POLICY as typeof ENABLED_VAULT_POLICY });
  await w.register(w.t1, 0xa1);
  const id = await w.identity(w.t1);
  const svc = await w.router.forAdmission(w.t1, id.asset);
  await assert.rejects(svc.create(w.request(id, "key-closed", "purchase:1"), w.t1), (e: unknown) => e instanceof DomainError);
});

test("API → router → persistencia → worker con el runtime real (bandera encendida) y dobles de cadena/relayer", async (t) => {
  const KEY = "clave-de-servicio-de-prueba";
  const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: KEY, VAULT_REGISTRY_ROUTING: "true" }));
  const app = buildServer(ctx);
  t.after(async () => { await app.close(); ctx.resources.stop(); ctx.db.close(); });
  assert.ok(ctx.vaultRouter, "la bandera construye el router");
  const registry = new SqliteBusinessVaultAdmin(ctx.db);
  const clock = new FakeClock();
  const chains = new Map<string, { vault: FakeVault; submitter: FakeVaultSubmitter }>();
  const slot = { tenantId: LEGACY_TENANT_ID, environment: "testnet" as const, network: fuji.id, assetId: ASSET_ID };
  const router = new VaultRouter({
    repo: new SqliteVaultRepository(ctx.db),
    resolve: (s) => resolveActiveVaultIdentity(registry, { ...s, tenantId: s.tenantId as TenantId }, fuji.usdc.decimals),
    build: (identity, tenantId, mode) => {
      if (!chains.has(identity.address)) { const vault = new FakeVault(identity.address as `0x${string}`); chains.set(identity.address, { vault, submitter: new FakeVaultSubmitter(vault) }); }
      const c = chains.get(identity.address)!;
      return new VaultDisbursementService({
        repo: new SqliteVaultRepository(ctx.db), vault: c.vault, submitter: mode === "inspect" ? new ReadOnlyVaultSubmitter() : c.submitter,
        network: fuji, identity, tenantId, clock, log: silentLogger, options: { pollMs: 1000, minConfirmations: 1 },
        policy: mode === "inspect" ? { ...ENABLED_VAULT_POLICY, admissionEnabled: false, submissionEnabled: false, resubmissionEnabled: false } : ENABLED_VAULT_POLICY,
      });
    },
    log: silentLogger,
  });
  ctx.vaultRouter = router;
  const headers = { authorization: `Bearer ${KEY}`, "idempotency-key": "key-api-routing-01" };
  const payload = (id: VaultIdentity) => ({ schema: "tilcai-payments-v2", vaultId: id.vaultId, asset: id.asset, to: BUYER, amountAtomic: "10500000", externalRef: "purchase:api:1", idempotencyKey: "key-api-routing-01" });
  // Sin vault en el registro: no hay respaldo global.
  const none = await app.inject({ method: "POST", url: "/v1/vault/disbursements", headers, payload: payload({ vaultId: "vault_" + "0".repeat(32), asset: { family: "evm", network: fuji.id, contract: fuji.usdc.address.toLowerCase(), decimals: 6 } } as VaultIdentity) });
  assert.equal(none.statusCode, 400);
  await registry.addVault({ ...slot, address: ADDRESS(0xa1), evidence: EVIDENCE });
  const id = await resolveActiveVaultIdentity(registry, slot, 6);
  const created = await app.inject({ method: "POST", url: "/v1/vault/disbursements", headers, payload: payload(id) });
  assert.equal(created.statusCode, 201);
  const disbursement = created.json().disbursement as { id: string; vault: { address: string; version: number } };
  assert.equal(disbursement.vault.address, ADDRESS(0xa1));
  const get = await app.inject({ method: "GET", url: `/v1/vault/disbursements/${disbursement.id}`, headers });
  assert.equal(get.statusCode, 200);
  assert.equal(get.json().submissionPerformed, false);
  const inspect = await app.inject({ method: "POST", url: `/v1/vault/disbursements/${disbursement.id}/inspect`, headers });
  assert.equal(inspect.statusCode, 200);
  assert.equal(chains.get(ADDRESS(0xa1))!.submitter.submits.length, 0, "GET e inspección no envían");
  clock.advance(61_000);
  await router.processDue();
  assert.equal(chains.get(ADDRESS(0xa1))!.submitter.submits.length, 1, "el worker envía por el vault del registro");
  clock.advance(61_000);
  await router.processDue();
  const done = await app.inject({ method: "GET", url: `/v1/vault/disbursements/${disbursement.id}`, headers });
  assert.equal(done.json().disbursement.status, "SETTLED");
});

test("un vault con la cadena caída no frena a los demás; reintenta tras su backoff y cada vault tiene su propia cuota", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  await w.register(w.t2, 0xb2);
  // Tenant uno acumula más trabajo que la cuota; tenant dos solo uno.
  const many = [];
  for (let i = 0; i < 3; i++) many.push(await w.admit(w.t1, `key-quota-${i}`, `purchase:q${i}`));
  const lone = await w.admit(w.t2, "key-lone", "purchase:lone");
  const failing = w.chain(ADDRESS(0xa1)).vault;
  const real = failing.paidAmount.bind(failing);
  let calls = 0;
  failing.paidAmount = async () => { calls++; throw new Error("rpc down"); };
  await w.cycle();
  assert.equal(w.router.mustGet(lone.id, w.t2).attempts.length, 1, "el vault sano avanza aunque el otro falle");
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 0, "el vault caído no envía a ciegas");
  const first = calls;
  assert.ok(first >= 1);
  // Dentro de su backoff (pollMs) no se reintenta; pasado, sí.
  w.clock.advance(100);
  await w.router.processDue();
  assert.equal(calls, first, "aún dentro del backoff");
  failing.paidAmount = real;
  await w.cycle();
  await w.cycle();
  for (const d of many) assert.equal(w.router.mustGet(d.id, w.t1).status, "SETTLED", "se recupera sin intervención");
});

test("la bandera encendida no cambia la composición ni la disponibilidad: mismos servicios globales y mismo /ready", async (t) => {
  const mk = (flag: boolean) => {
    const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: "clave-de-servicio-de-prueba", ...(flag ? { VAULT_REGISTRY_ROUTING: "true" } : {}) }));
    const app = buildServer(ctx);
    t.after(async () => { await app.close(); ctx.resources.stop(); ctx.db.close(); });
    return { ctx, app };
  };
  const off = mk(false);
  const on = mk(true);
  assert.equal(off.ctx.vaultRouter, null);
  assert.ok(on.ctx.vaultRouter);
  assert.deepEqual(Object.keys(on.ctx.vaults).sort(), Object.keys(off.ctx.vaults).sort(), "los servicios globales EVM/Stellar no cambian");
  assert.equal(Boolean(on.ctx.vault), Boolean(off.ctx.vault));
  const strip = (b: { checks?: unknown }) => JSON.stringify(b.checks ?? b);
  const a = await off.app.inject({ method: "GET", url: "/ready" });
  const b = await on.app.inject({ method: "GET", url: "/ready" });
  assert.equal(b.statusCode, a.statusCode);
  assert.equal(strip(b.json()), strip(a.json()));
  assert.equal((await on.app.inject({ method: "GET", url: "/health" })).statusCode, (await off.app.inject({ method: "GET", url: "/health" })).statusCode);
});
