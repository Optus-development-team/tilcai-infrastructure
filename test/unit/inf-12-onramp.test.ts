import { test } from "node:test";
import assert from "node:assert/strict";
import { parseVaultDisburseInput } from "tilcai-core/vault";
import { DomainError } from "../../src/shared/errors.ts";
import type { ReportedPayment } from "../../src/modules/onramp/ports.ts";
import { SubmissionRejected } from "../../src/modules/crosschain/ports.ts";
import { ADDRESS, BENEFICIARY, SCHEMA, code, fuji, onrampWorld as world } from "../support/onramp-fakes.ts";
import { BUYER } from "../support/vault-fakes.ts";

// INF-12 · BOB→USDC: cotización firme, reserva de USDC antes del QR, evidencia fiat verificada y un solo payout por orden.
// Cadena, relayer, proveedor de cobro y cotizaciones son dobles; direcciones sintéticas: no se mueve dinero.

// ── Cotización ────────────────────────────────────────────────────────────────

test("la cotización fija vault propio, destino, monto entero BOB2→USDC6, comisión 0 bps, tasa con fuente y vigencia", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1, "700");
  assert.equal(q.tenantId, w.t1);
  assert.equal(q.vault.address, ADDRESS(0xa1));
  assert.equal(q.vault.version, 1);
  assert.equal(q.to, BUYER);
  assert.equal(q.fiatCurrency, "BOB");
  assert.equal(q.fiatAmountMinor, "700");
  assert.equal(q.grossAtomic, "1000000");
  assert.equal(q.feePolicy.feeBps, 0, "la comisión de servicio para Optipagos es 0 bps");
  assert.equal(q.feeAtomic, "0");
  assert.equal(q.netAtomic, "1000000");
  assert.deepEqual({ value: q.rate.value, source: q.rate.source }, { value: "7.00000000", source: "fixture" });
  assert.equal(Date.parse(q.expiresAt) - Date.parse(q.createdAt), 600_000);
  // Redondeo hacia abajo: 1 centavo de BOB a 7,00 = 1428 átomos, no 1429.
  assert.equal((await w.quote(w.t1, "1")).grossAtomic, "1428");
});

test("una comisión acordada es CEIL_BPS sobre el bruto y el neto es lo que se paga", async (t) => {
  const w = await world(t, { feeBps: 150 });
  const q = await w.quote(w.t1, "700");
  assert.equal(q.feeAtomic, "15000");
  assert.equal(q.netAtomic, "985000");
  assert.equal(BigInt(q.grossAtomic), BigInt(q.feeAtomic) + BigInt(q.netAtomic));
});

test("no se cotiza con el vault de otro tenant ni sin vault propio, y los montos inválidos se rechazan", async (t) => {
  const w = await world(t);
  const other = await w.identity(w.t2);
  const base = { schema: SCHEMA, fiatCurrency: "BOB", to: BUYER, fiatAmountMinor: "700" };
  await assert.rejects(w.onramp.createQuote(w.t1, { ...base, vaultId: other.vaultId, asset: other.asset }), code("INVALID_INPUT"));
  await assert.rejects(w.onramp.createQuote(w.t3, { ...base, vaultId: other.vaultId, asset: other.asset }), code("INVALID_INPUT"));
  const mine = await w.identity(w.t1);
  for (const fiatAmountMinor of ["0", "-5", "7.5", "abc", "1000000000000"])
    await assert.rejects(w.onramp.createQuote(w.t1, { ...base, vaultId: mine.vaultId, asset: mine.asset, fiatAmountMinor }), (e: unknown) => e instanceof DomainError, fiatAmountMinor);
  await assert.rejects(w.quote(w.t1, "700", "not-an-address"), code("INVALID_INPUT"));
  await assert.rejects(w.quote(w.t1, "700", ADDRESS(0xa1)), code("INVALID_INPUT"), "el destino no puede ser el propio vault");
});

// ── Orden: reserva antes del QR ───────────────────────────────────────────────

