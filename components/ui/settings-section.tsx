import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/ui-utils";
import { Card } from "./card";

export function SettingsSection({
  title,
  icon,
  children,
  className,
  ...props
}: ComponentProps<"section"> & {
  title: string;
  icon: ReactNode;
}) {
  return (
    <Card asChild>
      <section {...props} className={cn("section-panel", className)}>
        <div className="section-heading">
          <span className="section-icon" aria-hidden="true">
            {icon}
          </span>
          <h2 tabIndex={props.id ? -1 : undefined}>{title}</h2>
        </div>
        {children}
      </section>
    </Card>
  );
}
