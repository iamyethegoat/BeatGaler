# Textos legales de la tienda de beats

**24-dic-2026 · borradores, sin conectar a la Web.** Los ha redactado Claude; no los ha revisado un abogado. Los textos van en inglés, como el resto de la Web.

| Archivo | Qué es | Dónde irá |
|---|---|---|
| [license-v1.en.md](license-v1.en.md) | Contrato entre productor y comprador: una plantilla para las 5 licencias | Hoja de compra, correo y PDF |
| [store-terms.en.md](store-terms.en.md) | Condiciones de quien compra y de quien vende, y textos de las casillas | Página nueva `/store-terms` |
| [copyright.en.md](copyright.en.md) | Aviso, respuesta y reincidentes | Página nueva `/copyright`, en el pie |
| [terms-and-privacy-changes.en.md](terms-and-privacy-changes.en.md) | Cambios a los Términos y la Privacidad actuales | `LegalPage.tsx` |

## Los 12 puntos de §8.4, resueltos

«Fuente» es lo que dice el documento enlazado. Lo demás es decisión nuestra.

| # | Punto | Qué dice el contrato | En qué se apoya |
|---|---|---|---|
| 1 | Exclusiva: ¿licencia o cesión? | Licencia exclusiva. El productor sigue siendo dueño del beat; el comprador, de su canción | Fuente: en EE. UU. transferir derechos exige un escrito firmado por el dueño ([17 USC 204](https://www.law.cornell.edu/uscode/text/17/204)), y una licencia exclusiva cuenta como transferencia ([17 USC 101](https://www.law.cornell.edu/uscode/text/17/101)). Por eso firma también el productor |
| 2 | Ley mexicana | Licencias normales, 10 años. Exclusiva, lo que dure el derecho de autor; 15 años si el productor está en México | Fuente: [LFDA](https://www.diputados.gob.mx/LeyesBiblio/pdf/LFDA.pdf) arts. 30 (por escrito, onerosa y temporal) y 33 (más de 15 años solo por excepción); su [Reglamento](https://www.diputados.gob.mx/LeyesBiblio/regley/Reg_LFDA.pdf), art. 17 (más de 15 años exige causa expresa e inscripción). Deducción: tratamos la exclusiva como transmisión, por prudencia |
| 2b | ¿Vale el clic? | Las dos partes firman por vía electrónica con su nombre legal | Fuente: [Código de Comercio](https://www.diputados.gob.mx/LeyesBiblio/pdf/CCom.pdf) art. 93; en EE. UU., [15 USC 7001](https://www.law.cornell.edu/uscode/text/15/7001) y [MRIS v. AHRN, 4.º Circuito, 2013](https://cases.justia.com/federal/appellate-courts/ca4/12-2102/12-2102-2013-07-17.pdf) |
| 3 | Llegar al tope o al plazo | 30 días para ampliar, renovar o retirar la canción | Más amable que el sector: el contrato de BeatStars que leímos da 5 días hábiles |
| 4 | Licencias anteriores a una exclusiva | Siguen valiendo hasta su fin, sin renovar ni ampliar. El comprador ve cuántas hay antes de pagar | Que siguen valiendo es lo habitual ([Airbit](https://airbit.kayako.com/article/174-licensing-overview)). Mostrar el número y prohibir la renovación es decisión nuestra |
| 5 | Samples | El productor garantiza que no hay nada ajeno sin permiso. Si falla, devuelve el dinero y paga el daño directo hasta un tope | Decisión nuestra; el tope (1 000 US$ o 10 veces el precio) protege a las dos partes |
| 6 | Content ID | Prohibido en las 4 licencias normales. El productor libera los reclamos en 5 días hábiles. En la exclusiva, solo la canción y solo si el sistema lo permite | Fuente: YouTube no admite como referencia contenido con licencia no exclusiva ([ayuda](https://support.google.com/youtube/answer/2605065)) |
| 7 | 50 % de autoría | 50 % de la composición y de su parte editorial. Cada parte registra la suya. El productor no cobra nada de la grabación | Habitual según [Songtrust](https://blog.songtrust.com/music-publishing-tips-beat-selling-and-music-publishing) |
| 8 | Ley y tribunales | Ley del lugar del productor. Se reclama donde vive el reclamado. Primero, 30 días para arreglarlo | Decisión nuestra: evita el campo libre de otras tiendas, que se rellena mal |
| 9 | Menores | 18 años para comprar y vender. Por un menor compra su padre, madre o tutor | Decisión nuestra |
| 10 | Papel de BeatGaler | No vende, no cobra y no es parte del contrato | Coherente con el cobro directo en el Stripe del productor |
| 11 | Definiciones | Stream, venta, video, emisora y concierto, en §2 del contrato. TikTok, Reels y Shorts no gastan el cupo de videoclips | Decisión nuestra |
| 12 | Regalías mecánicas | El precio no las sustituye. Cada autor cobra su parte; si la ley obliga a quien publica, paga la parte del productor a la tarifa legal | Misma idea que el contrato de BeatStars, sin limitarla a EE. UU. y Canadá |

Sobre las tiendas del sector: se comparó la estructura con los contratos citados en la investigación del 19-dic. No se ha copiado su texto. Hoy no se pudieron leer los términos completos de BeatStars ni de Airbit.

## Diferencias con el texto provisional del servidor (`store/licenses.js`, `TERMS_V1`)

1. **Firma del productor.** Al activar las ventas hay que guardar su aceptación: versión, huella, fecha, IP y navegador.
2. **Campos nuevos:** `seller_country`, `term_clause`, `prior_licenses`, `song_count`, `transfer_exception`, `sync_clause`, `upgrade_note`, `seller_signed_at` y `buyer_signed_at`.
3. **Exclusiva:** el resumen no puede decir «perpetual». Dice «As long as copyright lasts» o «15 years» si el productor está en México. Vale para varias canciones.
4. **Licencias anteriores:** contar las que siguen vivas de ese beat y ponerlas en la hoja de compra y en el contrato.
5. **País del comprador:** pedirlo antes de pagar, compararlo con la IP y el país de la tarjeta, y guardar los tres datos con la compra. La lista de países abiertos es configuración, no código. Al empezar:
   - Abiertos: JP, CH, AR, CR, EC, PY.
   - Abiertos con contador de ventas de los últimos 12 meses y aviso a la mitad del límite: US (por estado, 100 000 USD), CA (30 000 CAD), AU (75 000 AUD), NZ (60 000 NZD), ZA (2 300 000 ZAR), NO (50 000 NOK).
   - El resto, cerrado.
   - Los países de los vendedores van en una lista aparte.
6. **Retirada por derechos de autor:** debe parar la venta del beat y poder pausar las descargas de lo ya comprado.

## Si un día se vende también con un revendedor (por ejemplo, Polar)

Sin decidir; depende de su permiso por escrito. Con un revendedor, el comprador compra al revendedor y recibe la licencia del productor. Los textos actuales suponen cobro directo en el Stripe del productor, así que habría que cambiar:

- **Contrato:** el productor pasa a ser quien otorga la licencia, no quien vende. Añadir quién cobra y que un reembolso del revendedor también termina la licencia.
- **Condiciones de la tienda:** §1, A3, A5, B1, B2, B6 y B7.
- **Privacidad:** el revendedor recibe los datos del pago.
- **Pantalla de pago:** el nombre del revendedor junto al del productor.

## Proceso interno de avisos de derechos de autor

1. **Llega un aviso** a support@beatgaler.com, o una denuncia «Copyright» desde la Web. Apuntar fecha y hora.
2. **Comprobar** que trae los puntos de la página pública. Si falta algo, pedirlo el mismo día.
3. **Retirar** en 2 días hábiles como máximo con la herramienta de moderación. Parar la venta.
4. **Avisar** a quien lo subió, con copia del aviso y el número de avisos que lleva.
5. **Si responde** con una contranotificación completa, enviarla a quien reclamó y apuntar la fecha.
6. **Reponer** entre 10 y 14 días hábiles después de recibirla, salvo que quien reclamó demuestre que ha iniciado una acción legal. Si el aviso va por la ley mexicana, a los 15 días hábiles de haberle informado.
7. **Reincidentes:** 1.º aviso, 2.º 30 días sin publicar ni vender, 3.º cierre de cuenta.
8. **Guardar** avisos, respuestas y fechas, también si la cuenta se borra.

Fuentes: [Copyright Office, sección 512](https://www.copyright.gov/512/) y [LFDA](https://www.diputados.gob.mx/LeyesBiblio/pdf/LFDA.pdf) art. 114 Octies. La reforma publicada el 18-dic-2026 entra en vigor a los 180 días y añade el art. 114 Nonies y multas en el 232 Septies.

## Antes de publicar

- Rellenar `{{operator_legal_name}}`, `{{operator_contact_address}}`, `{{agent_postal_address}}`, `{{agent_phone}}`, `{{publication_date}}` y la frase que toque de `{{files_after_deletion}}`. Los datos personales no se escriben en este repositorio: se cargan al desplegar.
- Registrar el agente de derechos de autor ([directorio de la Copyright Office](https://www.copyright.gov/dmca-directory/)) con los mismos datos de la página pública.
- Comprobar que el borrado de cuenta que esté desplegado hace lo que dicen los textos.
