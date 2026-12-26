// The saved session could not be checked: it is kept, and checked again on request.
import { Button } from "../../../design-system/components";
import { restoreAccount } from "./entryApi";
import { AuthSpinner } from "./entryParts";
import type { ScreenProps } from "./useEntry";

export function OfflineScreen({ entry, enter }: ScreenProps) {
  const { busy, go, run, setPhase } = entry;
  const retry = () => run(async () => {
    const restored = await restoreAccount();
    if (restored) enter(restored);
    else setPhase("login");
  });
  return (
    <div className="bg-auth-form">
      <Button variant="primary" size={48} disabled={busy} aria-busy={busy || undefined} onClick={() => void retry()}>
        {busy && <AuthSpinner />}Retry connection
      </Button>
      <small className="bg-auth-links"><button type="button" onClick={() => go("login")}>Use another account</button></small>
    </div>
  );
}
