import { useCallback, useEffect, useState } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import type { Beat } from "../../types";
import { AppealObject, ModerationInbox, ModerationNotice } from "./ModerationNotice";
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
  const [inbox, setInbox] = useState(false);
  const [appealing, setAppealing] = useState<{ hold: ModerationHold; subject: ReportSubject } | null>(null);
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

  const openInbox = useCallback(() => setInbox(true), []);
  const closeInbox = useCallback(() => setInbox(false), []);
  const closeAppeal = useCallback(() => setAppealing(null), []);
  const notice = (hold: ModerationHold, subject: ReportSubject, inInbox = false) => {
    const updated = hold.reportId && sent[hold.reportId] && !hold.appeal ? { ...hold, appeal: sent[hold.reportId] } : hold;
    return <ModerationNotice key={hold.holdId} hold={updated} inbox={inInbox ? subject : undefined}
      onAppeal={() => setAppealing({ hold: updated, subject })} />;
  };

  return {
    openInbox: api ? openInbox : undefined,
    layerOpen: inbox || Boolean(appealing),
    beatNotice: api && beat ? holds?.filter((hold) => hold.targetKind === "BEAT" && hold.targetId === beat.id)
      .map((hold) => notice(hold, { title: beat.name, image: beat.image_preview_base64 || beat.image_base64 })) : null,
    layer: api && (appealing ? (
      <ObjectLayer kind="share" onClose={closeAppeal}>
        <AppealObject key={appealing.hold.holdId} api={api} {...appealing} onClose={closeAppeal}
          onResult={(result) => {
            const reportId = appealing.hold.reportId;
            if (reportId) setSent((current) => ({ ...current, [reportId]: result }));
            closeAppeal();
          }} />
      </ObjectLayer>
    ) : inbox && (
      <ObjectLayer kind="share" onClose={closeInbox}>
        <ModerationInbox onClose={closeInbox}>
          {failed && <p className="o45-text" role="alert">Couldn't load Inbox. Open it again to retry.</p>}
          {!failed && !holds && <p className="o45-text" role="status">Loading…</p>}
          {!failed && holds?.length === 0 && <p className="o45-text">No notices yet.</p>}
          {holds?.map((hold) => notice(hold, subjects[hold.targetId] ?? subjectFor(hold), true))}
        </ModerationInbox>
      </ObjectLayer>
    )),
  };
}
