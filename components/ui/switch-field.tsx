import { useId } from "react";

export function SwitchField({
  name,
  label,
  description,
  disabled,
  ...control
}: {
  name: string;
  label: string;
  description?: string;
  disabled?: boolean;
} & ({ defaultChecked: boolean } | { checked: boolean; onCheckedChange: (checked: boolean) => void })) {
  const id = useId();
  return (
    <div className="switch-field">
      <div>
        <label htmlFor={id}>{label}</label>
        {description && <small id={id + "-help"}>{description}</small>}
      </div>
      <input
        id={id}
        type="checkbox"
        role="switch"
        name={name}
        disabled={disabled}
        {...("checked" in control
          ? {
              checked: control.checked,
              onChange: (event) => control.onCheckedChange(event.currentTarget.checked),
            }
          : { defaultChecked: control.defaultChecked })}
        aria-describedby={description ? id + "-help" : undefined}
      />
    </div>
  );
}
