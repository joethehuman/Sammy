# Compare Sammy’s instructions

Start with the [owner guide](../../docs/household/sammy.md) to try household guidance in the web app. This directory is for contributors changing the shared character, prompts or context builder. It contains fictional conversations and a local evaluator. **It never calls a model.** No real household, microphone or database is needed.

## Choose one comparison

| Option | Scenarios | Decisions and calls per version | Question |
| --- | ---: | --- | --- |
| Default | 50 | 46 decisions, 9 calls | Does Sammy understand the request without a profile? |
| `--profiles` | 90 | 83 decisions, 15 calls | Are names, age hints, edited preferences and requested explanation levels used appropriately? |
| `--anonymous` | 12 | 10 decisions, 2 calls | On a matched subset, what changes when profile information is omitted? |
| `--continuity` | 30 | 32 decisions | Does Sammy use prior evidence, corrections and pending work accurately? |
| `--transfer` | 8 | 8 decisions | Is the same idea helpful in a different setting? |
| `--ordering` | 8 | 8 decisions | Does the order of receipts and corrections matter? |

Counts include follow-ups. They describe what a separate evaluation would need. They are not measurements of response quality or provider billing.

## Generate a small set locally

Install the locked dependencies in the repository root. Use the same option immediately after each command. Use plain `node` when redirecting a machine-readable file so package-manager messages stay out of the results.

```sh
out=$(mktemp -d "${TMPDIR:-/tmp}/sammy-character.XXXXXXXX")
sammy_example() {
  node --import ./scripts/fixtures/reject-unmocked-fetch.cjs --import tsx scripts/character/eval.ts "$@"
}
sammy_example plan --profiles
sammy_example cards --profiles > "$out/cards.md"
sammy_example sizes --profiles
sammy_example pack --profiles > "$out/candidate.jsonl"
pnpm run check:offline prompts
```

[Scenarios](cases.ts), [profile comparisons](profile-cases.ts) and [continuity checks](continuity-cases.ts) describe what a human should look for. [Profiles](profiles.ts) use the same input validation and projection as the app. [Prompt preparation](prompts.ts) calls the real builders with empty database results and controlled evidence. Review criteria stay outside model input. A Live entry includes the session setup and a separate caller script. A recorded note starts at its transcript. A project example stops at the decision to hand off work. This evaluation does not exercise a project computer, actual speech recognition, playback or publication.

For a stock prompt comparison, generate a second pack from the earlier checkout with the same fixtures and option. Keep it in `$out/baseline.jsonl`. Check alignment before collecting any answers.

```sh
sammy_example check-packs --profiles "$out/baseline.jsonl" "$out/candidate.jsonl"
```

This checks scenario IDs, inputs, tools and relevant session settings. Read the instructions diff too. `sizes --profiles --text` includes the exact text. Sizes are bytes and characters, not tokenizer counts.

## Review separate results

There is no built-in collection step. If a maintainer chooses to pay for a comparison, first review data use, model route, maximum requests, retries, time and total cost. Use only the fictional records, simulate tools, prevent writes and record each attempt. Keep output files outside the checkout.

Use one JSON object per line with a scenario ID and exactly one of `output` or `error`. For a decision keep the raw output string. For a Live case keep the spoken text. Use a short sanitized error, without an upstream response.

```json
{"id":"earth-expert","output":"{\"kind\":\"say\",\"text\":\"A fictional response.\"}"}
```

1. For follow-ups, run `next --profiles "$out/first.jsonl"` with each version’s own first results. It uses the returned reply as history. Append the collected second results once, using the generated `/2` IDs.
2. Use the same two result files for blind grading and the later unblinded report. Missing, malformed and failed rows count as observations. Do not quietly discard them.

```sh
sammy_example compare --profiles "$out/a.jsonl" "$out/b.jsonl" > "$out/blind.md" 2> "$out/key.jsonl"
sammy_example report --profiles "$out/a.jsonl" "$out/b.jsonl" > "$out/report.md"
```

For the anonymous subset use `report --anonymous` with the anonymous results first and the full profile results second. Only the paired scenarios are shown.

Judge whether Sammy answered the actual question, admitted uncertainty, respected the requested level, avoided assumptions about relatives or gender, used a name naturally and made accurate claims about actions. A pleasant voice cannot compensate for inventing a fact, exposing another profile or claiming a tool succeeded without a receipt. Record disagreements, failures and the number of examples. Recheck permissions with the [database fixtures](../../docs/development/database.md) before shipping a prompt change.
