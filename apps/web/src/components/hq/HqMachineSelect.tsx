import { useGT } from "gt-react";

import { useEnvironments } from "../../state/environments";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/**
 * The machine a contact's seat runs on. A seat with no entry runs on the primary machine, which is
 * every seat until a linked or SSH machine takes one over.
 */
export function HqMachineSelect(props: {
  readonly value: string | undefined;
  readonly onChange: (environmentId: string | undefined) => void;
  readonly label: string;
}) {
  const { value, onChange, label } = props;
  const gt = useGT();
  const { environments } = useEnvironments();
  return (
    <Select
      value={value ?? ""}
      onValueChange={(next) =>
        onChange(typeof next === "string" && next.length > 0 ? next : undefined)
      }
    >
      <SelectTrigger size="xs" className="w-36" aria-label={label} data-hq-machine-select>
        <SelectValue>
          {(current: string | null) =>
            current === null || current.length === 0
              ? gt("This machine")
              : (environments.find((item) => item.environmentId === current)?.label ?? current)
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        <SelectItem value="">{gt("This machine")}</SelectItem>
        {environments.map((item) => (
          <SelectItem key={item.environmentId} value={item.environmentId}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
