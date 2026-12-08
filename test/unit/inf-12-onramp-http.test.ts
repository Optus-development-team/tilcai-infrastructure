import { test } from "node:test";
import assert from "node:assert/strict";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { loadEnv } from "../../src/config/env.ts";
import { openDatabase } from "../../src/db/sqlite.ts";
import { DomainError } from "../../src/shared/errors.ts";
import { silentLogger } from "../../src/shared/log.ts";
import { SqliteCollectionRepository } from "../../src/modules/qrcollect/repository.ts";
import { QrCollectionService } from "../../src/modules/qrcollect/service.ts";
import type { ProviderPayment, ProviderQr, ProviderQrRequest, ProviderStatus, QrProvider } from "../../src/modules/qrcollect/domain.ts";
import { QrFiatCollector, beneficiaryRef, paymentInstant } from "../../src/modules/onramp/qr-collector.ts";
import { FakeClock } from "../support/fakes.ts";
import { ADDRESS, SCHEMA, onrampWorld as world } from "../support/onramp-fakes.ts";
import { BUYER } from "../support/vault-fakes.ts";

// INF-12 · el adaptador real del QR (sin llamar a ningún banco) y la frontera HTTP: autenticación, scope y aislamiento.

// ── Adaptador del QR ─────────────────────────────────────────────────────────

class ScriptedProvider implements QrProvider {
  readonly id = "baneco" as const;
  readonly label = "scripted";
  account: string | null = "ACCOUNT-0042";
  state: ProviderStatus = { state: "PENDING", message: null, payment: null };
  failStatus = false;
  configured = () => true;
  async generate(req: ProviderQrRequest): Promise<ProviderQr> {
    return { providerRef: `ref-${req.reference}`, imageBase64: "AAAA", expiresAt: req.expiresAt };
  }
  async status(): Promise<ProviderStatus> {
    if (this.failStatus) throw new Error("bank unreachable");
    return this.state;
  }
  beneficiaryAccount = () => this.account;
}

function adapter() {
  const db = openDatabase(":memory:");
  const clock = new FakeClock();
  const provider = new ScriptedProvider();
  const repo = new SqliteCollectionRepository(db);
  const qr = new QrCollectionService({ repo, providers: [provider], mode: "live", clock, log: silentLogger, events: { emit() {} } });
  return { db, clock, provider, repo, qr, collector: new QrFiatCollector({ qr, repo, clock }) };
}
const PAID = (over: Partial<ProviderPayment> = {}): ProviderStatus => ({
  state: "PAID",
  message: null,
  payment: { amountCents: 700, paidAt: "2026-10-02T08:30:00", payerName: "x", payerBank: "y", payerAccount: "z", bankReference: "TX-1", currency: "BOB", beneficiaryAccount: "ACCOUNT-0042", ...over },
});
const issue = (a: ReturnType<typeof adapter>, orderId = "onramp_order_1") =>
  a.collector.issue({ tenantId: "tenant_x", orderId, amountMinor: "700", description: "Compra USDC", expiresAt: new Date(a.clock.t + 600_000) });

test("el QR se emite por exactamente los bolivianos de la cotización, de un solo uso, idempotente por orden y nombrando al beneficiario sin revelar la cuenta", async (t) => {
  const a = adapter();
  t.after(() => a.db.close());
  const c = await issue(a);
  const stored = a.repo.get(c.collectionId)!;
  assert.equal(stored.amountCents, 700);
  assert.equal(stored.singleUse, true);
  assert.equal(stored.modifyAmount, false);
  assert.equal(stored.reference, "onramp_order_1");
  assert.equal(c.reference, stored.providerReference, "la referencia que muestra el banco");
  assert.equal(c.beneficiaryRef, beneficiaryRef("baneco", "ACCOUNT-0042"));
  assert.ok(!c.beneficiaryRef.includes("ACCOUNT-0042"));
  assert.equal((await issue(a)).collectionId, c.collectionId, "pedirlo otra vez devuelve el mismo QR");
});

test("un proveedor que no sabe nombrar la cuenta que acredita no sirve para una orden", async (t) => {
  const a = adapter();
  t.after(() => a.db.close());
  a.provider.account = null;
  await assert.rejects(issue(a), (e: unknown) => e instanceof DomainError && e.contract.code === "SERVICE_UNAVAILABLE");
});

