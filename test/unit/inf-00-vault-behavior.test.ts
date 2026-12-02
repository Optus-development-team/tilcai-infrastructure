import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canTransition } from "tilcai-core/contracts";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { loadEnv } from "../../src/config/env.ts";
import { disbursementIdBytes32 } from "../../src/modules/vault/disbursement-id.ts";
import { BUYER, RELAYER, vaultHarness } from "../support/vault-fakes.ts";

// INF-00 (revisión de SaulChoque, PR #13): los fixtures se comparan con el COMPORTAMIENTO real de la
// API y del servicio del vault, no solo con su texto. Dobles de cadena y relayer; no se mueven fondos.
const fixture = (name: string): any => JSON.parse(readFileSync(new URL(`../fixtures/inf-00/${name}.json`, import.meta.url), "utf8"));
const flows = fixture("flows");
const unc = fixture("uncertainty");
const KEY = "clave-de-servicio-de-prueba";

/** La API real sobre SQLite en memoria, con el vault de Fuji servido por los dobles del repositorio. */
function api() {
  const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: KEY }));
  const h = vaultHarness({}, ctx.db);
  ctx.vaults["eip155:43113"] = h.svc;
  ctx.vault = h.svc;
  const app = buildServer(ctx);
  const post = (payload: unknown, idempotencyKey: string) =>
    app.inject({ method: "POST", url: "/v1/vault/disbursements", headers: { authorization: `Bearer ${KEY}`, "idempotency-key": idempotencyKey }, payload: payload as object });
  const close = async () => {
    await app.close();
    ctx.resources.stop();
    ctx.db.close();
  };
  return { ctx, h, app, post, close };
}
const withApi = async (fn: (t: ReturnType<typeof api>) => Promise<void>) => {
  const t = api();
  try {
    await fn(t);
  } finally {
    await t.close();
  }
};
const flow = (id: string) => flows.cases.find((c: any) => c.id === id);

test("INF-00: POST /v1/vault/disbursements admite Y envía en la misma petición, como dice el fixture", () =>
  withApi(async (t) => {
    const c = flow("onramp-bob-usdc-testnet");
    const key = c.request.headers["Idempotency-Key"];
    const res = await t.post(c.request.body, key);
    const d = res.json().disbursement;
    assert.equal(res.statusCode, c.expect.httpStatus);
    assert.equal(d.state, c.expect.state);
    assert.equal(d.uncertain, c.expect.uncertain);
    assert.equal(d.amountAtomic, c.expect.amountAtomic);
    assert.equal(Boolean(d.submissionId), c.expect.submissionIdPresent);
    assert.equal(t.h.submitter.submits.length, c.expect.submitsSent, "el relayer ya recibió el envío antes de que corra el worker");
    assert.equal(d.network, c.network);
    assert.equal(d.asset, c.asset.symbol);
    assert.equal(d.reference, c.request.body.reference);
    // Misma clave y mismo cuerpo: 200, mismo id y ningún segundo envío.
    const again = await t.post(c.request.body, key);
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().disbursement.id, d.id);
    assert.equal(t.h.submitter.submits.length, 1);
  }));

test("INF-00: si el primer envío no es aceptado, la petición responde 201 con lo que dicen las alternativas del fixture", async () => {
  const c = flow("onramp-bob-usdc-testnet");
  for (const alt of c.alternatives) {
    await withApi(async (t) => {
      t.h.submitter.failNextSubmit = alt.relayer;
      const res = await t.post({ ...c.request.body, reference: `alt-${alt.relayer}` }, `alt-${alt.relayer}`);
      const d = res.json().disbursement;
      assert.equal(res.statusCode, alt.httpStatus, alt.when);
      assert.equal(d.state, alt.state, alt.when);
      assert.equal(d.uncertain, alt.uncertain, alt.when);
      assert.ok(String(d.lastError).startsWith(alt.lastErrorPrefix), `${alt.when}: lastError=${d.lastError}`);
      assert.equal(t.h.submitter.submits.length, alt.submitsSent, alt.when);
    });
  }
});

test("INF-00: mainnet sin vault configurado responde 503 y las transferencias A→B no existen (404)", () =>
  withApi(async (t) => {
    const main = flow("onramp-bob-usdc-mainnet");
    const res = await t.post(main.request.body, main.request.headers["Idempotency-Key"]);
    assert.equal(res.statusCode, main.expect.httpStatus);
    assert.equal(res.json().error.code, main.expect.errorCode);
    assert.equal(t.h.submitter.submits.length, 0);
    for (const c of flows.cases.filter((x: any) => x.capability === "transfer")) {
      const r = await t.app.inject({ method: "POST", url: c.route.path, headers: { authorization: `Bearer ${KEY}`, "idempotency-key": c.request.headers["Idempotency-Key"] }, payload: c.request.body });
      assert.equal(r.statusCode, c.expectToday.httpStatus, `${c.id}: ${c.route.path} no debería existir hoy`);
    }
  }));

