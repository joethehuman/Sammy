import Link from "next/link";
import { ArrowUpRight, Cpu, Plug, Settings2 } from "lucide-react";
import { SettingsDisclosure, SettingsSection } from "../components/ui/settings-section";
import { accessFrom, controls, features } from "../lib/household-access";
import { connectionActivity } from "../lib/household-usage";
import type { HouseholdActor } from "../lib/household";
import { readToolAudience, type OwnerSettings } from "../lib/household-settings";
import {
  imageModelChoices,
  inferenceRoute,
  modelActivityKey,
  modelJobs,
  modelNames,
  selectedImageChoice,
  selectedModel,
} from "../lib/household-models";
import { modelOptionAvailable } from "../lib/managed-config";
import { modelRateHint, ratesChecked } from "../lib/usage-pricing";
import { saveHouseholdModels, saveHouseholdTools } from "./household-admin-actions";
import { HouseholdTools } from "./household-fields";
import { ModelSelect } from "./model-select";
import { SettingsForm, SettingsSave } from "./settings-form";
import { modelDescriptions, modelGroups, type ModelJob } from "./settings-models";

export async function ModelsAndTools({
  actor,
  settings,
  ruleProfile,
}: {
  actor: HouseholdActor;
  settings: OwnerSettings;
  ruleProfile?: string;
}) {
  const { services } = settings;
  const { members, version } = await readToolAudience(actor);
  const { times, reviewed } = await connectionActivity(actor, members);
  const demo = process.env.SAMMY_LOCAL_DEMO === "1";
  const selected = members.find((member) => member.id === ruleProfile);
  const extras = {
    chat: "Chat and review",
    storage: "Private storage",
    webImages: "Save web images",
    photo: "Generative photo edits",
    memory: "On-request memory",
    automatic: "Automatic memory",
    pairing: "New pairing",
    streamNotes: "Early note transcription",
  };
  const checks = [
    ...Object.entries(extras).map(([key, label]) => ({ label, ...services[key as keyof typeof extras] })),
    ...features.map((id) => ({ label: controls[id].label, ...services[id] })),
  ];
  const missing = checks.filter((item) => !item.ready);
  const initial = accessFrom(settings);
  return (
    <>
      <h1>Models &amp; tools</h1>
      <div className="settings-stack">
        <SettingsDisclosure
          id="routes"
          title="Models"
          icon={<Cpu />}
          status={
            demo
              ? "Simulated chat and review"
              : services.chat.ready
                ? "Chat and review configured"
                : "Chat or review needs setup"
          }
        >
          <HouseholdModels settings={settings} times={times} />
          <Link className="inline-link" href="/account/household/reviews">
            Project review history <ArrowUpRight size={16} aria-hidden />
          </Link>
        </SettingsDisclosure>
        <SettingsSection id="tools" title="Household tools" icon={<Settings2 />}>
          <SettingsForm
            action={saveHouseholdTools}
            success="Household tools saved."
            className="form-stack household-rules"
          >
            <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
            <input type="hidden" name="audience" value={version} />
            <HouseholdTools
              key={JSON.stringify(initial) + version}
              initial={initial}
              services={services}
              members={members.map(({ name, choices }) => ({ name, choices }))}
              ruleProfile={selected?.id}
            />
          </SettingsForm>
        </SettingsSection>
        <SettingsDisclosure
          id="services"
          title="Connection details"
          icon={<Plug />}
          status={
            demo
              ? "Offline demo"
              : !missing.length
                ? "All services configured"
                : missing.length === 1
                  ? "1 service needs setup"
                  : missing.length + " services need setup"
          }
        >
          <p>
            {demo
              ? "This demo simulates chat and review. It cannot contact providers."
              : "Checks web server settings only. Verify worker settings, provider access and quota separately."}
          </p>
          <p>
            {reviewed
              ? "Reviewed reply saved · Both the question and final reply passed " +
                (demo ? "simulated review" : "review") +
                " in " +
                reviewed +
                "’s chat."
              : "No fully reviewed web exchange recorded yet."}
          </p>
          {!!missing.length && (
            <ul className="connection-list">
              {missing.map((item) => (
                <li key={item.label}>
                  <strong>{item.label}</strong>
                  <span>{item.needs.join(", ")}</span>
                </li>
              ))}
            </ul>
          )}
          {checks.some((item) => item.ready) && (
            <p>
              <strong>Configured</strong> ·{" "}
              {checks
                .filter((item) => item.ready)
                .map((item) => item.label)
                .join(", ")}
            </p>
          )}
          <details className="guidance-disclosure">
            <summary>What tools share</summary>
            <div className="guidance-body">
              {features.map((id) => (
                <p key={id}>
                  <strong>{controls[id].label}</strong> · {controls[id].detail}
                </p>
              ))}
              <Link className="inline-link" href="/account/about/privacy">
                Privacy &amp; help <ArrowUpRight aria-hidden size={16} />
              </Link>
            </div>
          </details>
        </SettingsDisclosure>
      </div>
    </>
  );
}

