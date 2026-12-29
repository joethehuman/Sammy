"use client";

import type { ComponentProps } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "../components/ui/button";

export function Submit({
  children,
  disabled,
  secondary,
  variant,
  ...props
}: ComponentProps<typeof Button> & { secondary?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant={variant ?? (secondary ? "outline" : "default")}
      disabled={disabled || pending}
      aria-busy={pending}
      {...props}
    >
      {children}
    </Button>
  );
}
