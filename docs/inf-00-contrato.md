# INF-00 · Contrato compartido (onramp, vaults y transfers)

> **Estado: PROPUESTO. Sin cambios productivos.** Este documento y `test/fixtures/inf-00/` fijan un
> contrato para revisar con CORE-01; no activan rutas, flags ni permisos. La creación de este PR no
> acredita implementación ni integración. Base: commit `530addd` de `main`.

Responsable: JHAMILCALI · Revisor: SaulChoque · Tablero: Optus-development-team/projects/3.

## 1. Qué fija este contrato

| Pieza | Dónde |
| --- | --- |
| Capacidades por red, con tres niveles | `test/fixtures/inf-00/capabilities.json` |
| Flujos BOB→USDC y A→B en C-Chain, importes y llamante | `test/fixtures/inf-00/flows.json` |
| Estados de incertidumbre y rechazos | `test/fixtures/inf-00/uncertainty.json` |
| Flags, roles, límites, legado y recuperación | `test/fixtures/inf-00/policy.json` |
| Comprobación contra el código | `test/unit/inf-00-contract.test.ts` |

El test lee `server.ts`, `vault/service.ts`, `vault/domain.ts`, `errors.ts`, `migrations.ts` y `env.ts`
y falla si un fixture deja de coincidir con lo que el servidor hace. También usa `tilcai-core` 0.2.0
(`PAYMENT_STATES`, `canTransition`), así que corre con `npm test`; suelto:
`node --test test/unit/inf-00-contract.test.ts` (Node ≥ 22.20; se probó con 24).

Vocabulario: capacidades (`vault:read`, `vault:disburse`, `onramp`, `transfer`), niveles booleanos y
las cuatro flags (`admissionEnabled`, `submissionEnabled`, `resubmissionEnabled`, `inspectionEnabled`)
son los de `PaymentCapability` de `tilcai-core` 0.2.0. `crosschain:stellar` es una extensión de
INF-00 que Core no modela (Core es solo EVM).

## 2. Capacidades: implementada, configurada, verificada

Tres niveles distintos; **no se anuncia una capacidad por tener solo uno**. `availableToday` de un
fixture es `implemented && configured && verified === true` y el test impide forzarlo.

| Nivel | Significa | Fuente |
| --- | --- | --- |
| implementada | hay código que la sirve | este repositorio |
| configurada | el valor está definido | `.env.example` / `MAINNET_DEPLOYMENT.md`. **La instancia desplegada no se leyó** (`instanceInspected: false`) |
| verificada | hay evidencia fechada | `README.md`, `docs/`, `deploy/` |

Resumen (detalle y evidencia por celda en `capabilities.json`):

| Red | vault.read / disburse | onramp BOB→USDC | transfer local A→B | crosschain → Stellar |
| --- | --- | --- | --- | --- |
| `eip155:43113` Fuji | ✅ ✅ ✅ | ✅ ✅ ✅ (cobro QR es mock) | ❌ | ✅ ✅ ✅ |
| `eip155:43114` C-Chain | implementada; **no configurada, no verificada** | ❌ | ❌ | ✅ ✅ ✅ (0.01 USDC, 2026-10-10) |
| `eip155:10143` Monad testnet | implementada, configurada; verificación desconocida | ❌ | ❌ | implementada; verificación desconocida |
| `stellar:testnet` | implementada y verificada; `VAULT_STELLAR` vacío por defecto | ❌ | ❌ | destino |
| `stellar:pubnet` | implementada; **no configurada, no verificada** | ❌ | ❌ | destino |

Lo que **no** se anuncia todavía: onramp en C-Chain, transferencias locales en cualquier red y los
corredores futuros. En particular **`transfer.local` no existe en TilcAI**: hoy A→B en C-Chain lo
hace `optipagos-backend` con su propio rail y el relayer (`src/transfers/rails/avalanche.rail.ts`).
Esa es la parte realmente nueva de este contrato.

### Rutas y Stellar

`GET /v1/routes` fija hoy el destino en Stellar (`destination: ctx.nets.stellar`). INF-00 **no lo
cambia**. Regla para cualquier ruta nueva: red y activo de origen y destino explícitos en el cuerpo;
ninguna exige Stellar (el test lo comprueba para los casos con `route`). La ruta `POST /v1/transfers`
de `flows.json` es un nombre propuesto, no existe.

