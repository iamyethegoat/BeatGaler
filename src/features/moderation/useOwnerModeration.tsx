// Ola 4 · W6 — the owner's side of moderation: the notice inside a hidden beat, the rows of the one Inbox (social/inbox) and the appeal.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { Row } from "../../design-system/components";
import { socialView, useSocialView } from "../social/socialView";
import type { Beat } from "../../types";
import { AppealObject, ModerationNotice } from "./ModerationNotice";
import type { ReportSubject } from "./ReportObject";
import type { AppealResult, ModerationHold, ReportApi } from "./reportApi";

const subjectFor = (hold: ModerationHold): ReportSubject => ({
  title: hold.targetKind === "BEAT" ? "A beat" : hold.targetKind === "FOLDER" ? "A folder" : "Your profile",
});

export function useOwnerModeration({ api, beat, getBeat }: {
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
  const open = inbox || Boolean(beat);
  const beatId = beat?.id;

  useEffect(() => {
    if (!api || !open) return;
    const abort = new AbortController();
    setFailed(false);
    void api.mine(abort.signal).then(({ holds }) => {
      if (!abort.signal.aborted) setHolds(holds);
    }, () => {
      if (!abort.signal.aborted) setFailed(true);
    });
    return () => abort.abort();
  }, [api, open, inbox, beatId]);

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
  const closeAppeal = useCallback(() => setAppealing((current) => { if (current?.fromInbox) socialView.openInbox(); return null; }), []);
  const notice = useCallback((hold: ModerationHold, subject: ReportSubject, inInbox = false) => {
    const updated = hold.reportId && sent[hold.reportId] && !hold.appeal ? { ...hold, appeal: sent[hold.reportId] } : hold;
    return <ModerationNotice key={hold.holdId} hold={updated} inbox={inInbox ? subject : undefined}
      onAppeal={() => { if (inInbox) socialView.closeInbox(); setAppealing({ hold: updated, subject, fromInbox: inInbox }); }} />;
  }, [sent]);
  // The active holds as rows of the Inbox; undefined where Galer Cloud has no reports. Memoized: the Gallery header takes them in its scope.
  const inboxNotices = useMemo<ReactNode[] | undefined>(() => !api ? undefined
    : failed ? [<Row key="moderation-failed" hover={false} title="Notices unavailable" note="Could not reach Galer Cloud" />]
    : (holds ?? []).map((hold) => notice(hold, subjects[hold.targetId] ?? subjectFor(hold), true)), [api, failed, holds, subjects, notice]);

  return {
    inboxNotices,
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
