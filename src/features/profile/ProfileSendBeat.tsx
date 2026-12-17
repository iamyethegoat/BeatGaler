import { useEffect, useState } from "react";
import { ObjectLayer } from "../../components/ObjectLayer";
import { Button, Field, GlassObject, List, Row } from "../../design-system/components";
import { readWebCsrfToken } from "../auth/webSessionBootstrap";
import { createCatalogApi, type CatalogBeatDto, type CatalogPage } from "../library/catalog/catalogApi";
import { createSharesApi } from "../sharing/sharesApi";
import { SendToFriend } from "../social/send/SendToFriend.tsx";
import type { UserCard } from "../social/socialApi";

const common = { baseUrl: () => "/beatgaler-api", csrf: readWebCsrfToken };
const catalog = createCatalogApi(common);

export function useProfileSend(enabled: boolean) {
  const [context, setContext] = useState<Awaited<ReturnType<typeof catalog.context>>>();
  useEffect(() => {
    if (!enabled) return;
    const request = new AbortController();
    void catalog.context(request.signal).then(value => {
      if (!request.signal.aborted) setContext(value);
    }).catch(() => {});
    return () => { request.abort(); setContext(undefined); };
  }, [enabled]);
  return enabled && context?.capabilities?.inboxSend ? context : undefined;
}

export default function ProfileSendBeat({ recipient, context, onClose, onSent }: {
  recipient: UserCard; context: NonNullable<ReturnType<typeof useProfileSend>>; onClose: () => void; onSent: () => void;
}) {
  const [beat, setBeat] = useState<CatalogBeatDto>();
  const [page, setPage] = useState<CatalogPage>();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const [send] = useState(() => createSharesApi({
    ...common, headers: () => ({ era: context.authority_era, epoch: context.authority_epoch }),
  }).sendToFriend);

  useEffect(() => {
    if (beat) return;
    const request = new AbortController();
    const load = () => {
      void catalog.listBeats({ state: "ACTIVE", q: query.trim(), cursor, limit: 30 }, request.signal).then(value => {
        if (!request.signal.aborted) setPage(value);
      }, () => { if (!request.signal.aborted) setError(true); });
    };
    const timer = query && !cursor ? window.setTimeout(load, 250) : undefined;
    if (timer === undefined) load();
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [beat, query, cursor, retry]);

  const choices = page?.items.filter(item => !item.copy && item.playback);
  return <ObjectLayer kind="social" onClose={onClose}>
    {beat ? <SendToFriend beats={[beat]} recipient={recipient} send={send} onClose={onClose} onSent={onSent} /> :
      <GlassObject size="small" title="Choose a beat" onClose={onClose}>
        <Field label="Search your beats" icon="search" clearable placeholder="Search your beats" value={query} onChange={value => {
          if (value === query) return;
          setPage(undefined); setError(false); setCursor(undefined); setQuery(value);
        }} style={{ width: "100%", marginBottom: 12 }} />
        <List style={{ maxHeight: 268, overflow: "auto" }}>
          {choices?.map(item => <Row key={item.id} title={item.name} onClick={() => setBeat(item)} />)}
          {!error && !choices?.length && !page?.nextCursor &&
            <Row hover={false} title={page ? (query.trim() ? "No matching beats to send" : "No beats to send") : "Loading beats…"} />}
        </List>
        {error && <div role="alert">Couldn't load your beats. <Button onClick={() => { setError(false); setRetry(retry + 1); }}>Try again</Button></div>}
        {page?.nextCursor && <Button onClick={() => {
          setCursor(page.nextCursor ?? undefined); setPage(undefined); setError(false);
        }}>Next page</Button>}
      </GlassObject>}
  </ObjectLayer>;
}
