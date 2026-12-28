# Memora API

Servidor de [Memora](https://github.com/notNakura/memora-app), la aplicación de tarjetas de memoria con repetición
espaciada del Grupo 8 de Sistemas de Información III (UNERG).

## Tecnologías

Node.js y TypeScript, Express 5, PostgreSQL 17, bcrypt para las contraseñas, tokens JWT firmados (jose), validación
con zod y pruebas con Vitest y Supertest.

## Qué ofrece

- Registro, verificación del correo por código, inicio de sesión y renovación de la sesión.
- Límite de intentos en el inicio de sesión, el registro y los códigos de ingreso.
- Ingreso a secciones e instituciones por código, según su modo de ingreso (abierto, con aprobación o solo inscritos).
- Registro de instituciones, administración de áreas, usuarios, lista de inscritos (CSV), moderación y bitácora.
- Gestión académica (lapsos, materias, unidades y secciones) y panel del profesor.
- Creación, edición y eliminación de mazos y tarjetas, con visibilidad privada, de sección o de institución.
- Sincronización con la copia local del teléfono (`/sync/pull` y `/sync/push`).

Cada consulta se limita a la institución activa y al rol de quien la hace.

## Cómo ejecutarlo

Necesitas Node.js 20 o superior y Docker.

```bash
npm install
cp .env.example .env   # cambia JWT_SECRET por una cadena larga y aleatoria
npm run db:up          # PostgreSQL en el puerto 5434
npm run dev            # servidor en http://localhost:3000
```

La base de datos se crea con `db/schema.sql`, que incluye datos de ejemplo.

Mientras no haya una cuenta de correo configurada, el código de verificación se muestra en la consola del servidor.

## Pruebas

```bash
npm test
npm run typecheck
```

Cada archivo de pruebas crea su propia base de datos temporal y la borra al terminar.
