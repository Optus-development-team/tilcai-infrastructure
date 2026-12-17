# Onramp BOB → USDC (INF-12)

Compra de USDC con bolivianos: el cliente de un tenant paga un QR bancario y recibe USDC desde **el vault EVM propio
del tenant**. Entrega **código con la función apagada** (`ONRAMP_ENABLED=false`): fusionarlo no cambia lo que hace hoy
la instancia. La prueba con dinero real es de INF-09 / INF-10 / OP-E2E-01, no de este módulo.

## Flujo

```
POST /v1/onramp/quotes   cotización firme: vault propio (id+versión+dirección), destino, BOB2 → USDC6, bruto/comisión/neto,
                         tasa con fuente y hora de observación, vigencia (ONRAMP_QUOTE_TTL_SECONDS, nunca más que la tasa)
POST /v1/onramp/orders   1) reserva de USDC (tabla de la orden) → 2) QR de un solo uso por exactamente los BOB cotizados
GET  /v1/onramp/orders/:id
worker                   3) pregunta al proveedor (autenticado, nunca el callback) → pago verificado o revisión
                         4) pago verificado → un solo payout del vault, con la identidad que nombró la cotización
```

La reserva va **antes** del QR: no existe un QR por un monto que el vault no podría pagar. Esa reserva cuenta contra el
saldo y el límite diario del vault físico (`VaultDeps.heldElsewhere`), así que ni otra orden ni un pago directo pueden
vender el mismo USDC; al crearse el payout, la reserva de la orden pasa a ser la del payout y deja de contarse dos veces.
Ese traspaso solo lo hace la entrega de la propia orden (`create(…, { orderId })`, interno: ninguna ruta lo recibe) y el
vault lo valida dentro de su transacción de admisión: la orden debe estar `VERIFIED` y retener, con el mismo tenant, vault,
monto, referencia y clave `onramp:<orderId>`. Un payout directo nunca excluye una reserva, no puede reutilizar la
referencia de una orden que retiene ni usar el espacio de claves `onramp:`.

## Decisiones

| Decisión | Por qué |
| --- | --- |
| Importes enteros: BOB en centavos, USDC en átomos; el precio sale de `FxService` (redondeo hacia abajo) | Sin flotantes ni paridades fijas. |
| Comisión de servicio `ONRAMP_FEE_BPS`, 0 por omisión; `CEIL_BPS` como Core | Optipagos paga 0 salvo comisión comercial acordada expresamente. Es global: una comisión por tenant es otra decisión. |
| Orden y reserva atómicas; clave de idempotencia, referencia comercial y cotización únicas | Reintentar nunca duplica la reserva, el QR ni el payout. |
| Payout con clave estable `onramp:<orderId>` y `externalRef` = referencia comercial de la orden | Un único payout ligado a la orden; tras una caída, el reintento encuentra el mismo. |
| Pago exacto o revisión: parcial, exceso, tardío, anterior a la cotización, otra moneda, otro beneficiario, referencia bancaria repetida → `REVIEW` | Devolver dinero de más o de menos no se decide con una suposición. En revisión la reserva se conserva: puede haber entrado dinero. |
| La evidencia no se completa: si el proveedor no informa importe, moneda, referencia bancaria, beneficiario o una hora legible, es `REVIEW` | `QrCollectionService.refresh` rellena con los datos del QR lo que el banco no dijo; la orden lee el proveedor directamente (`QrFiatCollector.check`) y no lo hace. |
| El pago debe seguir confirmado, y ser el mismo, al entregar | Un pago revertido o retirado entre la verificación y el payout pasa a `REVIEW` (`PAYMENT_NOT_CONFIRMED`). Antes de crear el payout se aplica de nuevo el mismo juicio (importe, moneda, beneficiario, referencia, hora) y se compara con la evidencia guardada: un dato ausente o distinto es `REVIEW` (`EVIDENCE_UNAVAILABLE`, `EVIDENCE_CHANGED`…), con la reserva intacta y sin payout. |
| Vence tras la gracia del QR (60 s después del fin que dice el proveedor) | Baneco solo acepta fecha de vencimiento: el QR puede pagarse después de la cotización; esos pagos son `LATE_PAYMENT`, no se pierden de vista. |
| Entrega por la identidad congelada de la cotización | Rotar el vault después de cotizar no mueve el payout; una cotización contra un vault rotado no se honra (`VAULT_IDENTITY_MISMATCH`). |
| `ONRAMP_AUTO_DELIVERY=false` por omisión | Un pago verificado espera, visible (obligación `DELIVER`), y no se envía nada. |

## Estados

`status`: `AWAITING_PAYMENT` · `REVIEW` · `CLOSED` (sin pago, reserva liberada) · `DELIVERY_PENDING` (pagada, aún sin
payout) · `DELIVERING` · `DELIVERED` (solo con el payout `SETTLED`, es decir USDC confirmado) · `DELIVERY_FAILED`.
`obligation` es la de Core (`onrampObligation`): `AWAIT_PAYMENT` · `REVIEW` · `DELIVER` · `DELIVERED` ·
`RESOLVE_DELIVERY_OR_REFUND` · `NONE`.

## Qué no hace

- **Reembolsos.** Una orden que cobró bolivianos y no puede entregar queda visible (`REVIEW` o
  `RESOLVE_DELIVERY_OR_REFUND`) y conserva su reserva. Liberarla por reembolso verificado necesita un adaptador de
  reembolsos: es INF-03b (#18).
- **Pruebas con un proveedor real.** El código de Baneco y de ATC no lee hoy la moneda ni la cuenta acreditada del pago, y
  no se probó un pago de punta a punta en sus sandbox (`docs/qr-providers.md`), así que no se sabe si sus respuestas las
  traen. Hasta que una prueba de contrato las lea, **toda orden real termina en `REVIEW` con `EVIDENCE_UNAVAILABLE`** y la
  compra automática sigue sin poder activarse: es el comportamiento pedido, no un fallo.
  El proveedor `mock` tampoco sirve (no informa referencia bancaria ni cuenta).
- **Callback del proveedor.** El worker consulta por sondeo cada `WORKER_POLL_MS`; el callback del QR sigue siendo solo
  una pista del gateway y no acelera esta cola.
- **Autorización por tenant** más allá del scope `payments` de Core y del aislamiento por credencial (INF-02).
- **Límites por usuario** (tope acumulado de INF-05), comisiones por tenant, varias monedas o varios activos.

## Banderas

| Variable | Defecto | Efecto |
| --- | --- | --- |
| `ONRAMP_ENABLED` | `false` | Apagada: las rutas responden 503 y no se reserva ni cobra nada. Necesita `VAULT_REGISTRY_ROUTING` y una política de vault abierta para el tenant. |
| `ONRAMP_AUTO_DELIVERY` | `false` | Encendida: el worker crea el payout al verificar el pago. |
| `ONRAMP_FEE_BPS` | `0` | Comisión de servicio en puntos básicos. |
| `ONRAMP_QUOTE_TTL_SECONDS` | `600` | Vigencia máxima de una cotización (300–3600). |