test("la reserva de USDC existe antes de pedir el QR y la orden queda esperando el pago", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const r = await w.order(w.t1, q);
  assert.equal(r.httpStatus, 201);
  assert.equal(r.view.status, "AWAITING_PAYMENT");
  assert.equal(r.view.obligation, "AWAIT_PAYMENT");
  assert.equal(r.view.order.externalRef, "purchase:1");
  assert.equal(r.view.order.fiatStatus, "PENDING");
  assert.equal(r.view.order.disbursement, null);
  assert.equal(r.view.order.collection.beneficiaryRef, BENEFICIARY);
  assert.deepEqual(w.collector.heldAtIssue, [1_000_000n], "al pedir el QR la reserva ya estaba tomada");
  assert.equal(w.held(), 1_000_000n);
  assert.equal(w.vaultRepo.pendingIdentities().length, 0, "todavía no hay payout: nadie ha pagado");
});

test("la misma clave devuelve la misma orden sin segundo QR ni segunda reserva; los conflictos se distinguen", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const first = await w.order(w.t1, q);
  const again = await w.order(w.t1, q);
  assert.equal(again.httpStatus, 200);
  assert.equal(again.replayed, true);
  assert.equal(again.view.order.id, first.view.order.id);
  assert.equal(w.collector.issued.length, 1);
  assert.equal(w.held(), 1_000_000n);
  // Misma clave con otra referencia, o misma referencia con otra clave, o la misma cotización otra vez.
  await assert.rejects(w.onramp.createOrder(w.t1, w.input(q, "purchase:other", "key-onramp-0001")), code("IDEMPOTENCY_CONFLICT"));
  await assert.rejects(w.onramp.createOrder(w.t1, w.input(q, "purchase:1", "key-onramp-0002")), code("DUPLICATE"));
  const q2 = await w.quote(w.t1);
  await assert.rejects(w.onramp.createOrder(w.t1, w.input(q2, "purchase:1", "key-onramp-0003")), code("DUPLICATE"));
  await w.order(w.t1, q2, "purchase:2", "key-onramp-0004");
  await assert.rejects(w.onramp.createOrder(w.t1, w.input(q2, "purchase:3", "key-onramp-0005")), code("DUPLICATE"), "una cotización se usa una sola vez");
  assert.equal(w.held(), 2_000_000n);
});

test("una cotización vencida o sin margen para el QR no se convierte en orden y no reserva nada", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  w.clock.advance(600_000 - 60_000);
  await assert.rejects(w.order(w.t1, q), code("QUOTE_EXPIRED"));
  w.clock.advance(120_000);
  await assert.rejects(w.order(w.t1, q), code("QUOTE_EXPIRED"));
  assert.equal(w.held(), 0n);
  assert.equal(w.collector.issued.length, 0);
});

test("aislamiento: otro tenant ni ve ni usa la cotización o la orden, y su respuesta es la de un recurso inexistente", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  const missing = "onramp_order_00000000-0000-4000-8000-000000000000";
  const foreign = (() => { try { w.onramp.get(w.t2, view.order.id); } catch (e) { return e; } })();
  const unknown = (() => { try { w.onramp.get(w.t2, missing); } catch (e) { return e; } })();
  assert.ok(foreign instanceof DomainError && unknown instanceof DomainError);
  assert.equal(foreign.contract.code, "NOT_FOUND");
  assert.deepEqual(foreign.contract, unknown.contract);
  assert.equal(foreign.httpStatus, unknown.httpStatus);
  await assert.rejects(w.order(w.t2, q, "purchase:x", "key-foreign-0001"), code("NOT_FOUND"));
  // Cada tenant opera lo suyo con las mismas claves y referencias.
  const q2 = await w.quote(w.t2);
  const mine = await w.order(w.t2, q2);
  assert.notEqual(mine.view.order.id, view.order.id);
  assert.equal(mine.view.order.quote.vault.address, ADDRESS(0xb2));
  assert.equal(w.held(0xb2), 1_000_000n);
  assert.equal(w.held(0xa1), 1_000_000n);
});

// ── Pago verificado → un payout ───────────────────────────────────────────────