## 3. Importes: bruto, comisión, neto

- Unidad: USDC atómico, cadena de enteros sin signo (6 decimales en EVM). Nunca `number`.
- `fee = ceil(gross × feeBps / 10000)`: no se cobra de menos.
- `net = gross − fee`: es lo que se desembolsa o transfiere (`amount` del cuerpo).
- Invariante: `gross = fee + net`, `fee ≥ 0`, `net > 0`.
- Onramp: los bolivianos del cliente se convierten a `gross` con la cuenta de
  `optipagos-backend/src/purchases/quote.ts` (centavos, tipo de cambio en diezmilésimas, redondeo a
  centavo; los USDC hacia abajo). El test reproduce esa cuenta.
- La tarifa (`feeBps`) **la decide producto**: 50 y 0 en los fixtures son ilustrativos.

## 4. Flags, operaciones y roles

Hoy (`policy.json`, `today`): flags globales por entorno (`MAINNET_TRANSACTIONS_ENABLED`,
`QR_MOCK_ENABLED`, `TILCAI_ENV`); por tenant solo estado, cuotas diarias, scopes
(`payments`, `accounts:read`, `accounts:write`) y entorno de la clave.

**Hallazgo:** `/v1/vault`, `/v1/monitor` y `/v1/relayer` solo admiten al operador (tenant legacy);
un tenant recibe 403 (`requirementOf` en `server.ts`). Dar a un tenant el onramp o el vault es una
decisión de contrato nueva.

| Operación | Qué es | Quién la controla |
| --- | --- | --- |
| admisión | crea `REQUESTED` y reserva capacidad; idempotente por `Idempotency-Key` | el llamante |
| envío | el worker lo manda al relayer | no el llamante |
| reenvío | un paso de conciliación; el vault rechaza pagar un id dos veces, un duplicado solo revierte | el llamante o el worker |
| inspección | solo lectura, sin cuota | el llamante |

Propuesto (no implementado): las cuatro flags de `PaymentCapability` de Core
(`admissionEnabled`, `submissionEnabled`, `resubmissionEnabled`, `inspectionEnabled`) por tenant,
entorno, red, activo y capacidad, **apagadas por defecto**, sin dar `owner` ni `operator` del contrato.
`operator` del vault debe ser la cuenta del relayer; si no, la admisión falla con
`SERVICE_UNAVAILABLE`. Las facultades exactas de `owner` en el contrato no se revisaron aquí.

## 5. Incertidumbre

El desembolso expone `state` (`REQUESTED → SUBMITTED → CONFIRMED | FAILED`) y `uncertain`.
`uncertain = true` significa que una llamada al relayer terminó sin respuesta y puede existir una
transacción que TilcAI no ve. Regla para clientes (`uncertainty.json`):

- Proyección sobre `PaymentState` de Core: `uncertain` → `UNCERTAIN`; si no, `REQUESTED` → `PREPARED`,
  `SUBMITTED` → `SENT`, `CONFIRMED` → `SETTLED`, `FAILED` → `FAILED`. El test comprueba cada arista del
  vault contra `canTransition` de Core; solo falla `SUBMITTED→REQUESTED` (ver sección 9).
- Incierto o `SUBMITTED`: **posiblemente pagado**. No marcar fallido ni crear otro pago con otra
  clave; consultar por id o repetir con la **misma** `Idempotency-Key`.
- `CONFIRMED`: acreditar. `FAILED` (probado no pagado): decidir y, si se reintenta, con referencia nueva.
- Rechazos: `SERVICE_UNAVAILABLE` por snapshot obsoleto → repetir con la misma clave;
  `IDEMPOTENCY_CONFLICT` (mismo id, otro cuerpo) → error del cliente; `PAYMENT_LIMIT`, `BUDGET`,
  `PAUSED` → 422, sin reserva.
- Cuota patrocinada agotada: el pago queda pendiente con `lastError = SPONSORED_QUOTA_EXHAUSTED`
  (ver `sponsored-quota.md`); no devuelve 429.

## 6. Límites, legado y recuperación

