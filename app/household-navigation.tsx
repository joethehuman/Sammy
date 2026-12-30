"use client";

import Link, { useLinkStatus } from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, type FocusEvent, type ReactNode } from "react";
import {
  Archive,
  ArrowLeft,
  ArrowUpRight,
  BookMarked,
  Cable,
  ChartNoAxesCombined,
  Check,
  ChevronDown,
  CircleUserRound,
  Cpu,
  KeyRound,
  MapPin,
  Menu,
  Radio,
  Settings2,
  Shield,
  type LucideIcon,
} from "lucide-react";
import { Button } from "../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { householdAdminUrl, replyReviewPath, type HouseholdSection } from "../lib/household-admin-url";
import { householdUrl } from "../lib/household-controls";
import { SignOut } from "./auth-form";
import { ProfilePicture } from "./profile-picture";
import { Brand } from "./sammy";
import { modelGroups } from "./settings-models";
import { useSettingsSections } from "./use-settings-sections";
import "./settings.css";

const pages = [
  { id: "overview", label: "Overview", icon: ChartNoAxesCombined },
  { id: "controls", label: "Parental controls", icon: Shield },
  { id: "models", label: "Models & tools", icon: Cpu },
  { id: "settings", label: "Settings", icon: Settings2 },
] as const;

// Old bookmarks and direct links such as Settings → Billing still land on a heading.
const landmarks: Record<HouseholdSection, string[]> = {
  overview: ["profiles", "spend", "activity"],
  controls: ["rules", "access", "guidance", "reply-review"],
  settings: ["personality", "retention", "time-zone", "help", "billing", "security"],
  models: ["routes", ...modelGroups.map((group) => group.id), "tools", "services"],
};

type Entry = { id: string; label: string; icon: LucideIcon; href?: string; current?: "page" | "location" };
type Person = { id: string; name: string; color?: string; picture_version?: string | null };
type Profile = Person & { profile_slug: string | null };

export function HouseholdNavigation() {
  const pathname = usePathname();
  const search = useSearchParams();
  const router = useRouter();
  // Fragments never reach the server. Keep existing bookmarks to moved tools working.
  useEffect(() => {
    if (pathname === householdAdminUrl("settings") && location.hash === "#tools")
      router.replace(householdAdminUrl("models") + "#tools");
  }, [pathname, router]);
  const review = pathname === replyReviewPath;
  const page = pages.find(
    ({ id }) =>
      householdAdminUrl(id) === pathname ||
      (id === "overview" && pathname === householdAdminUrl() + "/overview"),
  );
  const active =
    page?.id ?? (review ? "controls" : pathname === "/account/household/reviews" ? "models" : undefined);
  const profile = review ? search.get("profile") : search.get("ruleProfile");
  const links: Entry[] = pages.map((item) => ({
    ...item,
    href: householdAdminUrl(item.id, profile ?? undefined),
    current: item.id === active ? (page ? "page" : "location") : undefined,
  }));
  return (
    <Navigation
      key={pathname + search.toString()}
      kind="household"
      links={links}
      targets={page ? landmarks[page.id] : []}
    >
      {page ? (
        <Link href={householdAdminUrl()} className="brand-link" aria-label="Sammy household">
          <Brand />
        </Link>
      ) : (
        <HouseholdBack />
      )}
    </Navigation>
  );
}

type PersonalProps =
  | { view: "settings"; google: boolean }
  | { view: "manage" | "devices"; profiles: Profile[]; profile: Profile };

export function ProfileNavigation(props: PersonalProps) {
  const { view } = props;
  const links: Entry[] = [
    { id: "profile", label: "Profile", icon: CircleUserRound },
    { id: "sammy", label: "Customize Sammy", icon: Settings2 },
    { id: "location", label: "Location & units", icon: MapPin },
  ];
  if (props.view === "settings") {
    links.push({ id: "memory", label: "Memory", icon: BookMarked });
    if (props.google) links.push({ id: "google", label: "Google Workspace", icon: Cable });
    links.push({ id: "threads", label: "Threads", icon: Archive });
    return (
      <Navigation kind="member" links={links}>
        <h1>Settings</h1>
      </Navigation>
    );
  }

  const { profile } = props;
  links.push({ id: "sign-in", label: "Sign-in & account", icon: KeyRound });
  if (view === "devices") {
    for (const link of links) link.href = householdUrl(profile, "manage") + "#" + link.id;
  }
  links.push({
    id: "device",
    label: "Device",
    icon: Radio,
    href: householdUrl(profile, "devices"),
    current: view === "devices" ? "page" : undefined,
  });
  links.push({
    id: "controls",
    label: "Parental controls",
    icon: Shield,
    href: householdAdminUrl("controls", profile.id),
  });
  return (
    <Navigation key={profile.id + view} kind="editor" links={links} editor={props}>
      <HouseholdBack />
    </Navigation>
  );
}

function HouseholdBack() {
  return (
    <Link href={householdAdminUrl()} className="household-back" aria-label="Back to household">
      <ArrowLeft aria-hidden />
      <span>Household</span>
    </Link>
  );
}

