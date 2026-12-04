# Redes de TilcAI: configuración, funcionalidades y nivel de realización

Revisión: **1 de diciembre de 2026**, código `0e3c1b55c4c82b02e4baa45d656e9fecf9c961c0` (`main`) más árbol local existente. Alcance: **todas las redes blockchain configuradas en este repositorio**, sus relayers, activos y capacidades, además de la conectividad de contenedores/proxy/Cloud Run. No abarca proyectos de la organización cuyo código no esté aquí. Actualización de integración: el commit documental `251dd8d` incorpora `54a95be`/`7eeb859`, con proxy x402 Solana y evidencia histórica de verify/settle y recuperación.

Relacionados: [organización](organizacion-del-proyecto.md), [API completa](api-endpoints.md), [índice](README.md).

Los parámetros y direcciones siguientes se transcriben del código y documentación versionada, **sin lecturas nuevas onchain ni prueba de servidores activos**. Una dirección pública identifica un contrato, pero aquí no se acredita que siga accesible, financiado o habilitado. No se inspeccionaron secretos ni valores de `.env` privados.

## 1. Cómo interpretar el estado

Se usan niveles cualitativos porque un porcentaje mezclaría funciones incompletas con despliegues reportados:

| Nivel | Significado |
| --- | --- |
| Interfaz/plan | Diseño, puerto o roadmap sin flujo ejecutable completo |
| Implementado | Existe código integrado y comprobable localmente; puede requerir configuración |
| Configurable | Existe soporte pero la instancia debe aportar contratos, credenciales, permisos y fondos |
| Evidencia histórica testnet/local | Hay resultados guardados o un informe de verificación con fecha; no es una prueba nueva |
| Evidencia histórica mainnet | Hay transacciones/dirección registradas para ese flujo concreto; no generaliza a otras funciones |
| Reportado, pendiente de verificar | Se indica despliegue por confirmación del equipo sin acta/direcciones suficientes en el repo |
| Piloto experimental | Flujo limitado, separado del contrato general del producto y con capacidades pendientes explícitas |
| No implementado | No hay un flujo operativo de esa capacidad en el árbol revisado |

**Configurado en fuente**, **activado por variables**, **desplegado en cadena** y **verificado de extremo a extremo** son hechos diferentes. `/v1/routes` y `/health` muestran selección/capacidades locales; `/ready` comprueba dependencias específicas; ninguno sustituye una verificación funcional monetaria completa.

## 2. Inventario y selección de entorno

Fuente: [registro](../src/config/networks.ts), [entorno](../src/config/env.ts), [identidad Solana](../src/modules/accounts/solana/identity.ts).

| Red | Identificador operativo | Familia | Moneda de fees | Dominio CCTP | Participación |
| --- | --- | --- | --- | --- | --- |
| Avalanche Fuji | `eip155:43113` | EVM, chain ID 43113 | AVAX de prueba | 1 | Origen CCTP testnet, cuentas y vault |
| Avalanche C-Chain | `eip155:43114` | EVM, chain ID 43114 | AVAX | 1 | Origen CCTP mainnet, cuentas/vault configurables |
| Monad Testnet | `eip155:10143` | EVM, chain ID 10143 | MON de prueba | 15 | Segundo origen testnet, cuentas y vault |
| Stellar Testnet | `stellar:testnet` | Stellar/Soroban | XLM de prueba | 27 | Destino CCTP testnet, cuentas y vault |
| Stellar Public Network | `stellar:pubnet` | Stellar/Soroban | XLM | 27 | Destino CCTP mainnet, cuentas/vault configurables |
| Solana Devnet | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` | SVM/Squads v4 | SOL de prueba | No integrado en el riel actual | Piloto de emisión+ATA y preview FX |

El dominio CCTP es un identificador del protocolo, distinto del chain ID EVM y del identificador de red API. Que testnet/mainnet compartan un dominio no permite intercambiar activos, contratos, mensajes o endpoints entre entornos.

| Selección | Orígenes en `nets.evm` | Destino `nets.stellar` | Transacciones |
| --- | --- | --- | --- |
| `TILCAI_ENV=testnet` (defecto) | Fuji y Monad Testnet | Stellar Testnet | Habilitadas por selección de entorno; aún necesitan dependencias/fondos |
| `TILCAI_ENV=mainnet` | C-Chain | Stellar Public Network | Solo con `MAINNET_TRANSACTIONS_ENABLED=true` |
| Piloto Solana | No entra en `nets.evm` | No modifica el destino Stellar | Solo testnet + tenant piloto + configuración Solana |

`byId` permite consultar las cinco definiciones EVM/Stellar, pero los servicios se construyen para las redes activas. Solana reside fuera de `NetworkRegistry`, de `/v1/routes`, de `health.networks` y de la comprobación general de relayers de readiness.

### Corredores realmente implementados

```mermaid
flowchart LR
  F[Avalanche Fuji] -->|CCTP V2 Standard| ST[Stellar Testnet]
  M[Monad Testnet] -->|CCTP V2 Standard| ST
  A[Avalanche C-Chain] -->|CCTP V2 Standard| SP[Stellar Public]
  S[Solana Devnet] -->|piloto separado| Q[Squads v4 + ATA USDC]
