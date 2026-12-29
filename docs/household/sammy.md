# Set Sammy’s instructions

You can change how Sammy explains, jokes and teaches without editing code. An owner sets guidance for everyone and can add a smaller preference for one profile. Start with one behavior you can recognize in the next reply. [See the editor and preview](walkthrough.md#give-sammy-a-teaching-style) in the demo.

The [instruction examples](../../public/examples/sammy-instructions.txt) include a tutor, a science partner, a storyteller, a maker, a language partner and a concise speaking style. In either editor, **Download examples** saves the same plain text file. Copy just the paragraph you want into your draft. You can also combine it with one of the three quick examples.

## Try a house rule

1. Sign in as an owner. In the household open **Sammy → Personality & instructions**. The page shows the saved version or the default.
2. Choose **Hints first**, **Start short** or **Make it concrete** to append an example. You can edit the text. For a first experiment, try the following in **Our instructions**.

   > When we ask about a science idea, start with something we can see at home. Give us time to make a prediction before explaining the result.

3. Expand **Preview system instructions**. Select **Chat**. If the draft changed, choose **Update preview**. Choose **Jump to guidance** to find your words in the full system instructions. The highlighted line labels household text as `household` and personal text as `thisProfile`. Check the example tools too.
4. Compare **Voice note**, **Live call**, **Delegated request** and **Project helper**. A disabled path can still be inspected. Close the preview if the text is longer than you want to read.
5. Add an optional **What changed?** note for other owners. Choose **Save instructions** and look for the new version number. **Discard draft** leaves the saved version alone.

The household limit is 1,600 characters. The optional note is a single line of up to 140 characters. Anyone in the household may hear the effect of a house rule. Keep passwords, API keys, private facts and personal details about other people out of these fields.

## Change one profile

Go to **Parental controls**, choose a person and open **Personal instructions**. Enter up to 600 characters, for example “Use diagrams made from words when I ask about geometry.” Preview and save here too. The profile preference is more specific than a shared style. The person can still ask for a different level of explanation. Asking for a beginner answer does not establish their age.

If you want to set a name, pronouns or age information, use the profile editor. If you want to change a permission or bedtime, use [parental controls](controls.md). Guidance cannot grant an action, bypass a review, connect a service or require approval for a tool that otherwise runs immediately.

## Understand the preview

The app calls the same instruction builders used during real turns. The preview uses a fictional River, an example Moon question, empty history and no connected Google account. Household previews start with the household limits. A profile preview uses its effective permissions. Your draft goes to your own web server to build the preview. It makes no provider request and does not store the draft.

| Surface | What to look for |
| --- | --- |
| Chat | Shared personality, your guidance, decision rules and example tool contract |
| Voice note | Guidance for the answer to a submitted recording, including voice and supported device actions |
| Live call | Instructions supplied when a call starts. Reconnect to pick up new wording |
| Delegated request | Sammy’s separate decision about an action discussed during a call |
| Project helper | The helper’s own assignment and operating rules. It does not receive your personality text as direct instructions |

A real request also carries relevant conversation, allowed facts, device capabilities, selected files or tool results. A helper may receive a brief that reflects what you asked Sammy to do. The family reviewer and project verifier have independent rules. The local demo uses a fixed answer, so changing guidance there changes the instruction preview only.

## Undo a change

Open **Version history** and choose **Use v… as draft**. Inspect it and choose **Save restored version**. To remove the extra text entirely, choose **Restore defaults** for the household or **Clear extra guidance** for a profile, then save. Every change adds a revision. Earlier text and the owner’s note remain in the owner-only history. A household reset leaves personal guidance intact.

If another tab saves first, the editor shows the newer text alongside your draft and holds the save. **Keep my draft** lets you edit against the latest version. It takes another save to make your wording active. **Discard draft** loads the saved version. Drafts stay in this editor only. Save or copy them before changing profiles, reloading or leaving the page.

New messages and notes take the latest guidance when the decision starts. Work that already has a saved prompt can resume with that version. Revoked permissions still apply.

## Change the shared source

For a change to every fresh installation, begin in [the stock personality](../../agent/household/personality.txt). The [decision instructions](../../agent/household/decision-instructions.txt) cover how actions work. Review the [preference formatter](../../lib/instruction-preferences.ts) and [preview builder](../../lib/instruction-preview.ts). Restart the application after changing the stock files. Check both edited and unedited profiles.

```sh
pnpm run check:offline prompts household
pnpm run check:database --household
pnpm run eval:character plan --profiles
```

Use the [fictional comparison guide](../../scripts/character/README.md) for matched examples. Review the actual behavior separately before claiming a model follows new wording.
