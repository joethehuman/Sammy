import type { ComponentProps, ReactNode } from "react";
import { ChevronDown } from "lucide-react";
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

export function SettingsDisclosure({
  id,
  title,
  icon,
  status,
  children,
}: {
  id: string;
  title: string;
  icon: ReactNode;
  status?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card asChild>
      <details id={id} className="section-panel settings-disclosure">
        <summary>
          <h2 className="section-heading">
            <span className="section-icon" aria-hidden>
              {icon}
            </span>
            <span className="disclosure-label">
              {title}
              {status && <small>{status}</small>}
            </span>
            <ChevronDown aria-hidden className="disclosure-arrow" />
          </h2>
        </summary>
        <div className="disclosure-content">{children}</div>
      </details>
    </Card>
  );
}