test("INF-00: los rechazos del fixture son los de la API real", async () => {
  const base = flow("onramp-bob-usdc-testnet").request.body;
  for (const r of unc.rejections.filter((x: any) => x.trigger)) {
    await withApi(async (t) => {
      let body = { ...base, reference: `rej-${r.case}` };
      const key = `rej-${r.case}`;
      if (r.trigger === "paused") t.h.vault.paused = true;
      if (r.trigger.startsWith("balance:")) t.h.vault.balance = BigInt(r.trigger.split(":")[1]) * 1_000_000n;
      if (r.trigger.startsWith("amount:")) body = { ...body, amount: r.trigger.split(":")[1] };
      if (r.trigger === "replayWithOtherAmount" || r.trigger === "replay") assert.equal((await t.post(body, key)).statusCode, 201);
      if (r.trigger === "replayWithOtherAmount") body = { ...body, amount: "9.96" };
      const res = await t.post(body, key);
      assert.equal(res.statusCode, r.httpStatus, r.case);
      if (r.errorCode) assert.equal(res.json().error.code, r.errorCode, r.case);
      if (r.replayed) assert.equal(t.h.submitter.submits.length, 1, `${r.case}: la repetición no envía otra vez`);
    });
  }
});

test("INF-00: el vault actual NO aplica la cuota patrocinada (solo crosschain), como dice el fixture", () =>
  withApi(async (t) => {
    assert.equal(unc.quota.appliesToVault, false);
    t.ctx.db.exec("UPDATE tenants SET quota_sponsored_ops_per_day = 0 WHERE id = 'tenant_legacy'");
    const c = flow("onramp-bob-usdc-testnet");
    const res = await t.post(c.request.body, "quota-cero-0001");
    const d = res.json().disbursement;
    assert.equal(res.statusCode, 201);
    assert.equal(d.state, "SUBMITTED");
    assert.equal(d.lastError, null, "con cuota 0 el vault no deja el pago pendiente por SPONSORED_QUOTA_EXHAUSTED");
    assert.equal(t.h.submitter.submits.length, 1);
    // Si esta prueba falla, el vault empezó a usar cuota: actualizar el contrato (sección 5) antes de arreglarla.
  }));

// ── Transiciones de (estado, uncertain): cada una se conduce con el servicio real ──────────────────────
type S = { state: string; uncertain: boolean };
const request = (n: number) => ({ to: BUYER, amount: "5", reference: `ref-${n}`, idempotencyKey: `idem-key-test-${n}` });
const seen = (h: ReturnType<typeof vaultHarness>, id: string): S => {
  const d = h.svc.mustGet(id);
  return { state: d.state, uncertain: d.uncertain };
};
const payOnChain = (h: ReturnType<typeof vaultHarness>, id: string) => h.vault.execute(RELAYER, h.vault.encodeDisburse(disbursementIdBytes32(id), BUYER, 5_000_000n));
const step = async (h: ReturnType<typeof vaultHarness>, id: string) => {
  await h.svc.step(h.svc.mustGet(id));
  return seen(h, id);
};

