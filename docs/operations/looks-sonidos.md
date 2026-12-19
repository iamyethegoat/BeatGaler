# Sonidos de «Create profile» (Ola 8)

La Web los pide en `/looks/sounds/` y, si no están, el flujo funciona igual sin sonido.

| Archivo | Momento | Volumen |
|---|---|---|
| `click.mp3` | cada foto que pasa bajo la marca de la ruleta, y al detenerse | bajo |
| `chimes.mp3` + `fireworks.mp3` | juntos, al aparecer tu foto | bajo |
| `beta-hat.mp3` | al aparecer el Beta Hat | bajo |

Los cuatro elegidos por el dueño (19-dic) están fuera del repo (carpeta del proyecto `beatgaler-capturas/ola8-real/sonidos/`),
porque su origen no está claro: algunos venían de un paquete de sonidos de dashboards de Xbox 360. `public/looks/sounds/` está en
`.gitignore`. Para usarlos en un despliegue: copiarlos a `public/looks/sounds/` antes de `scripts/aws/deploy.sh` (el build de la Web
toma la carpeta `public/` del árbol de trabajo). Cuando el origen esté confirmado (o haya sonidos propios), se pueden versionar
quitando la línea de `.gitignore`.
