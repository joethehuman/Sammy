"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { guidanceLimit } from "../lib/instruction-preferences";
import { saveGuidance } from "./instruction-actions";
import { SettingsForm, SettingsSave } from "./settings-form";

type Draft = { base: number; text: string; source: number | null };

export function InstructionEditor({
  profile,
  name,
  active,
  version,
  previous,
}: {
  profile: string | null;
  name?: string;
  active: string;
  version: number;
  previous: string;
}) {
  const hint = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const limit = guidanceLimit(profile !== null);
  // Keep an edit and the revision it started from together. Saving a
  // different form can refresh this page while the owner is still typing.
  const [change, setChange] = useState<Draft | null>(null);
  const comparison = useRef<HTMLParagraphElement>(null);
  const draft = change?.text ?? active;
  const source = change?.source ?? null;
  const dirty = draft.trim() !== active;
  const conflict = change !== null && change.base !== version;
  useEffect(() => {
    if (conflict) comparison.current?.focus();
  }, [conflict]);
  const notice = name ? "Saved instructions for " + name + "." : "Household instructions saved.";

  function edit(text: string, source: number | null = null) {
    if (!conflict && text === active) return setChange(null);
    setChange({
      base: change?.base ?? version,
      text,
      source,
    });
  }
  function focusEditor() {
    editor.current?.focus({ preventScroll: true });
    editor.current?.scrollIntoView({ block: "center" });
  }

  async function save(form: FormData) {
    const error = await saveGuidance(profile, form);
    if (!error) setChange(null);
    return error;
  }

  return (
    <SettingsForm
      key={conflict ? "conflict" : "editor"}
      success={notice}
      action={save}
      className="form-stack guidance-editor"
    >
      <input type="hidden" name="version" value={change?.base ?? version} />
      {source !== null && <input type="hidden" name="restore" value={source} />}
      <label>
        <span className="sr-only">{name ? "Custom instructions for " + name : "Custom instructions"}</span>
        <small id={hint}>
          {name
            ? "Adds to household instructions for " + name + " only."
            : "Applies to everyone in chat, voice notes and calls."}{" "}
          Shared with the answering service. Keep private details out.
        </small>
        <Textarea
          ref={editor}
          name="guidance"
          maxLength={limit}
          value={draft}
          rows={5}
          placeholder="How would you like Sammy to respond?"
          aria-describedby={hint}
          onChange={(event) => edit(event.target.value)}
        />
        <span className="guidance-count">
          {draft.length} / {limit}
        </span>
      </label>
      {source !== null && <p role="status">Previous instructions loaded. Save to use them.</p>}
      {conflict && (
        <div className="guidance-body">
          <p role="alert" tabIndex={-1} ref={comparison}>
            Saved instructions changed in another tab. Compare your draft with the current text below.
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
        {!profile && (
          <a
            className="text-link small"
            target="_blank"
            rel="noreferrer"
            href="https://github.com/joethehuman/Sammy/blob/main/docs/household/sammy.md#change-the-shared-source"
          >
            Where to edit built-in prompts
          </a>
        )}
        {dirty || conflict ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setChange(null);
              focusEditor();
            }}
          >
            Discard draft
          </Button>
        ) : (
          version > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                edit(previous, version - 1);
                focusEditor();
              }}
            >
              Use previous as draft
            </Button>
          )
        )}
        <SettingsSave disabled={!dirty || conflict}>Save instructions</SettingsSave>
      </div>
    </SettingsForm>
  );
}
