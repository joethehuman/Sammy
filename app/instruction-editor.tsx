"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { ArrowDown, Check, Download, FileText, History, RotateCcw, WandSparkles } from "lucide-react";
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

function FullInstructions({ system, guidance }: Preview) {
  const line = useRef<HTMLElement>(null);
  function showGuidance() {
    const mark = line.current;
    const prompt = mark?.parentElement;
    if (!mark || !prompt) return;
    // A long preference can fill several screens. Show its beginning and
    // a little surrounding context, even when the full prompt is scrolled.
    mark.focus({ preventScroll: true });
    prompt.scrollTop = mark.offsetTop - 48;
    prompt.scrollIntoView({ block: "center" });
  }
  return (
    <>
      <div className="guidance-heading">
        <strong>Full system instructions</strong>
        {guidance && (
          <Button type="button" size="sm" variant="link" onClick={showGuidance}>
            <ArrowDown aria-hidden /> Jump to guidance
          </Button>
        )}
      </div>
      <pre tabIndex={0} aria-label="Full system instructions">
        {guidance ? (
          <>
            {system.slice(0, guidance.start)}
            <mark tabIndex={-1} ref={line}>
              {system.slice(guidance.start, guidance.end)}
            </mark>
            {system.slice(guidance.end)}
          </>
        ) : (
          system
        )}
      </pre>
    </>
  );
}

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
            <FullInstructions {...details} />
          </section>
        )}
      </div>
    </details>
  );
}

function VersionHistory({
  profile,
  history,
  zone,
  timestamp,
  restore,
}: {
  profile: string | null;
  history: InstructionPage;
  zone: string;
  timestamp: (when: Date) => string;
  restore: (text: string, revision: number) => void;
}) {
  const [{ versions, before }, setHistory] = useState(history);
  const [pending, start] = useTransition();
  const [error, setError] = useState(false);
  const version = versions[0]?.revision ?? 0;
  const active = versions[0]?.guidance ?? "";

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
              v{row.revision} · {timestamp(row.createdAt)} · {row.author}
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
                onClick={() => restore(row.guidance, row.revision)}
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
  );
}

type Draft = { base: number; text: string; source: number | null; reason: string };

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
  const latest = history.versions[0];
  const active = latest?.guidance ?? "";
  const version = latest?.revision ?? 0;

  // Keep an edit and the revision it started from together. Saving a
  // different form can refresh this page while the owner is still typing.
  const [change, setChange] = useState<Draft | null>(null);
  const submitted = useRef(false);
  const versionLabel = useRef<HTMLParagraphElement>(null);
  const comparison = useRef<HTMLParagraphElement>(null);
  const draft = change?.text ?? active;
  const source = change?.source ?? null;
  const dirty = draft.trim() !== active;
  const conflict = change !== null && change.base !== version;
  useEffect(() => {
    // A fresh version remounts the form. Return keyboard focus to the
    // result only when this editor initiated the save.
    if (!submitted.current) return;
    submitted.current = false;
    if (document.activeElement !== document.body) return;
    const result = conflict ? comparison.current : versionLabel.current;
    result?.focus({ preventScroll: true });
    result?.scrollIntoView({ block: "center" });
  }, [conflict, version]);

  // Node and WebKit use different separators for a combined date and time.
  // Use the same text for the server render and the hydrated history.
  const dates = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: zone });
  const times = new Intl.DateTimeFormat("en-US", { timeStyle: "short", timeZone: zone });
  const timestamp = (when: Date) => dates.format(when) + ", " + times.format(when).replace(/\s+/gu, " ");
  const notice = name ? "Saved instructions for " + name + "." : "Household instructions saved.";

  function edit(text: string, source: number | null = null) {
    submitted.current = false;
    if (!conflict && text === active) return setChange(null);
    setChange({
      base: change?.base ?? version,
      text,
      source,
      reason: change?.reason ?? "",
    });
  }
  function focusEditor() {
    editor.current?.focus({ preventScroll: true });
    editor.current?.scrollIntoView({ block: "center" });
  }

  async function save(form: FormData) {
    const error = await saveGuidance(profile, form);
    submitted.current = true;
    if (!error) setChange(null);
    return error;
  }

  return (
    <SettingsForm key={version} success={notice} action={save} className="form-stack guidance-editor">
      <input type="hidden" name="version" value={change?.base ?? version} />
      <p className="muted small" role="status" tabIndex={-1} ref={versionLabel}>
        {version
          ? "Saved v" + version + " · " + timestamp(latest.createdAt) + " (" + zone + ")"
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
      <div className="guidance-buttons" role="group" aria-label="Instruction examples">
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
        <Button asChild variant="link" size="sm">
          <a href="/examples/sammy-instructions.txt" download>
            <Download aria-hidden /> Download examples
          </a>
        </Button>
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
      {change && (dirty || conflict) && (
        <label>
          What changed? (optional, owners only)
          <Input
            name="explanation"
            maxLength={reasonLimit}
            value={change.reason}
            onChange={(event) => setChange({ ...change, reason: event.target.value })}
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
      {conflict && (
        <div className="guidance-body">
          <p role="alert" tabIndex={-1} ref={comparison}>
            These instructions changed in another tab. Your draft is still here. Compare it with saved v
            {version} before continuing.
          </p>
          <p className="guidance-copy">{active || "No extra guidance."}</p>
          <div className="guidance-buttons">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setChange(dirty ? { ...change, base: version } : null);
                focusEditor();
              }}
            >
              Keep my draft
            </Button>
          </div>
        </div>
      )}
      <div className="guidance-controls">
        <Button variant="ghost" type="button" disabled={!draft} onClick={() => edit("", active ? 0 : null)}>
          <RotateCcw aria-hidden /> {name ? "Clear extra guidance" : "Restore defaults"}
        </Button>
        {(dirty || conflict) && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setChange(null);
              focusEditor();
            }}
          >
            Discard draft
          </Button>
        )}
        <SettingsSave disabled={!dirty || conflict}>
          {source !== null ? "Save restored version" : "Save instructions"}
        </SettingsSave>
      </div>
      <VersionHistory
        profile={profile}
        history={history}
        zone={zone}
        timestamp={timestamp}
        restore={(text, revision) => {
          edit(text, revision);
          focusEditor();
        }}
      />
    </SettingsForm>
  );
}
