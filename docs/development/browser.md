# Review the web experience

Use [the fictional demo](../start/demo.md) for the first pass. The terminal prints fresh sign-ins. Use separate, private browser profiles for the owner, River and Sky. Do not enter real details or bring an existing sign-in into the demo.

Record the candidate revision, OS, browser, viewport, input method, zoom, expected result, actual result and change needed. Leave a row open if you cannot run it. A server-rendered page check cannot establish keyboard focus, visual ordering or audio behavior.

## Repeatable browser check

Follow the [native demo prerequisites](../start/prerequisites.md), including PostgreSQL server tools. Install the pinned development dependencies with `pnpm install --frozen-lockfile`. Playwright downloads a browser binary once for each engine you choose. These downloads use disk space and network access. Tests use a temporary profile and no external inference.

```sh
pnpm exec playwright install chromium
pnpm demo:browser
```

For the WebKit engine, run `pnpm exec playwright install webkit` followed by `pnpm demo:browser webkit`. See [Playwright’s installation guide](https://playwright.dev/docs/browsers) for supported operating systems and required system libraries.

Each run builds its own app and database, chooses a loopback port and disposes of the household on exit. The [browser checks](../../scripts/demo/browser.mjs) cover independent time zone and help edits, conflicting drafts, a previous instruction, retention confirmation, model choices, old bookmarks, profile restrictions, a phone-width reviewed chat, a repeated age save and a stale password reset. The normal `pnpm demo` and `pnpm demo:check` commands do not launch a browser.

If a check fails, the terminal names the step without printing field values. Reproduce that step in a fresh `pnpm demo` using the steps below. The owner checks use River and Sky in their original order. The owner may need to refresh **Models & tools → Connection details** after review finishes. To check profile updates, set an age range, save twice, then reload. To check credential changes, open the same member’s sign-in form in two owner tabs. After the first password change, the second tab must reload before saving another change.

## Demo pass

| Try | Expect |
| --- | --- |
| Sign in as River on a wide desktop and a phone-width browser, then use only Tab, Shift+Tab, Enter and Escape | A visible focus ring, readable controls and one composer. Open and dismiss navigation without losing the draft. |
| Ask “Why does ice float?” and refresh | The scripted density explanation appears once. The owner can verify a reviewed reply. Sky has a separate conversation. The banner makes simulation clear. |
| Open **Overview**, **Parental controls**, **Models & tools** and **Settings** | The owner can see who can use each tool and find the latest reviewed chat under **Connection details**. Old Sammy, Connections and household tool bookmarks open the corresponding sections. |
| Save a time zone, then change **Help for members**. Open **Custom instructions** | Reload and verify both settings. Only the owner sees the editor. Check the link to the built-in prompts. |
| Save instructions in two owner tabs | The outdated save is refused and the draft stays available. **Use previous as draft** puts the prior text back in the editor. Only saving activates it. |
| Keep a personal instruction draft open while setting a tool to **Block**. Save the rules | The draft stays available. Switch profiles and verify the previous draft cannot be saved there. Check the names under **Household tools**. |
| Change quiet hours for River to cover the current UTC time | A new message pauses for River. Earlier history and the draft remain accessible. Sky can still send. Clear the schedule when finished. |
| Check **Removed reply history** in **Settings**, then select a profile in **Parental controls** and open its review link. Repeat as a member | Shortening retention needs confirmation. Members cannot inspect private review records or edit owner settings, even by following an old URL. |
| Use **Settings**, **Explore** and **Settings → Privacy & help** as a member | Review status, memory choices, device availability and support contact agree. A signed-out visitor cannot see household-specific contact or review information. |
| Try an incomplete field, an invalid password and a conflicting save | Nearby feedback describes the problem in words. Focus is usable after the failure. Retrying one action cannot create two profiles or two versions. |

Check at 320, 390, 768 and 1280 CSS pixels and at 200% zoom. Try long fictional profile names, long URLs and long instructions. Inspect access controls with a screen reader. Each must expose its name, current state and whether setup or household permission is missing. Check that disabled actions explain how to resolve the restriction. Confirm focus can reach save and cancel while the software keyboard is open. Record clips only with disposable synthetic content after removing credentials and identifiers.

## Separate integrated pass

A configured household can incur provider charges. Authorize costs and data routes, use separate test accounts and work on a disposable installation.

- Scroll into older history while a response streams. Avoid jumping to the end until the reader returns there. Try Stop, typing during a reply, a connection loss and a later withdrawal. Confirm that an outdated view cannot restore removed words.
- Verify a profile restriction survives a household off/on cycle. Disable a feature while a request is in flight. Check the original member, another member and an already open browser tab.
- Exercise **Find city** with no location permission. Check that typing alone sends no lookup. Clear a stored city in one tab and try a stale save in another.
- Cancel a dictated recording before stopping. Then stop a separate recording and edit the draft before sending. Check sample playback, a denied microphone, permission withdrawal and recovery. Treat device audio as its own [hardware trial](../../firmware/diagnostics.md).
- Check **Review paused memories**, edit and remove a fact, confirm a stale edit cannot reactivate it, and inspect historical messages separately.
- Open a saved creation, create a revision, recover the previous one and revisit a game with a save. Confirm that all earlier versions and existing progress remain available.

Close the demo with **Ctrl+C**, discard the temporary credentials and keep any repro steps free of private information.
