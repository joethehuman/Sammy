"use client";

import { useState } from "react";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { NativeSelect } from "../components/ui/native-select";
import type { ActivityDay, HouseholdUsage } from "../lib/household-usage";

const metrics = {
  messages: { title: "Messages", value: (day: ActivityDay) => day.messages },
  web: { title: "Web messages", value: (day: ActivityDay) => day.web },
  voiceTurns: { title: "Voice turns", value: (day: ActivityDay) => day.voiceTurns },
  replies: { title: "Completed replies", value: (day: ActivityDay) => day.replies },
  failures: { title: "Failed replies", value: (day: ActivityDay) => day.failed },
  images: { title: "Images generated", value: (day: ActivityDay) => day.images },
  voice: { title: "Confirmed Live minutes", value: (day: ActivityDay) => day.liveSeconds / 60 },
  spend: { title: "Spend", value: (day: ActivityDay) => day.spend },
};
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});
const estimates = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const dateLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const labelDay = (day: string) => dateLabel.format(new Date(day + "T00:00:00Z"));
type Metric = keyof typeof metrics;
type Series = { name: string; values: (number | null)[] };
const total = (values: (number | null)[]) =>
  values.every((value) => value === null) ? null : values.reduce<number>((sum, value) => sum + (value ?? 0), 0);

function graphSegments(values: Series["values"], x: (i: number) => number, y: (v: number) => number) {
  const segments: string[][] = [];
  let current: string[] = [];
  values.forEach((value, i) => {
    if (value === null) {
      if (current.length) segments.push(current);
      current = [];
    } else current.push(`${x(i)},${y(value)}`);
  });
  if (current.length) segments.push(current);
  return segments;
}