```

No se exponen por esta API CCTP Stellar→EVM, EVM→EVM, Solana↔Stellar/Avalanche, Monad mainnet o Solana mainnet. No hay configuración activa de Arbitrum/HashKey en este árbol. Los planes de otros repositorios no añaden esos corredores al backend actual.

## 3. Matriz funcional por red

| Capacidad | Fuji | Monad testnet | Stellar testnet | C-Chain mainnet | Stellar pubnet | Solana devnet |
| --- | --- | --- | --- | --- | --- | --- |
| Registro general y selección | Implementado | Implementado, testnet | Implementado | Implementado | Implementado | Registro experimental separado |
| CCTP en API | Origen | Origen | Destino | Origen | Destino | No implementado |
| Evidencia CCTP | Histórica E2E en README | Código/tests; verificar alcance del E2E del corredor | Histórica como destino Fuji | Pagos gasless históricos con hashes | Mint de esos pagos históricos | Ninguna en este repo |
| Burn wallet externa | Implementado | Implementado | No es origen | Implementado al activar transacciones | No es origen | No implementado |
| Burn gasless EOA | Router/relayer, histórico | Router reportado y verificado históricamente | No es origen | Router con tx y pagos históricos | No es origen | No implementado |
| Emisión de cuenta | Passkey P-256 | Passkey P-256 | Ed25519 o passkey | Configurable; acta pendiente para factory | Configurable; acta pendiente para factory | Piloto Squads + owner Ed25519 |
| Pago `mode:account` | Histórico con passkey | Verificación histórica de cuenta/router | No es origen de este modo | Configurable con RouterV2/factory/EntryPoint | No es origen de este modo | No implementado |
| Vault desembolsos | Código + despliegue histórico | Código + despliegue histórico | Código + despliegue histórico | Código; despliegue reportado sin acta completa | Código; despliegue reportado sin acta completa | Sin vault de payout integrado |
| x402 | Config en plugin, pruebas parciales | Config en plugin, comprobación de anuncio | Config en plugin; asset difiere de USDC CCTP | Plantilla mainnet, pendiente calificación | Plantilla mainnet, pendiente calificación | Proxy piloto + evidencia histórica verify/settle; available depende del anuncio |
| Delegación/grants/TTL de agente | Interfaces/pendiente | Interfaces/pendiente | Base de reglas/política; flujo propio pendiente | Pendiente | Pendiente | No calificado ni implementado como producto |
| Bundler/UserOperations | Pendiente | Pendiente | No aplica ERC-4337 | Pendiente | No aplica ERC-4337 | No aplica ERC-4337 |
| Cobro BOB→USDC completo | Módulos QR/FX/vault separados | Mismos módulos, sin orden integrada | Mismos módulos, sin orden integrada | Requiere verificación comercial/operativa | Requiere verificación comercial/operativa | Solo preview, rampa=false |

Cada celda debe leerse con las condiciones de su ficha. “Configuración de plugin” acredita intención de soporte, no `/verify`→`/settle` del producto. Ningún contrato propio queda acreditado como auditado independientemente por esta revisión.

## 4. Avalanche Fuji

### Características configuradas

| Parámetro | Valor del código |
| --- | --- |
| RPC por defecto | `https://api.avax-test.network/ext/bc/C/rpc` |
| Variable de RPC | `RPC_AVALANCHE_FUJI` |
| Explorador backend | `https://testnet.snowtrace.io` |
| Nombre interno OZ | `avalanche-fuji-testnet` |
| ID de relayer por defecto | `avalanche-fuji-relayer` (`RELAYER_FUJI_ID`) |
| USDC, seis decimales | `0x5425890298aed601595a70AB815c96711a31Bc65` |
| EIP-712 USDC | name `USD Coin`, version `2` |
| TokenMessenger V2 | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA` |
| MessageTransmitter V2 | `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` |
| EntryPoint de cuentas | v0.9, `0x433709009B8330FDa32311DF1C2AFA402eD8D009` |
| Precompilada P-256 | `0x0000000000000000000000000000000000000100` |
| Confirmaciones backend | `EVM_MIN_CONFIRMATIONS`, defecto 1 |

El catálogo OZ hereda parámetros de Avalanche C-Chain, aporta RPC alternativo `https://avalanche-fuji-c-chain-rpc.publicnode.com` y marca testnet. Los tiempos de bloque del catálogo son parámetros operativos, no un SLA de pago.

### Funcionalidades y contratos propios

| Contrato histórico | Dirección registrada | Variable de activación |
| --- | --- | --- |
| TilcaiCctpRouter | `0x297ce6a2787484db4bB18A96a8F28A9881Fc163C` | `CCTP_ROUTER_FUJI` |
| TilcaiCctpRouterV2 | `0x09483803916e6cb2027741c9287361ad55507a66` | `CCTP_ROUTER_V2_FUJI` |
| TilcaiAccountFactory | `0x55a5b0ed47c5dfb168cfe2b431a56455576d51b8` | `ACCOUNT_FACTORY_FUJI` |
| Implementación de cuenta | `0x8e2BEf4948b0F540548d62f7D69A9e301d3dD773` | La devuelve la factory; no variable separada |
| TilcaiVault | `0x841dD47Db3124839be1D878DD277e1b07D6932b6` | `VAULT_FUJI` |

Fuente de direcciones/evidencia: [contratos EVM](../contracts/evm/README.md) y [README](../README.md). Registran verificaciones de octubre de 2026: CCTP Fuji→Stellar, cuenta pagando con passkey y vault.

