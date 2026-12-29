"use client";

import { useId, useRef, useState, useTransition } from "react";
import { ArrowDown, Check, FileText, History, RotateCcw, WandSparkles } from "lucide-react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { guidanceLimit, reasonLimit, styleExamples } from "../lib/instruction-preferences";
import type { Preview, Surface } from "../lib/instruction-preview";
import type { InstructionPage } from "../lib/owner-instructions";
import { olderGuidance, previewGuidance, saveGuidance } from "./instruction-actions";
import { SettingsForm, SettingsSave } from "./settings-form";

const views: Array<[Surface, string]> = [
  ["chat", "Chat"],
  ["note", "Voice note"],
  ["live", "Live call"],
  ["delegation", "Delegated request"],
  ["project", "Project helper"],
];

function InstructionPreview({
  profile,
  draft,
  context,
}: {
  profile: string | null;
  draft: string;
  context: string;
}) {
  const [pending, start] = useTransition();
  const [view, select] = useState<Surface>("chat");
  const [result, setResult] = useState<{
    draft: string;
    context: string;
    surface: Surface;
    details?: Preview;
  }>();
  const active = result?.draft === draft && result.context === context && result.surface === view;
  const details = active && result?.details;
  function load(surface: Surface) {
    select(surface);
    start(async () => {
      try {
        const details = await previewGuidance(profile, draft, surface);
        setResult({ draft, context, surface, details });
      } catch {
        setResult({ draft, context, surface });
      }
    });
  }

  return (
    <details
      className="guidance-disclosure"
      onToggle={(event) => {
        if (event.currentTarget.open && !pending) load(view);
      }}
    >
      <summary>
        <FileText size={17} aria-hidden /> Preview system instructions
      </summary>
      <div className="guidance-body">
        <p>
          This preview uses the real instruction builder with a fictional profile, empty history and no
          connected accounts. It never runs a model, sends audio or saves the draft. Tools reflect saved rules.
          Save rule changes first, then update the preview.
        </p>
        <div className="guidance-buttons" role="group" aria-label="Choose an example">
          {views.map(([id, title]) => (
            <Button
              key={id}
              type="button"
              variant={view === id ? "secondary" : "outline"}
              size="sm"
              aria-pressed={view === id}
              disabled={pending}
              onClick={() => load(id)}
            >
              {title}
            </Button>
          ))}
        </div>
        {pending ? (
          <p role="status">Building the example…</p>
        ) : !details ? (
          <>
            {active && <p role="alert">Couldn’t build this preview. Check the draft and try again.</p>}
            <Button type="button" variant="outline" onClick={() => load(view)}>
              Update preview
            </Button>
          </>
        ) : (
          <section aria-label="Effective instructions" className="guidance-body">
            <p role="status">
              <strong>{details.example}</strong>
            </p>
            {!details.enabled && (
              <p>This path is off or needs setup. You can still inspect its instructions here.</p>
            )}
            {view === "project" ? (
              <p>
                The helper does not receive the household or profile instructions. Sammy can use your
                preferences to explain the result.
              </p>
            ) : (
              <>
                <p>
                  At runtime Sammy also receives the current question, relevant history and any permitted facts.
                  The tools vary with permissions, device support and the request.
                </p>
                <p>
                  <strong>Example tools</strong> {details.tools.join(", ") || "None"}
                </p>
              </>
            )}
            <pre tabIndex={0} aria-label="Full system instructions">
              {details.system}
            </pre>
          </section>
        )}
      </div>
    </details>
  );
}

