// Keep a live conversation responsive. Time or repeated work changes how the
// next model turn is run; the observations remain available for its answer.
export type ConversationResearchState<Observation> = {
  observations: Observation[];
  requests: string[];
  started: number;
  repeated: boolean;
};

export class ConversationResearch<Observation = unknown> {
  readonly observations: Observation[];
  private readonly requests: Set<string>;
  private readonly started: number;
  private repeated: boolean;

  constructor(state?: ConversationResearchState<Observation>) {
    this.observations = state?.observations ?? [];
    this.requests = new Set(state?.requests);
    this.started = state?.started ?? Date.now();
    this.repeated = state?.repeated ?? false;
  }

  snapshot(): ConversationResearchState<Observation> {
    return {
      observations: this.observations,
      requests: [...this.requests],
      started: this.started,
      repeated: this.repeated,
    };
  }

  get finish() {
    return (
      this.observations.length > 0 &&
      (Date.now() - this.started >= 12_000 || this.observations.length >= 6 || this.repeated)
    );
  }
  attempt(command: Record<string, unknown>) {
    const key =
      command.kind === "google_action"
        ? JSON.stringify(command)
        : JSON.stringify(command, Object.keys(command).sort()).toLowerCase();
    if (this.requests.has(key)) {
      this.repeated = true;
      return false;
    }
    this.requests.add(key);
    return true;
  }
}
export const finishResearch =
  "Answer the member now using the accumulated evidence. Give the verified part and identify any remaining uncertainty. Use recall_read once if you need the full text of a matched earlier reply or note. Propose a project only if available and the member wants extended research. A failed lookup alone is insufficient.";