- Lote de conciliación **20** (`processDue(limit = 20)`), snapshot de capacidad ≤ 30 s, sondeo del
  worker 4000 ms. **2 lecturas RPC nuevas concurrentes es el punto de partida pedido y no está
  aplicado en código**: queda como límite objetivo para la issue que lo implemente.
- Legado intacto: `TilcaiCctpRouter`, `TilcaiVault`, RouterV2 y factories; las rutas
  `/v1/crosschain/*` y `/v1/vault*` conservan su forma. Esquema SQLite hasta la migración 11; INF-00
  no añade ninguna.
- Recuperación: un pago incierto se resuelve por id o con la misma clave. INF-00 no toca código
  productivo, así que volver atrás es revertir este PR.

## 7. Camino crítico recalculado

Fuente: tablero Optus-development-team/projects/3, leído el 2026-12-02 11:48 (UTC−4) con `gh`. Las
estimaciones y dependencias son las de cada issue (21 issues del MVP: INF-00…INF-12 —INF-07 no existe, la
numeración salta de INF-06 a INF-08—, CORE-01, SDK-01…04, OP-BOB-01/02, OP-P2P-01, OP-E2E-01). Todas están en
Backlog salvo INF-00 y CORE-01 (Ready). Las estimaciones son «sin contingencia».

| Issue | h | Responsable | Depende de |
| --- | --- | --- | --- |
| INF-00 | 1 | JHAMILCALI | — |
| CORE-01 | 1 | SaulChoque | — |
| INF-01 | 2 | JHAMILCALI | INF-00 |
| INF-03 | 3 | JHAMILCALI | INF-01 |
| INF-04 | 3 | JHAMILCALI | INF-03, INF-00 |
| INF-02 | 2 | SaulChoque | INF-00, CORE-01, INF-03, INF-04 |
| INF-05 | 1 | SaulChoque | INF-01 |
| INF-06 | 2 | SaulChoque | INF-04 |
| INF-11 | 3 | SaulChoque | INF-00, INF-02, INF-04 |
| INF-12 | 4 | JHAMILCALI | INF-00, INF-02, INF-03, INF-04 |
| INF-08 | 1 | SaulChoque | INF-06, INF-11, INF-12 |
| SDK-01 | 1 | SaulChoque | INF-00, CORE-01, INF-02, INF-03, INF-04 |
| SDK-02 | 1 | JHAMILCALI | SDK-01, INF-12, INF-06, INF-08 |
| SDK-03 | 2 | SaulChoque | SDK-01, INF-11 |
| OP-P2P-01 | 1 | SaulChoque | INF-11, SDK-03 |
| OP-BOB-01 | 1 | JHAMILCALI | SDK-02, INF-12 |
| OP-BOB-02 | 1 | JHAMILCALI | OP-BOB-01, INF-12, SDK-02 |
| INF-09 | 2 | JHAMILCALI | INF-01…04, INF-06, INF-08, INF-11, INF-12, SDK-02, SDK-03, OP-BOB-02, OP-P2P-01 |
| INF-10 | 1 | SaulChoque | INF-05, INF-09 |
| OP-E2E-01 | 2 | SaulChoque | INF-10, OP-BOB-02, OP-P2P-01 |
| SDK-04 | 1 | SaulChoque | OP-E2E-01, SDK-02, SDK-03 |

Resultado (el cálculo está en el historial de esta sesión; se puede repetir con las dependencias de arriba):

- **Trabajo total: 36 h-persona** (18 h JHAMILCALI, 18 h SaulChoque). Coincide con la cifra de la issue.
- **Camino crítico por dependencias: 25 h**, con gente ilimitada:
  INF-00 → INF-01 → INF-03 → INF-04 → INF-02 → INF-12 → INF-08 → SDK-02 → OP-BOB-01 → OP-BOB-02 →
  INF-09 → INF-10 → OP-E2E-01 → SDK-04.
- **Calendario con dos personas (una tarea a la vez cada una): 27 h.** Reproduce las «unas 27 h
  laborales secuenciales» de la issue. JHAMILCALI termina en la hora 23 y SaulChoque en la 27.
