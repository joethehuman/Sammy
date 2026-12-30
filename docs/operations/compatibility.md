# Compatibility and service limits

Sammy runs as one installation per household. The web app owns the accounts, permissions, conversation history and background work. The operator provides hosting, account recovery, backups, service credentials and updates. Installing the source does not subscribe anyone to a hosted service or automatic updates.

For a complete hosted household, follow [the DigitalOcean deployment](../start/digitalocean.md). It includes both project computers. Household and profile permissions still control who can start work.

## Choose an installation

| Goal | Components | Limits |
| --- | --- | --- |
| Explore the interface | [Temporary demo](../start/demo.md) using native tools or Docker with Compose | Three fictional accounts, scripted responses and simulated review. All changes disappear on shutdown |
| Use web chat | [Web server](../start/web.md), PostgreSQL, a supported inference route and a review route | A real conversation requires provider access. A successful database check says nothing about provider quota or data eligibility |
| Run background work separately | [Matching worker](../start/digitalocean.md#optional-separate-worker) with the restricted database role | Assign queues to web or worker. Web processes browser requests in either configuration |
| Work with images and documents | [Private object storage](providers.md), model and review access, profile permissions | Check storage, media processing and review independently. A private object can still be sent to a reviewer |
| Run longer tasks | [Projects](projects.md), guest bundles, a helper and a separate verifier | Confirm that your team can update session secrets. Computer access and model access are separate |
| Use Google services | [Google OAuth and Action Gateway](google.md) | Each account needs consent. Reads and writes have different approval requirements |
| Talk on a handheld | [Waveshare ESP32-S3-Touch-AMOLED-1.75C](../../firmware/README.md), ESP-IDF v5.5.5, compatible firmware, HTTPS and voice access | Build for your exact origin. Changing the URL or board model requires checking compatibility before pairing |

## Keep versions together

Use Node 22.13 or newer in the 22.x line, pnpm 11.25.0 and PostgreSQL 15 or newer. Match the PostgreSQL client and server tools. See [prerequisites](../start/prerequisites.md). The native setup targets macOS and Linux. For the local container, use an engine on the same machine and publish only to loopback.

Use one source revision for the web app, worker, migration job, project bundles and device firmware. Check the [environment reference](configuration.md), [database changes](../development/database.md) and [changelog](../../CHANGELOG.md) before mixing versions. A web deployment does not rewrite a handheld’s firmware.

## Verify your installation

1. Check the database roles, [readiness and connections](diagnostics.md). Use a fictional profile to verify a reviewed answer. Confirm the sign-in URL and that another member cannot open the conversation.
2. Verify each optional service separately with a test account or spare board. Check consent, data destinations, expected cost and how to revoke access. See the [privacy guide](../household/privacy.md).
3. Rehearse a [backup and restore](backup.md) before relying on the installation. Follow [upgrade and rollback](upgrade.md) for each update. Keep recovery material separate from the checkout.

Check real model behavior and data eligibility separately from the demo. Verify the [web experience](../development/browser.md) and [device checks](../../firmware/diagnostics.md) on the platforms you use.
