BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 6 (ADR 0009): la ruptura de amistad cierra el permiso definitivamente y una nueva amistad requiere otra invitación.
-- Un enlace abierto (sin persona) no sabe a quién se copió, así que al romperse una amistad se cierran también los enlaces
-- abiertos de los dos: si no, el ex amigo que guardó uno volvería a ser amigo y colaborador al aceptarlo. El dueño puede
-- pedir un enlace nuevo cuando quiera. Los permisos de otras personas no cambian.
CREATE OR REPLACE FUNCTION catalog_end_friendship() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE catalog_cowork SET state='CLOSED',reason='UNFRIEND',closed_at=now(),version=version+1
    WHERE state<>'CLOSED' AND ((user_id,guest_id) IN ((OLD.user_a,OLD.user_b),(OLD.user_b,OLD.user_a))
      OR (guest_id IS NULL AND user_id IN (OLD.user_a,OLD.user_b)));
  RETURN OLD;
END $$;
COMMIT;
