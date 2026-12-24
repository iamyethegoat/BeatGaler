// The plan an account is on, as small tags by its name: in «My profile» and on anyone's public page. Only a paid plan's name (Free
// is not said) and whether the account is a beta tester; nothing about payments.
import { Chip } from "../../design-system/components";

export interface PlanTag { /** Null on Free. */ label: string | null; betaTester?: boolean }

export function PlanTags({ plan }: { plan: PlanTag | null | undefined }) {
  if (!plan) return null;
  return <>
    {plan.label && <Chip small>{plan.label}</Chip>}
    {plan.betaTester && <Chip small>Beta tester</Chip>}
  </>;
}
