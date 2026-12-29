# Plan a synthetic evaluation

From the checkout root with dependencies installed, run any of these commands. Omitting `--plan` gives the same offline JSON plan. Use `--help` alone for options. Planning needs no provider account, environment file, database or game bundles. Run `pnpm run check:offline evaluations` to check the plans and guards.

```sh
node --import tsx scripts/eval-memory.ts --plan --continuity --only=book,specific-removal
node --import tsx scripts/eval-memory-recall.ts --plan --history-only --second-model
node --import tsx scripts/eval-family-publication.ts --plan --context --repeat=2 --only=quote-cut,displacement
node --import tsx scripts/check-game-studio.ts --plan
```

For memory learning and publication, omit `--only` to list case names. Quote the whole option when a name contains spaces. The plan shows the maximum number of inference requests for that selection, including secondary checks. There are no automatic inference retries.

- **Learning** allows one extraction and one independent review per example. Removals skip extraction. Review runs only on surviving proposals. Use `--continuity` for a separate set of examples.
- **Recall** uses the memory model with Sammy’s decision instructions. `--second-model` selects Kimi. The history exercise allows three decisions. Each decision can have one correction, giving six requests for history alone or twelve for the full set.
- **Publication** uses the default reviewer or a DigitalOcean model listed by `--help`. Select it with `--reviewer=MODEL`. Local declines make no calls. Either `--stream` or `--context` allows one extra intensity check per remote review. `--repeat` accepts 1 to 5. Later context passes repeat only [selected examples](../../scripts/family-review-cases.ts). A named subset skips warmups. Reviewer settings are simulated in memory.

## Optional paid runs

Review the plan and approve a total budget before replacing `--plan` with `--live`. Use an isolated shell outside CI. Leave out application settings, database variables, household profiles and `OPENAI_API_KEY`. Keep generated responses and billing records private. Budget for each rerun separately.

**Inference** uses only a dedicated `DO_INFERENCE_API_KEY`. DigitalOcean charges for input and output tokens, including models with an `openai-` prefix. The final request count includes failed attempts. Check actual cost with the provider. These scripts write no household usage records.

**Game Studio** uses only a dedicated `SAMMY_WORKSPACE_TOKEN` and verifier configuration. DigitalOcean charges for up to two Harness Runtime computers with no agent or inference. Follow the [bundle and verifier instructions](../../workspace/game-studio/README.md). Startup polls up to 45 times per computer. Each file transfer can retry once, and each Harness request can retry once after HTTP 401. The check attempts cleanup even on failure. After interruption or a cleanup error, check the printed session names and remove any surviving computers to stop charges.