test("pago exacto verificado por el proveedor: un solo payout ligado a la orden, al vault original y a su referencia comercial", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q, "purchase:100", "key-onramp-pay-01");
  const id = view.order.id;
  w.pay(id, q);
  const done = await w.settle(w.t1, id);
  assert.equal(done.status, "DELIVERED");
  assert.equal(done.obligation, "DELIVERED");
  assert.equal(done.order.fiatStatus, "VERIFIED");
  assert.equal(done.order.fiatEvidence?.amountMinor, "700");
  assert.equal(done.order.fiatEvidence?.currency, "BOB");
  assert.equal(done.order.fiatEvidence?.reference, view.order.collection.reference);
  const d = done.order.disbursement!;
  assert.equal(d.status, "SETTLED");
  assert.equal(d.externalRef, "purchase:100");
  assert.equal(d.idempotencyKey, `onramp:${id}`);
  assert.equal(d.tenantId, w.t1);
  assert.equal(d.vault.address, ADDRESS(0xa1));
  assert.equal(d.to, BUYER);
  assert.equal(d.amountAtomic, q.netAtomic);
  const chain = w.chain(ADDRESS(0xa1));
  assert.equal(chain.submitter.submits.length, 1);
  assert.equal(chain.vault.paid.size, 1);
  assert.equal(w.onrampRepo.order(id)!.holdState, "CONSUMED");
  assert.equal(w.held(), 0n, "la reserva de la orden pasó a ser la del payout, sin contarse dos veces");
  // Más pasadas no pagan una segunda vez.
  await w.cycle();
  await w.cycle();
  assert.equal(chain.submitter.submits.length, 1);
  assert.equal(w.chain(ADDRESS(0xb2)).submitter.submits.length, 0, "el vault de otro tenant ni se tocó");
});

test("el payout lo admite el vault contando las reservas de otras órdenes: no se vende el mismo USDC dos veces", async (t) => {
  const w = await world(t);
  w.chain(ADDRESS(0xa1)).vault.balance = 1_500_000n;
  const q = await w.quote(w.t1);
  await w.order(w.t1, q);
  const id = await w.identity(w.t1);
  const svc = await w.router.forAdmission(w.t1, id.asset);
  const direct = (key: string, ref: string, amount: string) => svc.create(parseVaultDisburseInput({ schema: SCHEMA, vaultId: id.vaultId, asset: id.asset, to: BUYER, amountAtomic: amount, externalRef: ref, idempotencyKey: key }), w.t1);
  await assert.rejects(direct("key-direct-0001", "direct:1", "600000"), code("BUDGET"));
  assert.equal((await direct("key-direct-0002", "direct:2", "500000")).httpStatus, 201);
});

// INF-12 · revisión del PR #21 (P1): la reserva solo se traspasa por la entrega autorizada de la orden, no por un campo del cliente.
test("un payout directo no excluye la reserva de una orden aunque repita su referencia comercial", async (t) => {
  const w = await world(t);
  w.chain(ADDRESS(0xa1)).vault.balance = 1_000_000n;
  const q = await w.quote(w.t1);
  await w.order(w.t1, q, "purchase:1");
  const id = await w.identity(w.t1);
  const svc = await w.router.forAdmission(w.t1, id.asset);
  const direct = (key: string, ref: string, amount = "1000000") =>
    svc.create(parseVaultDisburseInput({ schema: SCHEMA, vaultId: id.vaultId, asset: id.asset, to: BUYER, amountAtomic: amount, externalRef: ref, idempotencyKey: key }), w.t1);
  await assert.rejects(direct("key-direct-0001", "purchase:1"), code("DUPLICATE"), "la referencia de una orden que retiene no se reutiliza");
  await assert.rejects(direct("key-direct-0002", "direct:2"), code("BUDGET"), "con otra referencia, la reserva cuenta contra el saldo");
  await assert.rejects(direct("onramp:onramp_order_x", "direct:3", "1"), code("INVALID_INPUT"), "el espacio de claves onramp: es de las órdenes");
  assert.equal(w.vaultRepo.pendingIdentities().length, 0, "ningún payout directo se admitió: 1_000_000 comprometidos sobre 1_000_000");
  assert.equal(w.held(), 1_000_000n);
});

