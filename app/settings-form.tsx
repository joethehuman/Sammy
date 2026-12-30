"use client";

import { Check, LoaderCircle } from "lucide-react";
import { unstable_rethrow } from "next/navigation";
import { createContext, use, useActionState, useEffect, useRef, useState, type ReactNode } from "react";
import { Submit } from "./submit";

const Feedback = createContext<ReactNode>(null);

export function SettingsForm({
  action,
  children,
  className = "form-stack",
  success,
  pendingLabel = "Saving…",
}: {
  action: (form: FormData) => Promise<string | void | null>;
  children: ReactNode;
  className?: string;
  success: string;
  pendingLabel?: string;
}) {
  const [edited, setEdited] = useState(false);
  const keepValues = useRef(false);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const [result, submit, pending] = useActionState(
    async (_previous: { error: string | null } | null, form: FormData) => {
      let error: string | void | null;
      try {
        error = await action(form);
      } catch (cause) {
        unstable_rethrow(cause);
        error = "Couldn’t confirm this change. Please try again.";
      }
      keepValues.current = Boolean(error);
      setEdited(false);
      return { error: error || null };
    },
    null,
  );

  useEffect(() => {
    if (pending || !result?.error || !errorMessage.current) return;
    const active = document.activeElement;
    const form = errorMessage.current.closest("form");
    if (active === document.body || form?.contains(active) || active === form?.closest('[role="dialog"]')) {
      errorMessage.current.focus({ preventScroll: true });
      errorMessage.current.scrollIntoView({ block: "nearest" });
    }
  }, [pending, result]);

  const feedback = pending ? (
    <p className="save-status" role="status">
      <LoaderCircle className="motion-safe:animate-spin" aria-hidden />
      {pendingLabel}
    </p>
  ) : (
    !edited &&
    result &&
    (result.error ? (
      <p tabIndex={-1} ref={errorMessage} className="field-error" role="alert">
        {result.error}
      </p>
    ) : (
      <p className="save-status" role="status">
        <Check aria-hidden />
        {success}
      </p>
    ))
  );

  return (
    <form
      className={className}
      action={submit}
      aria-busy={pending}
      onChange={() => setEdited(true)}
      onDropCapture={() => setEdited(true)}
      onClickCapture={(event) => {
        // Draft, picture and clock controls don't always fire a native change.
        if (
          (event.target as Element).closest(
            ".photo-buttons button, .quiet-clock button, .guidance-controls button[type=button]",
          )
        )
          setEdited(true);
      }}
      onResetCapture={(event) => {
        // Block React's reset and custom select listeners when the server rejects the submission.
        if (keepValues.current) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        // A native reset can put a controlled select back on its first option
        // while React keeps the saved value. A repeat save would then submit
        // the wrong age range, memory mode or retention period.
        for (const select of event.currentTarget.querySelectorAll("select")) {
          const selected = new Set(select.selectedOptions);
          for (const option of select.options) option.defaultSelected = selected.has(option);
        }
      }}
    >
      <fieldset className={className} disabled={pending}>
        <Feedback value={feedback}>{children}</Feedback>
      </fieldset>
    </form>
  );
}

export function SettingsFooter({ children }: { children: ReactNode }) {
  return (
    <div className="settings-footer">
      {use(Feedback)}
      {children}
    </div>
  );
}

export function SettingsSave({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  return (
    <SettingsFooter>
      <Submit disabled={disabled}>{children}</Submit>
    </SettingsFooter>
  );
}