Ofrece los cinco modos de pago del backend cuando están sus requisitos: external/dev_signer, gasless/dev_gasless y account. En gasless/account el relayer paga AVAX de origen y XLM de destino. La cuenta de usuario es un contrato de owner passkey; TilcAI no obtiene su firma por pagar el despliegue.

**Nivel:** implementación amplia y evidencia histórica testnet de funciones concretas. **Pendiente:** delegación limitada a agentes, UserOperations/bundler, flujo comercial unido y auditoría de contratos propios. La configuración actual debe demostrar código, roles y saldo antes de atribuir operatividad a una instancia.

## 5. Monad Testnet

### Características configuradas

| Parámetro | Valor |
| --- | --- |
| RPC defecto | `https://testnet-rpc.monad.xyz` (`RPC_MONAD_TESTNET`) |
| Explorador | `https://testnet.monadscan.com` |
| Nombre interno OZ | `monad-testnet` |
| ID relayer defecto | `monad-testnet-relayer` (`RELAYER_MONAD_TESTNET_ID`) |
| USDC, seis decimales | `0x534b2f3A21130d7a60830c2Df862319e593943A3` |
| EIP-712 USDC | name **`USDC`**, version `2`; difiere de Avalanche |
| TokenMessenger / MessageTransmitter V2 | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA` / `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` |
| EntryPoint | v0.9, `0x433709009B8330FDa32311DF1C2AFA402eD8D009` |
| Precompilada P-256 | `0x0000000000000000000000000000000000000100` |
| Límite de rango logs | **100 bloques** en `maxLogRange` |
| Catálogo OZ | EIP-1559, confirmación 1, bloque medio configurado 400 ms |

El servicio selecciona token, dominio 15, router, relayer y cuenta de **Monad** por la quote. No usa las piezas de Fuji por compartir familia EVM. El rango de logs pequeño se respeta al buscar evidencia del vault; el horizonte total sigue acotado a aproximadamente 24.000 bloques, no historial ilimitado.

### Contratos y realización

[README EVM](../contracts/evm/README.md) registra despliegues el **13 de octubre de 2026**:

| Contrato | Dirección histórica | Variable |
| --- | --- | --- |
| Router | `0x7fbef1b0a60021b53f1d780d6794ac2dbcc9647f` | `CCTP_ROUTER_MONAD_TESTNET` |
| RouterV2 | `0x4ffbd69675d2a55c8ef52b8cd93cc1ac952ccbfe` | `CCTP_ROUTER_V2_MONAD_TESTNET` |
| Factory | `0x38c2e921e2336ea59fbc58db1eeb8c106f11d958` | `ACCOUNT_FACTORY_MONAD_TESTNET` |
| Vault | `0xaa9e6460b6ba396c0b84029f347ff71255130c89` | `VAULT_MONAD_TESTNET` |

Ese README registra verificación de una cuenta pagando con firma passkey. [Tests Monad](../test/unit/crosschain-monad.test.ts) cubren selección de red/modos/dominio. El piloto general no aporta aquí una prueba nueva de cada corredor E2E en vivo; la calificación de la configuración efectiva debe conservar su evidencia específica.

**Nivel:** soporte integrado al entorno testnet y despliegues/verificación histórica reportados. **Límites:** no hay Monad mainnet en el registro; sin contratos propios solo quedan external/dev_signer según dependencias. x402 exige anuncio/calificación del plugin concreto; las pruebas de dominio o bytecode no sustituyen una liquidación comercial. Mismas brechas de sesión/bundler y auditoría de EVM.

## 6. Stellar Testnet

### Características y contratos de protocolo

| Parámetro | Valor |
| --- | --- |
| Soroban RPC | `https://soroban-testnet.stellar.org` (`RPC_STELLAR_TESTNET`) |
| Horizon | `https://horizon-testnet.stellar.org` (`HORIZON_STELLAR_TESTNET`) |
| Passphrase de red | `Test SDF Network ; September 2015` |
| Explorador | `https://stellar.expert/explorer/testnet` |
| Nombre interno / relayer | `testnet` / `stellar-example` (`RELAYER_STELLAR_ID`) |
| USDC issuer clásico | `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |
| USDC SAC, siete decimales | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| TokenMessengerMinter | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` |
| MessageTransmitter | `CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY` |
| CctpForwarder | `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ` |

Horizon sirve al preflight de cuentas/trustlines clásicas; Soroban RPC a simulación, nonce, contratos y transacciones. El forwarder debe ser **mintRecipient y destinationCaller**, y el receptor G/M/C final va en `hookData`. Un receptor G necesita trustline USDC y autorización; para C el adaptador trata la recepción como SAC sin trustline clásica. Esa aceptación de C no es una inspección exhaustiva de un contrato arbitrario: debe validarse el destino usado en la integración.

El riel transforma el monto canónico USDC de seis decimales en siete al representar Stellar. El séptimo decimal no puede introducirse en una quote CCTP. Una transacción Stellar confirmada tiene finalidad por ledger, pero Iris y envío tienen sus propios tiempos; no se promete un tiempo total fijo.

### Cuentas y vault propios

Direcciones testnet documentadas el **9 de octubre de 2026** en [README](../README.md):

