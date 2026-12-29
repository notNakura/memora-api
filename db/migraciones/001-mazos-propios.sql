-- Mazos propios: un mazo puede no tener materia, y entonces es solo de su autor (memora-app#149).
-- No cambia ninguna fila. Va en una transacción: si se corta, la base queda como estaba. Se puede repetir.
-- La versión anterior de la API funciona con la base migrada, así que deploy/publicar.sh la aplica antes de arrancar la nueva.
BEGIN;
-- Si otra operación tiene la tabla ocupada, falla en 5 segundos en vez de dejar a la API esperando.
SET LOCAL lock_timeout = '5s';
ALTER TABLE memora.deck ALTER COLUMN subject_id DROP NOT NULL;
ALTER TABLE memora.deck DROP CONSTRAINT IF EXISTS deck_personal_is_private;
ALTER TABLE memora.deck ADD CONSTRAINT deck_personal_is_private CHECK (subject_id IS NOT NULL OR visibility = 'private');
COMMIT;
