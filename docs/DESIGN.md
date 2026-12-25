# Diseño de la interfaz

## Dónde está cada cosa

- **La app publicada** manda en lo que existe hoy: `src/design-system/` (tokens y piezas), `src/styles/`, `src/components/` y `src/features/design/`.
- **El laboratorio visual** es un repositorio aparte, BeatGaler Studio: allí se prueban y aprueban las piezas nuevas antes de traerlas. Su «MASTER» es un taller de componentes; no tiene nada que ver con el MASTER técnico de Telegram.
- Las guías de oficio para diseñar están en `.agents/skills/` (ver su `README.md`): `apple-design`, `emil-design-eng` y `mobile-native` para interfaz; `animate`, `animation-performance` y `review-animations` para movimiento; `prototype` para comparar variantes.

## Dónde se cambia algo

- **Un color, un radio, una altura, la letra o una curva de movimiento:** `src/design-system/tokens.css` (`--bg-*`; el tema claro solo cambia los valores, al final del archivo).
- **Quién va encima de quién:** las capas `--bg-z-*` del mismo archivo, de abajo arriba. Dentro de una pieza basta de 0 a 3.
- **Un ancho de pantalla:** `src/design-system/screens.ts`. El CSS no puede leerlo en `@media`: ahí se escribe el mismo número. Si la pantalla es un teléfono lo decide solo `src/lib/phone.ts` (`:root[data-phone]` en los estilos).
- **Un botón, un campo, un menú, una fila o una ventana:** `src/design-system/system.css` (`.bg-btn`…) y su componente en `src/design-system/components.tsx`.
- **Lo propio de un componente:** su CSS, a su lado, importado solo por él. Si dos lo necesitan, uno es el dueño y el otro usa el componente. Si una regla debe ganar a la de otro archivo, lo dice con su selector, nunca por el orden de carga.

`tests/node/styles.test.mjs` lo comprueba.

## Cómo se trabaja

1. La decisión de aspecto es del propietario. Lo que no se ha visto aprobado no está aprobado.
2. Si hay una pieza aprobada, se porta tal cual (código y assets), no se rehace de memoria; se compara con su captura antes de enseñarla.
3. Proponer → mostrar funcionando → probar → documentar.
4. Los cambios no alteran Landing, Gallery virtualizada, BeatCards, Tag Bar ni Playbar salvo que el encargo lo pida.
5. Se comprueba en un navegador real, con teclado, foco, popovers y `prefers-reduced-motion`; lo no probado se dice.
6. La Web visible dice «Galer Cloud», nunca el nombre del proveedor de archivos.
7. No se publican fuentes, portadas, logos ni marcas de terceros sin derecho a hacerlo.