test("solo la entrega de una orden verificada, con su monto, referencia y clave, puede tomar su reserva", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q, "purchase:1");
  const id = view.order.id;
  const svc = w.router.forIdentity(q.vault, w.t1);
  const body = (over: Record<string, string> = {}) => ({ schema: SCHEMA, vaultId: q.vault.vaultId, asset: q.vault.asset, to: q.to, amountAtomic: q.netAtomic, externalRef: "purchase:1", idempotencyKey: `onramp:${id}`, ...over });
  await assert.rejects(svc.create(body(), w.t1, { orderId: id }), code("FORBIDDEN"), "la orden aún no está verificada");
  w.pay(id, q);
  await w.tick(); // OPEN → VERIFIED
  await assert.rejects(svc.create(body({ amountAtomic: "999999" }), w.t1, { orderId: id }), code("FORBIDDEN"));
  await assert.rejects(svc.create(body({ externalRef: "purchase:2" }), w.t1, { orderId: id }), code("FORBIDDEN"));
  await assert.rejects(svc.create(body({ idempotencyKey: "onramp:other-order" }), w.t1, { orderId: id }), code("FORBIDDEN"));
  await assert.rejects(svc.create(body(), w.t1, { orderId: "onramp_order_00000000-0000-4000-8000-000000000000" }), code("FORBIDDEN"));
  assert.equal(w.vaultRepo.pendingIdentities().length, 0);
  assert.equal((await svc.create(body(), w.t1, { orderId: id })).httpStatus, 201);
});

// INF-12 · revisión del PR #21 (P1): antes de entregar se revalida la evidencia completa, no solo que siga "pagado".
const CHANGED: Array<[string, Partial<ReportedPayment>, string]> = [
  ["otro importe", { amountMinor: "1" }, "PARTIAL_PAYMENT"],
  ["otra moneda", { currency: "USD" }, "EVIDENCE_UNAVAILABLE"],
  ["otro beneficiario", { beneficiaryRef: "baneco:ffffffffffffffff" }, "BENEFICIARY_MISMATCH"],
  ["importe ausente", { amountMinor: null }, "EVIDENCE_UNAVAILABLE"],
  ["moneda ausente", { currency: null }, "EVIDENCE_UNAVAILABLE"],
  ["beneficiario ausente", { beneficiaryRef: null }, "EVIDENCE_UNAVAILABLE"],
  ["referencia bancaria ausente", { bankReference: null }, "EVIDENCE_UNAVAILABLE"],
  ["fecha de pago ausente", { paidAt: null }, "EVIDENCE_UNAVAILABLE"],
  ["otra referencia bancaria sin reclamar", { bankReference: "BANK-OTHER-0001" }, "EVIDENCE_CHANGED"],
];
for (const [name, over, reason] of CHANGED) {
  test(`${name} tras VERIFIED: revisión (${reason}), sin payout y con la reserva intacta`, async (t) => {
    const w = await world(t);
    const q = await w.quote(w.t1);
    const { view } = await w.order(w.t1, q);
    w.pay(view.order.id, q);
    await w.tick(); // OPEN → VERIFIED
    assert.equal(w.onramp.get(w.t1, view.order.id).order.fiatStatus, "VERIFIED");
    w.pay(view.order.id, q, over);
    await w.cycle();
    const got = w.onramp.get(w.t1, view.order.id);
    assert.equal(got.status, "REVIEW");
    assert.equal(got.review?.reason, reason);
    assert.equal(w.vaultRepo.pendingIdentities().length, 0, "no se creó payout");
    assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 0);
    assert.equal(w.onrampRepo.order(view.order.id)!.holdState, "HELD");
    assert.equal(w.onrampRepo.order(view.order.id)!.disbursementId, null);
    assert.equal(w.has("onramp.order_review").length, 1);
  });
}

test("otra fecha de pago dentro de la vigencia tras VERIFIED también va a revisión (EVIDENCE_CHANGED)", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.pay(view.order.id, q);
  await w.tick();
  w.pay(view.order.id, q, { paidAt: new Date(w.clock.now().getTime() + 1000).toISOString() });
  await w.cycle();
  assert.equal(w.onramp.get(w.t1, view.order.id).review?.reason, "EVIDENCE_CHANGED");
  assert.equal(w.vaultRepo.pendingIdentities().length, 0);
});

// ── Evidencia insuficiente: revisión, nunca suposición ───────────────────────

