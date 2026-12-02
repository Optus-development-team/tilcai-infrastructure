import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PAYMENT_STATES, canTransition } from "tilcai-core/contracts";

// INF-00: los fixtures del contrato compartido se comprueban contra el código (texto fuente y tilcai-core,
// sin red) para que no puedan divergir de lo que el servidor hace hoy.
const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const fixture = (name: string) => JSON.parse(read(`test/fixtures/inf-00/${name}.json`));

const capabilities = fixture("capabilities");
const flows = fixture("flows");
const uncertainty = fixture("uncertainty");
const policy = fixture("policy");

const server = read("src/apps/api/server.ts");
const vaultService = read("src/modules/vault/service.ts");
const vaultDomain = read("src/modules/vault/domain.ts");
const errors = read("src/shared/errors.ts");
const migrations = read("src/db/migrations.ts");

const vaultNetworks = [...(/const VAULT_NETWORKS = \[(.*?)\] as const/s.exec(server)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const publicDisbursementKeys = [...(/const publicDisbursement = [^{]*\(\{(.*?)\n  \}\);/s.exec(server)?.[1] ?? "").matchAll(/^\s{4}(\w+):/gm)].map((m) => m[1]);
const disbursementStates = [...(/DISBURSEMENT_STATES = \[(.*?)\] as const/s.exec(vaultDomain)?.[1] ?? "").matchAll(/"([A-Z]+)"/g)].map((m) => m[1]);
const errorStatus = (code: string): number => {
  const block = [...errors.matchAll(/((?:case "[A-Z_]+":\s*)+)return (\d+);/g)].find((m) => m[1].includes(`"${code}"`));
  return block ? Number(block[2]) : 422; // `default` del código
};

const levels = (c: { implemented: unknown; configured: unknown; verified: unknown }) => [c.implemented, c.configured, c.verified];
const available = (c: { implemented: boolean; configured: boolean; verified: unknown }) => c.implemented && c.configured && c.verified === true;

test("INF-00: el código que se compara está donde se espera", () => {
  assert.ok(vaultNetworks.length >= 5, `VAULT_NETWORKS no se pudo leer: ${vaultNetworks}`);
  assert.ok(publicDisbursementKeys.length >= 15, `publicDisbursement no se pudo leer: ${publicDisbursementKeys}`);
  assert.deepEqual(disbursementStates, ["REQUESTED", "SUBMITTED", "CONFIRMED", "FAILED"]);
  assert.equal(errorStatus("IDEMPOTENCY_CONFLICT"), 409);
  assert.equal(errorStatus("PAYMENT_LIMIT"), 422);
});

test("INF-00: todos los fixtures declaran su esquema y siguen PROPOSED", () => {
  for (const [f, schema] of [[capabilities, "tilcai-inf00-capabilities-v1"], [flows, "tilcai-inf00-flows-v1"], [uncertainty, "tilcai-inf00-uncertainty-v1"], [policy, "tilcai-inf00-policy-v1"]] as const) {
    assert.equal(f.schema, schema);
    assert.equal(f.status, "PROPOSED");
  }
});

test("INF-00: la matriz distingue implementada, configurada y verificada, y no anuncia lo que no existe", () => {
  assert.equal(capabilities.basis.instanceInspected, false, "mientras no se lea la instancia, el nivel configured es solo el de .env.example");
  for (const net of capabilities.networks) {
    assert.deepEqual(Object.keys(net.capabilities), capabilities.capabilities, `${net.id}: faltan o sobran capacidades`);
    for (const [name, c] of Object.entries(net.capabilities) as [string, any][]) {
      assert.ok(c.evidence?.length > 10, `${net.id} ${name}: sin evidencia`);
      for (const v of levels(c)) assert.equal(typeof v, "boolean", `${net.id} ${name}: los niveles son booleanos, como en PaymentCapability de Core`);
      if (c.verified === true) assert.equal(c.implemented, true, `${net.id} ${name}: verificada sin estar implementada`);
      if (name.startsWith("vault:")) assert.equal(c.implemented, vaultNetworks.includes(net.id), `${net.id} ${name}: debe coincidir con VAULT_NETWORKS`);
    }
  }
  const byId = new Map(capabilities.networks.map((n: any) => [n.id, n]));
  for (const id of vaultNetworks) assert.ok(byId.has(id), `${id} está en VAULT_NETWORKS y falta en la matriz`);
  for (const net of capabilities.networks) {
    assert.equal(net.capabilities.transfer.implemented, false, "transfer no existe en TilcAI: no marcarla implementada sin código");
  }
});

test("INF-00: cada caso lleva red y activo explícitos, y ninguna ruta nueva exige Stellar", () => {
  const byId = new Map<string, any>(capabilities.networks.map((n: any) => [n.id, n]));
  for (const c of flows.cases) {
    const net = byId.get(c.network);
    assert.ok(net, `${c.id}: red desconocida ${c.network}`);
    assert.equal(c.environment, net.environment, `${c.id}: entorno distinto al de la red`);
    assert.deepEqual(c.asset, net.asset, `${c.id}: activo distinto al de la matriz`);
    assert.equal(c.assetId, net.assetId, `${c.id}: assetId distinto al de la matriz`);
    assert.match(c.assetId, /^eip155:(43113|43114|10143)\/erc20:0x[0-9a-fA-F]{40}$/, `${c.id}: assetId no es el CAIP-19 que Core acepta`);
    assert.equal(c.request.body.network, c.network, `${c.id}: el cuerpo no repite la red`);
    const cap = net.capabilities[c.capability];
    assert.ok(cap, `${c.id}: capacidad desconocida ${c.capability}`);
    assert.equal(c.availableToday, available(cap), `${c.id}: availableToday no sigue a la matriz`);
    if (c.route) {
      assert.ok(c.network.startsWith("eip155:"), `${c.id}: una ruta nueva no debe exigir Stellar`);
      assert.ok(!/stellar/i.test(JSON.stringify(c.request)), `${c.id}: el cuerpo menciona Stellar`);
    }
  }
  for (const flow of ["onramp", "transfer"]) {
    const envs = flows.cases.filter((c: any) => c.capability === flow).map((c: any) => c.environment).sort();
    assert.deepEqual(envs, ["mainnet", "testnet"], `${flow}: falta un entorno`);
  }
});

test("INF-00: bruto = comisión + neto, con enteros y comisión redondeada hacia arriba", () => {
  const RATE_SCALE = 10_000n;
  const DIVISOR = (10n ** 6n * RATE_SCALE) / 100n; // misma cuenta que optipagos-backend/src/purchases/quote.ts
  for (const c of flows.cases) {
    const { grossAtomic, feeBps, feeAtomic, netAtomic } = c.amounts;
    for (const v of [grossAtomic, feeAtomic, netAtomic]) assert.match(v, /^\d+$/, `${c.id}: los importes son cadenas de enteros`);
    const gross = BigInt(grossAtomic);
    const fee = BigInt(feeAtomic);
    const net = BigInt(netAtomic);
    assert.equal(fee, (gross * BigInt(feeBps) + 9_999n) / 10_000n, `${c.id}: comisión mal redondeada`);
    assert.equal(gross, fee + net, `${c.id}: bruto != comisión + neto`);
    assert.ok(net > 0n, `${c.id}: neto no positivo`);
    const dec = (atomic: bigint) => { const s = atomic.toString().padStart(7, "0"); return `${s.slice(0, -6)}.${s.slice(-6)}`.replace(/0+$/, "").replace(/\.$/, ""); };
    assert.equal(c.request.body.amount, dec(net), `${c.id}: el monto pedido debe ser el neto`);
    if (c.expect?.amountAtomic) assert.equal(c.expect.amountAtomic, netAtomic);
    if (c.customerPays) {
      const [whole, frac = ""] = c.customerPays.rate.split(".");
      const rate = BigInt(whole) * RATE_SCALE + BigInt(frac.padEnd(4, "0"));
      assert.equal(BigInt(c.customerPays.cents), (gross * rate + DIVISOR / 2n) / DIVISOR, `${c.id}: los bolivianos no cuadran con el bruto`);
    }
    const ctx = flows.callerContext[c.environment][c.caller];
    assert.equal(ctx.environment, c.environment);
    assert.ok(c.request.headers["Idempotency-Key"], `${c.id}: falta Idempotency-Key`);
  }
});

test("INF-00: el desembolso de los fixtures tiene la forma pública del servidor y los estados del dominio", () => {
  const ids = new Set<string>();
  for (const { case: name, disbursement: d, fundsMayHaveMoved } of uncertainty.disbursements) {
    assert.deepEqual(Object.keys(d), publicDisbursementKeys, `${name}: forma distinta a publicDisbursement`);
    assert.ok(disbursementStates.includes(d.state), `${name}: estado ${d.state}`);
    assert.ok(!ids.has(d.id), `${name}: id repetido`);
    ids.add(d.id);
    assert.match(d.amountAtomic, /^\d+$/);
    assert.ok(d.txHash === null || /^0x[0-9a-f]{64}$/.test(d.txHash));
    if (d.uncertain) assert.equal(fundsMayHaveMoved, true, `${name}: incierto implica que pudo moverse dinero`);
    if (d.state === "CONFIRMED") assert.ok(d.txHash && d.failureCode === null);
    if (d.state === "FAILED") assert.ok(d.failureCode && fundsMayHaveMoved === false);
    assert.ok(uncertainty.disbursements.every((x: any) => x.clientAction.length > 10));
  }
  assert.ok(uncertainty.disbursements.some((x: any) => x.disbursement.uncertain), "falta el caso incierto");
  for (const r of uncertainty.rejections) {
    if (r.errorCode) assert.equal(r.httpStatus, errorStatus(r.errorCode), `${r.case}: HTTP distinto al del código`);
  }
});

test("INF-00: los límites y el esquema citados coinciden con el código", () => {
  assert.match(vaultService, new RegExp(`processDue\\(limit = ${policy.limits.reconciliationBatch}\\)`));
  const latest = Math.max(...[...migrations.matchAll(/^\s{4}id: (\d+),/gm)].map((m) => Number(m[1])));
  assert.equal(policy.legacy.migrationsLatest, latest);
  assert.equal(policy.limits.newConcurrentRpcReads, 2);
  for (const op of ["admission", "send", "resend", "inspect"]) assert.ok(policy.operations[op]);
  assert.ok(policy.flags.global.every((f: any) => f.kind === "env" && read("src/config/env.ts").includes(f.name)), "una flag global no existe en env.ts");
});

test("INF-00: los fixtures no contienen secretos", () => {
  const forbidden = [/BEGIN [A-Z ]*PRIVATE KEY/, /\bBearer\s+\S/, /tilc_(?:test|live)_[A-Za-z0-9]{8,}/, /\bS[A-Z2-7]{55}\b/, /(?:secret|password|passphrase|privateKey)"\s*:/i];
  const walk = (value: unknown, path: string) => {
    if (typeof value === "string") {
      if (/0x[0-9a-fA-F]{64}/.test(value)) assert.ok(path.endsWith(".txHash"), `${path}: 64 hex solo se admite como txHash`);
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
    }
  };
  for (const name of ["capabilities", "flows", "uncertainty", "policy"]) {
    const text = read(`test/fixtures/inf-00/${name}.json`);
    for (const re of forbidden) assert.ok(!re.test(text), `${name}.json coincide con ${re}`);
    walk(JSON.parse(text), name);
  }
});

test("INF-00: los estados del vault se proyectan sobre PaymentState de Core 0.2.0 y los huecos del grafo están documentados", () => {
  const toCore = { REQUESTED: "PREPARED", SUBMITTED: "SENT", CONFIRMED: "SETTLED", FAILED: "FAILED" } as const;
  for (const e of uncertainty.disbursements) {
    const d = e.disbursement;
    assert.ok((PAYMENT_STATES as readonly string[]).includes(e.coreState), `${e.case}: ${e.coreState} no es un PaymentState`);
    assert.equal(e.coreState, d.uncertain ? "UNCERTAIN" : toCore[d.state as keyof typeof toCore], `${e.case}: coreState no sigue la regla`);
  }
  // Cada arista del vault (domain.ts) debe ser una arista de Core, salvo las documentadas.
  const next = [...vaultDomain.matchAll(/^\s*(REQUESTED|SUBMITTED|CONFIRMED|FAILED): \[(.*?)\],/gm)];
  const gaps: string[] = [];
  for (const [, from, targets] of next) {
    for (const [, to] of String(targets).matchAll(/"([A-Z]+)"/g)) {
      // REQUESTED→CONFIRMED solo ocurre cuando un envío cuyo id se perdió ya está pagado: en Core es UNCERTAIN→SETTLED.
      const coreFrom = from === "REQUESTED" && to === "CONFIRMED" ? "UNCERTAIN" : toCore[from as keyof typeof toCore];
      if (!canTransition("payment", coreFrom, toCore[to as keyof typeof toCore])) gaps.push(`${from}→${to}`);
    }
  }
  assert.ok(next.length === 4, "no se pudo leer NEXT de vault/domain.ts");
  assert.deepEqual(gaps, uncertainty.coreGraphGaps.map((g: any) => g.vaultEdge), "huecos del grafo distintos a los documentados");
});