export function InstructionEditor({
  profile,
  name,
  history,
  previewContext,
  zone,
}: {
  profile: string | null;
  name?: string;
  history: InstructionPage;
  previewContext: string;
  zone: string;
}) {
  const hint = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const limit = guidanceLimit(profile !== null);
  const [{ versions, before }, setHistory] = useState(history);
  const [pending, start] = useTransition();
  const [error, setError] = useState(false);
  const latest = versions[0];
  const active = latest?.guidance ?? "";
  const version = latest?.revision ?? 0;
  const [draft, setDraft] = useState(active);
  const [source, restoring] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const dirty = draft.trim() !== active;
  const dates = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: zone });
  const notice = name ? "Saved instructions for " + name + "." : "Household instructions saved.";

  function edit(text: string, original: number | null = null) {
    setDraft(text);
    restoring(original);
  }
  function more() {
    if (before === null || pending) return;
    start(async () => {
      try {
        const older = await olderGuidance(profile, String(before));
        setHistory({ versions: [...versions, ...older.versions], before: older.before });
        setError(false);
      } catch {
        setError(true);
      }
    });
  }

  return (
    <SettingsForm
      success={notice}
      action={saveGuidance.bind(null, profile)}
      className="form-stack guidance-editor"
    >
      <input type="hidden" name="version" value={version} />
      <p className="muted small" role="status">
        {version
          ? "Saved v" + version + " · " + dates.format(latest.createdAt) + " (" + zone + ")"
          : "Using Sammy’s default instructions"}
      </p>
      {source !== null && <input type="hidden" name="restore" value={source} />}
      <p>
        {name ? (
          <>
            These preferences add to the shared instructions for <strong>{name}</strong> in chat, voice notes
            and calls.
          </>
        ) : (
          <>
            Start with Sammy’s usual curious, playful style. Add guidance for every profile, including paired
            handhelds.
          </>
        )}
      </p>
      <div className="guidance-buttons" role="group" aria-label="Add an example to the draft">
        {styleExamples.map(({ label, text }) => (
          <Button
            key={label}
            variant="outline"
            size="sm"
            type="button"
            disabled={draft.includes(text) || draft.length + text.length + 1 > limit}
            onClick={() => edit([draft.trimEnd(), text].filter(Boolean).join("\n"))}
          >
            {draft.includes(text) ? <Check aria-hidden /> : <WandSparkles aria-hidden />}
            {label}
          </Button>
        ))}
      </div>
      <label>
        {name ? "Extra guidance for " + name : "Our instructions"}
        <Textarea
          ref={editor}
          name="guidance"
          maxLength={limit}
          value={draft}
          rows={5}
          placeholder="When we ask for a science activity, start with materials we might have at home."
          aria-describedby={hint}
          onChange={(event) => edit(event.target.value)}
        />
        <span className="guidance-count">
          {draft.length} / {limit}
        </span>
      </label>
      <p id={hint}>
        {name ? "This person may hear what you write." : "Anyone in the household may hear what you write."}{" "}
        Keep passwords, sensitive details and other people’s information out. These instructions go to the
        answering provider. They cannot grant tools or change family review. Set access, quiet hours and memory
        in Parental controls.
      </p>
      <InstructionPreview profile={profile} draft={draft} context={previewContext} />
      {dirty && (
        <label>
          What changed? (optional, owners only)
          <Input
            name="explanation"
            maxLength={reasonLimit}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      )}
      <p>
        New messages and voice notes use the saved version. Reconnect an active call to hear changes. Work
        already underway can keep its original instructions.
      </p>
      {source !== null && (
        <p role="status">
          {source ? "Version " + source : "The default"} is ready to restore. Save to make it active.
        </p>
      )}
      <div className="guidance-controls">
        <Button variant="ghost" type="button" disabled={!draft} onClick={() => edit("", active ? 0 : null)}>
          <RotateCcw aria-hidden /> {name ? "Clear extra guidance" : "Restore defaults"}
        </Button>
        {dirty && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              edit(active);
              setReason("");
            }}
          >
            Discard draft
          </Button>
        )}
        <SettingsSave disabled={!dirty}>
          {source !== null ? "Save restored version" : "Save instructions"}
        </SettingsSave>
      </div>
      <details className="guidance-disclosure">
        <summary>
          <History size={17} aria-hidden /> Version history {version ? "· Current v" + version : "· Default"}
        </summary>
        <div className="guidance-body">
          <p>
            Only owners see this history. Each save adds a version. Clearing the text keeps older versions
            available to restore. Times use {zone}.
          </p>
          {versions.map((row) => (
            <article key={row.revision}>
              <strong>
                v{row.revision} · {dates.format(row.createdAt)} · {row.author}
              </strong>
              {row.restoredFrom !== null && (
                <p>{row.restoredFrom ? "Restored v" + row.restoredFrom : "Restored defaults"}</p>
              )}
              {row.explanation && <p>{row.explanation}</p>}
              <p className="guidance-copy">{row.guidance || "No extra guidance."}</p>
              {row.revision !== version && row.guidance !== active && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    edit(row.guidance, row.revision);
                    editor.current?.focus({ preventScroll: true });
                    editor.current?.scrollIntoView({ block: "center" });
                  }}
                >
                  Use v{row.revision} as draft
                </Button>
              )}
            </article>
          ))}
          {before !== null && (
            <Button type="button" variant="outline" disabled={pending} onClick={more}>
              <ArrowDown aria-hidden /> Load older versions
            </Button>
          )}
          {error && <p role="alert">Couldn’t load older versions. Please try again.</p>}
        </div>
      </details>
    </SettingsForm>
  );
}