| Recurso | Dirección/artefacto histórico |
| --- | --- |
| Factory | `CCQCZQGQTUESUBMBPKQWHDZYKAVKFIL3VHZGV2YRCJ4Q7AYA5OWRU2ZB` |
| Verificador Ed25519 | `CDKHWRLYZRCLJK4CJY7C5G76AII77AUSMNIHWZIDIT5EMAJOBXF65QYP` |
| Verificador WebAuthn | `CBBPAL5S7XWTXZYSNLMQAQQ6QJYW3HMDWWJ2BGKPX6K2VOVGJQM2RWC6` |
| Vault | `CDQ5KG2WCKHOI5MXGNB6X4662ONAWOZUGZFA7HTG6VAZPVU7MBLOAVI6` |
| Cuenta | WASM `tilcai_account`, configurado en factory y derivado por owner/salt |

`ACCOUNT_FACTORY_STELLAR` activa el provider de cuentas; `VAULT_STELLAR` más submitter activa vault. Owners de cuenta: Ed25519 o passkey como signer externo del verificador; la factory no añade a TilcAI como miembro. El relayer autoriza el vault como source account y paga XLM. Vault admite G/C, excluye M muxed en esa operación concreta.

### TTL, reglas y limitaciones

Los contratos están basados en wrappers OpenZeppelin `stellar-accounts` **0.7.2** y contratos propios factory/vault. La política de ventana `policy-spending-limit` tiene código wrapper, pero no acredita un flujo propio completo de mandatos/grants por API. La política específica de gasto de agente sigue pendiente.

Las entradas Soroban pueden expirar/archivarse. Factory/vault renuevan TTL de instancia al usarse y el vault conserva/renueva registros de pagos según su lógica; eso no equivale a retención infinita sin operación. El experimento [TTL local del 2 de noviembre](soroban-ttl-results-2026-11-02.md) no reprodujo pago duplicado: el estado archivado exigió restauración y conservó destinatario/importe; la aceptación del horizonte operativo D-05 quedó separada. Es una prueba **Core/RPC local**, no una prueba nueva de testnet/mainnet.

**Nivel:** destino CCTP, emisión y vault implementados con evidencia histórica testnet. **Pendiente:** delegación propia M3, operación/alertas de TTL y restore con horizonte acordado, calificación x402 por activo y auditoría de contratos propios. La auditoría de una dependencia no acredita la integración/factory/vault completos.

## 7. Avalanche C-Chain mainnet

### Parámetros del registro

| Parámetro | Valor |
| --- | --- |
| RPC | Requerido explícitamente en `RPC_AVALANCHE_MAINNET`; el registro no lo completa por defecto |
| Ejemplo de Compose | `https://api.avax.network/ext/bc/C/rpc` |
| Explorador backend | `https://explorer.avax.network/c-chain` |
| Nombre interno / ID relayer | `avalanche-c-chain` / `RELAYER_AVALANCHE_MAINNET_ID` |
| USDC, seis decimales | `0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E` |
| EIP-712 | `USD Coin`, version `2` |
| TokenMessenger V2 | `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d` |
| MessageTransmitter V2 | `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64` |
| P-256 | `0x0000000000000000000000000000000000000100` |
| EntryPoint de cuenta | `ERC4337_ENTRYPOINT_AVALANCHE_MAINNET` explícito, sin valor por defecto |
| Confirmaciones | `EVM_MIN_CONFIRMATIONS_MAINNET`, defecto 1 |

El catálogo OZ incluye RPC alternativo `https://avalanche-c-chain-rpc.publicnode.com`, exploradores y un tiempo medio configurado de 3000 ms. Es configuración independiente de la URL usada por el backend.

### Evidencia y nivel de realización

[Runbook mainnet](../deploy/MAINNET_DEPLOYMENT.md) registra Router `0xf6a2EdE00c441863519C6B30A1eb2d04E61847AB`, desplegado el **10 de octubre de 2026** en tx `0x9eb993567b075ee653c53f349217076177d96d3f0c03a82a010c8ed9b4116457`.

El mismo runbook incluye dos pagos históricos gasless de **0.01 USDC** hacia Stellar Public:

| Pago | Burn C-Chain | Mint Stellar |
| --- | --- | --- |
| Primero | `0x3bfdc1021f1d1277e7ae05065b157c7346a4f8e072fea4c03ab430ee0b739056` | `cead8c23f46687dc90feba1242a20382756454366fc287f7b66b11ffe10ebbc0` |
| Vía instancia API | `0xcfb8bb2d8aa214d09d93ce6ecdb3d2a0883c7a92f8f05ad523173431051c4413` | `43c32917b08c685abeca884188302531eca6a2caad63bdf9a25e81b2bd124821` |

Son evidencia **registrada**, no lecturas comprobadas de nuevo en esta tarea. RouterV2, factory y vault figuran como desplegados según el equipo, pero faltan direcciones/tx/acta suficientes en este repositorio y confirmación de activación. No se rellenan con direcciones Fuji por analogía.

**Nivel:** CCTP gasless con evidencia histórica mainnet; cuentas y vault tienen implementación adaptable y despliegue reportado pendiente de verificar. **Pendientes materiales:** direcciones, bytecode/roles/límites y EntryPoint aprobados, auditoría propia, separación real de signers, controles del relayer y persistencia/recuperación operativa. La cuenta ERC-4337 no implica bundler ni UserOperations implementados.

## 8. Stellar Public Network

### Parámetros del registro