const REVIEWS: Array<[string, Partial<ReportedPayment>, string]> = [
  ["pago parcial", { amountMinor: "699" }, "PARTIAL_PAYMENT"],
  ["pago en exceso", { amountMinor: "701" }, "EXCESS_PAYMENT"],
  ["sin importe", { amountMinor: null }, "EVIDENCE_UNAVAILABLE"],
  ["sin moneda", { currency: null }, "EVIDENCE_UNAVAILABLE"],
  ["otra moneda", { currency: "USD" }, "EVIDENCE_UNAVAILABLE"],
  ["sin referencia bancaria", { bankReference: null }, "EVIDENCE_UNAVAILABLE"],
  ["sin beneficiario", { beneficiaryRef: null }, "EVIDENCE_UNAVAILABLE"],
  ["sin fecha de pago legible", { paidAt: null }, "EVIDENCE_UNAVAILABLE"],
  ["otro beneficiario", { beneficiaryRef: "baneco:ffffffffffffffff" }, "BENEFICIARY_MISMATCH"],
  ["fecha de pago futura", { paidAt: "2099-01-01T00:00:00.000Z" }, "FUTURE_PAYMENT_TIME"],
  ["pago anterior a la cotización", { paidAt: "2026-10-02T11:00:00.000Z" }, "EARLY_PAYMENT"],
];
for (const [name, over, reason] of REVIEWS) {
  test(`${name}: la orden va a revisión (${reason}), conserva la reserva y no envía nada`, async (t) => {
    const w = await world(t);
    const q = await w.quote(w.t1);
    const { view } = await w.order(w.t1, q);
    w.pay(view.order.id, q, over);
    await w.cycle();
    await w.cycle();
    const got = w.onramp.get(w.t1, view.order.id);
    assert.equal(got.status, "REVIEW");
    assert.equal(got.obligation, "REVIEW");
    assert.equal(got.review?.reason, reason);
    assert.equal(got.order.fiatStatus, "REVIEW");
    assert.equal(got.order.fiatEvidence, null, "lo que no se pudo probar no se guarda como evidencia");
    assert.equal(w.onrampRepo.order(view.order.id)!.holdState, "HELD", "puede haber entrado dinero: la reserva sigue");
    assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 0);
    assert.equal(w.has("onramp.order_review").length, 1);
  });
}

test("pago tardío (después de la vigencia de la cotización): revisión, no entrega con una tasa vencida", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.clock.advance(600_000 + 30_000); // dentro de la gracia del QR, fuera de la cotización
  w.pay(view.order.id, q, { paidAt: new Date(Date.parse(q.expiresAt) + 10_000).toISOString() });
  await w.cycle(1000);
  const got = w.onramp.get(w.t1, view.order.id);
  assert.equal(got.status, "REVIEW");
  assert.equal(got.review?.reason, "LATE_PAYMENT");
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 0);
});

test("la misma referencia bancaria no paga dos órdenes", async (t) => {
  const w = await world(t);
  const qa = await w.quote(w.t1);
  const a = await w.order(w.t1, qa, "purchase:a", "key-dup-000a");
  const qb = await w.quote(w.t1);
  const b = await w.order(w.t1, qb, "purchase:b", "key-dup-000b");
  w.pay(a.view.order.id, qa, { bankReference: "BANK-SHARED" });
  await w.cycle();
  w.pay(b.view.order.id, qb, { bankReference: "BANK-SHARED" });
  await w.cycle();
  assert.equal(w.onramp.get(w.t1, a.view.order.id).order.fiatStatus, "VERIFIED");
  const second = w.onramp.get(w.t1, b.view.order.id);
  assert.equal(second.status, "REVIEW");
  assert.equal(second.review?.reason, "DUPLICATE_BANK_REFERENCE");
});

test("el callback no basta: sin que el proveedor confirme, la orden sigue esperando", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  for (let i = 0; i < 3; i++) await w.cycle();
  assert.equal(w.onramp.get(w.t1, view.order.id).status, "AWAITING_PAYMENT");
  w.collector.states.set(w.onrampRepo.order(view.order.id)!.collectionId!, { kind: "unavailable" });
  await w.cycle();
  assert.equal(w.onramp.get(w.t1, view.order.id).status, "AWAITING_PAYMENT", "una caída del proveedor no cambia el estado");
});

// ── Vencimiento ──────────────────────────────────────────────────────────────

