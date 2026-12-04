# TilcAI Solana Devnet para Willfolks

La edición Solana de Willfolks para Dev3pack es el primer consumidor previsto. El piloto usa una
cuenta Squads v4 controlada por la wallet del usuario y una cuenta asociada de USDC para depósitos.

## Integración desde Willfolks

El servidor de Willfolks guarda el Bearer de TilcAI y llama a la API con scopes
`accounts:read`, `accounts:write` y `payments`. La app móvil conserva las claves de sus
usuarios. Cada usuario usa una referencia estable en el tenant Willfolks.

1. Consultar `GET /v1/solana/capabilities`. Mostrar compra y cobro según las capacidades anunciadas.
2. Generar una clave Ed25519 de creación por emisión. Llamar a `POST /v1/accounts/solana/issuances`,
   con `Idempotency-Key` y JSON `{ "externalRef": "...", "owner": "...", "createKey": "..." }`.
   Las dos claves públicas van en base58. La respuesta incluye ID, settings PDA, vault PDA,
   ATA USDC, bytes base64 de la transacción legacy, mensaje de aprobación base64 y altura límite.
   Conservar la clave de creación localmente hasta terminar. Una preparación vencida sin intento
   de envío se renueva al repetir el POST con los mismos datos.
3. Firmar los bytes de `ownerMessage` con la wallet dueña usando `signMessage`. Firmar la transacción
   devuelta con la clave de creación, conservando vacío el slot de firma del sponsor. Enviar
   `{ "transaction": "<transacción firmada en base64>", "ownerSignature": "<firma en base64>" }`
   a `POST /v1/accounts/solana/issuances/:id/submit`. TilcAI conserva la referencia pública antes
   de enviar por el fork y cobra una unidad de cuota del tenant por intento admitido.
4. Consultar `GET /v1/accounts/solana/issuances/:id`. Para `SUBMITTING`, `SUBMITTED` o
   `UNCERTAIN`, llamar a `POST /v1/accounts/solana/issuances/:id/reconcile` con espera progresiva.
   La reconciliación comprueba el recibo finalizado y la identidad onchain. Tratar `FAILED` como
   terminal. Mostrar el ATA para depósitos al llegar a `FINALIZED`. Estas emisiones tienen su
   propio recurso debido al ciclo de firmas diferente de las cuentas EVM y Stellar.
5. Con una emisión finalizada, enviar `{ "issuanceId": "...", "amountBob": "20.00" }` a
   `POST /v1/solana/ramp/preview`. Devuelve una estimación del servicio FX vigente en USDC,
   con fuente, vencimiento, mint y ATA de destino. `collectionAvailable` permanece en false.
   La referencia de FX es indicativa. La orden firme, la reserva, el QR BOB, la verificación
   bancaria y el payout conciliado son necesarios para activar la compra.

## Habilitación

Configurar `SOLANA_DEVNET_PILOT_TENANT`, `SOLANA_DEVNET_RPC_URL`,
`SOLANA_DEVNET_RELAYER_URL`, `SOLANA_DEVNET_RELAYER_API_KEY` y
`SOLANA_DEVNET_RELAYER_ID` en el entorno testnet. Usar transporte privado o HTTPS hasta
el fork. `SOLANA_DEVNET_X402_PLUGIN_ID` activa la comprobación de `/supported`.
El tenant del piloto requiere cuota de cuentas y credencial con los scopes anteriores.
La configuración de emisión pública requiere un camino estable entre el API y el relayer.

El plugin general de BMS (ID `x402`) inicialmente anunciaba EVM y Stellar. El piloto incorpora
ahora un facilitador SVM exact v2 separado con proxy supported/verify/settle y evidencia de
liquidación desde Squads, detallados en «Facilitador x402 Devnet». Capabilities refleja el
anuncio exact v2/SVM del plugin configurado. La rampa BOB y CCTP Solana siguen pendientes.

## Evidencia

La prueba del servidor Fastify con autenticación real, RPC Devnet y fork BMS devolvió la
misma emisión al repetir la preparación, rechazó una firma inválida y finalizó la transacción
`45z2P45hzEyCJfUJVCCm3MBZH1u4rsvMQ4nbsVpCbBLXoMQDVPU6iZh1AhhsdJyTz1zFGUt199Jy1EjVHwjPFVyR`.
El ATA emitido fue `EmGMDTdK12hugjijx8AXW9pFC7rG7PWk5EAbpcJqAY1E`. El saldo USDC sigue fuera
del alcance de esta prueba. Para repetir con una fixture desechable, ejecutar desde el backend
`node --import tsx tools/solana/src/api-devnet-smoke.ts --send-devnet` con la URL y clave del fork
en el entorno. La prueba gasta SOL de Devnet del sponsor.

## Facilitador x402 Devnet

El tenant piloto puede consultar `GET /v1/solana/x402/supported` y enviar los
sobres x402 v2 a `POST /v1/solana/x402/verify` y `POST /v1/solana/x402/settle`.
El plugin acepta USDC Devnet y transacciones legacy, verifica la transferencia
desde Squads y utiliza el fork para patrocinar y enviar. Los reintentos con el
mismo mensaje y requisitos reconcilian la firma registrada.

### Devnet settlement evidence and operation

On 2026-11-27 the pilot verified and settled 0.01 USDC from Squads through
the public API. The transaction finalized as
`2hW6DBj18eVRFZVAWQtVkatXB7Uuf1EN18vJKFELEzN68aX9MEacRrMozZth6CuUsEpFf1iLn2ESNubNPxa8985K`.
Repeating `settle` returned the same signature before and after restarting the
pilot relayer and Redis. The pilot uses a separate relayer and Redis volume with
AOF and `appendfsync always` to preserve settlement records.

On `saul-tilcai-lor`, operate this stack with both Compose files:

```sh
cd /srv/tilcai-dev
docker compose -f compose.yml -f compose.x402.yml ps
docker compose -f compose.yml -f compose.x402.yml up -d
```

The relayer image uses fork revision `5ac08ba5d411d952107a64a86f15dc88944138a3`
and the API uses revision `54a95be9f5d5dd189f09e595b2c0e7c1fad025fc`.
Credentials and signer material are under `/srv/tilcai-dev/secrets` and the
relayer configuration directory on the host. Production remains on its prior
deployment. The BOB collection and payout remain separate unfinished work.
