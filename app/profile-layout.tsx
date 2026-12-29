"use client";

import { Bookmark, ChevronDown, Compass, ListFilter, PanelLeftClose, PanelLeftOpen, Plus } from "lucide-react";
import Link, { useLinkStatus } from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Activity,
  Suspense,
  use,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  type ReactNode,
} from "react";
import { SavedViewQuery } from "./saved-view-query";
import { savedFilter } from "../lib/saved-filters";
import { createPortal } from "react-dom";
import { Button } from "../components/ui/button";
import { Dialog, DialogCloseButton, DialogContent, DialogTitle, DialogTrigger } from "../components/ui/dialog";
import type { ThreadPage } from "../lib/chat-history";
import { newThreadTitle } from "../lib/chat-title";
import { householdUrl, sidebarPreferenceKey, type HouseholdView } from "../lib/household-controls";
import { AccountMenu, type ProfileMenuData } from "./account-menu";
import { openConversation } from "./actions";
import { AdminProfileBanner } from "./admin-profile-banner";
import { Brand } from "./sammy";
import { ConversationList, useConversationList } from "./conversation-list";
import { ActivityProvider, ProfileActivity, WorkingIndicator } from "./profile-activity";
import { LoadingStatus } from "./workspace-loading";

const navigation = [
  { id: "chat", label: "Sammy" },
  { id: "saved", label: "Saved", icon: Bookmark },
  { id: "explore", label: "Explore", icon: Compass },
] as const;

// Keep the latest choice when a client navigation reuses an older server response.
let sidebarOverride: boolean | undefined;
const sidebarListeners = new Set<() => void>();

function subscribeToSidebar(listener: () => void) {
  sidebarListeners.add(listener);
  return () => {
    sidebarListeners.delete(listener);
  };
}

function saveSidebarPreference(collapsed: boolean) {
  sidebarOverride = collapsed;
  const value = collapsed ? "collapsed" : "expanded";
  try {
    document.cookie = `${sidebarPreferenceKey}=${value}; Path=/; Max-Age=31536000; SameSite=Lax`;
    localStorage.setItem(sidebarPreferenceKey, value);
  } catch {
    /* The choice still applies to this tab. */
  }
  sidebarListeners.forEach((listener) => listener());
}

export type ProfileLayoutProps = {
  profile: ProfileMenuData;
  library?: ReactNode;
  admin: boolean;
  view?: HouseholdView;
  selected?: string;
  timeZone: string;
  initial: Promise<ThreadPage | null>;
  sammyIcon: ReactNode;
  initialSidebarCollapsed?: boolean;
};

function SidebarThreads({
  profile,
  initial,
  current,
  timeZone,
  onChoose,
  drawerHost,
}: Pick<ProfileLayoutProps, "profile" | "initial" | "timeZone"> & {
  current?: string;
  onChoose: () => void;
  drawerHost: HTMLDivElement | null;
}) {
  const page = use(initial);
  const router = useRouter();
  if (page)
    return (
      <LoadedSidebarThreads
        drawerHost={drawerHost}
        profile={profile}
        page={page}
        current={current}
        timeZone={timeZone}
        onChoose={onChoose}
      />
    );
  const list = (
    <div>
      <p className="muted small" role="status">
        Threads couldn’t load.
      </p>
      <Button variant="ghost" size="sm" onClick={() => router.refresh()}>
        Retry
      </Button>
    </div>
  );
  return drawerHost ? createPortal(list, drawerHost) : list;
}

function LoadedSidebarThreads({
  profile,
  page,
  current,
  timeZone,
  onChoose,
  drawerHost,
}: {
  drawerHost: HTMLDivElement | null;
  profile: ProfileMenuData;
  page: ThreadPage;
  current?: string;
  timeZone: string;
  onChoose: () => void;
}) {
  const recent = useConversationList(profile, page, current);
  const list = (
    <ConversationList
      profile={profile}
      timeZone={timeZone}
      list={recent}
      current={current}
      onChoose={onChoose}
    />
  );
  return drawerHost ? createPortal(list, drawerHost) : list;
}

