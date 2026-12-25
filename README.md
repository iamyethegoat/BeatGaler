# BeatGaler

Aplicación Web (`beatgaler.com`) para que un productor guarde, organice, escuche, comparta y venda sus beats: metadatos, tags, portadas, proyectos, perfiles públicos y planes de pago.

## Las tres piezas y quién guarda cada dato

| Pieza | Código | Qué hace |
| --- | --- | --- |
| **Web** | `src/` | La interfaz en el navegador (Vite + React) |
| **Cloud** | `cloud-server/server.js` | La API (Node + Express): cuentas, planes, catálogo, compartir, social, tienda |
| **Worker** | `cloud-server/catalog-worker.js` | Verifica y confirma subidas y hace las purgas. Sin él las subidas no terminan |

**PostgreSQL** guarda cuentas, catálogo, permisos, operaciones y pedidos. **Telegram** guarda solo los bytes, cifrados (en pantalla: «Galer Cloud»), y ningún byte pasa por el Cloud. **Polar** cobra los planes; **Stripe** y **PayPal**, la tienda. El navegador solo tiene interfaz y cachés. Más en [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md).

## Arrancar en local

Hace falta Node 22.23 y npm 10.9. Instalar con `npm ci` en la raíz y en `cloud-server/`.

```powershell
node scripts/prueba-manual.cjs                 # app completa con todo falso y una base de usar y tirar
node scripts/local-cloud-pg.cjs --port 4000    # solo el Cloud, con PostgreSQL desechable
npm run dev:web                                # la Web en http://localhost:1420 (proxy al Cloud en el puerto 4000)
```

El primero necesita WSL con PostgreSQL 18 ([guía](docs/operations/PRUEBA-MANUAL.md)); el segundo, un laboratorio PostgreSQL propio ([guía](docs/operations/LOCAL-CLOUD-PG.md)). Nunca el PostgreSQL del puerto 5432.

## Probar

Desde un checkout **limpio** (sin `.env` ni estado local: los runners se niegan) y sin variables heredadas.

```powershell
npm test                                       # Web y Cloud
npm run test:web                               # tipos y todas las pruebas de la Web (Vitest)
npm run test:cloud                             # Cloud y catálogo sin base de datos
node scripts/catalog-check.cjs unit            # una tanda del catálogo (también: integration, con PostgreSQL)
```

Las pruebas con PostgreSQL corren en GitHub Actions (`.github/workflows/`) al subir una rama `local/**` o `main`. Un PASS con dobles no prueba al proveedor real.

## Publicar

Solo desde `main`, con el árbol limpio y ya subido: `bash scripts/aws/deploy.sh` (Git Bash, con sesión de AWS). Construye la Web, empaqueta el Cloud del mismo commit y activa los dos. Pasos, vuelta atrás y banderas: [docs/operations/DEPLOY-AWS.md](docs/operations/DEPLOY-AWS.md).

## Mapa de carpetas

| Carpeta | Contenido |
| --- | --- |
| `src/app`, `src/features/<función>` | Páginas y una carpeta por función |
| `src/components`, `src/design-system`, `src/styles` | Interfaz común |
| `src/share` | Página de un enlace compartido o de una compra |
| `cloud-server/` | Cuentas y cobros (`identity-*`, `account-*`, `billing-*`), arranque |
| `cloud-server/{catalog,store,social,looks}` | Áreas de la API |
| `cloud-server/{migrations,operator,scripts,tests}` | Esquema, herramientas de operador y pruebas del Cloud |
| `tests/` | Pruebas de la Web y de las herramientas |
| `scripts/` | Pruebas, despliegue, copias de seguridad, prueba manual |
| `deploy/` | nginx, unidades y arranque del servidor, copias |
| `public/`, `dev-beats/`, `patches/` | Estáticos, audios de prueba, parches de dependencias |
| `docs/` | Arquitectura, operación, decisiones, glosario, tienda, diseño |
| `BLUEPRINT/` | Reglas de planes y cobro ([BILLING-V1-POLICY.md](BLUEPRINT/BILLING-V1-POLICY.md)) |
| `.agents/skills/` | Guías de diseño para asistentes |

## Quiero tocar…

| Qué | Web | Cloud |
| --- | --- | --- |
| Galería, edición, subida, reproducción | `features/library/catalog` | `catalog/` |
| Cuentas y entrada | `features/auth` | `identity-*`, `account-*` |
| Planes y cobro | `features/billing` | `billing-*`, `plan-definitions.js` |
| Tienda | `features/store`, `src/share` | `store/` |
| Compartir, perfiles, amigos | `features/{sharing,profile,social}` | `catalog/share-*`, `catalog/profiles.js`, `social/` |

Los comentarios del código que citan documentos por fases (`CONTRATO C7.8`, `C12-r4`, `TAREAS §…`, `DISENO-…`) se refieren a documentos ya archivados; los que estaban en el repositorio siguen en el historial: `git show 4d329d6:docs/plans/catalogo-postgresql/CONTRATO.md`.