| Parámetro | Valor |
| --- | --- |
| RPC / Horizon | `RPC_STELLAR_MAINNET` / `HORIZON_STELLAR_MAINNET`, requeridos explícitamente |
| Passphrase | `Public Global Stellar Network ; September 2015` |
| Explorador | `https://stellar.expert/explorer/public` |
| Nombre interno / ID relayer | `mainnet` / `RELAYER_STELLAR_MAINNET_ID` |
| USDC issuer | `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` |
| USDC SAC, siete decimales | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` |
| TokenMessengerMinter | `CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL` |
| MessageTransmitter | `CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV` |
| CctpForwarder | `CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T` |

El catálogo del relayer usa `https://mainnet.sorobanrpc.com` y `https://horizon.stellar.org`; Compose mainnet propone otra URL Soroban (`https://soroban-rpc.mainnet.stellar.gateway.fm`). Son capas/ejemplos distintos, no prueba de que compartan proveedor o SLA.

`stellar:pubnet` es el ID operativo de este backend. [Compatibilidad Stellar](../src/config/stellar-network-compat.ts) lo convierte a **`stellar:mainnet`** al hablar con el contrato experimental authority v1 de Core; no reescribe registros/commitments históricos. No enviar `stellar:mainnet` a los enums HTTP operativos que requieren `stellar:pubnet`.

### Funcionalidades y estado

Recibe los mints CCTP de los pagos históricos de C-Chain. Factory, vault y verificadores propios figuran como desplegados por reporte del equipo, con **IDs/tx por registrar** en el runbook. Las variables `ACCOUNT_FACTORY_STELLAR_MAINNET` y `VAULT_STELLAR_MAINNET` permanecen explícitas sin dirección por defecto; se requieren relayer y fuente de simulación apropiados.

**Nivel:** destino CCTP con evidencia histórica mainnet; cuentas/vault configurables con acta pendiente. **Pendiente:** verificación WASM/roles/asset/límites, operación TTL/restore, calificación x402 y auditoría propia. El mint debe ir al forwarder y respetar precisión/trustline igual que en testnet, usando contratos públicos diferentes.

## 9. Solana Devnet: piloto Squads v4

### Identidad y transportes

| Parámetro | Valor/condición |
| --- | --- |
| ID | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`, prefijo de genesis verificado contra RPC |
| RPC | `SOLANA_DEVNET_RPC_URL` explícita; catálogo OZ propone `https://api.devnet.solana.com` |
| Relayer | `SOLANA_DEVNET_RELAYER_URL`, `SOLANA_DEVNET_RELAYER_API_KEY`, `SOLANA_DEVNET_RELAYER_ID` |
| Acceso | Solo `SOLANA_DEVNET_PILOT_TENANT` en proceso testnet y scopes correspondientes |
| USDC Devnet | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |
| Programa Squads v4 | `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf` |
| Programa ATA en ejemplo | `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` |
| Explorador | `https://explorer.solana.com` con `cluster=devnet` |
| Transporte calificado | Transacción **legacy**, firma externa createKey y sponsor por fork; no v0 |

Las dependencias están fijadas a `@sqds/multisig 2.1.4`, `@solana/web3.js 1.98.4` y `@solana/spl-token 0.4.15`. Hay un paquete auxiliar en [tools/solana](../tools/solana/README.md) y adaptadores reutilizados por el piloto HTTP. La herramienta depende de un checkout hermano Core; el backend usa el paquete privado.

### Qué está realizado

- Derivación separada de **settings PDA**, **vault PDA** y **ATA USDC**; el usuario deposita en el token account apropiado, no en una dirección EVM ni indistintamente en cualquier PDA.
- Inspección del programa/cluster y estructura de settings/ATA: owner, threshold, permisos, mint, autoridad vault, inicialización, freeze/delegate/close authority.
- Emisión owner-controlled: owner Ed25519 único con todos los permisos, threshold 1, config authority cero, sin rent collector y timelock 0. Sponsor y createKey no quedan como miembros.
- Preparación de bytes, blockhash/altura de expiración y dos firmas de transacción; aprobación adicional de la wallet owner sobre mensaje ligado al ID y bytes preparados.
- Validación de firmas/mensaje inalterado, simulación y journal SQLite de signature antes de enviar por fork. Reserva de creation key y pertenencia tenant/reference/idempotencia.
- Conciliación explícita hasta FINALIZED con recibo e identidad; un ACK perdido conserva UNCERTAIN sin nueva creación automática.
- Preview FX BOB→USDC asociado al ATA de emisión finalizada. `collectionAvailable:false`.

[Guía del piloto](solana-willfolks-pilot.md) registra emisión Fastify autenticada finalizada con firma `45z2P45hzEyCJfUJVCCm3MBZH1u4rsvMQ4nbsVpCbBLXoMQDVPU6iZh1AhhsdJyTz1zFGUt199Jy1EjVHwjPFVyR` y ATA `EmGMDTdK12hugjijx8AXW9pFC7rG7PWk5EAbpcJqAY1E`. Es evidencia histórica de creación, **sin transferencia/saldo USDC demostrado por esa prueba**. Los journals de `tools/solana/evidence` califican fixtures desechables, no custodia recuperable de un usuario real.

### Habilitación y límites del sponsor

