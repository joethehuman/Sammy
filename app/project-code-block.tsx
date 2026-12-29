"use client";

import { useEffect, useId, useMemo, useState, useRef } from "react";
import { Check, CircleAlert, Copy, Maximize2 } from "lucide-react";
import { lockCodeScroll } from "./code-reader-scroll";
import { Card } from "../components/ui/card";
import type { CodeSection } from "./group-project-code";
import { Button } from "../components/ui/button";
import type { OpenArtifact } from "./artifact-preview";
import type { highlightCode } from "./code-highlight";

const labels = new Map(
  Object.entries({
    python: "Python",
    py: "Python",
    python3: "Python",
    jsx: "React JSX",
    react: "React JSX",
    tsx: "React TSX",
    html: "HTML",
    css: "CSS",
    django: "Django template",
    javascript: "JavaScript",
    js: "JavaScript",
    typescript: "TypeScript",
    ts: "TypeScript",
    cpp: "C++",
    csharp: "C#",
    cs: "C#",
    json: "JSON",
    sql: "SQL",
    php: "PHP",
    yaml: "YAML",
    bash: "Bash",
    sh: "Shell",
    powershell: "PowerShell",
  }),
);

export function CodeText({ source, language }: { source: string; language: string }) {
  const [highlight, setHighlight] = useState<typeof highlightCode>();
  useEffect(() => {
    let active = true;
    void import("./code-highlight")
      .then((module) => {
        if (active) setHighlight(() => module.highlightCode);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const body = useMemo(() => highlight?.(source, language) ?? source, [source, language, highlight]);
  return (
    <pre className="project-code-text">
      <code>{body}</code>
    </pre>
  );
}

export function CodeReader({ source, language, title }: { source: string; language: string; title: string }) {
  const reader = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reader.current) return lockCodeScroll(reader.current);
  }, []);
  return (
    <div
      ref={reader}
      className="artifact-scroll project-code-reader"
      tabIndex={0}
      role="region"
      aria-label={title + " source code"}
    >
      <CodeText source={source} language={language} />
    </div>
  );
}

export function CopyCode({ source }: { source: string }) {
  const [label, setLabel] = useState("Copy code");
  useEffect(() => {
    if (label === "Copy code") return;
    const timer = window.setTimeout(() => setLabel("Copy code"), 2000);
    return () => window.clearTimeout(timer);
  }, [label]);
  const Icon = label === "Copied" ? Check : label === "Copy failed" ? CircleAlert : Copy;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-lg"
      className="copy-code"
      aria-label="Copy code"
      title={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(source);
          setLabel("Copied");
        } catch {
          setLabel("Copy failed");
        }
      }}
    >
      <Icon className="size-[18px]" aria-hidden="true" />
      <span className="sr-only" role="status">
        {label === "Copy code" ? "" : label}
      </span>
    </Button>
  );
}

export function languageLabel(language: string) {
  return labels.get(language) ?? (language ? language[0].toUpperCase() + language.slice(1) : "Code");
}

export function sectionName(section: CodeSection, index: number) {
  return section.filename || `${languageLabel(section.language)} · ${index + 1}`;
}

export function ProjectCodeBlock({ sections, onOpen }: { sections: CodeSection[]; onOpen: OpenArtifact }) {
  const id = useId();
  const { source, language, filename } = sections[0];
  const label = languageLabel(language);
  const title = sections.length > 1 ? "Project code" : filename || label;
  const lines = source.replace(/\n$/, "").split("\n");
  const count = sections.every((section) => section.filename) ? "files" : "blocks";
  return (
    <Card className="project-code-card">
      <div className="project-code-header">
        <strong title={title}>{title}</strong>
        {sections.length > 1 && (
          <span className="project-code-count">
            {sections.length} {count}
          </span>
        )}
        <CopyCode source={source} />
        <Button
          type="button"
          variant="ghost"
          size="icon-lg"
          aria-label={sections.length > 1 ? "Open project code" : `Open ${title} code`}
          title="Expand code"
          onClick={(event) => onOpen({ kind: "code", title, href: "#" + id, sections }, event.currentTarget)}
        >
          <Maximize2 className="size-[18px]" aria-hidden="true" />
        </Button>
      </div>
      {(sections.length > 1 || filename) && (
        <div className="project-code-caption">
          {sections.length > 1 && filename && <span>{filename}</span>}
          {label}
        </div>
      )}
      <CodeText source={lines.slice(0, 5).join("\n")} language={language} />
      {lines.length > 5 && <small>{lines.length} lines</small>}
    </Card>
  );
}
