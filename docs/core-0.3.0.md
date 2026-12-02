# Core 0.3.0 · dependencia canónica

Dependencia exacta: `tilcai-core: npm:@tilcai/core@0.3.0`. Reemplaza el pin 0.2.0.

- gitHead publicado: `683dfbde05f2f22ef845fed701bc520d0a81ab51`.
- [Publicación oficial](https://github.com/TilcAI/tilcai-core/actions/runs/46979861449).
- [Verificación del paquete descargado del registro](https://github.com/TilcAI/tilcai-core/actions/runs/46980209580).
- SHA-1: `ef6e0c986aac1ec16137ea8406b2b083d1363e68`.
- SHA-512: `hua3+zSCIRyzLNq36xq83Ds5aR8Gi+gVn5gRpLbUoYwCUx4d0WssX2N4y2TQ7o7vY7kHl66OBskYpi6aGet7cw==`.

El workflow oficial descargó el paquete privado, comprobó integridad y probó consumidores
ESM/CJS. Se descargó esa evidencia privada de CI y se añadió el tarball a la caché npm;
`npm ci --ignore-scripts --prefer-offline` instaló los bytes fijados por el lockfile.
No se sustituyó el paquete por un build de fuentes ni se versionaron credenciales.
El CI del fork requiere acceso de lectura al paquete privado; los permisos de otra
organización no se presuponen.

Contrato y cambios reales: [INF-00](inf-00-contrato.md). La API anterior no está disponible.
Los fixtures PROPOSED y las pruebas offline no acreditan un despliegue ni una tarifa aprobada.

Verificación local: Node 24.23.0, 354/354 pruebas unitarias, 5/5 Python y 5/5 evidencia Soroban. Lint, typecheck y diff --check correctos. No se ejecutaron transacciones ni lecturas de una instancia desplegada.
