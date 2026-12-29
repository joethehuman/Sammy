export type ProjectStatus = {
  stage:
    | "queued"
    | "running"
    | "review"
    | "waiting"
    | "approval"
    | "failed"
    | "expired"
    | "cancelled"
    | "google_review"
    | "google_running"
    | "approval_expired"
    | "published"
    | "unconfirmed"
    | "unavailable"
    | "archived"
    | "code"
    | "reply";
  file?: { current: boolean; saved: boolean; game: boolean } | null;
};

export function earlierFile(status: ProjectStatus, thread = "this thread") {
  const { file } = status;
  if (!file || file.current) return "";
  const where = file.saved ? `Saved under ${file.game ? "Chromatic" : "Files"}` : thread;
  return ` The earlier ${file.game ? "game" : "file"} is still in ${where}.`;
}

export function projectMessage(status: ProjectStatus | null, title?: string) {
  if (!status || status.stage === "unavailable") return "I can’t check that project right now.";
  if (status.stage === "archived") return "That project is archived.";
  const project = title ? `“${title}”` : "that project";
  const thread = title ? `the “${title}” project thread` : "the project thread";
  const file = status.file;
  const game = file?.game;
  const where = file?.saved ? `Saved under ${game ? "Chromatic" : "Files"}` : thread;
  const older = earlierFile(status, thread);
  switch (status.stage) {
    case "queued":
      return `I’ve got ${project} in line.` + older;
    case "running":
      return `I’m working on ${project}.` + older;
    case "review":
      return `I’m checking the result for ${project}.` + older;
    case "waiting":
      return `I’m waiting for your answer about ${project}. You can tell me here.` + older;
    case "google_review":
      return `I’m checking the Google request in ${thread}.` + older;
    case "google_running":
      return `The Google request in ${thread} is still in progress.` + older;
    case "approval_expired":
      return `The Google request in ${thread} expired.` + older;
    case "expired":
      return `I ran out of time on ${project}. You can ask me to try again.` + older;
    case "approval":
      return `There’s a Google request for approval in ${thread} in the web app.` + older;
    case "failed":
      return (
        (title ? `I couldn’t finish the latest work in ${project}.` : "I couldn’t finish this project.") +
        " You can ask me to try again." +
        older
      );
    case "cancelled":
      return `Work on ${project} stopped.` + older;
    case "unconfirmed":
      return `I can’t confirm the latest result for ${project} yet.` + older;
    case "published":
    case "code":
    case "reply":
      if (file?.current)
        return `Your ${game ? "game" : "file"} is ready in the web app. Open it in ${where}${game ? " and press Play" : ""}.`;
      return (
        (status.stage === "code"
          ? `Your code is ready in ${thread} in the web app.`
          : `My reply is in ${thread} in the web app.`) + older
      );
  }
}

export function projectAcceptance(title?: string) {
  return title ? `I’ve got your request for “${title}”.` : "I got your project request.";
}

export const projectLabels: Record<ProjectStatus["stage"], string> = {
  queued: "Queued",
  running: "In progress",
  review: "Checking the result",
  waiting: "Waiting for your answer",
  approval: "Waiting for Google approval",
  approval_expired: "Google request expired",
  google_review: "Checking Google request",
  google_running: "Google request in progress",
  expired: "Ran out of time",
  failed: "Couldn’t finish",
  cancelled: "Work stopped",
  archived: "Archived",
  unavailable: "Status unavailable",
  unconfirmed: "Result unconfirmed",
  published: "File posted",
  code: "Code posted",
  reply: "Reply posted",
};
