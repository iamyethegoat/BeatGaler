import { loginBeatGalerAccount as loginSession } from "./webSession";

const prewarm = { load: () => import("../library/catalog/catalogDirectPort") };

export function loginBeatGalerAccount(email: string, password: string, mfaCode = "") {
  return loginSession(email, password, mfaCode, prewarm);
}
