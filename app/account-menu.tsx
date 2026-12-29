"use client";

import Link from "next/link";
import { Ellipsis, Settings2, ShieldQuestionMark } from "lucide-react";
import { Button } from "../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { householdUrl } from "../lib/household-controls";
import type { AvatarPreset } from "../lib/voice-presets";
import { SignOut } from "./auth-form";
import { ProfilePicture } from "./profile-picture";

export type ProfileMenuData = {
  viewVersion?: string;
  id: string;
  profile_slug: string | null;
  name: string;
  avatar: AvatarPreset;
  picture_version: string | null;
  color: string;
};
export function AccountMenu({ profile, compact = false }: { profile: ProfileMenuData; compact?: boolean }) {
  const picture = (
    <span className="account-picture">
      <ProfilePicture {...profile} version={profile.picture_version} />
    </span>
  );

  return (
    <DropdownMenu>
      {!compact && (
        <>
          {picture}
          <span className="min-w-0 truncate text-sm font-medium">{profile.name}</span>
        </>
      )}
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={compact ? "icon-lg" : "icon"}
          className="account-trigger"
          data-compact={compact}
          aria-label="Profile and settings"
        >
          {compact ? picture : <Ellipsis aria-hidden className="size-5" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side={compact ? "bottom" : "top"} className="account-menu">
        <DropdownMenuLabel className="member-menu-label">
          <ProfilePicture {...profile} version={profile.picture_version} />
          <span className="truncate">{profile.name}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href={householdUrl(profile, "settings")}>
            <Settings2 /> Settings
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/account/about/privacy">
            <ShieldQuestionMark /> Privacy &amp; help
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <SignOut menuItem />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