El ejemplo `config.solana-devnet.example.json` nace pausado y es **separado** del `config.json` base. Exige fee payer relayer, dos firmas, máximo de tarifa 1.000.000 lamports, tamaño 1232 y programas Squads/ATA permitidos. El adaptador comprueba tipo/red/pausa, estrategia de fee, fee acotada y exactamente dos firmas. Se debe contrastar que las políticas cargadas y el binario del fork correspondan al contrato esperado; un ejemplo no lo activa.

El tope `maxCreationFeeLamports` solo cubre el cargo del programa de creación en la preparación, no todos los componentes de rent y costo de transacción. `issuance.configured` en capabilities no prueba saldo ni políticas remotas. Las variables del piloto **no se pasan** en los Compose base/mainnet/server inspeccionados; cualquier despliegue del piloto necesita su adaptación efectiva. El entrypoint genérico del relayer materializa los keystores testnet/mainnet habituales; el signer Solana del ejemplo necesita montaje/provisión propia.

### Evidencia x402 incorporada desde origin/main

La guía piloto documenta una liquidación de **0.01 USDC** desde Squads por API pública el **27 de noviembre de 2026**, firma `2hW6DBj18eVRFZVAWQtVkatXB7Uuf1EN18vJKFELEzN68aX9MEacRrMozZth6CuUsEpFf1iLn2ESNubNPxa8985K`. Repetir settle devolvió esa firma antes/después de reiniciar relayer y Redis. El despliegue reportado usa fork `5ac08ba5d411d952107a64a86f15dc88944138a3` y un stack piloto separado con Redis AOF y `appendfsync always`.

El overlay `compose.x402.yml` se describe como archivo del host, no como archivo añadido a este repositorio. La evidencia amplía lo realizado en x402, sin demostrar rampa BOB, mainnet o CCTP Solana. La documentación no volvió a enviar ese pago durante la integración.

### Qué falta

| Capacidad | Estado y entrega pendiente |
| --- | --- |
| Gastar USDC desde la SCA | Transferencia y autorización real de owner con evidencia; emisión sola no la prueba |
| Passkey/WebAuthn | Este piloto usa Ed25519; no hay paridad de owner passkey con EVM/Stellar |
| Grants/sesiones | Límites, expiración absoluta, revocación y bypass directo RPC no calificados; un SpendingLimit genérico no resuelve todo el modelo |
| Rampa BOB→USDC | Orden firme, tasa congelada/comisiones, reserva/liquidez, cobro bancario, payout y conciliación; hoy solo estimación |
| x402 exact SVM v2 | Proxy supported/verify/settle implementado; guía registra pago Squads y replay estable tras reinicio. Depende del fork/plugin y su persistencia; no completa un gateway comercial general |
| CCTP | No hay adaptador integrado ni corredor API; faltan burn desde SCA, atestación, receive, reinicio e inversos |
| Operación completa | Recuperación owner, techos totales, cuotas/políticas integrales y revisión de programa/upgrade/auditoría |
| Worker automático | No recorre issuances; la integración llama `/reconcile` explícitamente |
| Solana mainnet | No configurada ni habilitada en este repositorio |

**Nivel:** piloto experimental de emisión+ATA y pasarela x402 con evidencia histórica Devnet; rampa y CCTP no completados. `x402.available` y `facilitatorAdvertisesExactV2` reflejan el anuncio exact v2/SVM del plugin y `supportedHref` enlaza el proxy. El anuncio no acredita por sí solo una liquidación nueva. No confundir ACTIVE estructural del inspector con FINALIZED del recurso ni con todas las capacidades de producto habilitadas.

## 10. Relayer y x402: configuración transversal

Fuente: [testnet](../deploy/relayer/config/config.json), [mainnet](../deploy/relayer/config/config.mainnet.json), [Solana](../deploy/relayer/config/config.solana-devnet.example.json), [cliente](../src/modules/relayer/client.ts).

| Entorno | Relayers declarados | Firmantes y estado de plantilla | Plugin |
| --- | --- | --- | --- |
| Base testnet | Fuji, Monad testnet, Stellar testnet | `local-signer` compartido, `paused:false` | `x402` |
| Mainnet separado | Avalanche mainnet, Stellar mainnet | `evm-mainnet-signer` y `stellar-mainnet-signer`, ambos relayers pausados | `x402-mainnet` |
| Ejemplo piloto | Solana devnet | `solana-devnet-signer`, relayer pausado | No declara plugin x402 propio |

En testnet el plugin lista USDC Fuji y USDC Monad. Para `stellar:testnet` lista **`native` y `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`**, que **no coincide con el SAC USDC `CBIEL...` del riel CCTP**. Por eso la presencia de Stellar en `/supported` no acredita x402 USDC testnet. En mainnet la plantilla sí lista USDC C-Chain y SAC USDC `CCW67...` público. Aun así se requieren anuncio y pruebas del plugin exacto desplegado.

La API ofrece diagnóstico `/v1/relayer/status` y, para el tenant piloto testnet, `/v1/solana/x402/supported`, `/verify` y `/settle` como proxy del plugin Solana. No implementa la entrega general de un recurso comercial detrás de un 402. El puerto `PaymentRail` menciona x402 Stellar como fase futura. El facilitador externo puede ofrecer más que lo integrado en este backend; no asumir paridad.

Políticas mainnet de plantilla: mínimo EVM **0,5 AVAX**, gas cap **100 gwei**, estimación/EIP-1559; Stellar **10 XLM** de mínimo y pago por relayer. Están configuradas, sin afirmar saldo real. La plantilla no tiene una allowlist EVM completa de receptores verificados. El runbook describe una operación histórica con relayer compartido; es diferente de la plantilla de firmantes separados y pausados. No se verifica aquí cuál corre hoy.

