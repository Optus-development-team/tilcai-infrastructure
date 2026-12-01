# Implementación de la rama: fix/saulchoque-vault-soroban-2026-11-01

> **Documento exclusivo de esta rama. No integrar este archivo en `main`.** Antes de completar un merge o squash, eliminarlo del resultado o excluir este archivo al seleccionar los cambios; revisar el diff final contra `main`. Eliminar el archivo en la rama de destino no elimina su existencia histórica en commits de un merge.

## Qué se implementó y cómo

- **#28:** la recuperación de payouts exige evidencia concordante de receptor e importe. Si falta evidencia o falla RPC, el servicio mantiene incertidumbre y reserva; la búsqueda EVM es acotada y requiere reconciliación con evidencia histórica.
- **#35:** la admisión recalcula pendientes por vault/red dentro de `BEGIN IMMEDIATE`, usando `BigInt`. Inserción y evento se revierten juntos; snapshots de más de 30 segundos o que cruzan día UTC se rechazan. Una revisión durable de transiciones terminales invalida snapshots anteriores a una liberación; la idempotencia se resuelve antes del preflight dentro de la transacción. Pruebas de dos conexiones verifican saldo, cupo diario y los dos intercalados adicionales hallados en revisión.
- **#42:** el despliegue Soroban valida importes y direcciones con parser Python y aritmética decimal exacta; un manifiesto durable registra cada operación y obliga a reconciliar una ejecución interrumpida.

- **#32:** se completó el experimento técnico en Core/RPC locales de protocolo 26: frontera TTL, archivo, restore, renovación y reinicio. No se reprodujo doble pago; IDs nuevos de control pagaron. Se preservó el contrato productivo. La matriz y los resultados XDR están en `docs/soroban-ttl-results-2026-11-02.md` y su carpeta de evidencia.

## Validación y pendientes

Validación del 2 de noviembre: 215 tests unitarios TypeScript, typecheck, 5 tests Python, 12 Rust y 5 de evidencia offline. El snapshot no garantiza liquidez futura y las reservas inciertas pueden reducir capacidad conservadoramente. #28/#35/#42 siguen sujetas a revisión. En #32 falta aceptación humana de D-05 y revisión; el experimento técnico está entregado. Solo se desplegaron contratos y usaron fondos sintéticos en el ledger privado de investigación, sin operaciones financieras en redes públicas. La secuencia consolidada del arnés fue comprobada sintácticamente; no hubo segunda corrida completa desde cero.
