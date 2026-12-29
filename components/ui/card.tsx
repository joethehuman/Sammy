import type { ComponentProps } from "react";
import { Slot } from "radix-ui";
import { cn } from "../../lib/ui-utils";

export function Card({ asChild, className, ...props }: ComponentProps<"div"> & { asChild?: boolean }) {
  const Component = asChild ? Slot.Root : "div";
  return (
    <Component
      data-slot="card"
      className={cn("rounded-2xl border border-border bg-card text-card-foreground", className)}
      {...props}
    />
  );
}