test("la consulta lee lo que el proveedor dijo y no completa nada: un dato ausente llega como ausente", async (t) => {
  const a = adapter();
  t.after(() => a.db.close());
  const { collectionId } = await issue(a);
  assert.deepEqual(await a.collector.check({ collectionId }), { kind: "pending" });

  a.provider.state = PAID();
  const full = await a.collector.check({ collectionId });
  assert.equal(full.kind, "paid");
  if (full.kind === "paid")
    assert.deepEqual(full.payment, { amountMinor: "700", currency: "BOB", bankReference: "TX-1", beneficiaryRef: beneficiaryRef("baneco", "ACCOUNT-0042"), paidAt: "2026-10-02T12:30:00.000Z" });

  // Pagado sin ningún detalle: la pasarela del QR rellenaría el importe del QR; la orden no.
  a.provider.state = { state: "PAID", message: null, payment: null };
  const bare = await a.collector.check({ collectionId });
  assert.deepEqual(bare.kind === "paid" && bare.payment, { amountMinor: null, currency: null, bankReference: null, beneficiaryRef: null, paidAt: null });

  // Los proveedores reales de hoy no informan moneda ni cuenta acreditada: sin ellos no hay evidencia suficiente.
  a.provider.state = PAID({ currency: undefined, beneficiaryAccount: undefined });
  const partial = await a.collector.check({ collectionId });
  assert.deepEqual(partial.kind === "paid" && [partial.payment.currency, partial.payment.beneficiaryRef], [null, null]);
});

test("QR anulado o fallido es cerrado; una caída del proveedor es indisponible, no un cambio de estado", async (t) => {
  const a = adapter();
  t.after(() => a.db.close());
  const { collectionId } = await issue(a);
  a.provider.state = { state: "CANCELLED", message: null, payment: null };
  assert.deepEqual(await a.collector.check({ collectionId }), { kind: "closed", reason: "CANCELLED" });
  a.provider.state = { state: "EXPIRED", message: null, payment: null };
  assert.deepEqual(await a.collector.check({ collectionId }), { kind: "closed", reason: "EXPIRED" });
  a.provider.failStatus = true;
  assert.deepEqual(await a.collector.check({ collectionId }), { kind: "unavailable" });
  assert.deepEqual(await a.collector.check({ collectionId: "qrc_unknown" }), { kind: "unavailable" });
});

test("la hora del pago solo se acepta si es un instante inequívoco: hora local de Bolivia (UTC−4) o ISO con zona", () => {
  assert.equal(paymentInstant("2026-10-02T08:30:00"), "2026-10-02T12:30:00.000Z");
  assert.equal(paymentInstant("2026-10-02 08:30"), "2026-10-02T12:30:00.000Z");
  assert.equal(paymentInstant("2026-10-02T12:30:00Z"), "2026-10-02T12:30:00.000Z");
  assert.equal(paymentInstant("2026-10-02T08:30:00-04:00"), "2026-10-02T12:30:00.000Z");
  for (const bad of [null, "", "2026-10-02", "ayer", "2026-13-45T99:00:00", "02/10/2026 08:30"]) assert.equal(paymentInstant(bad), null, String(bad));
});

// ── HTTP ─────────────────────────────────────────────────────────────────────

const OPERATOR_KEY = "clave-de-servicio-de-prueba";

async function app(t: import("node:test").TestContext, env: Record<string, string> = {}) {
  const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: OPERATOR_KEY, VAULT_REGISTRY_ROUTING: "true", ...env }));
  const server = buildServer(ctx);
  t.after(async () => { await server.close(); ctx.resources.stop(); ctx.db.close(); });
  return { ctx, server };
}
const call = (server: Awaited<ReturnType<typeof app>>["server"], key: string | null, method: "GET" | "POST", url: string, payload?: object, headers: Record<string, string> = {}) =>
  server.inject({ method, url, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, ...(payload ? { payload } : {}) });

test("con ONRAMP_ENABLED apagado las rutas responden 503 y no se reserva nada", async (t) => {
  const { ctx, server } = await app(t);
  assert.equal(ctx.onramp, null);
  const r = await call(server, OPERATOR_KEY, "POST", "/v1/onramp/quotes", { schema: SCHEMA });
  assert.equal(r.statusCode, 503);
  assert.equal((await call(server, OPERATOR_KEY, "GET", "/v1/onramp/orders/onramp_order_x")).statusCode, 503);
});

