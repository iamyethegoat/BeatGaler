# BeatGaler — instrucciones para agentes

Las reglas de trabajo, seguridad e invariantes están en `CLAUDE.md`. El mapa del proyecto, en `README.md` y `docs/ARQUITECTURA.md`.

Para cambios de interfaz, componentes, animaciones o físicas, leer antes `docs/DESIGN.md` y aplicar las skills que indica. **No desplegar a producción sin autorización.**

## Pruebas

Lo que más se olvida:

- Ejecutar desde un **worktree limpio** y con entorno vacío (`env -i`); el checkout principal tiene credenciales que algunos módulos leen por ruta fija.
- Por cambio, repetir solo lo afectado: `tsc --noEmit`, `vitest run <archivo>`, `node scripts/run-cloud-tests.mjs`, `node scripts/catalog-check.cjs unit`. Las pruebas con PostgreSQL (`--integration`, `catalog-check.cjs integration`) y el recorrido completo en Chrome (`npm run test:recorrido`) corren en el CI de cada subida.
- Antes de cerrar: `npx knip` sobre lo tocado (código sin uso). Una prueba impide ciclos y archivos huérfanos en `src/`.
- Una prueba nueva mide comportamiento, no texto fuente. No se desactiva ni se relaja una prueba para que pase.
- Lo que cambia en pantalla se comprueba además en un navegador real con `node scripts/prueba-manual.cjs` (todo falso, nada sale del PC) y sus sondas en `scripts/prueba-manual/` (`sonda-movil`, `sonda-publisher`, `sonda-invitado`). Guía: `docs/operations/PRUEBA-MANUAL.md`.
- Decir siempre qué quedó sin verificar: dobles de prueba no son proveedor real, y Chrome emulando un teléfono no es un teléfono.

## Publisher (YouTube)

Vive en `src/features/publishing/`. Existe solo en las compilaciones que llevan `VITE_YOUTUBE_OAUTH_CLIENT_ID` (`publisherSwitch.ts`); la de producción la lleva (`scripts/aws/deploy.sh` se detiene si falta).

- **Nada sale del navegador hasta que el usuario pulsa publicar.** El único punto de salida es `publishQueue.publish()`.
- **El permiso de Google no llega nunca a los servidores de BeatGaler** ni se guarda: vive en la memoria de la pestaña (`youtubeAccess.ts`). Del canal solo se recuerda, en el navegador, id, nombre y avatar (`rememberedChannel.ts`).
- El servidor solo decide **cuántos** vídeos permite el plan (`publishPermits.ts` ↔ `/catalog/v1/publisher/permits`) y guarda los presets de texto. No recibe vídeo, audio ni datos de Google.
- Capas separadas: plan de publicación (`publishPlan.ts`, sin interfaz), cola (`publishQueue.ts`), motor de vídeo en un Worker (`stillVideoEngine.ts`), subida reanudable (`youtubeUpload.ts`) y presentación (`ui/PublisherV3.tsx`, sin lógica). La lógica nueva va en su capa, no en la presentación.
- Reintentar no repite trabajo: un vídeo ya generado no se regenera, una subida empezada continúa y un beat publicado no se envía dos veces.
- En pantallas de teléfono no se abre: avisa de que está disponible en un ordenador.
- El diseño se aprueba en BeatGaler Studio, que importa estas piezas en vez de copiarlas.
