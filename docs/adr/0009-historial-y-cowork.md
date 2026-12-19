# ADR 0009 · Historial de versiones y Cowork

17 de diciembre de 2026. Decisiones de producto aceptadas (P1–P7). Activación pendiente.

## Estado de un beat

PostgreSQL mantiene el actual en el catálogo. Cada cambio de contenido confirmado archiva el estado saliente completo en la misma transacción. El primer cambio conserva la versión existente, sin inventar autor ni fecha. Los saltos del contador por privacidad, papelera u orden son válidos. Una importación empieza sin pasado. Las copias guardadas quedan fuera.

La instantánea contiene nombre, BPM, tonalidad, etiquetas, puntuación, colores, recorte y el mapa de posiciones. Cada posición referencia un archivo del mismo dueño, generación y beat. El catálogo conserva una sola clave envuelta por archivo. La auditoría identifica al autor del efecto entrante y las posiciones cambiadas. Los bytes siguen fuera del Cloud.

Solo el dueño puede recuperar el pasado de un beat activo. **Decisión del propietario 2026-12-19: el colaborador ve el historial; restaurar solo el dueño.** Con un permiso activo que cubre el beat, el colaborador lista las versiones, ve sus datos y archivos, los escucha y los descarga por rutas de su permiso (`/cowork/:grantId/beats/:beatId/history…`), nunca por las del dueño; cualquier negativa es el mismo 404. Restaurar exige era, época, clave de idempotencia y versión actual. Se valida el conjunto entero y se instala como una edición nueva, incluidas las ausencias. Un nombre ocupado permite reintentar conservando el actual. Un fallo revierte también historial, etiquetas, facetas, revisión y evento. Compartición, carpeta y estadísticas se conservan.

## Colaboración

El dueño invita a un amigo a una carpeta dinámica. **Decisión del propietario 2026-12-19: solo carpetas.** Nunca se comparte un beat suelto: una invitación o un enlace de beat se rechaza (400 `SCOPE_FOLDER_ONLY`) y el menú de un beat ya no ofrece invitar. Los permisos de beat que existieran se siguen leyendo, respondiendo y cerrando. La carpeta compartida sale junto a las del colaborador con la cara de su dueño (su foto de perfil cuando se sirva; hoy, su inicial). La invitación vence a los siete días. Al aceptar, el colaborador puede editar directamente el original, descargar el actual y guardar copia permanente. Los enlaces sirven el resultado confirmado. Solo el dueño restaura, invita, comparte, mueve, borra y gestiona ingresos. **Decisión del propietario 2026-12-19: estrellas personales.** Cada persona puntúa un beat para sí misma y solo ella ve su puntuación: la del dueño sigue en el beat; la de un colaborador va aparte (0094), por su permiso, sin cambiar la del dueño, la versión, el historial ni la auditoría. Su galería mixta ordena lo compartido por sus propias estrellas. Se borran al cerrarse el último permiso activo entre ambos y con la purga del beat; la copia de seguridad las lleva, y la postura de un restore, que cierra los permisos, las borra. La ruptura de amistad cierra el permiso definitivamente. Una nueva amistad requiere otra invitación.

El actor procede de la sesión y el dueño del permiso validado. Una puerta genérica por sí sola nunca autoriza edición. La operación delegada identifica transferencia REPLACE, actor, permiso, versión y destino originales. Una escritura con versión obsoleta falla sin mezclar ediciones.

## Planes y despliegue

Free, Producer y Studio conservan todas las versiones y admiten colaboraciones ilimitadas. Bajar de plan conserva lo existente. Siguen vigentes los límites de altas, copias y PROJECT del dueño. No hay barrido de historial por plan.

Las banderas `BEATGALER_HISTORY_ENABLED` y `BEATGALER_COWORK_ENABLED` parten apagadas. Antes de habilitar, completar S4–S9, verificar purga entre usuarios, recuperación, lectores privados y autorización, inventariar puertas COWORK antiguas y reiniciar lectores de semillas. Una referencia histórica protege incluso archivos retirados hace más de 35 días. El backup SQL por sí solo no recupera los bytes.