Con almacenamiento `in-memory`, reiniciar el relayer pierde su historial aunque Redis sirva colas; `REPOSITORY_STORAGE_TYPE=redis` es una selección explícita para conservar estado y requiere clave de cifrado/configuración. Cambiar JSON con Redis persistente no garantiza recarga: revisar inicialización y `RESET_STORAGE_ON_START` con el runbook, sin resets automáticos.

## 11. Controles por entorno y activación de funciones

### Requisitos mainnet del código

`env.ts` exige base propia, claves propias, URL/key de relayer, IDs Avalanche/Stellar, router principal, RPC/Horizon y cuenta G para simulación. Comprueba separación de testnet en claves, DB, IDs, RPC y direcciones/secretos cuando corresponde. Prohíbe clave payer dev, firma local Stellar y mock QR; mint debe enviarse por relayer.

| Función | Datos que la habilitan |
| --- | --- |
| Quote CCTP | RPC/Horizon + Iris del entorno y ruta activa |
| Nuevos pagos mainnet | `MAINNET_TRANSACTIONS_ENABLED=true`; firma de payer y dependencias del modo |
| Burn gasless | Router de origen + relayer EVM autenticado disponible |
| Emisión cuenta EVM | Factory; mainnet exige además EntryPoint configurado; despliegue necesita relayer |
| Pago account | RouterV2 + factory/provider + cuenta ACTIVE propia + relayer |
| Emisión cuenta Stellar | Factory del entorno y submitter para desplegar |
| Vault EVM/Stellar | Dirección de vault + submitter de esa red + operador correcto, límites y saldo |
| x402 diagnóstico | ID de plugin efectivo, vacío por defecto en mainnet |
| Monitor push | URL web + secreto correspondiente al entorno |
| Piloto Solana | Tenant testnet permitido + cinco variables principales de RPC/relayer |

Mainnet en solo lectura conserva cotización/consultas y rechaza nuevas creaciones transaccionales; tampoco construye submitters/vaults operativos en el contexto. No asumir que apagar el flag deja intacta la capacidad de conciliar por API todos los recursos: comprobar el runbook y la estrategia de recuperación de operaciones pendientes.

`/ready?mode=transactional` permite evaluar dependencias antes de habilitar. Comprueba redes/tipos/pausa/firmante y worker local; no demuestra roles onchain ni Solana ni funcionamiento de proveedor bancario. Los preflights mainnet preparan/leen: no hacen broadcast y los subcomandos deploy permanecen bloqueados.

## 12. Redes de servicio, publicación y almacenamiento

Además de las blockchains, hay redes HTTP/Docker/Cloud Run. Son parte de la configuración TilcAI y tienen su propio nivel de realización.

### Compose en un host

```mermaid
flowchart LR
  U[Cliente HTTPS] --> Edge[Proxy / Cloudflare]
  Edge --> API[API 8787 + worker]
  API --> R[Relayer 8080]
  R --> Redis[Redis 6379]
  API --> Chain[RPC / Horizon / Iris / FX / bancos]
  R --> Chain
  R -->|webhook firmado| API
  API --> DB[(SQLite en volumen)]
```

| Definición | Exposición / transporte | Datos / aislamiento | Estado |
| --- | --- | --- | --- |
| `deploy/docker-compose.yml` | API host loopback 8787 y relayer loopback 8080; DNS interno `relayer`, `redis`, `tilcai` | Volúmenes `tilcai-data`, `redis-data`; bridge implícito de Compose | Implementado como plantilla |
| `deploy/server/compose.yml` | Mismos puertos loopback; API por tag y relayer por digest; healthchecks de modo Baneco live | Volúmenes y logging/pids/reinicio | Configuración de servidor versionada; no inspeccionada en host |
| `deploy/docker-compose.mainnet.yml` | API por defecto 18787; bindings loopback, puente `172.17.0.1` y dirección Tailscale configurable; relayer propio opcional en 18080 | Proyecto/volumen mainnet propio; `host.docker.internal` puede conectar relayer compartido | Plantilla; bindings deben cotejarse con host |
| Perfil `relayer` mainnet | DNS interno `relayer-mainnet` y `redis-mainnet` | Firmantes y Redis separados; configuración pausada | Opcional, no activado por existir |

No hay secciones explícitas `networks:` con segmentación adicional en estos Compose: usan la red por defecto de cada proyecto. Redis no publica puerto al host en los ejemplos. La API usa SQLite, no Redis como base financiera; el relayer usa Redis para colas/estado según modo.

### Proxy y Cloudflare locales

Los archivos de `deploy/server/nginx/` y `cloudflared.service` eran **locales no seguidos por Git** al iniciar esta revisión; se conservan y documentan sin afirmar despliegue:

| Pieza | Características |
| --- | --- |
| Cloudflare Tunnel | Servicio systemd `cloudflared`, token en archivo externo, métricas loopback 20241 y usuario dedicado |
| Origen local Nginx | `127.0.0.1:8880` para `api.tilcai.com`; TLS de usuario termina en edge según esta variante |
| Proxy API | Upstream `127.0.0.1:8787`, normalización de forwarding headers, caché/buffering desactivados y soporte SSE |
| Plantilla HTTPS origen | HTTP 80 redirige a 443; certificados Let’s Encrypt externos; TLS 1.2/1.3 y real-IP Cloudflare a configurar |
| Logging | Ruta sin query strings ni Bearer; estado y latencia upstream |

