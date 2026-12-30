# A tour of Sammy

River wants to know why ice floats. As the household owner, you want Sammy to give hints, explain new ideas with familiar examples and pause at bedtime. Here's how to try all three with two fictional profiles.

[Start the local demo](../start/demo.md) and leave the terminal open. Use the address and passwords it prints. Put the owner and member in separate browser profiles, or sign out between roles. Tabs in the same browser profile share a session. Keep real names, messages and credentials out of this demo.

## Ask as River

Sign in as `river`. Type **Why does ice float?** and send it. The greeting changes with the time of day.

![River's home screen with the question in the message box](../images/chat.png)

Sammy explains that freezing water expands, making ice less dense than liquid water. Reload the page. You should see one question and one answer.

<img src="../images/ice.png" alt="On a phone, River’s question appears above Sammy’s two-sentence explanation of density." width="310">

The demo always uses this answer. It simulates the model and both reviews. It still saves the exchange in a real, temporary database. Sign in as `owner@example.test` and look under **Overview → Getting started** for **Reviewed reply saved**. If the answer just arrived, wait a moment and refresh. An ordinary approved answer leaves no removed passage in [review history](reviews.md).

## Give Sammy a teaching style

As the owner, open **Sammy → Personality & instructions**. Choose **Hints first** and **Make it concrete**. Each adds editable wording to **Our instructions**. For a different starting point, choose **Download examples** and copy one [example paragraph](../../public/examples/sammy-instructions.txt).

![The owner editor with the two examples added, a character count and separate preview and save controls](../images/editor.png)

Expand **Preview system instructions**, choose **Chat**, then **Jump to guidance**. Look for your words beside `household`. The preview uses the same code that builds the system prompt, with a fictional question about the Moon. You can try different wording and **Update preview** without saving or contacting a provider.

![The highlighted household guidance in the Chat preview, with four other kinds of instructions available to inspect](../images/preview.png)

Compare **Voice note**, **Live call** and **Delegated request**. Then look at **Project helper**. That helper gets a separate assignment. It does not receive the household style as direct instructions.

Choose **Save instructions**. Look for **Saved v1** on a fresh run. Change a sentence and save again. Open **Version history** and select **Use v1 as draft**. Only **Save restored version** makes it active, as v3. [Read how instruction changes work](sammy.md), including older versions and changes in another tab.

## Give River and Sky different rules

Open **Parental controls**. Check the name on **Rules for River** before making changes. Turn on **Quiet hours**. The screenshot shows a bedtime of 8:30 PM and a wake time of 7 AM. To see the pause right away, choose a range that includes the current time on the household clock. The demo starts in UTC.

![Rules for River with an overnight schedule in UTC and memory off](../images/quiet-hours.png)

Leave **Memory** off in the demo. Once you connect providers, you can [see the recommended settings](controls.md#recommended-profile-settings) for learning from conversation and, on a handheld, starting transcription early. Existing facts and chat history have separate [controls](memory.md).

Under **Access for River**, set **Web search & browsing** to **Keep off**. Choose **Save rules for River**. Even if the household enables browsing later, River keeps this restriction.

![River’s web search is off for this profile. Image creation and projects follow the household and are off for everyone.](../images/access.png)

In **Personal instructions**, try “Give me a moment to predict the answer before you explain.” Preview **Chat** again. The highlighted line now shows `household` and `thisProfile`. Save the personal instructions separately. A preference about teaching cannot grant browsing, move bedtime or change review.

1. Refresh River’s chat. During quiet hours, the earlier conversation stays readable and new messages pause.
2. As the owner, switch to **Sky**. Look for **Follow household** on browsing and check that River’s personal instruction is absent. Browsing is still off for everyone in the demo.
3. Sign in as `sky` in a separate session. You can send a message while River is paused. You cannot open River’s conversation.
4. As the owner, return to River, turn off quiet hours and save the rules. Refresh River’s chat and try sending again.

See [parental controls](controls.md) for each permission, the effect on paired devices and what can continue during quiet hours.

## Finish the tour

Press **Ctrl+C** in the original terminal. Wait for `Temporary demo removed.` and [finish cleanup](../start/demo.md#stop-and-reset). Starting again gives you an empty history and new passwords.

To keep accounts and use real providers, start a [separate web installation](../start/web.md). Check [where information goes](privacy.md), [how review works](reviews.md) and [what can cost money](../operations/providers.md#estimate-the-cost) before sending a real message. The demo cannot tell you how a live model would respond to an instruction or whether a reviewer would allow a particular reply.