/** Cada función devuelve el estado justo antes (null si create() lo hace inobservable) y el resultante. */
const drive: Record<string, () => Promise<{ before: S | null; after: S }>> = {
  T1: async () => {
    const h = vaultHarness();
    h.submitter.autoMine = false;
    const r = await h.svc.create(request(1));
    return { before: null, after: seen(h, r.disbursement.id) };
  },
  T2: async () => {
    const h = vaultHarness();
    h.submitter.failNextSubmit = "ambiguous";
    const r = await h.svc.create(request(2));
    return { before: null, after: seen(h, r.disbursement.id) };
  },
  T3: async () => {
    const h = vaultHarness();
    h.submitter.failNextSubmit = "rejected";
    const id = (await h.svc.create(request(3))).disbursement.id;
    const before = seen(h, id);
    payOnChain(h, id); // otro envío ya pagó el id
    return { before, after: await step(h, id) };
  },
  T4: async () => {
    const h = vaultHarness({ maxAttempts: 1 });
    h.submitter.failNextSubmit = "rejected";
    const r = await h.svc.create(request(4));
    return { before: null, after: seen(h, r.disbursement.id) };
  },
  T5: async () => {
    const h = vaultHarness();
    const id = (await h.svc.create(request(5))).disbursement.id;
    const before = seen(h, id);
    const status = h.submitter.statuses.get("evm-1") as { txHash: `0x${string}` };
    const mined = h.vault.txs.get(status.txHash) as any;
    h.vault.txs.set(status.txHash, { ...mined, disbursed: [] }); // minada sin el evento esperado
    return { before, after: await step(h, id) };
  },
  T6: async () => {
    const h = vaultHarness();
    const id = (await h.svc.create(request(6))).disbursement.id;
    const before = seen(h, id);
    return { before, after: await step(h, id) };
  },
  T7: async () => {
    const h = vaultHarness();
    h.submitter.autoMine = false;
    const id = (await h.svc.create(request(7))).disbursement.id;
    const before = seen(h, id);
    h.submitter.statuses.set("evm-1", { state: "failed", reason: "boom" });
    return { before, after: await step(h, id) };
  },
  T8: async () => {
    const h = vaultHarness();
    h.submitter.failNextSubmit = "ambiguous";
    const id = (await h.svc.create(request(8))).disbursement.id;
    const before = seen(h, id);
    h.clock.advance(61_000); // pasada la guarda de reenvío
    return { before, after: await step(h, id) };
  },
  T9: async () => {
    const h = vaultHarness();
    h.submitter.failNextSubmit = "lost";
    const id = (await h.svc.create(request(9))).disbursement.id;
    const before = seen(h, id);
    return { before, after: await step(h, id) };
  },
  T10: async () => {
    const h = vaultHarness();
    const id = (await h.svc.create(request(10))).disbursement.id;
    const status = h.submitter.statuses.get("evm-1") as { txHash: `0x${string}` };
    const mined = h.vault.txs.get(status.txHash) as any;
    h.vault.txs.set(status.txHash, { ...mined, disbursed: [] });
    await step(h, id); // SUBMITTED, uncertain
    const before = seen(h, id);
    h.vault.txs.set(status.txHash, mined); // el evento vuelve a verse
    return { before, after: await step(h, id) };
  },
  T11: async () => {
    const h = vaultHarness();
    h.submitter.failNextSubmit = "ambiguous";
    const id = (await h.svc.create(request(11))).disbursement.id;
    h.clock.advance(61_000);
    h.submitter.autoMine = false;
    await step(h, id); // SUBMITTED, uncertain, pendiente
    const before = seen(h, id);
    h.submitter.statuses.set("evm-1", { state: "failed", reason: "boom" });
    return { before, after: await step(h, id) };
  },
};

test("INF-00: cada transición de (estado, uncertain) del fixture ocurre en el servicio real", async () => {
  assert.deepEqual(Object.keys(drive).sort(), unc.vaultTransitions.map((t: any) => t.id).sort(), "hay transiciones sin conducir");
  for (const t of unc.vaultTransitions) {
    const { before, after } = await drive[t.id]!();
    if (before) assert.deepEqual(before, t.from, `${t.id}: estado previo`);
    assert.deepEqual(after, t.to, `${t.id} (${t.trigger}): estado resultante`);
  }
});

test("INF-00: el fixture cubre todas las aristas de domain.ts y los huecos con Core 0.2.0 son exactamente los documentados", () => {
  const domain = readFileSync(new URL("../../src/modules/vault/domain.ts", import.meta.url), "utf8");
  const edges = new Set<string>();
  for (const [, from, targets] of domain.matchAll(/^\s*(REQUESTED|SUBMITTED|CONFIRMED|FAILED): \[(.*?)\],/gm)) {
    for (const [, to] of String(targets).matchAll(/"([A-Z]+)"/g)) edges.add(`${from}→${to}`);
  }
  assert.equal(edges.size, 5, "no se pudo leer NEXT de vault/domain.ts");
  const covered = new Set<string>(unc.vaultTransitions.filter((t: any) => t.from.state !== t.to.state).map((t: any) => `${t.from.state}→${t.to.state}`));
  assert.deepEqual([...covered].sort(), [...edges].sort(), "el fixture inventa o se deja aristas del dominio");
  assert.ok(unc.unreachable.length > 0);

  const core = (s: S) => (s.state === "CONFIRMED" ? "SETTLED" : s.state === "FAILED" ? "FAILED" : s.uncertain ? "UNCERTAIN" : s.state === "SUBMITTED" ? "SENT" : "PREPARED");
  const gaps: string[] = [];
  for (const t of unc.vaultTransitions) {
    const [a, b] = [core(t.from), core(t.to)];
    const allowed = a === b ? null : canTransition("payment", a as never, b as never);
    assert.equal(t.allowedByCore, allowed, `${t.id}: ${a}→${b}`);
    if (allowed === false) {
      gaps.push(t.id);
      assert.equal(unc.coreGaps.find((g: any) => g.transition === t.id)?.coreEdge, `${a}→${b}`, `${t.id}: coreEdge documentado`);
    }
  }
  assert.deepEqual(gaps, unc.coreGaps.map((g: any) => g.transition), "huecos distintos a los documentados");
  assert.match(unc.decision, /OPCIÓN C/);
});
