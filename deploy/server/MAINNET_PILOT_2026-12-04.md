# Piloto mainnet Optipagos · 4 de diciembre de 2026

Prueba controlada de los dos flujos del MVP en Avalanche C-Chain (`eip155:43114`) antes de
cerrar el milestone (continúa el lunes 7 de diciembre): **compra BOB→USDC** con QR bancario
real y payout desde el vault exclusivo de Optipagos, y **envío USDC entre billeteras**
Optipagos (EIP-3009 firmado por el usuario, gas del relayer dedicado).

No sustituye INF-09/INF-10/OP-E2E-01: es un stack paralelo y acotado sobre `main`
(INF-00…INF-06). INF-12 (órdenes `/v1/onramp`) e INF-11 (`/v1/transfers`) **no** están en esta
imagen; Optipagos usa `/v1/qr` y `/v1/vault/disbursements` (contrato `tilcai-payments-v2`).

## Topología

```text
saul-optipagos-lor                                saul-tilcai-lor
optipagos-backend ──host.docker.internal:18787──▶ túnel SSH ─▶ /srv/tilcai-mainnet  (127.0.0.1:18787)
                  ──host.docker.internal:8084───▶ túnel SSH ─▶ /srv/tilcai-optipagos relayer (127.0.0.1:8084)
                  ──host.docker.internal:8787───▶ (sin cambios) /srv/tilcai testnet
/srv/tilcai-mainnet ──red docker tilcai-optipagos_default──▶ relayer:8080 (optipagos-c-chain-mainnet)
```

- `/srv/tilcai` (testnet) no se modificó: mismo SHA, misma base y claves.
- `/srv/tilcai-mainnet` ([compose](tilcai-mainnet.compose.yml)): proceso `TILCAI_ENV=mainnet`, base SQLite propia en volumen
  `tilcai-mainnet_data`, imagen `tilcai/tilcai-api-mainnet:a840b0c` (commit `a840b0c` de `main`,
  Core 0.3.0 por integridad del lockfile), solo loopback.
- Túnel `tilcai-tunnel` (OpenRC en saul-optipagos-lor) añade `-L 18787` y `-L 8084`; la clave
  `optipagos-forward` añade `permitopen` para esos dos puertos. Respaldos `*.bak-20261204`.

## Configuración (sin secretos)

`/srv/tilcai-mainnet/secrets/api.env` (600):

| Variable | Valor |
| --- | --- |
| `RELAYER_URL_MAINNET` / `RELAYER_AVALANCHE_MAINNET_ID` | `http://relayer:8080` / `optipagos-c-chain-mainnet` |
| `VAULT_REGISTRY_ROUTING` | `true` |
| `VAULT_TENANT_POLICIES_JSON` | tenant Optipagos en `eip155:43114`: admisión, envío, inspección; **sin reenvío automático** |
| `QR_PROVIDERS` / `QR_PUBLIC_URL` | `baneco` / vacío (pagos vistos por consulta) |
| `MAINNET_TRANSACTIONS_ENABLED` | `false` hasta verificar fondos; `true` para la ventana de prueba |
| `CHAIN_INDEXER_ENABLED` | `false` |

Tenant en la base mainnet: `tenant_d28685d0-ab7d-4ff8-bdbb-9391e51a89b5` (Optipagos), clave
`optipagos-backend-mainnet` con scopes `payments,vault:read,vault:disburse` (vence 2027-03-04).
Es una base nueva: el tenant `tenant_de24ba33-…` y la fila de registro de INF-05 en la base
testnet no se reutilizan.

Vault registrado `business_vault_34e8f696-4459-4e09-891f-c116cbc12192` →
`0x9ccB256cb123c2DdabFAD92309EF6eB0060435Fd` (USDC nativo
`0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E`), tras `mainnet:optipagos-vault verify` con la tx
de creación `0x44baed70…8be0` y el artefacto `TilcaiVault.json` sha256 `d27faf4b…806e`
(resultado `OPTIPAGOS_VAULT_VERIFIED`; evidencia en `secrets/optipagos-verified.json`).

Relayer dedicado: `config.json` con `paused:false` y allowlist `USDC + vault`
(respaldo `config.json.bak-20261204`). Firmante/operador `0x7180AA5bFdF5C6AAD46f75928Fb594835a538587`.

Límites efectivos: vault on-chain 100 USDC por desembolso y 500 USDC diarios; Optipagos compra
10–100 Bs, envío ≤ 5 USDC, diario 20 USDC, primer envío a destinatario nuevo ≤ 5 USDC.

## Verificación realizada