export function ProfileLayout({
  profile,
  admin,
  view: legacyView,
  selected,
  timeZone,
  initial,
  sammyIcon,
  initialSidebarCollapsed,
  children,
  library,
}: ProfileLayoutProps & {
  children: ReactNode;
}) {
  const route = useParams<{ thread?: string[] }>();
  const pathname = usePathname();
  const view = legacyView ?? (pathname.split("/")[2] as HouseholdView);
  const params = useSearchParams();
  const [lastSavedQuery, setLastSavedQuery] = useState("");
  const savedParams = new URLSearchParams();
  const kind = savedFilter(params.get("kind"));
  if (kind !== "all") savedParams.set("kind", kind);
  if (params.get("layout") === "list") savedParams.set("layout", "list");
  const savedQuery = view === "saved" ? savedParams.toString() : lastSavedQuery;
  useEffect(() => {
    if (view === "saved") setLastSavedQuery(savedQuery);
  }, [view, savedQuery]);
  const savedPath = householdUrl(profile, "saved");
  const savedHref = profile.profile_slug && savedQuery ? savedPath + "?" + savedQuery : savedPath;
  const current = selected ?? route.thread?.[0];
  const mainChat = view === "chat" && !current;
  const root = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [drawerHost, setDrawerHost] = useState<HTMLDivElement | null>(null);
  const [threadsOpen, setThreadsOpen] = useState(true);
  const [creating, startCreating] = useTransition();
  const [createError, setCreateError] = useState("");
  const collapsed = useSyncExternalStore(
    subscribeToSidebar,
    () => sidebarOverride ?? initialSidebarCollapsed ?? false,
    () => initialSidebarCollapsed ?? false,
  );
  const sidebar = useId();
  useEffect(() => {
    if (initialSidebarCollapsed !== undefined || sidebarOverride !== undefined) return;
    // Migrate preferences saved before the server could render the sidebar state.
    try {
      const value = localStorage.getItem(sidebarPreferenceKey);
      if (value === "collapsed" || value === "expanded") saveSidebarPreference(value === "collapsed");
    } catch {
      /* Keep the default. */
    }
  }, [initialSidebarCollapsed]);
  const isChat = view === "chat";

  useEffect(() => {
    const handheld = window.matchMedia("(max-width: 800px)");
    const closeDrawer = () => {
      if (!handheld.matches) setOpen(false);
    };
    handheld.addEventListener("change", closeDrawer);
    return () => handheld.removeEventListener("change", closeDrawer);
  }, []);

  useEffect(() => {
    const workspace = root.current;
    const viewport = window.visualViewport;
    if (!isChat || !workspace || !viewport) return;

    let unfocusedHeight = viewport.height;
    let layoutWidth = window.innerWidth;
    const update = () => {
      if (viewport.scale !== 1) return;
      // Some browsers also shrink innerHeight. Keep the height from before typing.
      if (document.activeElement?.id !== "chat-message" || layoutWidth !== window.innerWidth) {
        unfocusedHeight = viewport.height;
        layoutWidth = window.innerWidth;
      }
      workspace.style.setProperty("--chat-viewport-height", `${viewport.height}px`);
      workspace.style.setProperty("--chat-viewport-top", `${viewport.offsetTop}px`);
      workspace.toggleAttribute(
        "data-chat-keyboard",
        Math.max(window.innerHeight, unfocusedHeight) - viewport.height > 120,
      );
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      workspace.style.removeProperty("--chat-viewport-height");
      workspace.style.removeProperty("--chat-viewport-top");
      workspace.removeAttribute("data-chat-keyboard");
    };
  }, [isChat]);

  function createThread() {
    setCreateError("");
    startCreating(async () => {
      const form = new FormData();
      form.set("profile", profile.id);
      try {
        const href = await openConversation(form);
        setOpen(false);
        router.push(href, { scroll: false });
      } catch {
        setCreateError("Couldn’t open a new thread. Try again.");
      }
    });
  }

  const list = (
    <Suspense fallback={<LoadingStatus>Loading threads…</LoadingStatus>}>
      <SidebarThreads
        profile={profile}
        initial={initial}
        current={current}
        timeZone={timeZone}
        drawerHost={drawerHost}
        onChoose={() => setOpen(false)}
      />
    </Suspense>
  );
  const threads = { expanded: threadsOpen, creating, createError, onCreate: createThread };

  const drawer = (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setThreadsOpen(true);
        setOpen(nextOpen);
      }}
    >
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-lg"
          className="mobile-nav-toggle"
          aria-label="Open threads and navigation"
        >
          <ListFilter aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent
        className="chat-drawer translate-x-0 translate-y-0"
        overlayClassName="chat-drawer-backdrop"
        showCloseButton={false}
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          if (document.activeElement?.id === "chat-message") event.preventDefault();
        }}
      >
        <div className="chat-drawer-heading">
          <DialogTitle>
            <Brand />
            <span className="sr-only"> threads and navigation</span>
          </DialogTitle>
          <DialogCloseButton label="Close navigation" />
        </div>
        <div className="thread-navigation">
          <WorkspaceNavigation
            savedHref={savedHref}
            profile={profile}
            view={view}
            mainChat={mainChat}
            sammyIcon={sammyIcon}
            onChoose={() => setOpen(false)}
          />
          <ThreadsSection {...threads} onToggle={() => setThreadsOpen(!threadsOpen)}>
            <div className="drawer-thread-host" ref={setDrawerHost} />
          </ThreadsSection>
        </div>
      </DialogContent>
    </Dialog>
  );

  return (
    <ActivityProvider profile={profile.id} initial={initial}>
      <div
        className="profile-workspace"
        data-sidebar-collapsed={collapsed || undefined}
        data-view={view}
        data-chat={isChat}
        ref={root}
      >
        {admin && <AdminProfileBanner profileName={profile.name} />}
        <aside id={sidebar} className="workspace-sidebar">
          <div className="sidebar-brand">
            {!collapsed && (
              <Link href={householdUrl(profile)} className="brand-link">
                <Brand />
              </Link>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="sidebar-toggle"
              onClick={() => saveSidebarPreference(!collapsed)}
              aria-controls={sidebar}
              aria-expanded={!collapsed}
              aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            >
              {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
            </Button>
          </div>
          <div className="thread-navigation">
            <WorkspaceNavigation
              savedHref={savedHref}
              profile={profile}
              view={view}
              mainChat={mainChat}
              sammyIcon={sammyIcon}
              compact={collapsed}
            />
            <ThreadsSection
              {...threads}
              compact={collapsed}
              onToggle={() => {
                if (collapsed) {
                  setThreadsOpen(true);
                  saveSidebarPreference(false);
                } else {
                  setThreadsOpen(!threadsOpen);
                }
              }}
            >
              {list}
            </ThreadsSection>
          </div>
          <div className="sidebar-account">
            <AccountMenu profile={profile} compact={collapsed} />
          </div>
        </aside>

        <div className="workspace-body">
          <main
            className={isChat ? "workspace-main chat-panel" : "workspace-main workspace-page"}
            id="workspace"
            aria-label={isChat ? "Conversation" : undefined}
          >
            {children}
            {library && (
              <SavedViewQuery value={savedQuery}>
                <Activity mode={view === "saved" ? "visible" : "hidden"}>{library}</Activity>
              </SavedViewQuery>
            )}
          </main>
          <div className="mobile-navigation">
            {drawer}
            <WorkspaceNavigation
              savedHref={savedHref}
              profile={profile}
              view={view}
              mainChat={mainChat}
              sammyIcon={sammyIcon}
              compact
            />
            <AccountMenu profile={profile} compact />
          </div>
        </div>
      </div>
    </ActivityProvider>
  );
}

function ThreadsSection({
  expanded,
  compact = false,
  creating,
  createError,
  onToggle,
  onCreate,
  children,
}: {
  expanded: boolean;
  compact?: boolean;
  creating: boolean;
  createError: string;
  onToggle: () => void;
  onCreate: () => void;
  children: ReactNode;
}) {
  const list = useId();
  const visible = expanded && !compact;
  return (
    <section className="sidebar-threads" aria-label="Threads">
      <Button
        type="button"
        variant="ghost"
        className="threads-toggle"
        aria-controls={list}
        aria-expanded={visible}
        title={compact ? "Threads" : undefined}
        onClick={onToggle}
      >
        <span className="workspace-action-icon">
          <span className="threads-icon">
            <ListFilter aria-hidden />
          </span>
        </span>
        <span className={compact ? "sr-only" : undefined}>Threads</span>
        {!compact && <ChevronDown className="threads-chevron" aria-hidden />}
      </Button>
      <div id={list} className="threads-body" hidden={!visible}>
        <Button
          type="button"
          variant="secondary"
          className="thread-create"
          onClick={onCreate}
          disabled={creating}
          aria-busy={creating}
        >
          <Plus aria-hidden /> {newThreadTitle}
        </Button>
        {createError && (
          <p className="small" role="alert">
            {createError}
          </p>
        )}
        {children}
      </div>
    </section>
  );
}

function WorkspaceNavigation({
  profile,
  view,
  savedHref,
  mainChat,
  sammyIcon,
  compact = false,
  onChoose,
}: {
  profile: ProfileMenuData;
  view: HouseholdView;
  savedHref: string;
  mainChat: boolean;
  sammyIcon: ReactNode;
  compact?: boolean;
  onChoose?: () => void;
}) {
  const mainWorking = use(ProfileActivity).working.includes("main");
  return (
    <nav className="workspace-navigation" aria-label="Workspace">
      {navigation.map((item) => (
        <Button key={item.id} variant="ghost" asChild>
          <Link
            href={item.id === "saved" ? savedHref : householdUrl(profile, item.id)}
            prefetch={Boolean(profile.profile_slug)}
            aria-current={(item.id === "chat" ? mainChat : view === item.id) ? "page" : undefined}
            title={compact ? item.label : undefined}
            onNavigate={onChoose}
          >
            <WorkspaceNavigationIcon>
              {item.id === "chat" ? sammyIcon : <item.icon aria-hidden />}
            </WorkspaceNavigationIcon>
            <span className={compact ? "sr-only" : undefined}>{item.label}</span>
            {item.id === "chat" && mainWorking && <WorkingIndicator />}
          </Link>
        </Button>
      ))}
    </nav>
  );
}

function WorkspaceNavigationIcon({ children }: { children: ReactNode }) {
  const { pending } = useLinkStatus();
  return (
    <span className="workspace-action-icon" data-pending={pending || undefined}>
      {children}
    </span>
  );
}
