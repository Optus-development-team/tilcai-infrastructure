# INF-00 · Inventario de la instancia, el SDK y el tráfico EVM→Stellar

> Fecha del repositorio: 2026-12-02, `main` en `530addd`. Lo que sigue sale **solo de este repositorio y
> de los repositorios hermanos locales**. Nada de esto se leyó de la instancia desplegada: cada dato
> que solo ella puede dar está marcado **NO VERIFICADO** con la forma de obtenerlo. No se crea una
> instancia nueva.

## 1. Lo que dice el repositorio

| Dato | Valor | Fuente |
| --- | --- | --- |
| Versión del paquete | `tilcai-infrastructure 0.1.0` | `package.json` |
| Core | `tilcai-core: npm:@tilcai/core@0.3.0` (paquete publicado exacto, integridad en lock) | `docs/core-0.3.0.md` |
| Migraciones SQLite | 1 a 12 (12 ledger/outbox canónico; 6 QR, 7 sponsored holds, 8 credenciales de terceros) | `src/db/migrations.ts`, `docs/third-party-credentials.md` |
| Procesos | testnet (`:8787`) y mainnet (`:18787`, `TILCAI_ENV=mainnet`): misma imagen, base y claves propias | `deploy/MAINNET_DEPLOYMENT.md` |
| Forma de despliegue | Cloud Run con `minScale 1`, `maxScale 1` (escritor único SQLite), 1 CPU, 1 GiB, timeout 120 s; o Docker Compose en un host | `deploy/cloud-run/tilcai.service.yaml`, `deploy/README.md` |
| Imagen | `REGION-docker.pkg.dev/PROJECT_ID/tilcai/tilcai:TAG` (plantilla) | ídem |
| Redes servidas | `eip155:43113`, `eip155:43114`, `eip155:10143`, `stellar:testnet`, `stellar:pubnet` | `src/config/networks.ts` |
| Rutas de dinero | `/v1/crosschain/*`, `/v1/vault*`, `/v1/accounts`, `/v1/qr*`, `/v1/solana/*` (piloto) | `src/apps/api/server.ts` |

## 2. SDK

| Copia | Versión | Dónde |
| --- | --- | --- |
| Repo del SDK | `0.4.0` en `package.json`; el CHANGELOG llega a `0.3.0 (unreleased)` | `../tilcai-sdk` |
| Vendorizada en Optipagos | `0.2.0` | `optipagos-backend/vendor/tilcai-sdk-0.2.0.tgz` |

**Desfase:** Optipagos usa 0.2.0 y el repo del SDK ya añadió `auth.context()` y `apiKeyProvider`
(0.3.0) y más. El SDK vendorizado **no** trae `auth.context()`. Antes de que Optipagos dependa de
las funciones nuevas hay que re-vendorizar y probar. No se verificó si hay un 0.4.0 publicado.

## 3. Tráfico EVM→Stellar con evidencia

| Fecha | Red | Resultado | Fuente |
| --- | --- | --- | --- |
| 2026-10-02 | Fuji → Stellar testnet | Fase 1 con transferencias reales | `README.md` |
| 2026-10-10 | C-Chain → Stellar pubnet | Pago real 0.01 USDC, ~27 s, directo | `deploy/MAINNET_DEPLOYMENT.md` |
| 2026-10-10 | C-Chain → Stellar pubnet | Segundo pago por la API de `tilcai-mainnet`, 0.01 USDC, 1 min 45 s (mint 78 s) | ídem |

Volumen real, tasa de fallos y pagos pendientes: **NO VERIFICADO** (ver sección 5).

## 4. Pendientes que constan en el repositorio

- Direcciones, transacciones y verificación on-chain de RouterV2, factories, vaults y verificadores
  en mainnet: el equipo los da por desplegados, **sin registrar** (`MAINNET_DEPLOYMENT.md`).
- Verificación independiente de contratos y auditoría: ninguno de los contratos propios la tiene.
- N-07 (escritor único en Cloud Run): falta un staging autorizado y ejecutar E1–E5 (`README.md`, check-in del 1 de noviembre).
- N-15: decisión pendiente sobre el ID canónico de Stellar (`docs/CORE_INTEGRATION.md`).
- Revisión conjunta de fixtures de Core con INF-00 (`docs/core-0.2.0.md`).
- PR #43, #44, #45 y #46 de TilcAI/tilcai-infrastructure: **fusionados el 2026-11-04** (leído con `gh` el 2026-12-02). Siguen abiertos el PR #76 (fijar Core 0.2.0) y el PR Core #10.

## 5. NO VERIFICADO: lo que solo la instancia puede dar

Cada fila necesita a quien opera la instancia. No hay valores inventados.

| Dato | Cómo obtenerlo (solo lectura) |
| --- | --- |
| Imagen y tag en ejecución | `gcloud run services describe tilcai --format='value(spec.template.spec.containers[0].image)'` (o el equivalente del host) |
| Versión de esquema aplicada | consultar la tabla de migraciones de la base (copia restaurada, no producción) |
| Redes y funciones activas | `GET /health` (`networks`, `vault`, `vaultStellar`, `accounts`, `qr`) y `GET /v1/routes` |
| Readiness real | `GET /ready` y `GET /ready?mode=transactional` |
| Estado de cada vault | `GET /v1/vault?network=<id>` (saldo, pendiente, límites, `operatorIsRelayer`) |
| Latencia y colas (línea base) | `GET /v1/monitor/resources` y `/v1/monitor/events`; registrar p50/p95 de burn→mint y desembolsos |
| Tenants y cuotas en uso | `npm run tenant -- list` en una copia de la base |
| Pagos y desembolsos pendientes o inciertos | consulta de solo lectura a la copia: `vault_payments.body` status PENDING y attempts DISPATCHING/ACCEPTED/UNKNOWN; para el ledger anterior, conciliar antes de reconfigurar |

La línea base de latencia y colas queda **vacía a propósito** hasta tener esas lecturas. Con ella
se decide si el punto de partida de 2 lecturas RPC concurrentes y lotes de 20 es adecuado.

## Evidencia histórica previa de Jhamil (Core 0.2.0)

El bloque siguiente conserva la procedencia de aquella revisión, no describe la dependencia actual.
La versión 0.3.0 publicada sí se instaló por integridad: [evidencia vigente](core-0.3.0.md).
La instancia desplegada continúa NO VERIFICADA.

### Qué no se verificó entonces

- **Core publicado.** `@tilcai/core` devuelve 401 sin un token de GitHub Packages, así que no se
  instaló el tarball oficial. Se construyó Core 0.2.0 desde el commit `4bc7b85` (rama
  `feat/core-01-vault-contracts` del repo local de Core) y se copió a `node_modules`. Su SHA-1
  (`9f1f6c38…`) **no coincide** con el del tarball publicado (`1fe00e98…`): mismo código, otros bytes.
  Con eso: `typecheck` y `lint` limpios, **334/334** pruebas unitarias (325 previas + 9 de INF-00).
  Las pruebas propias de Core dieron 57/58; el fallo es un `EPERM` al crear un enlace simbólico en
  Windows, ajeno al código.
- **Estado de Core en `main`.** En la copia local de Core (sin `git fetch`), `main` está en `0.1.0` y
  **no contiene** `4bc7b85`: el PR Core #10 sigue sin fusionar. Infrastructure ya fija `0.2.0`, así que
  hasta que ese PR entre, `main` de Core y la dependencia de Infrastructure no coinciden.
- Ninguna lectura de la instancia ni de Cloud Run. GitHub sí se leyó el 2026-12-02 (tablero, issues y PR); su estado cambia, relee antes de citarlo.