test("sin pago, la orden se cierra después de la gracia del QR y devuelve la reserva", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.clock.advance(600_000 + 30_000);
  await w.cycle(1000);
  assert.equal(w.onramp.get(w.t1, view.order.id).status, "AWAITING_PAYMENT", "el banco aún puede liquidar un pago en la gracia");
  assert.equal(w.held(), 1_000_000n);
  w.clock.advance(60_000);
  await w.cycle(1000);
  const closed = w.onramp.get(w.t1, view.order.id);
  assert.equal(closed.status, "CLOSED");
  assert.equal(closed.closeReason, "EXPIRED");
  assert.equal(closed.obligation, "NONE");
  assert.equal(w.onrampRepo.order(view.order.id)!.holdState, "RELEASED");
  assert.equal(w.held(), 0n);
});

test("un QR cerrado por el proveedor sin pago libera la reserva", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.collector.states.set(w.onrampRepo.order(view.order.id)!.collectionId!, { kind: "closed", reason: "CANCELLED" });
  await w.cycle();
  assert.equal(w.onramp.get(w.t1, view.order.id).status, "CLOSED");
  assert.equal(w.held(), 0n);
});

// ── Falta de liquidez ────────────────────────────────────────────────────────

test("sin liquidez no hay reserva ni QR; una orden en curso ocupa su parte y su cierre la devuelve", async (t) => {
  const w = await world(t);
  w.chain(ADDRESS(0xa1)).vault.balance = 500_000n;
  await assert.rejects(w.order(w.t1, await w.quote(w.t1)), code("VAULT_CAPACITY"));
  assert.equal(w.collector.issued.length, 0, "no se emite un QR por un monto que el vault no puede pagar");
  assert.equal(w.held(), 0n);

  w.chain(ADDRESS(0xa1)).vault.balance = 1_500_000n;
  const first = await w.order(w.t1, await w.quote(w.t1), "purchase:1", "key-liq-0001");
  const q2 = await w.quote(w.t1);
  await assert.rejects(w.order(w.t1, q2, "purchase:2", "key-liq-0002"), code("VAULT_CAPACITY"), "la segunda no cabe junto a la primera");
  w.collector.states.set(w.onrampRepo.order(first.view.order.id)!.collectionId!, { kind: "closed", reason: "CANCELLED" });
  await w.cycle();
  assert.equal((await w.order(w.t1, q2, "purchase:2", "key-liq-0002")).httpStatus, 201, "al cerrarse la primera, su parte queda libre");
  // La liquidez de un vault no depende de otro tenant.
  assert.equal((await w.order(w.t2, await w.quote(w.t2))).httpStatus, 201);
});

test("el límite por payout del vault se aplica antes de tomar dinero", async (t) => {
  const w = await world(t);
  const big = await w.quote(w.t1, "70000000"); // 100 000 USDC, por encima del máximo por payout del vault
  await assert.rejects(w.order(w.t1, big), code("PAYMENT_LIMIT"));
  assert.equal(w.collector.issued.length, 0);
});

test("un vault pausado o con la admisión cerrada ni cotiza ni toma pedidos", async (t) => {
  const w = await world(t);
  w.chain(ADDRESS(0xa1)).vault.paused = true;
  await assert.rejects(w.order(w.t1, await w.quote(w.t1)), code("PAUSED"));
  assert.equal(w.held(), 0n);
});

// ── Recuperación tras caídas ─────────────────────────────────────────────────

test("si el proveedor falla al emitir el QR, la reserva se conserva y el reintento con la misma clave la completa", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  w.collector.failIssue = true;
  await assert.rejects(w.order(w.t1, q), code("SERVICE_UNAVAILABLE"));
  assert.equal(w.held(), 1_000_000n, "la reserva ya estaba tomada");
  w.collector.failIssue = false;
  const retry = await w.order(w.t1, q);
  assert.equal(retry.httpStatus, 200, "es la misma orden, no una segunda");
  assert.equal(retry.view.status, "AWAITING_PAYMENT");
  assert.equal(w.held(), 1_000_000n);
  assert.equal(w.collector.issued.length, 1);
});