- `/health`: `env=mainnet`, `vault=tenant-registry`, `relayer=up`, QR Baneco `live`.
- `GET /v1/vault?network=eip155:43114` con la clave del tenant: identidad del registro,
  owner/operator correctos, `paused=false`, límites 100/500 USDC.
- QR real Bs 0,10 con la clave del tenant: emitido (Baneco), idempotente, consultado y cancelado.
- Desde el contenedor de Optipagos: `/health` mainnet y relayer 8084 alcanzables por el túnel.

## Activación (13:22 America/La_Paz)

Fondeo observado en cadena: vault 19.944 USDC, operador 0.3 AVAX. Se reinició el relayer
dedicado para salir de `system_disabled` (estaba deshabilitado por saldo), se aplicó por API
`paused:false` y la allowlist USDC + vault (la configuración vive en Redis; el `config.json` en
disco se alineó igual) y se pasó `MAINNET_TRANSACTIONS_ENABLED=true` en `/srv/tilcai-mainnet`.

Comprobado después: `/health` `transactionsEnabled=true`, `/ready?mode=transactional` 200,
`operatorIsRelayer=true`, saldo 19.944 USDC; desde el contenedor de Optipagos responden vault,
FX mainnet y relayer (no pausado). `GET /v1/vault` muestra la política en modo inspección
(admisión apagada por diseño); `POST /v1/vault/disbursements` usa la política completa del tenant.
No se envió ningún desembolso sintético: la primera operación real es la compra de prueba.

> El relayer dedicado lo gestiona `tilcai-optipagos-relayer.service` (systemd). Reiniciarlo con
> `systemctl restart tilcai-optipagos-relayer`, **no** con `docker restart`: la unidad trata la
> salida del contenedor como fallo, baja el stack, borra `/run/tilcai-optipagos` y vuelve a
> levantarlo a los 10 s. Ocurrió una vez durante esta activación (~30 s sin relayer, sin
> transacciones en curso; la red compartida y el volumen de Redis se conservaron).

## Números de WhatsApp (17:37 UTC)

Por decisión de producto: **mainnet = +591 77379190** (`1044392765419850`, "OPTUS Aut") y
**testnet = +591 62981087** (`964536136746615`). Se intercambiaron en `/srv/optipagos/.env`
(respaldo `backups/.env.before-number-swap-20261204`). Quien escribía al 77379190 ahora opera con
dinero real y crea una billetera mainnet nueva; sus billeteras de prueba siguen en el 62981087.

## Webhook de WhatsApp (17:55 UTC)

Los números no respondían desde el 30 de noviembre: el webhook de la app de Meta "optus"
(`865161305887418`) apuntaba a `api-optipagos.optus.lat`, y `optus.lat` expiró el 1 de diciembre;
la renovación automática del 2 dejó nameservers de Namecheap en lugar de Cloudflare. Se cambió el
callback a `https://api.optipagos.app/api/v1/webhooks/whatsapp` (mismo túnel/nginx, mismo verify
token, mismos campos; `message_statuses` llega dentro de `messages`). Meta verificó el endpoint y
se procesaron mensajes y respuestas `SENT` en mainnet y testnet. Pendiente: restaurar los
nameservers de Cloudflare en `optus.lat`, rotar el verify token y publicar la app (está en `dev_mode`).

## Operación

```sh
ssh saul-tilcai-lor
cd /srv/tilcai-mainnet && IMAGE_TAG=$(cat .current_tag) docker compose ps
curl -s http://127.0.0.1:18787/health
# Contención inmediata (sin perder obligaciones): apagar transacciones y recrear
sed -i 's/^MAINNET_TRANSACTIONS_ENABLED=.*/MAINNET_TRANSACTIONS_ENABLED=false/' secrets/api.env
IMAGE_TAG=$(cat .current_tag) docker compose up -d --force-recreate
```

En Optipagos, `MAINNET_BUY_ENABLED=false` o `MAINNET_ENABLED=false` en `/srv/optipagos/.env`
y recrear `backend` cierran la compra o todo el número de producción.

Retirar el piloto: detener `/srv/tilcai-mainnet` **solo** después de conciliar cualquier
desembolso PENDING; restaurar `/etc/init.d/tilcai-tunnel` y `authorized_keys` desde sus `.bak`.

## Pendiente para el lunes

INF-12 (órdenes con reserva antes del QR), INF-11 (`/v1/transfers`), SDK-02/03, OP-BOB/OP-P2P
sobre esos contratos, ensayo INF-09, actualización de la instancia existente (INF-10) y canario
OP-E2E-01 con observación ≥ 30 min. Pipeline: esta imagen se construyó localmente desde el
commit indicado; no pasó por el workflow de release.
