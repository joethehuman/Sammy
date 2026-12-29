import {
  BookMarked,
  ChartColumn,
  CircleDot,
  CircleQuestionMark,
  CodeXml,
  CookingPot,
  FileSearch,
  FileText,
  FolderOpen,
  Gamepad2,
  Globe,
  History,
  ImageIcon,
  MapPin,
  NotebookPen,
  PhoneCall,
  Search,
  Timer,
  Waves,
  type LucideIcon,
} from "lucide-react";
import { exploreCards, exploreStarters, type ExploreCardId } from "../lib/explore-cards";
import { noteDisclosure } from "../lib/note-disclosure";
import { householdUrl } from "../lib/household-controls";
import { ExploreCard } from "./explore-card";
import type { HouseholdProfile } from "./household-panels";
import { Sammy } from "./sammy";

type CardStyle = { id: ExploreCardId; tone: string; icon: LucideIcon };
const everyday: CardStyle[] = [
  { id: "handheld", tone: "blue", icon: PhoneCall },
  { id: "memory", tone: "purple", icon: BookMarked },
  { id: "web", tone: "blue", icon: Search },
  { id: "weather", tone: "amber", icon: MapPin },
  { id: "notes", tone: "green", icon: NotebookPen },
  { id: "recipes", tone: "green", icon: CookingPot },
  { id: "recall", tone: "purple", icon: History },
  { id: "alerts", tone: "amber", icon: Timer },
  { id: "art", tone: "pink", icon: ImageIcon },
  { id: "webImages", tone: "purple", icon: Globe },
];
const projects: CardStyle[] = [
  { id: "projects", tone: "amber", icon: FolderOpen },
  { id: "files", tone: "blue", icon: FileSearch },
  { id: "charts", tone: "green", icon: ChartColumn },
  { id: "code", tone: "purple", icon: CodeXml },
  { id: "pdf", tone: "blue", icon: FileText },
];
const games: CardStyle[] = [
  { id: "cartridges", tone: "green", icon: Gamepad2 },
  { id: "swims", tone: "blue", icon: Waves },
  { id: "questions", tone: "purple", icon: CircleQuestionMark },
  { id: "hoops", tone: "amber", icon: CircleDot },
];

export function ToolsPanel({ profile }: { profile: HouseholdProfile }) {
  const starters = exploreStarters(profile);

  function card({ id, tone, icon: Icon }: CardStyle) {
    const icon = (
      <span className="tool-icon" data-tone={tone}>
        <Icon size={19} aria-hidden="true" />
      </span>
    );
    if (id === "handheld") {
      const { title, summary, detail, call, note, tip } = exploreCards.handheld;
      return (
        <ExploreCard
          key={id}
          icon={icon}
          title={title}
          summary={summary}
          detail={detail}
          tip={
            <>
              <strong>From home</strong>
              <br />
              {tip}
            </>
          }
          action={profile.allow_devices ? "handheld" : "unavailable"}
        >
          <div className="explore-control">
            <span className="explore-ring">
              <Sammy avatar={profile.avatar_preset} size={34} />
            </span>
            <p>
              <strong>Call Sammy</strong>
              <br />
              {call}
            </p>
          </div>
          <div className="explore-control">
            <span className="explore-ring recording">
              <Sammy avatar={profile.avatar_preset} size={34} />
            </span>
            <p>
              <strong>Send a voice note</strong>
              <br />
              {note} {noteDisclosure(profile)}
            </p>
          </div>
        </ExploreCard>
      );
    }
    if (id === "memory") {
      const memory = exploreCards.memory;
      const detail = !profile.memory_enabled
        ? memory.off
        : profile.allow_auto_memory
          ? memory.detail
          : memory.manual;
      return (
        <ExploreCard
          key={id}
          icon={icon}
          title={memory.title}
          summary={memory.summary}
          detail={detail}
          tip={memory.tip}
          action={{ href: householdUrl(profile, "settings") + "#memory", label: "Open memory settings" }}
        >
          {profile.memory_enabled && (
            <>
              <ul className="explore-examples">
                {memory.examples.map((example) => (
                  <li key={example}>“{example}”</li>
                ))}
              </ul>
              <p>{memory.check}</p>
            </>
          )}
        </ExploreCard>
      );
    }
    const copy = exploreCards[id];
    return (
      <ExploreCard
        key={id}
        icon={icon}
        title={copy.title}
        summary={copy.summary}
        detail={copy.detail}
        tip={copy.tip}
        action={
          !("prompt" in copy)
            ? (id === "questions" || id === "alerts") && !profile.allow_devices
              ? "unavailable"
              : "handheld"
            : starters.has(id)
              ? { href: householdUrl(profile, "chat", { explore: id }), label: "Try it out" }
              : "unavailable"
        }
      />
    );
  }

  return (
    <>
      <p className="section-help explore-help">Pick a card to see what you can try with Sammy.</p>
      <ul className="explore-grid">{everyday.map(card)}</ul>
      <section className="explore-section" aria-labelledby="explore-projects-heading">
        <h2 id="explore-projects-heading">Projects and files</h2>
        <ul className="explore-grid">{projects.map(card)}</ul>
      </section>
      <section className="explore-section" aria-labelledby="explore-games-heading">
        <h2 id="explore-games-heading">Games</h2>
        <ul className="explore-grid">{games.map(card)}</ul>
      </section>
    </>
  );
}
