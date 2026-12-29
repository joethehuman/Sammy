"use client";

import { useEffect, useState, useTransition } from "react";
import { Button } from "../components/ui/button";
import type { GoogleApprovalCard } from "../lib/google-approval-card";
import { GoogleChanges } from "./google-changes";
import { historyChanged } from "./use-history-freshness";

export function GoogleApprovalCard({ profile, turn, id }: { profile: string; turn: string; id: string }) {
  const [state, setState] = useState<GoogleApprovalCard | null>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const [submitting, startTransition] = useTransition();
  const status = state?.status;
  const working = status === "preparing" || status === "queued" || status === "running";
  const shouldPoll = state === undefined || working;
  useEffect(() => {
    if (!shouldPoll) return;
    const controller = new AbortController();
    let timer: number;
    const load = async () => {
      try {
        const query = new URLSearchParams({ profile, turn, id });
        const response = await fetch("/api/google/approval?" + query, { signal: controller.signal });
        if (!response.ok && response.status !== 404) throw new Error("Google request unavailable");
        const next: GoogleApprovalCard | null = response.ok ? await response.json() : null;
        if (controller.signal.aborted) return;
        setState(next);
        setError(false);
        if (next?.status === "preparing" || next?.status === "queued" || next?.status === "running") {
          timer = window.setTimeout(load, 1600);
        } else if (next && next.status !== "pending") historyChanged(profile);
      } catch {
        if (controller.signal.aborted) return;
        setError(true);
        timer = window.setTimeout(load, 3200);
      }
    };
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [id, profile, retry, shouldPoll, turn]);

  if (state === undefined)
    return error ? (
      <Button variant="outline" size="sm" onClick={() => setRetry((value) => value + 1)}>
        Retry loading Google request
      </Button>
    ) : (
      <p className="reply-status" role="status">
        Preparing the Google request…
      </p>
    );
  if (state === null) return <p className="reply-status">This Google request is no longer available.</p>;
  if (status === "complete" && state.gmail === "send") return <p role="status">Email sent.</p>;
  if (state.resumed) return <p role="status">Gmail request approved.</p>;
  if (status === "complete" && state.gmail === "read")
    return (
      <div className="google-approval-card">
        <p>Gmail approved. If Sammy is busy, continue when the current reply finishes.</p>
        <Button size="sm" type="button" disabled={!state.available || submitting} onClick={() => decide(true)}>
          Continue with result
        </Button>
      </div>
    );
  if (status === "complete" && state.href)
    return (
      <div className="reply-prose">
        <a className="text-link" href={state.href} target="_blank" rel="noreferrer">
          {state.linkLabel}
        </a>
      </div>
    );
  if (status === "declined") return <p className="reply-status">Google request declined.</p>;
  if (status === "failed" || status === "unknown")
    return (
      <div className="reply-prose">
        <p>
          {state.gmail
            ? status === "unknown" && state.gmail === "send"
              ? "Gmail didn’t confirm the send. Check Sent before trying again."
              : "Gmail couldn’t complete this request."
            : status === "unknown"
              ? "Google didn’t confirm the write. Check Google before trying again."
              : "Google couldn’t complete the file request."}
        </p>
        {state.href && (
          <a className="text-link" href={state.href} target="_blank" rel="noreferrer">
            Check the file in Google
          </a>
        )}
      </div>
    );
  if (working)
    return (
      <p className="reply-status" role="status">
        {status === "preparing"
          ? "Preparing the Google request…"
          : state.gmail
            ? "Working with Gmail…"
            : "Writing the Google file…"}
      </p>
    );

  function decide(approve: boolean) {
    startTransition(async () => {
      setError(false);
      try {
        const query = new URLSearchParams({ profile, turn, id });
        const response = await fetch("/api/google/approval?" + query, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ approve }),
        });
        if (!response.ok) throw new Error("Google request unavailable");
        const next: GoogleApprovalCard | null = await response.json();
        if (next) {
          setState(next);
          if (next.status !== "queued" && next.status !== "running") historyChanged(profile);
        } else setError(true);
      } catch {
        setError(true);
      }
    });
  }

  return (
    <div className="google-approval-card">
      <strong>{state.heading}</strong>
      {state.account && <small>{state.account}</small>}
      {state.href && (
        <a className="text-link" href={state.href} target="_blank" rel="noreferrer">
          Open the target in Google
        </a>
      )}
      {state.email && (
        <div className="google-email">
          <p>
            <strong>To</strong> {state.email.to.join(", ")}
          </p>
          {!!state.email.cc.length && (
            <p>
              <strong>Cc</strong> {state.email.cc.join(", ")}
            </p>
          )}
          {!!state.email.bcc.length && (
            <p>
              <strong>Bcc</strong> {state.email.bcc.join(", ")}
            </p>
          )}
          <p>
            <strong>Subject</strong> {state.email.subject}
          </p>
          <pre>{state.email.body}</pre>
        </div>
      )}
      {state.gmail === "read" && (
        <>
          <p>
            {state.preview?.[0]?.content
              ? String(state.preview[0].content)
              : (state.preview?.[0]?.detail ?? "Search all messages")}
          </p>
          <small>
            Sammy will use the result with your AI service for this reply. Your household admin can see the
            reply.
          </small>
        </>
      )}
      {!state.gmail && !!state.preview?.length && (
        <details>
          <summary>
            {state.slideCount
              ? "Preview " + state.slideCount + (state.slideCount === 1 ? " slide" : " slides")
              : "Preview changes"}
          </summary>
          <GoogleChanges changes={state.preview} />
        </details>
      )}
      {!state.available && (
        <p role="status">
          This request can’t run. Check the Google connection in Settings and ask Sammy again.
        </p>
      )}
      {error && <p role="status">The update didn’t go through. Try again.</p>}
      <div className="google-controls">
        <Button size="sm" type="button" disabled={!state.available || submitting} onClick={() => decide(true)}>
          {submitting ? "Saving…" : state.actionLabel}
        </Button>
        <Button size="sm" type="button" variant="outline" disabled={submitting} onClick={() => decide(false)}>
          Decline
        </Button>
      </div>
    </div>
  );
}
