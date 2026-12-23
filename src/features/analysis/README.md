# Análisis de BPM y tonalidad

Propone BPM y tonalidad al añadir un beat. Corre **entero en el navegador** (Worker + WebAssembly): ningún byte pasa por el Cloud.

**Estado (2026-12-23):** conectado a Bulk Upload (`src/features/import/bulk/`), BPM y tonalidad. Lo dudoso (`review`) se deja vacío.

## Uso

```ts
import { suggestBeatFacts } from "../analysis/suggestBeatFacts";

const { bpm, key } = await suggestBeatFacts({ file, fileName, tags: { bpm: metadata.bpm, key: metadata.key }, signal });
// bpm: { value: "140", source: "tags" | "filename" | "audio", review: false, alternatives: ["70"] } | null
```

- Prioridad: etiquetas del archivo → nombre del archivo → audio. Si las etiquetas o el nombre ya lo dicen todo, no se descarga ni ejecuta ningún modelo.
- `value` ya sale normalizado para el catálogo (`cm`, `F#`, `140`).
- `review: true` = mostrarlo como dudoso. `alternatives` = opciones de un clic (mitad/doble, segunda tonalidad).
- No rechaza por un archivo que no se pueda analizar (el campo queda `null`); solo rechaza si se aborta `signal`.
- Se puede llamar para todos los archivos a la vez: el audio se analiza **de uno en uno**.

## Cómo conectarlo en Bulk Upload

1. **No meterlo en `hydrated`** (`src/platform/webImport.ts`): la revisión y el guardado esperan esa promesa y se frenarían. Llamarlo después, por separado, con su propio estado por fila.
2. `file`: para un MP3, el original. Para un WAV, el MASTER ya convertido (`preparedFiles(id)`): evita tener dos WAV decodificados en memoria. `fileName`: siempre el nombre original.
3. `signal`: abortar al quitar la fila o cancelar el lote.
4. Rellenar solo si el campo sigue vacío **y** el usuario no lo ha tocado, aunque lo haya dejado vacío a propósito.
5. **La subida nunca espera al análisis.** Si el beat se guarda antes, aplicar el resultado con un PATCH normal (`expectedVersion`) solo si el campo sigue vacío; ante conflicto, no insistir.
6. Un beat con `review` se puede guardar igual: es un aviso, no un bloqueo.
7. En teléfono, para empezar, solo etiquetas y nombre (`readFilenameHints`): la primera vez con audio se descargan unos 20 MB.

UI mínima: valor con marca de «detected», opción de mitad/doble junto al BPM y un filtro de los que hay que revisar. Seguir `AGENTS.md`.

Pruebas que faltan al conectar: lote mixto, cancelar a mitad, editar mientras analiza, y guardar antes de que termine.

## Modelos

| Archivo | Origen | Licencia |
|---|---|---|
| `beats.onnx`, `mel.onnx` | Beat This! small | MIT |
| `key.onnx` | OpenKeyScan 3 | MIT |

Avisos completos en `models/LICENSES.txt`. Se regeneran con `scripts/analysis/build_models.py`. Beat This! avisa que parte de su material de entrenamiento tiene derechos de autor: riesgo bajo, pero no nulo.

## Decisiones provisionales (ajustar con beats reales)

- **90,5–181 BPM** (`tempo.ts`): 70 se propone como 140. Medido contra el tempo de 135 proyectos: con 85–170 fallaban los beats de 170–180, que salían a la mitad. A cambio, un boom bap a 80 o 90 saldrá al doble; para eso está la mitad. Examen reservado (200 beats con su proyecto, leído una vez): 171 de 187 exactos (91,4 %; 95 %: 87–95 %) donde el audio lleva de verdad el tempo del proyecto; 172 de 200 (86 %) sin descartar los 13 en los que no.
- **Una tonalidad y su relativa cuentan como la misma** (decisión del propietario, 2026-12-23): C y Am tienen las mismas notas. Se guarda la que diga el modelo. Examen reservado (126 loops con tonalidad anotada, leído una vez): 105 aciertos (83,3 %; 95 %: 77–90 %); con el umbral de `review` se rellena el 90 % y acierta el 88 %. En 531 canciones completas de estilos variados: 76,5 %, y 84,5 % rellenando el 80 %. En 63 beats reales con proyecto, la tonalidad elegida es la que mejor encaja con sus notas en 53 (84 %).
- **Umbrales de `review`** (`REVIEW_BELOW`): BPM 0.8, tonalidad 0.6 (sumando su relativa).

```
node scripts/analysis/benchmark.mjs "<carpeta de beats>" --out resultados.csv
```

La verdad sale del nombre de cada archivo o de `--truth verdad.csv` (`file,bpm,key`). Meta: BPM ≥ 95 %, tonalidad ≥ 80 % contando la relativa como acierto.

**Medido hasta hoy, solo con 24 beats sintéticos:** BPM 24/24, tonalidad 22/24. Con la progresión i-VI-III-VII, 15 de 18 menores salieron como su relativa mayor (Cm → D#). Prueba que el código funciona, **no** la precisión con trap real.

## Pendiente

- BPM: los beats de 78–90 salen al doble. El examen reservado de BPM y el de tonalidad ya se leyeron: para confirmar otra mejora hace falta un grupo nuevo.
- Un modelo de tonalidad distinto entra solo si gana al actual en un grupo reservado. No entrenar con audio de usuarios sin permiso expreso.
