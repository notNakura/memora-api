-- Deshace 001-mazos-propios.sql. No hace falta para volver a la versión anterior de la API, que no ve los mazos propios.
-- Si ya hay alguno (también eliminado), PostgreSQL se niega y no cambia nada: borrarlos perdería el trabajo de su autor.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE memora.deck ALTER COLUMN subject_id SET NOT NULL;
ALTER TABLE memora.deck DROP CONSTRAINT IF EXISTS deck_personal_is_private;
DELETE FROM memora.schema_migration WHERE name = '001-mazos-propios';
COMMIT;
