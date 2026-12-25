// What to do next with a library of one to three beats, in the empty place under them: on a computer, add the whole folder; on a phone,
// go and do it on the computer, with the address by email if the account can receive it. From the fourth beat on it is gone.
import { useEffect, useState } from "react";
import { Button } from "../../../design-system/components";
import { errorNotice, type Notice } from "../../../lib/notice";
import { codeOf } from "../../../lib/errorCode";
import { track } from "../../analytics/analytics";
import { canEmailAppLink, emailAppLink } from "../../auth/accountApi";

const FEW_BEATS = 3;
export const showsNextStep = (beats: number | null) => beats !== null && beats >= 1 && beats <= FEW_BEATS;

export function NextStep({ phone, onChooseFolder, notify }: { phone: boolean; /** null where a folder cannot be chosen. */ onChooseFolder: (() => void) | null; notify: (notice: Notice) => void }) {
  if (phone) return <OnYourComputer notify={notify} />;
  return onChooseFolder && (
    <section className="bg-catalog-status" data-next-step="folder">
      <b>Drop your beats folder here</b>
      <p>We’ll show you what’s inside before adding anything.</p>
      <Button variant="primary" onClick={onChooseFolder}>Choose a folder</Button>
    </section>
  );
}

function OnYourComputer({ notify }: { notify: (notice: Notice) => void }) {
  const [mail, setMail] = useState<"unavailable" | "ready" | "sending" | "sent">("unavailable");
  useEffect(() => {
    let active = true;
    void canEmailAppLink().then((can) => { if (active && can) setMail("ready"); }, () => {});
    return () => { active = false; };
  }, []);
  const send = async () => {
    setMail("sending");
    try {
      await emailAppLink();
      setMail("sent");
      track("app_link_sent");
    } catch (error) {
      setMail("ready");
      notify(errorNotice(codeOf(error) === "AUTH_RATE_LIMITED" ? "We already sent it today. Check your email." : "Couldn't send the email. Try again later."));
    }
  };
  return (
    <section className="bg-catalog-status" data-next-step="computer">
      <b>The rest of your beats are on your computer</b>
      <p>Open beatgaler.com there and add the whole folder.</p>
      {mail === "sent" ? <p className="bg-catalog-status-done" role="status">Sent. Check your email.</p>
        : mail !== "unavailable" && <Button variant="primary" disabled={mail === "sending"} onClick={() => void send()}>Email me the link</Button>}
    </section>
  );
}
