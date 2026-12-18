// Ola 4 · W6 — the owner's side of moderation: the notice inside a hidden beat, the rows of the one Inbox (social/inbox) and the appeal.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { Button, Row } from "../../design-system/components";
import { socialView, useSocialView } from "../social/socialView";
import type { Beat } from "../../types";
import { AppealObject, ModerationNotice } from "./ModerationNotice";
import type { ReportSubject } from "./ReportObject";
import type { AppealResult, ModerationHold, ReportApi } from "./reportApi";

const subjectFor = (hold: ModerationHold): ReportSubject => ({
  title: hold.targetKind === "BEAT" ? "A beat" : hold.targetKind === "FOLDER" ? "A folder" : "Your profile",
});

function readSeen(key: string | null): Set<string> {
  try {
    const saved: unknown = key ? JSON.parse(sessionStorage.getItem(key) ?? "[]") : [];
    return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : []);
  } catch { return new Set(); }
}

export function useOwnerModeration({ accountId, api, beat, getBeat }: {
  accountId?: string;
  api?: ReportApi;
  beat?: Beat;
  getBeat: (id: string) => Promise<ReportSubject>;
}) {
  const { inbox } = useSocialView();
  const [appealing, setAppealing] = useState<{ hold: ModerationHold; subject: ReportSubject; fromInbox: boolean } | null>(null);
  const [holds, setHolds] = useState<ModerationHold[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [subjects, setSubjects] = useState<Record<string, ReportSubject>>({});
  const [sent, setSent] = useState<Record<string, AppealResult>>({});
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const seenKey = accountId ? `bg:moderation-seen:${accountId}` : null;
  const [seen, setSeen] = useState(() => readSeen(seenKey));
  const shown = useRef(new Set<string>());
  const beatId = beat?.id;

  useEffect(() => {
    if (!api) return;
    const abort = new AbortController();
    setFailed(false);
    void api.mine(abort.signal).then(({ holds }) => {
      if (!abort.signal.aborted) setHolds(holds);
    }, () => {
      if (!abort.signal.aborted) setFailed(true);
    });
    return () => abort.abort();
  }, [api, inbox, beatId, attempt]);

  useEffect(() => {
    if (!api) return;
    const timer = window.setInterval(() => { if (!document.hidden) retry(); }, 60_000);
    window.addEventListener("focus", retry);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", retry); };
  }, [api, retry]);

  const unread = api && holds ? holds.filter(({ holdId }) => !seen.has(holdId)).length : 0;
  useEffect(() => {
    if (inbox) {
      if (!failed) holds?.forEach(({ holdId }) => { if (!seen.has(holdId)) shown.current.add(holdId); });
      return;
    }
    if (!shown.current.size) return;
    const next = new Set([...seen, ...shown.current]);
    shown.current.clear();
    setSeen(next);
    if (seenKey) {
      try { sessionStorage.setItem(seenKey, JSON.stringify([...next])); } catch { /* The tab still remembers. */ }
    }
  }, [inbox, failed, holds, seen, seenKey]);

  useEffect(() => {
    if (!inbox || !holds?.length) return;
    let live = true;
    const ids = [...new Set(holds.filter(({ targetKind }) => targetKind === "BEAT").map(({ targetId }) => targetId))];
    void (async () => {
      for (let start = 0; live && start < ids.length; start += 4) {
        await Promise.all(ids.slice(start, start + 4).map(async (id) => {
          const subject = await getBeat(id).catch(() => null);
          if (live && subject) setSubjects((current) => ({ ...current, [id]: subject }));
        }));
      }
    })();
    return () => { live = false; };
  }, [inbox, holds, getBeat]);

  // An appeal opened from the Inbox takes its place and gives it back when it closes.
  const closeAppeal = useCallback(() => {
    setAppealing(null);
    if (appealing?.fromInbox) socialView.openInbox();
  }, [appealing?.fromInbox]);
  const notice = useCallback((hold: ModerationHold, subject: ReportSubject, inInbox = false) => {
    const updated = hold.reportId && sent[hold.reportId] && !hold.appeal ? { ...hold, appeal: sent[hold.reportId] } : hold;
    return <ModerationNotice key={hold.holdId} hold={updated} inbox={inInbox ? subject : undefined} unread={inInbox && !seen.has(hold.holdId)}
      onAppeal={() => { if (inInbox) socialView.closeInbox(); setAppealing({ hold: updated, subject, fromInbox: inInbox }); }} />;
  }, [sent, seen]);
  // The active holds as rows of the Inbox; undefined where Galer Cloud has no reports. Memoized: the Gallery header takes them in its scope.
  const inboxNotices = useMemo<ReactNode[] | undefined>(() => !api ? undefined
    : failed ? [<Row key="moderation-failed" hover={false} title="Notices unavailable" note="Could not reach Galer Cloud" end={<Button size={36} onClick={retry}>Try again</Button>} />]
    : (holds ?? []).map((hold) => notice(hold, subjects[hold.targetId] ?? subjectFor(hold), true)), [api, failed, holds, subjects, notice, retry]);

  return {
    inboxNotices,
    hiddenBeatIds: useMemo(() => new Set((holds ?? []).filter(hold => hold.targetKind === "BEAT").map(hold => hold.targetId)), [holds]),
    unread: inbox ? 0 : unread,
    layerOpen: Boolean(appealing),
    beatNotice: api && beat ? holds?.filter((hold) => hold.targetKind === "BEAT" && hold.targetId === beat.id)
      .map((hold) => notice(hold, { title: beat.name, image: beat.image_preview_base64 || beat.image_base64 })) : null,
    layer: api && appealing && (
      <ObjectLayer kind="share" onClose={closeAppeal}>
        <AppealObject key={appealing.hold.holdId} api={api} hold={appealing.hold} subject={appealing.subject} onClose={closeAppeal}
          onResult={(result) => {
            const reportId = appealing.hold.reportId;
            if (reportId) setSent((current) => ({ ...current, [reportId]: result }));
            closeAppeal();
          }} />
      </ObjectLayer>
    ),
  };
}
