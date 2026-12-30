# Google Workspace

Google is optional. Leave the Google variables empty and the household switch off for a chat-only installation. The offline demo cannot connect to Google.

## What a connection allows

One member sign-in owns each profile's Google connection. A household owner acting in that profile can use its connected services, see results and approve requests. Explain that access before connecting a personal account.

| Selected service | What Sammy can do |
| --- | --- |
| Drive, Docs, Sheets and Slides | Search or read files available to the app without another click. A new file, folder or edit requires approval in chat. A new document may require both creation and a separate content upload. |
| Gmail | Each search, message read and send needs its own approval. Review the sender, recipients, subject and body before sending. Approved searches and reads can resume the conversation automatically. |

Google returns private results to the application. Sammy can send relevant content to the selected AI service for the current request. The family review service checks drafts before display. A project helper can use available Google tools if project access is enabled. The gateway receives a short-lived signed reference containing profile, reviewer or member and action identifiers plus an expiry time. The application exchanges and stores credentials and calls Google directly.

## Configure the installation

1. Start with [web setup](../start/web.md), including `pnpm run setup`. Use a dedicated Google OAuth web client and the public origin served by this installation. Register the exact redirect URI below. Test first with a fictional member and a dedicated account.
2. Register Sammy's `/api/google/mcp` endpoint with the DigitalOcean action gateway using a dedicated bearer secret. The endpoint exposes `execute_approved_google_action`. Record the gateway's endpoint ID and the registered tool name used for invocation, which can include a gateway prefix.
3. Supply the following settings through the operator’s secret store to the web process and to workers handling Google work. Keep the Google encryption key stable across restarts and back it up separately. Never share the key across installations.
4. Restart those processes and run `pnpm run doctor` with the runtime environment. It checks configuration locally. A successful check does not confirm Google consent, gateway enrollment or account eligibility. Real requests can incur hosting, gateway and model costs. Check the operator's plans before enabling them.

| Variable | Value |
| --- | --- |
| `BETTER_AUTH_URL` | Public HTTPS origin, for example `https://sammy.example.test` |
| `SAMMY_GOOGLE_REDIRECT_URI` | The same origin followed by `/api/google/oauth/callback`, with no query or fragment. HTTP is accepted only for localhost. |
| `SAMMY_GOOGLE_CLIENT_ID`, `SAMMY_GOOGLE_CLIENT_SECRET` | OAuth web client credentials |
| `SAMMY_GOOGLE_DATA_KEY` | 32 random bytes encoded as unpadded base64url, giving 43 characters |
| `SAMMY_GOOGLE_GATEWAY_TOKEN` | Gateway invocation token for this installation |
| `SAMMY_GOOGLE_MCP_ENDPOINT` | Registered endpoint ID, 8–100 letters, numbers, underscores or hyphens |
| `SAMMY_GOOGLE_MCP_TOOL` | Registered invocation name, 3–160 letters, numbers, underscores, hyphens or periods |
| `SAMMY_GOOGLE_MCP_SECRET` | Independent random bearer secret of at least 32 characters, also registered on the gateway |

Generate a new data key in a private terminal with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`. Run it again for a different gateway secret. Keep both values out of Git, shell history, tickets and screenshots. Losing or changing the data key invalidates stored refresh credentials and in-progress consent. Disconnect affected accounts and reconnect them with fresh consent.

The [OAuth flow](../../lib/google-account.ts) requests `openid` and `email` plus the [selected service scopes](../../lib/google-tools.ts), `drive.file` for the file services, and `gmail.readonly` and `gmail.send` for Gmail. Enable the corresponding Google APIs and limit test access to the intended users. Review the provider’s consent, verification and account requirements before distribution.

## Connect, restrict or disconnect

1. The owner enables **Google Workspace** under **Models & tools → Household tools** and checks the selected profile’s rules. Set up a member sign-in for that profile.
2. From the profile, open **Settings → Google Workspace → Manage Google connections**. Choose only the services needed, then select **Continue to Google**. Use the same browser to complete the callback within ten minutes.
3. To change access later, check the account and profile, select the services and choose **Save services**. If the existing grant covers those services, the change takes effect in Sammy immediately. If more access is needed, complete Google consent again. To switch to another Google identity, disconnect the existing account first.

If **Google settings changed** appears, the app left the newer settings in place. Reload, verify the profile and email address, and review the current choices before saving, reconnecting or disconnecting. Another tab or household owner may have changed access. An older form cannot restore a removed service or disconnect a replacement account.

Only the most recent authorization attempt for a profile can finish. Starting another attempt, saving a service selection or disconnecting invalidates earlier consent pages, including pages opened by another signed-in browser. A successful reconnect replaces the previous authorization.

When upgrading an earlier private build through [migration 011](../../db/011_google_consent.sql), let private Google replies finish before upgrading. The migration cancels unfinished replies that already contain private Google context. Start any unfinished consent flow again afterward. Completed conversations stay available.

Turning off access at the household or profile level clears the stored refresh credential and declines undispatched requests. An already dispatched action can have an uncertain outcome. Check the destination or Gmail Sent before retrying. Re-enabling access requires fresh consent. An old consent link cannot restore access after permissions change.

Turning off **Projects & files** also cancels pending Google requests from projects. Chat approvals and the Google connection stay in place. Check the destination before retrying any project action that was already sent.

Removing a service retires its queued requests and temporary results. A reconnect replaces the authorization for every service. Either change, or a disconnect, stops unfinished replies that have already used private Google data. A reply can combine results from several services. Re-enabling access cannot resume that reply. Ask again to start a fresh request. Completed chat messages remain in history. Check Google before repeating an action whose outcome is uncertain.

**Disconnect account** remains available for a stored connection even with access off or incomplete operator configuration. Disconnect removes the local connection and approval history for this profile. It leaves other profiles, previous chat replies and files already created in Google intact. To remove provider-side authorization as well, review the account's connected apps in Google. That can affect other profiles using the same Google account.

Pending requests expire after a day. Recorded execution results normally expire within an hour. The cleanup worker checks for expired rows every five minutes. Access checks enforce expiry even if cleanup is delayed. Chat history and backups follow their own retention schedules.

## Test without contacting providers

From the repository root, with the [database rehearsal prerequisites](../development/database.md), run

```sh
node --experimental-strip-types scripts/database/rehearse.ts --google
```

This creates separate synthetic databases for the Workspace and revocation fixtures. Mocked responses exercise OAuth, the signed gateway callback, approval, reads, writes, profile isolation and revocation during network waits. The fixtures also race two settings saves and check outdated forms after a sign-in change, a new authorization and a permission change. A replacement worker tries to resume a cached reply after disconnect, reconnection and removal of a service. A queued Gmail follow-up stops on disconnect. No browser, remote account or provider credentials are needed. This is an offline integration check. It leaves live provider behavior and delivery unverified.
