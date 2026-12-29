# Set parental controls

**Start with one fictional member.** Sign in as the owner and open **Household → Overview → Getting started**. Write down who can read a conversation, what leaves the server and how members can ask for help. Share that explanation before giving anyone a login. [Try the controls with two fictional profiles](walkthrough.md#give-river-and-sky-different-rules) first.

## Add someone

1. Under **Settings → Household details**, choose the time zone where you want quiet hours to apply. Search by city or use **Use my browser’s time zone**. Check it before saving. A new installation starts in UTC. Add a contact members can use.
2. Open **Connections**. Check the payer and setup for chat and family review. A configured key can still lack quota or permission. You can try the [offline demo](../start/demo.md) without a key.
3. Under **Settings → Household tools**, leave optional tools off initially. These switches set the most any profile can do. If you see a suggested set, selecting it fills in the form. You can change the choices before saving.
4. Under **Overview → Add profile**, enter a display name and separate sign-in. Start with a nickname. A preferred name, pronouns and an age range or birthday are optional. A range gives Sammy a starting vocabulary without collecting a birth date. Update ranges yourself as needed. A birthday updates age automatically. A member can still ask for a simpler or deeper explanation.
5. Choose [Memory](memory.md). Expand **Quiet hours and tool access**. Confirm the clock and choices, then create the profile. In **Overview → Manage** check profile details, **Sign-in & account** and **Device**. Give the member their login privately.
6. Sign in separately as that member and try a harmless question. Check **Overview** as the owner after review. In a real installation, even this first message can incur charges.

Household owners can open a profile, read messages and saved work, change credentials and use permitted connections. A member login stays within its own profile. Someone holding a paired handheld can speak as its profile.

## Change one person’s rules

Open **Parental controls**, select the profile and check the name on **Rules for …**. Set quiet hours, choose memory and set each tool to **Follow household** or **Keep off**. Choose **Save rules for …**. A separate **Personal instructions** section changes how Sammy responds. [Instructions](sammy.md) cannot grant a tool, enforce a bedtime or guarantee what the model will say. [Reply review](reviews.md) has its own household-wide history setting.

| Access shown beside the choice | What to do |
| --- | --- |
| **Off for this profile** | The profile has its own restriction. Choose **Follow household** to remove the restriction. |
| **Off for everyone** | The household has disabled the tool. Choose **Keep off** to block it for this profile even if the household enables it later. |
| **Setup required** | The household and profile allow it. Look in **Connections** for a missing service or operator setting. |
| **Allowed now** | The profile follows the enabled household setting. A connected account, browser consent, specific request approval or additional service may still be needed. |

**Try a split rule.** While browsing is off for everyone, choose **Keep off** for River and **Follow household** for Sky. Save each profile. In a separately configured installation, allow browsing for the household and return to each profile. River should still be off. Sky should inherit browsing. Check the status without sending a search. Turn browsing off for everyone again if this was just a test. The offline demo keeps external services unavailable.

If another tab saved first, reload and review the current rules. Revoking access can cancel work, disconnect a call or require a fresh question. Checks happen at several points as work proceeds. A request already sent, a file already downloaded or words already heard cannot be taken back. Costs may already have accrued.

## Pick the right switch

| Control | Allows | Also check |
| --- | --- | --- |
| Web search & browsing | Public searches, online pictures, reading links and research inside projects | AI answers, Google and weather have separate connections. This switch does not block all internet traffic. |
| Image creation & editing | Making or editing pictures and working with selected pictures | **Projects & files** also allows picture inspection. Turn off both to prevent new inspections. Generative photo edits use OpenAI Direct. |
| Projects & files | Uploads, PDFs, remote computers, copies and restores | See [Files and versions](files.md) for combined permissions. Earlier downloads and existing saved work can remain accessible. |
| Weather | Look up cities and get a forecast for a named place or home location | A member can use a city with browser location off. |
| Current location | Request a location in a browser and resolve a nearby place | The member in **Settings** or the owner in **Manage** also needs to enable **Location & units → Use browser location**. Each browser must grant permission and may remember it. A saved home city is separate. |
| Google Workspace | Connect a profile’s account and use approved tools | File reads can happen without another prompt. Writes and every Gmail action need confirmation. Disabling access requires a new connection later. See [Google access](../operations/google.md). |
| Browser dictation | Transcribe a stopped recording with OpenAI | Cancel while recording to discard it. Check the transcript before sending. Deleting the text afterward cannot undo transcription. |
| Handheld voice | Paired live calls and voice notes | Disabling disconnects pairings. Live audio and optional early note transcription have different timing. See [Voice and data](privacy.md#voice-and-recording). |

To set a home city, type its name in **Location & units**, choose **Find city**, pick a suggestion and save. Use just the city name. If the choice changed in another tab, reload first. To stop sharing locations, disable **Current location**, revoke the site’s browser permission and clear **Home location** using **Clear home city → Save location settings** in the profile. Turn off **Weather** to stop forecast lookups. Places mentioned in messages remain part of those messages.

## Set bedtime

In a profile’s rules, turn **Quiet hours** on. For example, choose 8:30 PM to 7:00 AM. The window crosses midnight. The start and end must differ. The household’s time zone applies even while someone travels. Check it after a move. When clocks go back, a window that falls within the repeated hour can apply twice. When clocks go forward, a window inside the missing hour is skipped.

This pauses new chat, calls and dictation. People can still read messages and saved items. Accepted work may finish. A paired handheld can still run local games. Sammy declines new alarms and timers due during quiet hours. If you change the schedule, an existing timer or alarm can be silent. If an alert is already sounding, the next schedule update silences further chimes. Leave quiet hours off at wake-up time if you need an alert. See [handheld alarms](../../firmware/README.md#device-alarms-and-timers). To test, set a short window including the current time for just one profile, refresh both profiles and then restore the intended schedule.

## Disconnect a device or remove a profile

- For a lost device go to **Overview → Manage → Device → Paired devices**. Check the label, last four characters, expiration and recent use. Choose **Disconnect**. Last use updates roughly every five minutes. Check **Past pairings**. A new pairing needs an owner and a fresh code. See [pairing](../../firmware/README.md).
- To replace a password, use **Manage → Sign-in & account**. Keep the profile and its history.
- **Delete profile** is permanent in the app. It removes the member login, history, memory and saved items and disconnects devices. Save anything you still need and check connected accounts first. Deletion elsewhere, including backups, needs [separate attention](privacy.md#deletion-and-recovery).