// Start keyboard navigation on the current item, including on short screens.
function focusCurrent(event: FocusEvent<HTMLDivElement>) {
  if (event.target !== event.currentTarget) return;
  const item = event.currentTarget.querySelector<HTMLElement>("[aria-current]");
  if (!item) return;
  event.preventDefault();
  item.focus();
}

function Identity({ person }: { person: Person }) {
  return (
    <>
      {person.color && (
        <ProfilePicture
          id={person.id}
          name={person.name}
          color={person.color}
          version={person.picture_version ?? null}
          size={28}
        />
      )}
      <span>{person.name}</span>
    </>
  );
}

export function ProfilePicker({
  selected,
  profiles,
  scroll,
}: {
  selected?: Person;
  profiles: (Person & { href: string })[];
  scroll?: boolean;
}) {
  if (!profiles.length) return null;
  if (selected && profiles.length === 1)
    return (
      <div className="settings-person">
        <Identity person={selected} />
      </div>
    );
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          className="settings-person"
          aria-label={selected ? "Switch profile, currently " + selected.name : "Choose profile"}
        >
          {selected ? <Identity person={selected} /> : "Choose profile"}
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent onFocus={focusCurrent} className="settings-menu" align="start" collisionPadding={12}>
        <DropdownMenuLabel>Switch profile</DropdownMenuLabel>
        {profiles.map((option) => (
          <DropdownMenuItem asChild key={option.id}>
            <Link
              prefetch={false}
              scroll={scroll}
              aria-current={option.id === selected?.id ? "page" : undefined}
              href={option.href}
            >
              <Identity person={option} />
              {option.id === selected?.id && <Check className="ml-auto" aria-hidden />}
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Navigation({
  kind,
  children,
  links,
  targets,
  editor,
}: {
  kind: "household" | "member" | "editor";
  children: ReactNode;
  links: Entry[];
  targets?: string[];
  editor?: Exclude<PersonalProps, { view: "settings" }>;
}) {
  const anchors = links.filter((link) => !link.href).map((link) => link.id);
  // Keep the deletion deep link and focus target within the account section.
  if (editor?.view === "manage") anchors.push("delete");
  const { navigation, current: section, follow, available } = useSettingsSections(targets ?? anchors);
  const current = section === "delete" ? "sign-in" : section;
  const jumping = useRef(false);
  const selected = links.find((link) => link.current || (!link.href && link.id === current));
  const household = kind === "household";

  function renderLink({ id, href, label, icon: Icon, current: page }: Entry, compact: boolean) {
    if (!href && !available.includes(id)) return null;
    const contents = (
      <>
        {compact && <Icon aria-hidden />}
        <span>{label}</span>
      </>
    );
    const link = href ? (
      <Link key={id} href={href} prefetch={true} aria-current={page}>
        {contents}
        {editor && !page && (id === "device" || id === "controls") && <ArrowUpRight aria-hidden />}
        <Pending />
      </Link>
    ) : (
      <a
        key={id}
        href={"#" + id}
        aria-current={id === current ? "location" : undefined}
        onClick={(event) => {
          follow(event, id);
          jumping.current = compact && event.defaultPrevented;
        }}
      >
        {contents}
      </a>
    );
    return compact ? (
      <DropdownMenuItem key={id} asChild>
        {link}
      </DropdownMenuItem>
    ) : (
      link
    );
  }

  const selector = (
    <div className="section-selector">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            aria-label={
              (household ? "Household pages" : "Go to section") +
              ", currently " +
              (selected?.label ?? "Settings")
            }
          >
            {household ? (
              <Menu aria-hidden />
            ) : (
              <>
                <span>{selected?.label ?? "Settings"}</span>
                <ChevronDown aria-hidden />
              </>
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          onFocus={focusCurrent}
          className="settings-menu section-menu"
          align={household ? "start" : "end"}
          collisionPadding={12}
          onCloseAutoFocus={(event) => {
            if (jumping.current) event.preventDefault();
            jumping.current = false;
          }}
        >
          {links.map((entry) => renderLink(entry, true))}
          {editor && (
            <>
              <DropdownMenuSeparator />
              <SignOut menuItem />
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  return (
    <nav
      className={"settings-navigation " + kind + "-navigation"}
      ref={navigation}
      aria-label={household ? "Household" : "Settings sections"}
    >
      {household && selector}
      {children}
      {editor && (
        <ProfilePicker
          selected={editor.profile}
          profiles={editor.profiles.map((option) => ({
            ...option,
            href: householdUrl(option, editor.view) + (section ? "#" + section : ""),
          }))}
        />
      )}
      <div className="section-links">{links.map((entry) => renderLink(entry, false))}</div>
      {!household && selector}
      {kind !== "member" && <SignOut />}
    </nav>
  );
}

function Pending() {
  const { pending } = useLinkStatus();
  return pending ? (
    <span className="sr-only" data-pending="true" role="status">
      Loading page…
    </span>
  ) : null;
}