function HouseholdModels({ settings, times }: { settings: OwnerSettings; times: Map<string, Date> }) {
  const { models } = settings;
  const imageChoice = selectedImageChoice(models);
  const dates = new Intl.DateTimeFormat("en-US", {
    timeZone: settings.time_zone,
    dateStyle: "medium",
    timeStyle: "short",
  });
  function lastUse(raw: string, label = "Last use") {
    const route = inferenceRoute(raw);
    const when = times.get(modelActivityKey(route.provider, route.model));
    return when ? label + " · " + dates.format(when) : undefined;
  }

  function options(role: ModelJob) {
    if (role === "image")
      return imageModelChoices
        .filter((choice) => !choice.legacy || choice.value === imageChoice)
        .map((choice) => {
          const canEdit = modelOptionAvailable("imageEdit", choice.imageEdit);
          const disabled =
            !modelOptionAvailable("image", choice.image) ||
            (choice.imageEdit !== selectedModel(models, "imageEdit") && !canEdit);
          return {
            value: choice.value,
            disabled,
            last:
              choice.image === choice.imageEdit
                ? lastUse(choice.image)
                : [
                    lastUse(choice.image, "Last use of image model"),
                    lastUse(choice.imageEdit, "Last use of edit model"),
                  ]
                    .filter(Boolean)
                    .join(" · "),
            label: choice.label + (disabled ? " (setup required)" : canEdit ? "" : " (connect OpenAI to edit)"),
          };
        });
    return modelJobs[role].options.map((value) => {
      const disabled = !modelOptionAvailable(role, value);
      const name = modelNames[value];
      const provider = inferenceRoute(value).provider === "openai" ? "OpenAI Direct" : "DigitalOcean";
      const payer = name.includes(provider) ? "" : " (" + provider + ")";
      return {
        value,
        disabled,
        rate: modelRateHint(value),
        last: lastUse(value),
        label: name + payer + (disabled ? " (setup required)" : ""),
      };
    });
  }

  return (
    <SettingsForm
      action={saveHouseholdModels}
      success="Household models saved."
      className="form-stack model-settings"
    >
      <input type="hidden" name="settingsRevision" value={settings.settings_revision} />
      <p>
        New work uses your saved models. OpenAI Direct bills your OpenAI account separately, even for projects
        on DigitalOcean.
      </p>
      {modelGroups.map((group) => (
        <section id={group.id} key={group.id} className="model-group">
          <h3 tabIndex={-1}>{group.label}</h3>
          {group.jobs.map((role) => {
            const initial = role === "image" ? imageChoice : selectedModel(models, role);
            return (
              <ModelSelect
                key={role + initial}
                name={role === "image" ? "image-model" : role}
                label={modelJobs[role].label}
                description={modelDescriptions[role]}
                options={options(role)}
                initial={initial ?? ""}
              />
            );
          })}
        </section>
      ))}
      <details className="guidance-disclosure">
        <summary>Costs and recent use</summary>
        <div className="guidance-body">
          <p>
            Text estimates use 10,000 input and 500 output tokens at public rates checked {ratesChecked}. A
            request can include multiple calls, tools, images, audio or a project computer.
          </p>
          <p>
            Last use covers the past 31 days in {settings.time_zone} across jobs with the same model and
            provider. A blank entry means no recorded use. Billing connections are separate.
          </p>
        </div>
      </details>
      <SettingsSave>Save models</SettingsSave>
    </SettingsForm>
  );
}
