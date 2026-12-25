// Ola 6 · Cowork — answering an invitation from the Inbox. The notice says which grant; the grant itself (its version, the owner's
// era/epoch) is read from /cowork?side=received&grantId= right before answering, so Accept and Decline carry its If-Match. A grant that
// changed meanwhile (409 VERSION_CONFLICT) is read again and answered once more if it still waits; one that closed, expired or was
// cancelled (404, or no longer listed) is "gone". After Accept the grant is read again for what Open needs (its target's id).
import { useMemo, useState } from "react";
import type { CatalogCoworkApi, CoworkGrant } from "../../library/catalog/catalogCoworkApi";
import { actionKeys } from "../socialApi";
import type { CoworkOpenRequest } from "./coworkOpen";
import { codeOf } from "../../../lib/errorCode";

export type CoworkAnswer = "ACCEPT" | "DECLINE";
export type CoworkOutcome = "accepted" | "declined" | "gone";
type Invitation = { grantId: string; target: "BEAT" | "FOLDER"; name: string };

export function useCoworkAnswers(api: CatalogCoworkApi | null) {
  const [accepted, setAccepted] = useState<ReadonlyMap<number, CoworkOpenRequest>>(() => new Map());
  const [gone, setGone] = useState<ReadonlySet<number>>(() => new Set());
  const keys = useMemo(() => actionKeys(), []);

  /** Answers the invitation of notice `seq`. Resolves with what happened; throws any other refusal (the notice stays as it was). */
  async function answer(invitation: Invitation, seq: number, action: CoworkAnswer): Promise<CoworkOutcome> {
    if (!api) throw new Error("cowork off");
    const read = async (): Promise<CoworkGrant | null> => (await api.list("received", { grantId: invitation.grantId, limit: 1 })).items[0] ?? null;
    let grant = await read();
    for (let attempt = 0; grant?.state === "PENDING"; attempt++) {
      const id = `${action}:${grant.grantId}:${grant.version}`;
      try {
        await (action === "ACCEPT" ? api.accept : api.decline)(grant, keys.key(id));
        keys.done(id);
        grant = action === "ACCEPT" ? { ...grant, state: "ACTIVE" } : null;
        if (action === "DECLINE") return "declined";
        break;
      } catch (error) {
        const code = codeOf(error);
        if (code === "NOT_FOUND") { keys.done(id); grant = null; break; }
        if (code !== "VERSION_CONFLICT" || attempt > 0) throw error;
        keys.done(id);
        grant = await read();
      }
    }
    if (action === "ACCEPT" && grant?.state === "ACTIVE") {
      const now = grant.targetId ? grant : await read().catch(() => null);
      setAccepted((map) => new Map(map).set(seq, { grantId: invitation.grantId, target: invitation.target, targetId: now?.targetId ?? null, name: invitation.name }));
      return "accepted";
    }
    setGone((set) => new Set(set).add(seq));
    return "gone";
  }
  return { answer, accepted, gone };
}
