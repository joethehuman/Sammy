"use client";

import { Archive, ArchiveRestore, Ellipsis, Pencil, Pin, PinOff } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogTitle } from "../components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Input } from "../components/ui/input";
import type { ThreadSummary } from "../lib/chat-history";
import { newThreadTitle } from "../lib/chat-title";
import { editSidebarChat } from "./actions";

export type ThreadChange = "archive" | "restore" | "rename" | "pin" | "unpin";
export function ThreadMenu({
  thread,
  profile,
  archived,
  onChange,
}: {
  thread: ThreadSummary;
  profile: string;
  archived: boolean;
  onChange: (id: string, change: ThreadChange, title: string) => void;
}) {
  const name = thread.title || newThreadTitle;
  const trigger = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function change(operation: ThreadChange, title = "") {
    setBusy(true);
    setError("");
    const form = new FormData();
    for (const [key, value] of Object.entries({ profile, conversation: thread.id, operation, title }))
      form.set(key, value);
    try {
      if (!(await editSidebarChat(form))) throw new Error();
      setRenaming(false);
      onChange(thread.id, operation, title.trim());
    } catch {
      setError("Couldn’t update this thread. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            className="thread-options"
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            aria-label={`Options for ${name}`}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (renaming) event.preventDefault();
          }}
        >
          {!archived && (
            <DropdownMenuItem onSelect={() => void change(thread.pinned ? "unpin" : "pin")}>
              {thread.pinned ? <PinOff /> : <Pin />}
              {thread.pinned ? "Unpin" : "Pin"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onSelect={() => {
              setError("");
              setRenaming(true);
            }}
          >
            <Pencil />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void change(archived ? "restore" : "archive")}>
            {archived ? <ArchiveRestore /> : <Archive />}
            {archived ? "Restore" : "Archive"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={renaming} onOpenChange={setRenaming}>
        <DialogContent
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
        >
          <DialogTitle>Rename thread</DialogTitle>
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void change("rename", String(new FormData(event.currentTarget).get("title")));
            }}
          >
            <label>
              Thread name
              <Input
                autoFocus
                name="title"
                defaultValue={name}
                maxLength={80}
                required
                onFocus={(event) => event.target.select()}
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={busy}>
                Save name
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {!renaming && error && <small role="alert">{error}</small>}
    </>
  );
}
