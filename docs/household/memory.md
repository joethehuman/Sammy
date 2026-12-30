# Choose what Sammy remembers

**Memory** is a profile’s collection of saved facts. A conversation, a birthday in profile settings and a project in Saved live separately. For example, turning memory off stops Sammy from looking up a saved “I like space” preference. Sammy can still answer a question about space from the messages in a conversation.

## Choose a mode

An owner opens **Household → Parental controls**, selects a person and chooses **Memory** under that person’s rules. Save the rules and check the profile. You can make this choice when adding someone.

| Mode | Uses existing saved facts | Adds or changes facts |
| --- | --- | --- |
| Off | No | No new saves. Inspect and remove existing facts in Settings. |
| On request | Yes, except paused facts | Ask explicitly. “Remember that I like puzzles with pictures.” |
| Automatic | Yes, except paused facts | Also considers useful details mentioned naturally in eligible chats and calls. |

A new profile starts with **On request** if memory review is configured and **Off** otherwise. The owner confirms the choice. This installation can operate with no memory service. The [demo](../start/demo.md) keeps learning off.

We recommend **Automatic** if you want Sammy to get to know someone through ordinary conversation. For a fictional example, try “I play goalie on Saturdays. Can you help me warm up?” After the background checks, look in **Settings → Memory** together. Sammy may decide there is nothing worth saving. An answer that mentions goalkeeping could come from the chat itself. Check the saved fact to know what stuck.

Both learning modes use [paid model checks](../operations/providers.md#memory-and-saved-notes). With Automatic, eligible conversations can trigger checks even when nobody asks Sammy to remember something. Choose **On request** if you prefer to initiate each change.

## Check a fact together

1. In a configured profile with **On request**, try “Remember that I like puzzles with pictures.” Use fictional information. The reply and background checks can cost money.
2. Wait for confirmation and open the member’s **Settings → Memory**. Look for **Review changes**. Search all memories by text, topic or source if needed.
3. Choose **Where this came from** when available. A source shows the member’s own approved words. If the source was deleted or is no longer accessible, it may be unavailable.
4. Choose **Edit**, correct the text or topic and select **Save change**. Editing replaces the original source references. A newer change in another tab can require a refresh.
5. Choose **Undo automatic save** on a qualifying recent suggestion, or **Remove from memory**. Confirm. The saved fact is gone. Check the original message separately.

A request to remember something can fail review or be ambiguous. A statement that you like something need not make it a favorite. Check what was actually saved. To correct the name or pronouns Sammy uses, edit the profile. For a personal teaching preference use [personal instructions](sammy.md).

## Change a personal detail

Use **Settings → Profile** for your name, preferred name and pronouns. An owner can set or clear the birthday or age range under **Manage**. Asking “Explain it like I’m seven” changes the explanation. Your age in the profile stays the same.

Saving a different name or personal detail ends an open call and can stop a reply or pending memory change. Start a new call or ask again. Sammy uses the current profile for the next reply. A cleared preferred name falls back to the profile name. A missing age stays unknown.

Sammy keeps using ordinary facts that have passed the separate check for personal details. For example, “My gecko is Orbit” can stay in use after you change your preferred name. **Facts you edited by hand and older facts saved before that check pause when your profile details change.** They stay in Settings. Changing a picture or color leaves them alone.

1. Open **Settings → Memory → Review paused memories** if it appears. Open one fact and check its wording.
2. Remove old personal details with **Edit → Save change**. Editing a paused fact keeps it paused.
3. Choose **Use this memory again** for a fact you want Sammy to use. This applies to that one fact until the next change to your profile details. You can also leave it paused or choose **Remove from memory**.

Turning Memory off still lets you inspect and remove saved facts. Turning it back on leaves paused facts paused. A change in another tab can require you to reload and review the latest version.

**Your conversations stay available.** Sammy can still see recent messages and call transcripts for continuity, and can look up earlier words when you ask. They can contain old personal details. A saved fact can also have an earlier source message. You can inspect that source in Settings even when the memory lookup for a reply leaves it out. Editing a profile does not erase messages, personal instructions, files, or information already sent to a provider.

## What an operator should know

- Memory extraction and review use the **Background memory** and **Memory review** jobs under **Models & tools → Models**. Both currently use DigitalOcean Inference. Personal preferences, relevant member messages and related facts may be sent for these checks. **On request** also uses checks. Keep these routes off until you have reviewed the [data paths](privacy.md).
- The [background worker](../../lib/memory-worker.ts) selects eligible messages, looks for related facts and verifies a proposal before writing it. An interrupted attempt can be retried. An edit, revocation or stale claim can prevent an old result from being saved. A call can close to reset its context.
- Setting `SAMMY_AUTO_MEMORY=off` and restarting the services pauses automatic processing. Explicit requests can still run. On a profile still set to **Automatic**, eligible messages can queue during the pause and be processed when the operator resumes. To stop learning from that period, change the profile to **On request** or **Off** before the pause. **Off** also stops using saved facts.
- [Migration 014](../../db/014_profile_identity.sql) keeps existing facts usable until an identity change. Web replies, notes, calls, direct memory lookups and background learning share the same eligibility rules. The independent reviewer checks both a proposed fact and its search terms. A model can still misclassify a fact. Check the wording in Settings and correct or remove mistakes. To stop new automatic saves select **On request** or **Off**. See [deletion and recovery](privacy.md#deletion-and-recovery).

For a synthetic check, use `pnpm run check:offline memory`. The [database rehearsals](../development/database.md) cover edits and interrupted work with `pnpm run check:database --memory --household --privacy --device-context`.
