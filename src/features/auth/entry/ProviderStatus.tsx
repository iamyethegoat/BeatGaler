// What the provider sign-in is doing, under its button: waiting for its window, blocked by the browser, or cancelled.
import { Button } from "../../../design-system/components";
import { rememberOAuthReturn } from "../oauthReturn";
import { AuthSpinner } from "./entryParts";
import type { StartedOAuth } from "./entryApi";
import type { OAuthSignIn } from "./useOAuthSignIn";

export function ProviderStatus({ oauth }: { oauth: OAuthSignIn }) {
  const { state, provider } = oauth;
  if (oauth.isWaiting) return (
    <div className="bg-auth-oauth" role="status">
      <span><AuthSpinner label="Waiting for provider sign-in"/>Finish sign-in in the provider window.</span>
      <div><Button size={36} onClick={oauth.cancel}>Cancel</Button></div>
    </div>
  );
  if (state === "blocked") return <BlockedWindow oauth={oauth} />;
  if (state === "cancelled" && provider) return <Button size={36} onClick={() => void oauth.begin(provider)}>Retry provider sign-in</Button>;
  return null;
}

function BlockedWindow({ oauth }: { oauth: OAuthSignIn }) {
  const { provider, blockedFlow: flow } = oauth;
  const continueHere = (started: StartedOAuth) => {
    rememberOAuthReturn(started);
    // Awaited here too: Back may bring this very page again instead of loading a new one.
    void oauth.begin(started.provider, started);
    window.location.assign(started.authorizationUrl);
  };
  return (
    <div className="bg-auth-oauth">
      <span><strong>Popup blocked.</strong> Allow popups and retry, open the provider in a new tab, or continue in this tab.</span>
      <div>
        <Button size={36} onClick={() => provider && void oauth.begin(provider)}>Retry popup</Button>
        {flow && <>
          <a className="bg-btn" data-size="36" href={flow.authorizationUrl} target="_blank" rel="noreferrer"
            onClick={() => void oauth.begin(flow.provider, flow)}>Open new tab</a>
          <Button size={36} onClick={() => continueHere(flow)}>Continue in this tab</Button>
        </>}
      </div>
    </div>
  );
}
