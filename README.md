# Memora API

Servidor de [Memora](https://github.com/notNakura/memora-app), la aplicación de tarjetas de memoria con repetición
espaciada del Grupo 8 de Sistemas de Información III (UNERG).

## Tecnologías

Node.js y TypeScript, Express 5, PostgreSQL 17, bcrypt para las contraseñas, tokens JWT firmados (jose), validación
con zod, correo por SMTP (nodemailer) y pruebas con Vitest y Supertest.

## Qué ofrece

- Registro, verificación del correo por código, inicio de sesión y renovación de la sesión.
- Recuperación de la contraseña con un código enviado al correo, pedido por la persona o por el administrador de su
  institución. Al cambiarla se cierran las sesiones anteriores.
- Límite de intentos en el inicio de sesión, el registro, la recuperación de la contraseña y los códigos de ingreso.
- Ingreso a secciones e instituciones por código, según su modo de ingreso (abierto, con aprobación o solo inscritos).
- Registro de instituciones, administración de áreas, usuarios, lista de inscritos (CSV), moderación y bitácora.
- Cuántos estudiantes activos hay por sexo y por grupo de edad (`GET /admin/institutions/:id/student-stats`), solo para el
  administrador de la institución. Un grupo con menos de 5 personas llega sin su cantidad (`null`), y también el siguiente más
  pequeño con los que empaten con él, para que no se pueda deducir restando. La edad se calcula con el día de Venezuela.
- Gestión académica (lapsos, materias, unidades y secciones) y panel del profesor. Cerrar un lapso archiva sus secciones, y sus
  códigos dejan de servir; al reabrirlo siguen archivadas hasta que el administrador las restaure.
- Retiro de un estudiante por el profesor de la sección (`DELETE /institutions/:id/teacher/sections/:id/students/:id`). Su historial
  se conserva y recibe un aviso; su teléfono deja de recibir la sección. Si usa el código otra vez, espera la aprobación.
- Desempeño de un estudiante para su profesor (`GET …/teacher/sections/:id/students/:id`). En cada unidad, `locked` dice si está
  bloqueada en el teléfono del estudiante, contando también los mazos que hizo o agregó, sin decir cuáles son. No llega si la
  institución está suspendida. La regla (`src/sync/locked-units.ts`) es una copia de la del teléfono y debe ir igual.
- Creación, edición y eliminación de mazos y tarjetas, con visibilidad privada, de sección o de institución.
  Al guardar, a las tarjetas de pregunta y de completar se les agregan las opciones que falten para tener cuatro.
  Corregir una tarjeta que ya se preguntó en una evaluación no cambia esa pregunta ni sus notas.
- Mazos propios (`POST /me/decks`, `PATCH` y `DELETE /me/decks/:deckId`, y `POST /me/images` para sus fotos): no tienen materia ni
  institución, así que los crea y repasa cualquier cuenta con el perfil completo, también sin ninguna sección. Solo los ve su autor:
  no se publican, no se asignan, no se reportan y no llevan unidades. Las rutas de una institución nunca los muestran.
  Llegan al teléfono con `GET /sync/pull?personalDecks=true`; sin ese parámetro no viaja nada de ellos, porque la aplicación hasta la
  versión 2 no admite un mazo sin materia y su descarga fallaría entera.
- Tarjetas de imagen con zonas tapadas: una imagen y de 1 a 20 zonas, en proporción a ella y con su texto. Se califican como una sola
  tarjeta; quien quiera repasar cada zona por separado crea una tarjeta por zona con la misma imagen. No llevan opciones, así que no
  salen en evaluaciones ni retos, y no se importan por CSV. Un mazo puede tener hasta 50 imágenes distintas.
- Imágenes de las tarjetas: se suben con `POST /institutions/:id/images` (el archivo es el cuerpo, JPEG o PNG de hasta 1 MB y 2560
  píxeles por lado) y se descargan con `GET /images/:imageId`, solo quien puede ver un mazo que la usa o la tiene en una evaluación.
  Se guardan en PostgreSQL sin la ubicación ni los demás datos ocultos de la foto. Las que ninguna tarjeta usa se borran una vez al
  día, salvo las subidas en las últimas 24 horas.
- Topes por persona, contando todas sus instituciones y sus mazos propios: 200 mazos creados (`409 DECK_QUOTA`) y 100 MB de imágenes
  (`409 IMAGE_QUOTA`). Quien ya los pase conserva y edita lo suyo, pero no agrega más. Al borrar un mazo o una tarjeta de imagen su
  espacio queda libre enseguida. Además, se crean o copian hasta 60 mazos por hora y 300 por día, y se suben hasta 300 imágenes por
  hora y 600 por día (`429`, con `Retry-After`): la aplicación guarda los borradores que no entren y los envía después.
- Catálogo con búsqueda, detalle y copia de los mazos que la persona puede ver.
- Lectura completa, aval de los mazos de estudiantes y asignación de mazos a una sección, con fecha de examen.
- Evaluaciones del profesor sobre un mazo asignado a su sección, con una pregunta de cuatro opciones por tarjeta.
  En el borrador se edita el enunciado y se ordenan, quitan y agregan preguntas.
  Al publicarla llega a los estudiantes de la sección al sincronizar; después se puede editar, cerrar y reabrir.
  Las preguntas dejan de poder cambiarse cuando abre.
- Calificación de los intentos en el servidor a partir de las opciones elegidas. Un intento vale si empezó antes del
  cierre, aunque llegue después, y la nota solo se envía al estudiante si el profesor decidió mostrarla.
  Si la evaluación lo indica, cada acierto cuenta como Bien y cada fallo devuelve la tarjeta a Aprendiendo.
- Qué falló cada persona (`GET /sync/pull?failedQuestions=true`, tabla `failed_question`): las preguntas falladas de sus intentos
  con lo que eligió, solo cuando ya no le queda ningún intento posible en esa evaluación (`src/sync/failed-questions.ts`). Si es
  porque cerró para ella, queda anotado sin que salga en la bitácora de la institución, y desde entonces no se acepta un segundo
  intento que diga haber empezado antes de ese cierre. Sin el parámetro, que la aplicación hasta la versión 2 no envía, nada cambia.
- Tiempo extra o reapertura para un estudiante, con su justificación en la bitácora.
- Notas de una evaluación para su profesor (`GET /institutions/:id/assessments/:id/grades`) y el mismo listado en CSV
  para Excel (`…/grades.csv`). Si hay dos intentos, cuenta el de mayor dominio. También se consultan las de secciones
  archivadas, que se listan con `GET /institutions/:id/assessments?archived=true`.
- Anulación de un intento sin terminar (`DELETE …/assessments/:id/attempts/:attemptId`), para quien perdió el teléfono donde lo
  empezó. Notas muestra cuáles hay y si ya se acabó su tiempo. El intento se borra y queda en la bitácora, que también sirve para
  rechazar lo que envíe después ese teléfono; `/sync/pull` lo informa en `voided_attempt`. El estudiante recibe un aviso.
- Plan de refuerzo de 3 días con las tarjetas falladas cuando no se alcanza el mínimo; al completarlo se habilita el
  segundo intento, si la evaluación lo permite.
- Evaluación diagnóstica de cada mazo, para no repasar desde cero lo que ya se sabe: de 5 a 10 tarjetas con opciones, repartidas entre
  sus unidades. La crea el servidor al guardar o copiar el mazo (y al arrancar, para los anteriores), sin que el autor haga nada, y
  llega en `/sync/pull` a quien puede ver el mazo y nunca lo ha estudiado. Se presenta una sola vez por mazo. Cada acierto deja la
  tarjeta nueva En repaso, con la estabilidad de un primer Bien; las demás quedan como estaban. No tiene nota, plan ni avisos.
  Al corregir, eliminar u ocultar una tarjeta de la muestra se crea otra, y quien ya había empezado termina la suya.
- Reportes de error abiertos y tarjetas problemáticas (8 fallos o más) para el autor del mazo y, solo como consulta, para el
  profesor que lo tiene asignado (`GET /institutions/:id/reports`). Nunca dice quién reportó ni quién falla la tarjeta.
  El autor los cierra al corregir la tarjeta en su mazo o al descartarlos; los de contenido inapropiado los cierra el
  administrador en moderación. Quien reportó recibe un aviso con la respuesta, que cita la tarjeta solo si todavía puede verla.
- Moderación (solo el administrador de la institución): de cada tarjeta reportada, el reverso y el comentario y el día de cada
  reporte, nunca quién lo envió. `GET /admin/institutions/:id/moderation/decks/:deckId` abre en solo lectura un mazo de esa lista, y
  `POST …/moderation/cards/:cardId/keep` mantiene la tarjeta y descarta sus reportes.
- La bitácora dice en `target` a quién o a qué se refiere cada acción (persona, sección, área, materia, unidad, mazo o evaluación).
  El nombre se busca al leerla, solo dentro de la institución, y nunca es el de un mazo privado.
- Avisos de evaluación nueva, por cerrar (un día antes), nota publicada y aval de un mazo, para quien sigue en la sección. Los de
  cierre se crean cuando la persona sincroniza, así que no necesitan ningún proceso programado.
- Insignias: «Unidad dominada», «Siete días» y «Primer reto superado». Se entregan una sola vez al sincronizar y no se quitan. La
  regla está en `docs/05_logica_fsrs.md` de memora-app. Al arrancar, el servidor agrega al catálogo las que falten en la base.
- Sincronización con la copia local del teléfono (`/sync/pull` y `/sync/push`).
  Solo se acepta el progreso en tarjetas que la persona pudo ver; lo estudiado sin conexión antes de perder el mazo cuenta.
  Una tarjeta, un mazo, una opción o una evaluación de otra persona se rechazan con la misma respuesta que si no existieran.
  El estado de cada tarjeta se calcula en el servidor con FSRS a partir de todo su historial de repasos; las reglas de
  `src/sync/fsrs.ts` son una copia de las del teléfono y deben ir iguales.

Cada consulta se limita a la institución activa y al rol de quien la hace, salvo los mazos propios, que se limitan a su autor.

## Cómo ejecutarlo

Necesitas Node.js 22.12 o superior (versiones 22, 24 o 26 en adelante, las que admite Vitest) y Docker.

```bash
npm install
cp .env.example .env   # cambia JWT_SECRET por una cadena larga y aleatoria
npm run db:up          # PostgreSQL en el puerto 5434
npm run dev            # servidor en http://localhost:3000
```

La base de datos se crea con `db/schema.sql`, que incluye datos de ejemplo.

## Dirección pública y enlace de invitación

| Variable | Qué es | Ejemplo |
|---|---|---|
| `PUBLIC_URL` | Dirección con la que los teléfonos llegan al servidor, con su puerto si lo tiene y sin nada después | `https://servidor.ejemplo:10000` |
| `SUPPORT_EMAIL` | Correo que nombran los mensajes de cuenta desactivada y de institución suspendida (opcional, hasta 60 caracteres) | `ayuda@example.com` |

- El enlace y el QR para entrar a una sección son `PUBLIC_URL/u/CODIGO`. La aplicación solo acepta los del servidor con el que
  se compiló, así que `PUBLIC_URL` debe ser igual a su `EXPO_PUBLIC_API_URL`.
- En desarrollo, sin `PUBLIC_URL`, se usa `http://localhost:PORT`. Para probar con un teléfono pon la IP de tu computadora:
  `PUBLIC_URL=http://192.168.1.10:3000`. En producción es obligatoria y tiene que ser https: sin ella la API no arranca.
- `GET /u/CODIGO` es una página pública con el código y el botón «Abrir en Memora» (`memora://u/CODIGO`). Es igual exista o no
  el código, no consulta la base de datos y no carga nada de otros sitios.
- Si la dirección cambia, los enlaces y QR ya repartidos dejan de servir, y la aplicación se compila de nuevo con la nueva. El
  código sigue siendo el mismo.
- Sin `SUPPORT_EMAIL`, los mensajes piden comunicarse con el equipo de Memora y no nombran ningún correo.

## Correo

Los códigos de verificación y de cambio de contraseña se envían por SMTP. La cuenta se configura solo con variables de
entorno:

| Variable | Qué es | Ejemplo |
|---|---|---|
| `SMTP_HOST` | Servidor de correo | `smtp.gmail.com` |
| `SMTP_PORT` | Puerto | `465` |
| `SMTP_SECURITY` | `tls` (cifrado desde el inicio, puerto 465) o `starttls` (puerto 587) | `tls` |
| `SMTP_USER` | Usuario de la cuenta | `cuenta@gmail.com` |
| `SMTP_PASSWORD` | Contraseña de la cuenta | — |
| `MAIL_FROM` | Remitente que ve la persona | `"Memora <cuenta@gmail.com>"` |

- **En desarrollo**, sin ninguna de ellas, los códigos se muestran en la consola del servidor.
- **En producción** define `NODE_ENV=production`: la API no arranca si falta alguna (ni sin `PUBLIC_URL`), y los códigos nunca salen por la
  consola ni por los registros. **Si olvidas `NODE_ENV`** (o copias el `development` de `.env.example`) y tampoco defines
  las variables del correo, la API arranca igual, nadie recibe correos y los códigos quedan escritos en la consola.

Para usar una cuenta de Gmail:

1. Activa la verificación en dos pasos de la cuenta de Google.
2. Crea una contraseña de aplicación en <https://myaccount.google.com/apppasswords>.
3. Pon esa contraseña de 16 letras, sin espacios, en `SMTP_PASSWORD`. La contraseña normal de la cuenta no sirve.
4. Usa los valores de ejemplo de la tabla, con la misma dirección en `SMTP_USER` y en `MAIL_FROM`.

Gmail limita cuántos correos puede enviar una cuenta al día.

El servidor responde a la aplicación sin esperar al correo, para que ni la respuesta ni su duración revelen si una cuenta
existe. Si el envío falla queda en el registro, por ejemplo `Email not sent (verification code, user 12): EAUTH 535`
(usuario o contraseña del correo incorrectos), y la persona puede pedir otro código al minuto.

## Publicar

La API publicada corre en contenedores aparte de los de desarrollo (`deploy/compose.yml`): la API y su propia base. Solo
escuchan en el servidor; el https lo pone [Tailscale Funnel](https://tailscale.com/kb/1223/funnel).

La primera vez:

1. Clona el repositorio en `~/srv/memora-api`, en la rama `main` (en `test` hasta que `main` tenga la carpeta `deploy/`). Esa rama
   solo da los scripts: lo que se publica siempre sale de `main`.
2. Crea `~/.config/memora` (permisos 700) con dos archivos de permisos 600, que nunca se suben al repositorio:
   - `db.env`: `POSTGRES_USER=memora`, `POSTGRES_DB=memora` y `POSTGRES_PASSWORD=` con una clave larga y aleatoria.
   - `api.env`: `DATABASE_URL=postgres://memora:LA_CLAVE@db:5432/memora`, `JWT_SECRET`, `PUBLIC_URL` (la
     dirección del paso 4) y las variables del correo. Los valores van sin comillas.
3. `deploy/publicar.sh` construye la versión de `main`, crea la base sin los datos de ejemplo y arranca todo.
4. `tailscale funnel --bg --https=10000 http://127.0.0.1:3190` la publica. Funnel solo admite los puertos 443, 8443 y 10000.
5. Copia `deploy/memora-respaldo.*` en `~/.config/systemd/user/` y activa la copia diaria con
   `systemctl --user enable --now memora-respaldo.timer`.

Después:

- **Actualizar:** `git pull` y `deploy/publicar.sh`. Guarda una copia de la base, le aplica las migraciones que falten y arranca la
  versión nueva; si no arranca, vuelve a la anterior.
- **Volver a otra versión:** `deploy/publicar.sh <commit de main>`. No deshace migraciones: la versión anterior funciona con la base
  migrada.
- **Copias:** quedan las 14 últimas diarias y las 14 últimas de antes de publicar en `~/backups/memora`, en el mismo servidor: no protegen si se pierde el servidor entero.
  `deploy/restaurar.sh <archivo>` pone una en lugar de la base actual, con las migraciones de la versión en uso que le falten.
- **Cambiar `api.env`** (por ejemplo, el correo): vuelve a ejecutar `deploy/publicar.sh`.
- **Cambios en `db/schema.sql`:** la base publicada ya no se crea de nuevo, así que cada cambio lleva su migración, que se aplica sola
  al publicar. `memora.schema_migration` guarda cuáles tiene cada base. Una migración nueva:
  - Es `db/migraciones/NNN-nombre.sql`, con el número siguiente, y agrega su fila a `schema_migration` en `db/schema.sql`.
  - Nombra las tablas con su esquema (`memora.deck`) y funciona también con la versión anterior de la API, que sigue en marcha
    mientras se aplica y a la que se vuelve si la nueva falla.
  - Solo puede llevar `BEGIN;` y `COMMIT;` al principio y al final, cada uno en su línea. Todas las que falten van en una sola
    transacción: si una falla no queda ninguna, no se publica nada y sigue la versión anterior.
  - Su `NNN-nombre.deshacer.sql`, si lo tiene, nunca se aplica solo. Para usarlo, primero se publica una versión que no traiga la
    migración (con una que la traiga se aplicaría otra vez) y después se ejecuta a mano; borra también su fila del registro.
- **Probar estos scripts:** `deploy/probar.sh` prueba el último commit con un proyecto desechable, sin tocar lo publicado.
- **Herramienta interna** (abajo): `docker exec -it memora-prod-api-1 node dist/src/platform/main.js instituciones`.

## Suspender una institución o bloquear una cuenta

Es una herramienta interna del equipo de Memora contra el abuso (CU-36). Se usa en la línea de comandos del servidor, con la
misma configuración de la API; no tiene rutas HTTP ni pantalla. Solo muestra datos generales, nunca mazos, notas ni progreso.

```bash
npm run build                                   # una vez, después de actualizar el código
npm run plataforma -- instituciones             # todas; con un texto, las que lo tienen en el nombre
npm run plataforma -- suspender 12 --motivo "Contenido ofensivo" --por equipo@ejemplo.com
npm run plataforma -- reactivar 12 --motivo "Lo corrigieron" --por equipo@ejemplo.com
npm run plataforma -- bloquear persona@ejemplo.com --motivo "Acoso" --por equipo@ejemplo.com
npm run plataforma -- desbloquear persona@ejemplo.com --motivo "Fue un error" --por equipo@ejemplo.com
```

- `instituciones` muestra el número, el nombre, el tipo, el estado, la fecha de registro y cuántos miembros y administradores
  tiene. Ese número es el que piden `suspender` y `reactivar`.
- `--por` es el correo de quien hace el cambio. Su cuenta debe tener `is_platform_admin`, que solo se da en la base de datos.
  No pide contraseña: quien puede ejecutar la herramienta ya tiene acceso al servidor.
- Antes de cambiar muestra a quién afecta y pide escribir «si». En un script se confirma con `--confirmar`.
- Una institución suspendida queda en solo lectura. Sus administradores reciben un aviso al suspenderla y al reactivarla. El
  aviso no dice el motivo, que puede nombrar a quien denunció.
- Una cuenta bloqueada pierde el acceso en su siguiente petición, aunque tenga la sesión abierta.
- Cada cambio queda en `audit_log` con su motivo y quién lo hizo, sin institución, así que no sale en la bitácora que ven los
  administradores. Repetir una orden no cambia nada ni duplica avisos o registros.

## Pruebas

```bash
npm test
npm run typecheck
```

Cada archivo de pruebas crea su propia base de datos temporal y la borra al terminar.
