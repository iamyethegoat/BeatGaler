import type { ComponentProps } from "react";
import SettingsPanel from "../../src/components/SettingsPanel";
import { usePlans } from "../../src/features/billing/usePlans";

type SettingsProps = ComponentProps<typeof SettingsPanel>;
const NO_TRASH: SettingsProps["trashSource"] = { listBeats: async () => [], restoreBeat: async () => { throw new Error("no trash"); }, purgeBeats: async () => 0 };

/** Settings como lo monta la galería: con el estado de planes de la cuenta, la papelera vacía si la prueba no da otra y, si la visita vuelve
 *  de Polar, abierto en los planes. */
export function SettingsHost({ trashSource = NO_TRASH, ...props }: Omit<SettingsProps, "plans" | "trashSource"> & Partial<Pick<SettingsProps, "trashSource">>) {
  const plans = usePlans("user");
  return <SettingsPanel {...props} trashSource={trashSource} plans={plans} plansEntry={props.plansEntry ?? plans.returnEntry ?? undefined}/>;
}