test("sin reintento del cliente, el worker completa el QR pendiente; si la cotización vence antes, cierra y libera", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  w.collector.failIssue = true;
  await assert.rejects(w.order(w.t1, q), code("SERVICE_UNAVAILABLE"));
  const id = [...w.db.prepare("SELECT id FROM onramp_orders").all()].map((r) => (r as { id: string }).id)[0]!;
  assert.throws(() => w.onramp.get(w.t1, id), code("SERVICE_UNAVAILABLE"), "una orden sin QR no se muestra como orden");
  w.collector.failIssue = false;
  await w.cycle();
  assert.equal(w.onramp.get(w.t1, id).status, "AWAITING_PAYMENT");

  const q2 = await w.quote(w.t1);
  w.collector.failIssue = true;
  await assert.rejects(w.order(w.t1, q2, "purchase:2", "key-crash-0002"), code("SERVICE_UNAVAILABLE"));
  w.clock.advance(600_000 - 50_000);
  await w.cycle(1000);
  const lapsed = w.onrampRepo.byExternalRef(w.t1, "testnet", "purchase:2")!;
  assert.equal(lapsed.phase, "CLOSED");
  assert.equal(lapsed.closeReason, "QUOTE_EXPIRED_BEFORE_QR");
  assert.equal(lapsed.holdState, "RELEASED");
});

test("si el proceso cae después de crear el payout y antes de anotarlo, la orden encuentra el mismo payout y no crea otro", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.pay(view.order.id, q);
  await w.cycle(); // verificada
  // El payout ya existe (la clave estable de la orden) pero la orden no lo sabe.
  const svc = w.router.forIdentity(q.vault, w.t1);
  const crashed = await svc.create({ schema: SCHEMA, vaultId: q.vault.vaultId, asset: q.vault.asset, to: q.to, amountAtomic: q.netAtomic, externalRef: "purchase:1", idempotencyKey: `onramp:${view.order.id}` }, w.t1, { orderId: view.order.id });
  assert.equal(w.onrampRepo.order(view.order.id)!.disbursementId, null);
  const done = await w.settle(w.t1, view.order.id);
  assert.equal(done.order.disbursement?.id, crashed.disbursement.id);
  assert.equal(done.status, "DELIVERED");
  assert.equal(w.chain(ADDRESS(0xa1)).vault.paid.size, 1);
  assert.equal(w.onrampRepo.order(view.order.id)!.holdState, "CONSUMED");
});

test("un pago que ya no se confirma antes de entregar (revertido por el banco) va a revisión y no se entrega", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.pay(view.order.id, q);
  await w.tick(); // OPEN → VERIFIED
  assert.equal(w.onramp.get(w.t1, view.order.id).order.fiatStatus, "VERIFIED");
  w.collector.states.set(w.onrampRepo.order(view.order.id)!.collectionId!, { kind: "closed", reason: "ERROR" });
  await w.cycle();
  const got = w.onramp.get(w.t1, view.order.id);
  assert.equal(got.status, "REVIEW");
  assert.equal(got.review?.reason, "PAYMENT_NOT_CONFIRMED");
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 0);
  assert.equal(w.onrampRepo.order(view.order.id)!.holdState, "HELD");
});

// ── Entrega bloqueada o fallida ──────────────────────────────────────────────

test("pagada pero sin poder entregar (vault pausado): la obligación queda visible, se avisa y se entrega al recuperarse", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.pay(view.order.id, q);
  w.chain(ADDRESS(0xa1)).vault.paused = false;
  await w.tick(); // verificada
  w.chain(ADDRESS(0xa1)).vault.paused = true;
  await w.cycle();
  const stuck = w.onramp.get(w.t1, view.order.id);
  assert.equal(stuck.status, "DELIVERY_PENDING");
  assert.equal(stuck.obligation, "DELIVER");
  assert.equal(stuck.delivery?.lastError, "PAUSED");
  assert.equal(stuck.order.fiatStatus, "VERIFIED");
  assert.equal(w.has("onramp.delivery_stalled").length, 1);
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 0);
  assert.equal(w.onrampRepo.order(view.order.id)!.holdState, "HELD");
  w.chain(ADDRESS(0xa1)).vault.paused = false;
  const done = await w.settle(w.t1, view.order.id, 12);
  assert.equal(done.status, "DELIVERED");
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 1);
});

test("con la entrega automática apagada, un pago verificado espera visible y no se envía nada", async (t) => {
  const w = await world(t, { autoDelivery: false });
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.pay(view.order.id, q);
  for (let i = 0; i < 4; i++) await w.cycle(30_000);
  const got = w.onramp.get(w.t1, view.order.id);
  assert.equal(got.status, "DELIVERY_PENDING");
  assert.equal(got.obligation, "DELIVER");
  assert.equal(got.order.fiatStatus, "VERIFIED");
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 0);
  assert.equal(w.onrampRepo.order(view.order.id)!.holdState, "HELD");
});

