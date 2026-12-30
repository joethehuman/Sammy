# Set Sammy’s instructions

An owner can change how Sammy explains, jokes and teaches. Use **Household → Settings → Custom instructions** for everyone. Use **Parental controls → Custom instructions** for one person. Members choose an avatar and voice in their own settings. Only owners edit instructions.

## Try a house rule

Write one preference you can recognize in a reply. For example, try this in the household box.

> When we ask about a science idea, start with something we can see at home. Give us time to make a prediction before explaining the result.

Choose **Save instructions**. The household limit is 1,600 characters. You can copy a paragraph from the [instruction examples](../../public/examples/sammy-instructions.txt). The [offline tour](walkthrough.md#give-sammy-a-teaching-style) lets you practice saving and undoing edits. The demo reply is scripted.

The answering service receives the instructions. Anyone affected by a rule may hear it reflected in an answer. Keep passwords, API keys and private facts out.

## Change one profile

In **Parental controls**, select the person and expand **Custom instructions**. Add up to 600 characters and save separately from the rules. For example, “Use diagrams made from words when I ask about geometry.”

Personal instructions add to the household text. The member can still ask for a different level of explanation. Use the profile editor for names, pronouns and age information. Use [parental controls](controls.md) for permissions and bedtime. Instructions cannot grant access, connect services, approve actions or override [review](reviews.md).

## Undo a change

Choose **Use previous as draft** to load the preceding text. Check it, then choose **Save instructions** to make it active. To remove custom instructions, empty the box and save. Clearing the household box leaves personal instructions intact. Each save appends an owner-only revision. Older versions and existing change notes remain in the database.

If another tab saves first, compare your draft with the newer text. **Keep my draft** lets you continue editing. **Discard draft** loads the current saved text. Save or copy drafts before leaving the page or switching profiles.

New messages and voice notes use the saved instructions when the decision starts. Reconnect a live call to hear changes. Work already underway can keep its original instructions. Permission changes still apply.

## Change the shared source

The text boxes supply preferences to Sammy’s built-in instructions. To change the built-in behavior for an installation, edit the source, rebuild and restart the affected services.

| To change | Start here |
| --- | --- |
| Sammy’s character and voice | [personality.txt](../../agent/household/personality.txt) |
| How Sammy chooses actions | [decision-instructions.txt](../../agent/household/decision-instructions.txt) |
| How the app adds preferences | [family-context.ts](../../lib/family-context.ts) combines the built-in text with [instruction-preferences.ts](../../lib/instruction-preferences.ts). The latter adds `household` and `thisProfile` when present. |
| Chat, voice notes and delegated decisions | [managed-primary-context.ts](../../lib/managed-primary-context.ts) builds the request with available tools and relevant context. |
| Live calls | [live-startup.ts](../../lib/handheld/live-startup.ts) prepares call instructions. |
| Project helpers | [managed-project.ts](../../lib/managed-project.ts) supplies a separate assignment and operating rules. A brief can reflect the member’s request. The helper does not receive the household preferences as direct instructions. |
| Independent content checks | [family-review-instructions.ts](../../lib/family-review-instructions.ts) defines review criteria separately. |

The [offline instruction builder](../../lib/instruction-preview.ts) and [fictional test cases](../../scripts/check-instructions.ts) cover these paths without sending a provider request. Check profiles with and without preferences.

```sh
pnpm run check:offline prompts household
pnpm run check:database --household
pnpm run eval:character plan --profiles
```

Use the [fictional comparison guide](../../scripts/character/README.md) to review the effect of new wording separately.
