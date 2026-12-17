BEGIN;
SET LOCAL lock_timeout = '5s';

-- Ola 5 · "only between friends" lives in the door rule (ADR-0006 draft, §1 M5-3): a door kind with requires_friend is usable only while
-- its owner and the viewer are friends. Unfriending or blocking closes INBOX doors without writing to them; being friends again reopens
-- them. Saving needs no column: one switch, "Allow download", also allows saving (owner, 16-dec). catalog/doors.js mirrors the column
-- in DOOR_KINDS (S5).
ALTER TABLE access_door_kinds ADD COLUMN requires_friend boolean NOT NULL DEFAULT false;
UPDATE access_door_kinds SET requires_friend = true WHERE kind = 'INBOX';

COMMIT;