test("si el vault no puede pagar entre la admisión y el envío, la orden no se da por entregada, nadie paga dos veces y se completa al reponerse", async (t) => {
  const w = await world(t);
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.pay(view.order.id, q);
  await w.tick(); // verificada
  await w.tick(); // payout creado, aún sin enviar
  assert.ok(w.onrampRepo.order(view.order.id)!.disbursementId);
  w.chain(ADDRESS(0xa1)).vault.balance = 0n; // el vault se vació entre la admisión y el envío
  for (let i = 0; i < 6; i++) await w.cycle(61_000);
  const stuck = w.onramp.get(w.t1, view.order.id);
  assert.equal(stuck.status, "DELIVERING", "SETTLED exige USDC confirmado");
  assert.equal(stuck.obligation, "DELIVER", "la obligación sigue a la vista");
  assert.equal(stuck.order.disbursement?.status, "PENDING");
  assert.equal(stuck.order.disbursement?.reservation.state, "HELD");
  assert.equal(w.chain(ADDRESS(0xa1)).vault.paid.size, 0);
  w.chain(ADDRESS(0xa1)).vault.balance = 1_000_000_000n;
  const done = await w.settle(w.t1, view.order.id, 10);
  assert.equal(done.status, "DELIVERED");
  assert.equal(w.chain(ADDRESS(0xa1)).vault.paid.size, 1, "un solo payout");
});

test("si el relayer rechaza definitivamente el payout, la orden queda como entrega fallida a resolver (entregar o reembolsar), con la reserva y sin segundo payout", async (t) => {
  const w = await world(t, {});
  const q = await w.quote(w.t1);
  const { view } = await w.order(w.t1, q);
  w.pay(view.order.id, q);
  await w.tick(); // verificada
  await w.tick(); // payout creado
  const chain = w.chain(ADDRESS(0xa1));
  // Cada intento es rechazado de forma definitiva hasta agotar los del vault.
  chain.submitter.submit = async () => { throw new SubmissionRejected("relayer 400"); };
  for (let i = 0; i < 12; i++) await w.cycle(61_000);
  const got = w.onramp.get(w.t1, view.order.id);
  assert.equal(got.order.disbursement?.status, "FAILED");
  assert.equal(got.status, "DELIVERY_FAILED");
  assert.equal(got.obligation, "RESOLVE_DELIVERY_OR_REFUND");
  assert.equal(got.order.disbursement?.reservation.state, "HELD", "la reserva sigue: el reembolso verificado es INF-03b");
  assert.equal(chain.vault.paid.size, 0);
  const submits = chain.submitter.submits.length;
  for (let i = 0; i < 3; i++) await w.cycle(61_000);
  assert.equal(chain.submitter.submits.length, submits, "una entrega fallida no se reintenta sola con otro payout");
  assert.equal(w.vaultRepo.pendingAtomic(ADDRESS(0xa1), fuji.id), 1_000_000n, "el vault sigue contando esa reserva");
});

// ── Rotación ─────────────────────────────────────────────────────────────────

test("si el vault se rota después de cotizar, la cotización no se honra; una orden ya tomada entrega por el vault original", async (t) => {
  const w = await world(t);
  const stale = await w.quote(w.t1);
  const taken = await w.quote(w.t1);
  const { view } = await w.order(w.t1, taken, "purchase:taken", "key-rot-0001");
  w.pay(view.order.id, taken);
  await w.registry.retireVault(w.v1.id);
  await w.register(w.t1, 0xa2);
  await assert.rejects(w.order(w.t1, stale, "purchase:stale", "key-rot-0002"), code("VAULT_IDENTITY_MISMATCH"));
  const done = await w.settle(w.t1, view.order.id, 10);
  assert.equal(done.status, "DELIVERED");
  assert.equal(done.order.disbursement?.vault.address, ADDRESS(0xa1), "paga desde el vault que la cotización nombró");
  assert.equal(done.order.disbursement?.vault.version, 1);
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 1);
  assert.equal(w.chain(ADDRESS(0xa2)).submitter.submits.length, 0);
  // Una cotización nueva ya usa el vault vigente.
  assert.equal((await w.quote(w.t1)).vault.address, ADDRESS(0xa2));
});
