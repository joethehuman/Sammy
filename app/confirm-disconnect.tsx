"use client";

import type { ReactNode } from "react";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
import { SettingsFooter, SettingsForm } from "./settings-form";
import { Submit } from "./submit";

export function ConfirmDisconnect({
  label,
  title,
  description,
  action,
  children,
}: {
  label: string;
  title: string;
  description: string;
  action: (form: FormData) => Promise<void | string>;
  children?: ReactNode;
}) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" className="danger" type="button">
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent className="settings-confirm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <SettingsForm action={action} pendingLabel="Disconnecting…" success="Disconnected.">
          {children}
          <SettingsFooter>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Submit variant="destructive">{label}</Submit>
            </DialogFooter>
          </SettingsFooter>
        </SettingsForm>
      </DialogContent>
    </Dialog>
  );
}