test("HTTP: cotizar, ordenar, pagar y entregar con la credencial del tenant; otro tenant no ve nada; sin scope o sin credencial no entra", async (t) => {
  const { ctx, server } = await app(t, { ONRAMP_ENABLED: "true" });
  const w = await world(t, {}, ctx.db);
  ctx.vaultRouter = w.router;
  ctx.onramp = w.onramp;
  const a = (await ctx.tenants.issueKey(w.t1, { label: "a", scopes: ["payments"] })).key;
  const b = (await ctx.tenants.issueKey(w.t2, { label: "b", scopes: ["payments"] })).key;
  const readOnly = (await ctx.tenants.issueKey(w.t1, { label: "ro", scopes: ["vault:read"] })).key;
  const id = await w.identity(w.t1);
  const quoteBody = { schema: SCHEMA, vaultId: id.vaultId, asset: id.asset, to: BUYER, fiatCurrency: "BOB", fiatAmountMinor: "700" };

  assert.equal((await call(server, null, "POST", "/v1/onramp/quotes", quoteBody)).statusCode, 401);
  assert.equal((await call(server, readOnly, "POST", "/v1/onramp/quotes", quoteBody)).statusCode, 403, "vault:read no es payments");
  assert.equal((await call(server, b, "POST", "/v1/onramp/quotes", quoteBody)).statusCode, 400, "B no puede cotizar con el vault de A");

  const q = await call(server, a, "POST", "/v1/onramp/quotes", quoteBody);
  assert.equal(q.statusCode, 201);
  const quote = q.json().quote as { id: string; netAtomic: string; fiatAmountMinor: string };
  assert.equal(quote.netAtomic, "1000000");

  const orderBody = { schema: SCHEMA, quoteId: quote.id, externalRef: "purchase:http:1", idempotencyKey: "key-http-onramp-1" };
  const headers = { "idempotency-key": "key-http-onramp-1" };
  assert.equal((await call(server, a, "POST", "/v1/onramp/orders", orderBody)).statusCode, 400, "falta el encabezado");
  assert.equal((await call(server, a, "POST", "/v1/onramp/orders", orderBody, { "idempotency-key": "otra-clave-distinta" })).statusCode, 400, "encabezado y cuerpo deben coincidir");
  assert.equal((await call(server, b, "POST", "/v1/onramp/orders", orderBody, headers)).statusCode, 404, "la cotización de A no existe para B");
  const created = await call(server, a, "POST", "/v1/onramp/orders", orderBody, headers);
  assert.equal(created.statusCode, 201);
  const order = created.json() as { order: { id: string }; status: string; obligation: string; replayed: boolean };
  assert.equal(order.status, "AWAITING_PAYMENT");
  assert.equal(order.obligation, "AWAIT_PAYMENT");
  const replay = await call(server, a, "POST", "/v1/onramp/orders", orderBody, headers);
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().order.id, order.order.id);
  assert.equal(replay.json().replayed, true);

  const foreign = await call(server, b, "GET", `/v1/onramp/orders/${order.order.id}`);
  const unknown = await call(server, b, "GET", "/v1/onramp/orders/onramp_order_00000000-0000-4000-8000-000000000000");
  assert.equal(foreign.statusCode, 404);
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(foreign.json(), unknown.json(), "la respuesta no distingue «ajeno» de «no existe»");
  assert.equal((await call(server, readOnly, "GET", `/v1/onramp/orders/${order.order.id}`)).statusCode, 403);

  w.pay(order.order.id, quote as never);
  await w.settle(w.t1, order.order.id);
  const done = await call(server, a, "GET", `/v1/onramp/orders/${order.order.id}`);
  assert.equal(done.statusCode, 200);
  assert.equal(done.json().status, "DELIVERED");
  assert.equal(done.json().obligation, "DELIVERED");
  assert.equal(done.json().order.disbursement.status, "SETTLED");
  assert.equal(done.json().order.disbursement.vault.address, ADDRESS(0xa1));
  assert.equal(w.chain(ADDRESS(0xb2)).submitter.submits.length, 0);
});