- **Con una sola reasignación, 25 h:** pasar INF-06 y SDK-01 a JHAMILCALI, que tiene unas 3 h de
  espera entre INF-12 y SDK-02. Es el mínimo posible (iguala el camino por dependencias). Pasar INF-11
  o SDK-03 a JHAMILCALI no mejora. La reasignación la decide el equipo.

### Cierre del jueves 3, 18:00 UTC−4

Desde el miércoles 2 a las 11:48 hasta el hito hay unas **16 h laborables por persona** (jornada
08:00–18:00) y 30 h de reloj continuas. El trabajo necesita **25–27 h**: **no cabe en horario
normal** y solo se acercaría trabajando casi sin pausa, sin contingencia y sin que falle nada.
Según la issue, entonces se registra la reprogramación sin omitir gates. Lo que sí se puede adelantar
en paralelo (sin acreditar integración): fixtures y contrato de INF-00/CORE-01 (esta entrega),
INF-05 (1 h, solo depende de INF-01) y las partes de SDK-01 que no esperan a INF-02…04.

**Decisión pendiente del equipo:** nueva fecha de cierre y reparto de INF-06/SDK-01.

## 8. Qué NO acredita este PR

- No hay integración con CORE-01: los fixtures de Core 0.2.0 siguen PROPOSED y los de INF-00 deben
  revisarse con ellos (`docs/core-0.2.0.md`).
- Las comprobaciones locales (`typecheck`, `lint`, 334/334 pruebas) se hicieron con Core 0.2.0
  **construido desde el commit `4bc7b85`**, no con el tarball publicado: no bajan de GitHub Packages
  (ver [inventario](inf-00-inventario.md#qué-no-se-verificó)). El CI oficial es el que acredita.
- No se leyó la instancia desplegada: el nivel "configurada" es el de los archivos de ejemplo.

## 9. Revisión de los fixtures de Core 0.2.0 (para CORE-01)

Base: commit `4bc7b85` de `tilcai-core` (`src/payments.ts`, `test/fixtures/payments-v1.json`, estado
PROPOSED). Hallazgos para acordar con CORE-01; **ninguno está resuelto ni "firmado"** hasta que lo
revise SaulChoque.

| # | Hallazgo | Propuesta |
| --- | --- | --- |
| 1 | El fixture de capacidades de Core marca `transfer` en C-Chain mainnet como implementada, configurada y verificada. Infrastructure **no tiene** transferencias locales (las hace `optipagos-backend`). | Confirmar de quién es la capacidad. Si es de TilcAI, `false/false/false` hasta que exista código y evidencia. |
| 2 | Core modela `UNCERTAIN` como estado; el vault de Infrastructure usa `REQUESTED/SUBMITTED/CONFIRMED/FAILED` más `uncertain`. | Proyección de la sección 5. Core no admite `SENT→PREPARED`, que corresponde a `SUBMITTED→REQUESTED` (el envío falló y el id sigue sin pagarse): decidir si Core añade esa arista o el vault deja de reintentar así. |
| 3 | Nombres distintos: Core usa `externalRef`, `amountAtomic` y `vaultId`; la ruta actual `POST /v1/vault/disbursements` usa `reference`, `amount` (decimal) y `network`. | Los fixtures de INF-00 describen la ruta actual; migrar a los nombres de Core es una versión nueva de la ruta, no un cambio de INF-00. |
| 4 | `AssetId` de Core es CAIP-19 (`eip155:<id>/erc20:0x…`) y solo acepta 43113, 43114 y 10143. | Los fixtures de INF-00 ya llevan `assetId` con ese formato y el test lo valida. Stellar queda fuera del contrato de pagos de Core. |
| 5 | Core valida `gross = fee + net` pero no define redondeo. | INF-00 propone `fee = ceil(gross × feeBps / 10000)`; la suma sigue siendo válida para Core. La tarifa la decide producto. |
| 6 | En el fixture de Core, `inspectionEnabled` de un `transfer` queda en `true` por defecto. | INF-00 propone todas las flags en `false` por defecto; decidir. |
| 7 | `verified` es booleano en Core. | INF-00 lo adopta: «sin acta» se escribe `false` con la evidencia que falta. |

Además: en la copia local de Core, `main` sigue en `0.1.0` y no contiene `4bc7b85` (PR Core #10 sin
fusionar), mientras Infrastructure ya fija `0.2.0`.