Los dos modelos de origen (túnel local y TLS público) son alternativas configurables; tener ambos archivos no implica ambos listeners instalados. El proxy actual reenvía `location /`, no una whitelist de rutas del piloto. Los informes previos de un vhost dev no equivalen a un archivo `api-dev` incluido en este árbol. No se inspeccionó DNS, certificado, túnel o firewall del servidor.

### Cloud Run y escritor único

Las plantillas de `deploy/cloud-run/` fijan min/max de **una instancia por revisión** y CPU continua. API/worker usa volumen local efímero con réplica Litestream opcional a almacenamiento de objetos; el relayer propone Redis sidecar sin persistencia. IAM/URLs públicas se describen en el runbook y la app mantiene Bearer propio.

**Limitación implementada/documentada:** distintas revisiones pueden solaparse como escritoras aunque cada una tenga maxScale 1. Litestream replica, pero no coordina múltiples escritores ni crea una DB compartida. [N-07](../deploy/CLOUD_RUN_SINGLE_WRITER.md) contiene análisis/protocolo de staging y pendientes; esta tarea no lo ejecuta ni cierra.

El entrypoint de réplica utiliza `DATABASE_PATH`, mientras la aplicación mainnet selecciona `DATABASE_PATH_MAINNET`. Antes de considerar backup mainnet configurado hay que comprobar que Litestream cubre el **archivo realmente activo**. La existencia de `LITESTREAM_REPLICA_URL` por sí sola no lo demuestra. No se modificó esta configuración durante la documentación.

### CI, conectividad externa y secretos

El pipeline actual ejecuta validaciones y construye/verifica imagen, pero los pasos de publicación y despliegue están **deshabilitados**. Un push de documentación no activa despliegue. Las conexiones a RPC, Iris, fuentes FX y bancos se configuran por entorno y credenciales; sus URLs de ejemplo no acreditan accesibilidad ni acuerdo comercial. Las API keys del backend, del relayer y los secretos de webhook son credenciales distintas; no se publican valores.

## 13. Redes bancarias y FX: capacidades no blockchain

| Proveedor/capa | Características | Realización acreditada localmente/documentada |
| --- | --- | --- |
| Banco Económico (`baneco`) | QR BOB, auth/cifrado AES requerido, estado y cancelación; principal por defecto | Adaptador implementado; guía registra emisión/consulta/cancelación sandbox; no infiere cobro real completo |
| Red Enlace ATC Simple | OAuth client credentials, generación/verificación QR y webhook | Adaptador implementado; misma limitación de prueba bancaria |
| Red Enlace ATC MLD | Variante de proveedor con paths propios, comparte OAuth/callback | Implementado; no hay cancelación equivalente a Baneco |
| Vendis mock | Login/token, QR/PNG, simulación y callback | Implementado sin banco ni dinero; reemplaza proveedores live al habilitarse |
| FX Bolivia P2P + USDC/USDT + fallbacks | Tasas direccionales, antigüedad, caché/cooldown y cálculo entero | Referencias indicativas implementadas, sin orden de cambio ni ejecución bancaria |

`TILCAI_ENV` **no selecciona automáticamente el sandbox de cada banco**. Baneco tiene por defecto URL de producción en el esquema y ATC una URL sandbox: revisar configuración concreta antes de atribuir un entorno bancario. QR live y testnet blockchain pueden coexistir porque son capas independientes. El flag de transacciones mainnet no es un interruptor general de cobros bancarios o FX.

## 14. Evidencia y pendientes por capacidad

| Área | Evidencia disponible | Qué comprobar para ampliar el nivel |
| --- | --- | --- |
| Registro y selección | `config-networks`, `crosschain-monad`, compatibilidad Stellar | Configuración efectiva, red de RPC y alineación de IDs relayer |
| CCTP Fuji→Stellar | README, integraciones condicionadas y unitarios | Nueva ejecución si se necesita acreditar disponibilidad actual |
| CCTP mainnet | Router/tx y dos pagos en runbook | Código/roles/estado actual y operación de la instancia concreta |
| Cuentas EVM/Stellar | Contratos, providers, pruebas y verificaciones históricas | Actas mainnet, owner/firmas reales y flujos pendientes de delegación |
| Vault | Tests de contrato/servicio, reservas y evidencia; laboratorio TTL | Roles/saldo/límites por despliegue, restore/backup e integración comercial |
| Solana | Tests offline, journals de emisión Devnet y guía con settlement x402 desde Squads | Rampa, CCTP, ampliación del flujo comercial y políticas/recuperación |
| x402 | Catálogos plugin y comprobaciones `/supported` | Asset exacto, versión/fork, verify/settle y entrega del recurso con protección replay |
| Operación | Compose/Cloud Run, scripts y análisis N-07 | Estado host, prueba de restauración y topología sin escritores simultáneos |

Las comprobaciones para redactar estos documentos son inventario, lectura de código y referencias, cobertura de endpoints/enlaces, registro Fastify con SQLite en memoria y revisión del diff. No se ejecutaron nuevos pagos, despliegues, cobros bancarios ni cambios de red. Las pruebas históricas se presentan con su alcance y no como tests recién repetidos.
