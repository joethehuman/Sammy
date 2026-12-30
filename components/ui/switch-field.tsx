import { useId } from "react";

export function SwitchField({
  name,
  label,
  description,
  disabled,
  submitOff,
  ...control
}: {
  name: string;
  label: string;
  description?: string;
  disabled?: boolean;
  submitOff?: boolean;
} & ({ defaultChecked: boolean } | { checked: boolean; onCheckedChange: (checked: boolean) => void })) {
  const id = useId();
  return (
    <div className="switch-field">
      <div>
        <label htmlFor={id}>{label}</label>
        {description && <small id={id + "-help"}>{description}</small>}
      </div>
      {submitOff && "checked" in control && !control.checked && <input type="hidden" name={name} value="off" />}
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
