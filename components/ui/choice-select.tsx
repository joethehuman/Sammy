"use client";

import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { Select } from "radix-ui";

export function ChoiceSelect({
  label,
  value,
  options,
  onChange,
  name,
  disabled,
}: {
  label: string;
  value: string;
  options: readonly { id: string; label: string }[];
  onChange: (value: string) => void;
  name?: string;
  disabled?: boolean;
}) {
  return (
    <Select.Root value={value} onValueChange={onChange} name={name} disabled={disabled}>
      <Select.Trigger
        aria-label={label}
        className="flex h-11 w-full min-w-0 items-center justify-between gap-1 rounded-lg border border-input bg-background px-2 text-sm font-medium focus-visible:border-ring disabled:opacity-55"
      >
        <Select.Value>{options.find((option) => option.id === value)?.label}</Select.Value>
        <Select.Icon asChild>
          <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          position="popper"
          sideOffset={5}
          collisionPadding={8}
          className="z-[60] max-h-[min(20rem,var(--radix-select-content-available-height))] min-w-[max(5rem,var(--radix-select-trigger-width))] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg"
        >
          <Select.ScrollUpButton className="grid h-6 place-items-center">
            <ChevronUp aria-hidden size={16} />
          </Select.ScrollUpButton>
          <Select.Viewport className="overscroll-contain p-1">
            {options.map((option) => (
              <Select.Item
                key={option.id}
                value={option.id}
                className="flex min-h-10 cursor-default items-center justify-between gap-2 rounded-lg px-2 text-sm tabular-nums outline-none select-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
              >
                <Select.ItemText>{option.label}</Select.ItemText>
                <Select.ItemIndicator>
                  <Check aria-hidden size={15} />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
          <Select.ScrollDownButton className="grid h-6 place-items-center">
            <ChevronDown aria-hidden size={16} />
          </Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
