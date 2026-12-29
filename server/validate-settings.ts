// The server entry points import this first. Don't import database clients
// until after these checks. Only print names and guidance, never values.
import { serviceStartup } from "../lib/installation";

const settings = serviceStartup();
if (!settings.ready) {
  throw new Error(
    "Check runtime settings. " + settings.needs.join(". ") + ". See docs/operations/configuration.md.",
  );
}
for (const warning of settings.warnings) console.warn("Configuration warning. " + warning + ".");
