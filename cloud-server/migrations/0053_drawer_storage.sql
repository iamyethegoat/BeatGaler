BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 2 · one storage system: every library keeps its bytes in shared drawers (DISENO-OLA2 «Un solo sistema»; ADR-0005).
-- Additive and inert while no drawer is OPEN. A library lives in drawers once it has no CURRENT chat: the one-shot move retires
-- that row (CURRENT → RETIRED, as rebind-chat already does) after its last file is in a drawer. No mode column, no switch table.

-- A vault created after Ola 2 has no private chat and stays only as the library's anchor. A moved vault keeps its old chat as
-- history; the 0027 rebind guard still freezes it. NULLs are distinct, so UNIQUE still holds.
ALTER TABLE vaults ALTER COLUMN telegram_chat_id DROP NOT NULL;

-- 0027 + Ola 2: a new native media object goes to the library's CURRENT chat (only until the move retires it) or to a live drawer
-- (OPEN, or SEALED for bytes sent before the seal) that is no library's or vault's chat. Anything else is still BGN04. The trigger
-- fires on INSERT only, so rows already in a retired chat stay valid.
CREATE OR REPLACE FUNCTION catalog_media_object_chat_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF catalog_native_library(NEW.user_id) AND NOT EXISTS (
      SELECT 1 FROM catalog_library_chats c WHERE c.provider = NEW.provider AND c.chat_id = NEW.chat_id
        AND c.user_id = NEW.user_id AND c.state = 'CURRENT')
    AND NOT EXISTS (
      SELECT 1 FROM transport_drawers d WHERE d.provider = NEW.provider AND d.chat_id = NEW.chat_id AND d.state IN ('OPEN', 'SEALED')
        AND NOT EXISTS (SELECT 1 FROM catalog_library_chats c WHERE c.provider = d.provider AND c.chat_id = d.chat_id)
        AND NOT EXISTS (SELECT 1 FROM vaults v WHERE v.telegram_chat_id = d.chat_id)) THEN
    RAISE EXCEPTION 'CATALOG_NATIVE_RULE: media object chat % is neither CURRENT for this library nor a live drawer', NEW.chat_id
      USING ERRCODE = 'BGN04', DETAIL = 'user_id=' || NEW.user_id;
  END IF;
  RETURN NEW;
END $$;

COMMIT;