export function UsageChart({ data }: { data: HouseholdUsage }) {
  const [metric, setMetric] = useState<Metric>("messages");
  const [byProfile, setByProfile] = useState(false);
  const [period, setPeriod] = useState(7);
  const daily = metric === "spend" && !byProfile;
  const today = new Date((daily ? data.billingToday : data.today) + "T00:00:00Z").getTime();
  const days = Array.from({ length: period }, (_, i) =>
    new Date(today - (period - i - 1) * 86400000).toISOString().slice(0, 10),
  );
  const profiles = data.usage.map((profile) => ({
    name: profile.name,
    values: profile.days
      .slice(-period)
      .map((day) => (metric === "voice" && day.day < data.meter_day ? null : metrics[metric].value(day))),
  }));
  const providers = data.billing.filter((provider) => provider.configured && provider.synced);
  const lines: Series[] = byProfile
    ? profiles
    : [
        {
          name: "Household total",
          values: days.map((day, i) => {
            if (daily) return total(providers.map((provider) => provider.daily[day] ?? null));
            return total(profiles.map((profile) => profile.values[i] ?? null));
          }),
        },
      ];
  const found = lines.some((line) => line.values.some((value) => value !== null));
  const coverage = data.usage
    .flatMap((profile) => profile.days.slice(-period))
    .reduce(
      (sum, day) => ({
        metered: sum.metered + day.metered,
        priced: sum.priced + day.priced,
        unconfirmed: sum.unconfirmed + day.unconfirmedCalls,
      }),
      { metered: 0, priced: 0, unconfirmed: 0 },
    );
  const digitalOceanNote = providers.some((provider) => provider.provider === "digitalocean")
    ? " · DigitalOcean usage before discounts"
    : "";
  const note =
    metric === "spend"
      ? daily
        ? providers.length
          ? `UTC billing dates · ${providers.length} of 2 providers synced${digitalOceanNote}`
          : "Connect a billing provider in Household settings to see spend."
        : `Estimated AI usage · ${coverage.priced} of ${coverage.metered} recorded calls priced · shared hosting stays in household spend`
      : metric === "voice"
        ? `Active call time confirmed by OpenAI · excludes voice notes and dictation` +
          (coverage.unconfirmed
            ? ` · Missing final duration for ${coverage.unconfirmed} ${coverage.unconfirmed === 1 ? "call" : "calls"}`
            : "")
        : metric === "images"
          ? "Generated images that finished successfully"
          : "Based on retained conversation history";
  const format = (value: number | null) =>
    value === null
      ? "—"
      : metric === "spend"
        ? (byProfile ? estimates : dollars).format(value)
        : metric === "voice"
          ? value.toLocaleString("en-US", { maximumFractionDigits: 1 })
          : String(value);
  const all = lines.flatMap((line) => line.values.filter((value): value is number => value !== null));
  const floor = Math.min(0, ...all);
  const ceiling = Math.max(metric === "spend" ? (byProfile ? 0.0001 : 0.01) : 1, ...all);
  const y = (value: number) => 146 - ((value - floor) / (ceiling - floor)) * 133;
  const x = (index: number) => 8 + (index * 744) / (period - 1);
  const ticks = [ceiling, (ceiling + floor) / 2, floor];
  const split = period === 7 ? [0, 3, 6] : [0, 10, 20, 29];

  return (
    <Card asChild>
      <section id="activity" className="section-panel usage-chart" aria-labelledby="usage-title">
        <div className="usage-heading">
          <div>
            <h2 id="usage-title" tabIndex={-1}>
              Daily usage
            </h2>
            <span className="muted small">
              {labelDay(days[0])}–{labelDay(days.at(-1)!)}
            </span>
          </div>
          <div className="usage-controls">
            <NativeSelect
              aria-label="Usage metric"
              value={metric}
              onChange={(event) => setMetric(event.target.value as Metric)}
            >
              {Object.entries(metrics).map(([key, item]) => (
                <option key={key} value={key}>
                  {item.title}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Usage period"
              value={period}
              onChange={(event) => setPeriod(Number(event.target.value))}
            >
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
            </NativeSelect>
            <div className="usage-scopes" role="group" aria-label="Usage breakdown">
              <Button
                variant="ghost"
                type="button"
                aria-pressed={!byProfile}
                onClick={() => setByProfile(false)}
              >
                Household total
              </Button>
              <Button variant="ghost" type="button" aria-pressed={byProfile} onClick={() => setByProfile(true)}>
                By profile
              </Button>
            </div>
          </div>
        </div>
        <div className="usage-summary" aria-live="polite">
          <strong>
            {byProfile
              ? metrics[metric].title + " by profile"
              : found
                ? format(total(lines[0].values)) + " · " + metrics[metric].title
                : metrics[metric].title}
          </strong>
          <span className="muted small">{note}</span>
        </div>
        {found ? (
          <>
            <div className="usage-plot">
              <div className="usage-scale" aria-hidden="true">
                {ticks.map((value, index) => (
                  <span key={index}>{metric === "spend" ? format(value) : Number(value.toFixed(1))}</span>
                ))}
              </div>
              <svg
                viewBox="0 0 760 156"
                preserveAspectRatio="none"
                role="img"
                aria-label={
                  metrics[metric].title + " line graph, " + (byProfile ? "by profile" : "household total")
                }
              >
                {ticks.map((value, index) => (
                  <line
                    key={index}
                    x1="0"
                    x2="760"
                    y1={y(value)}
                    y2={y(value)}
                    stroke="var(--line)"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                {lines.map((line, index) => (
                  <g key={index} style={{ color: `var(--usage-series-${index % 6})` }}>
                    {graphSegments(line.values, x, y).map(
                      (points, key) =>
                        points.length > 1 && (
                          <polyline
                            key={key}
                            points={points.join(" ")}
                            fill="none"
                            stroke="currentColor"
                            strokeWidth={2}
                            vectorEffect="non-scaling-stroke"
                          />
                        ),
                    )}
                    {line.values.map(
                      (value, i) =>
                        value !== null && (
                          <line
                            key={i}
                            x1={x(i)}
                            x2={x(i)}
                            y1={y(value)}
                            y2={y(value) + 0.1}
                            stroke="currentColor"
                            strokeWidth={5}
                            strokeLinecap="round"
                            vectorEffect="non-scaling-stroke"
                          >
                            <title>{`${line.name} · ${labelDay(days[i])} · ${format(value)}`}</title>
                          </line>
                        ),
                    )}
                  </g>
                ))}
              </svg>
              <div className="usage-dates" aria-hidden="true">
                {split.map((i) => (
                  <span key={i}>{labelDay(days[i])}</span>
                ))}
              </div>
            </div>
            {byProfile && (
              <ul className="usage-legend">
                {lines.map((line, index) => (
                  <li key={index}>
                    <span style={{ background: `var(--usage-series-${index % 6})` }} />
                    {line.name} · {format(total(line.values))}
                  </li>
                ))}
              </ul>
            )}
            <details className="usage-table">
              <summary>Daily values</summary>
              <div>
                <table>
                  <caption className="sr-only">Daily {metrics[metric].title.toLowerCase()}</caption>
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      {lines.map((line, i) => (
                        <th key={i} scope="col">
                          {line.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {days.map((day, i) => (
                      <tr key={day}>
                        <th scope="row">{labelDay(day)}</th>
                        {lines.map((line, j) => (
                          <td key={j}>{format(line.values[i])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </>
        ) : (
          <p className="usage-empty">
            {metric === "spend" && byProfile
              ? "No priced usage has been recorded in this period."
              : "No data in this period."}
          </p>
        )}
      </section>
    </Card>
  );
}
