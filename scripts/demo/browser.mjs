// Only the disposable demo supplies the origin and sign-ins. Never accept a
// live target, persist browser storage or print an action log with passwords.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, webkit } from "playwright";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const link = (page, name) => page.getByRole("link", { name, exact: true }).first();
const field = (page, name) => page.locator(`[name="${name}"]`);

async function signIn(page, name, password) {
  await page.goto("/sign-in");
  await page.getByLabel("Username or email").fill(name);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await button(page, "Sign in").click();
  await page.waitForURL((url) => url.pathname !== "/sign-in");
}

// Let route prefetches finish before a hard navigation. WebKit reports
// canceled requests from the previous document as page errors.
async function visit(page, path) {
  await page.waitForLoadState("networkidle");
  await page.goto(path);
}

async function expand(page, id) {
  const panel = page.locator("#" + id);
  await panel.waitFor();
  if (!(await panel.evaluate((node) => node.open))) await panel.locator(":scope > summary").click();
  await page.locator("#" + id + "[open]").waitFor();
}

async function fits(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

async function editHousehold(owner, river) {
  // Open via client navigation. A direct page load can hide stale revisions.
  await owner.locator("#profiles").waitFor();
  assert.equal(await owner.locator("#setup").count(), 0);
  assert.deepEqual(await owner.locator(".section-links a").allTextContents(), [
    "Overview",
    "Parental controls",
    "Models & tools",
    "Settings",
  ]);
  await link(owner, "Settings").click();
  await expand(owner, "help");
  const longContact = "support-" + "example".repeat(7) + "@household.example.test";
  await field(owner, "displayName").fill("Willow household");
  await field(owner, "privacyUrl").fill("https://example.test/privacy");
  for (const contact of ["First helper", longContact]) {
    await field(owner, "contact").fill(contact);
    await button(owner, "Save member help").click();
    await owner.getByText("Member help saved.").waitFor();
    assert.equal(await field(owner, "contact").inputValue(), contact);
  }
  await expand(owner, "time-zone");
  await field(owner, "timeZone").fill("Asia/Tokyo");
  await owner.getByRole("button", { name: /^(Confirm|Save) time zone$/ }).click();
  await owner.getByText("Time zone saved.").waitFor();
  await expand(owner, "retention");
  await field(owner, "reviewDays").selectOption("7");
  assert.ok(await field(owner, "confirmRetention").evaluate((box) => box.required && !box.checked));
  await field(owner, "confirmRetention").check();
  await field(owner, "reviewDays").selectOption("0");
  assert.ok(!(await field(owner, "confirmRetention").isChecked()));
  await field(owner, "confirmRetention").check();
  await button(owner, "Delete and save").click();
  await owner.getByText("Review history saved for all profiles.").waitFor();
  await link(owner, "Overview").click();
  await owner.locator("#profiles").waitFor();
  await link(owner, "Settings").click();
  assert.equal(await field(owner, "reviewDays").inputValue(), "0");
  assert.equal(await field(owner, "timeZone").inputValue(), "Asia/Tokyo");
  assert.equal(await field(owner, "contact").inputValue(), longContact);
  await visit(river, "/river/settings");
  assert.equal(await field(river, "guidance").count(), 0);
  await link(river, "Privacy & help").click();
  await river.getByText(longContact).waitFor();
  await river.getByText("Willow household").waitFor();
  assert.equal(
    await link(river, "Household privacy information").getAttribute("href"),
    "https://example.test/privacy",
  );
  await river.getByText("Who can see removed replies?", { exact: true }).click();
  await river.getByText(/turned off review history/).waitFor();
  await fits(river);
  await link(river, "Back to settings").click();
  await river.locator("#sammy").waitFor();
  await visit(river, "/river/chat");
}

async function instructions(owner, other) {
  await visit(other, "/account/household/sammy");
  await other.waitForURL("**/settings#personality");
  const draft = "Start with one hint when I ask about a puzzle.";
  const second = "Help me connect an idea to an everyday object.";
  await field(owner, "guidance").fill(draft);
  await field(other, "guidance").fill(second);
  assert.equal(await field(owner, "explanation").count(), 0);
  assert.equal(await owner.getByText("Preview system instructions").count(), 0);
  await button(owner, "Save instructions").click();
  await owner.getByText("Household instructions saved.").waitFor();
  await button(other, "Save instructions").click();
  await other.locator(".guidance-copy").waitFor();
  assert.equal(await field(other, "guidance").inputValue(), second);
  assert.equal(await other.locator(".guidance-copy").innerText(), draft);
  assert.ok(await button(other, "Save instructions").isDisabled());
  await button(other, "Discard draft").click();
  assert.equal(await field(other, "guidance").inputValue(), draft);
  await button(owner, "Use previous as draft").click();
  assert.equal(await field(owner, "guidance").inputValue(), "");
  await button(owner, "Discard draft").click();
  assert.equal(await field(owner, "guidance").inputValue(), draft);
}

async function parentalControls(owner, other) {
  await link(owner, "Parental controls").click();
  await owner.getByRole("heading", { name: "Rules for River", exact: true }).waitFor();
  const memory = owner.getByRole("combobox", { name: "Memory", exact: true });
  assert.equal(await memory.inputValue(), "off");
  assert.equal(await memory.locator('option[value="automatic"]:disabled').count(), 1);
  assert.equal(await owner.getByText(/recommend Automatic/).count(), 0);
  assert.equal(await owner.getByRole("switch", { name: /Transcribe/ }).count(), 0);
  await expand(owner, "guidance");
  const guidance = field(owner, "guidance");
  const draft = "Give me time to try a math problem.";
  await guidance.fill(draft);
  // A separate form refresh can pick up instructions saved in another tab.
  await visit(other, "/account/household/controls#guidance");
  await field(other, "guidance").fill("Ask about the shape first.");
  await button(other, "Save instructions").click();
  await other.getByText("Saved instructions for River.").waitFor();
  await expand(owner, "access");
  const web = field(owner, "permit_web");
  await web.selectOption({ label: "Block" });
  await button(owner, "Save rules").click();
  await owner.getByText("Rules saved for River.").waitFor();
  assert.equal(await guidance.inputValue(), draft);
  assert.equal(await web.inputValue(), "off");
  await owner.locator(".guidance-copy").waitFor();
  assert.ok(await button(owner, "Save instructions").isDisabled());
  await button(owner, "Keep my draft").click();
  await button(owner, "Save instructions").click();
  await owner.getByText("Saved instructions for River.").waitFor();
  assert.equal(await guidance.inputValue(), draft);
  await button(owner, "Switch profile, currently River").click();
  await owner.getByRole("menuitem", { name: "Sky" }).click();
  await owner.getByRole("heading", { name: "Rules for Sky", exact: true }).waitFor();
  assert.equal(await guidance.inputValue(), "");
  assert.equal(await web.inputValue(), "on");
  await expand(owner, "access");
  await link(owner, "Household tools").click();
  await link(owner, "Set limits by person").click();
  await owner.locator("#access[open]").waitFor();
  await owner.getByRole("heading", { name: "Rules for Sky", exact: true }).waitFor();
  await button(owner, "Switch profile, currently Sky").click();
  await owner.getByRole("menuitem", { name: "River" }).click();
  await owner.getByRole("heading", { name: "Rules for River", exact: true }).waitFor();
  assert.equal(await web.inputValue(), "off");
  assert.equal(await guidance.inputValue(), draft);
  await link(owner, "Review replies for River").click();
  await owner.getByText(/Review history is off/).waitFor();
}

async function models(owner) {
  await visit(owner, "/account/household/settings#tools");
  await owner.waitForURL("**/models#tools");
  assert.equal(await owner.getByRole("switch").count(), 8);
  const web = owner.locator(".tool-switches > div").first();
  assert.match(await web.innerText(), /Would allow Sky/);
  assert.doesNotMatch(await web.innerText(), /River/);
  await expand(owner, "routes");
  assert.equal(await owner.locator(".model-row select").count(), 10);
  const title = field(owner, "title");
  await title.selectOption("kimi-k3.1-pro");
  await button(owner, "Save models").click();
  await owner.getByText("Household models saved.").waitFor();
  const bookmark = await owner.context().newPage();
  await visit(bookmark, "/account/household/connections");
  await bookmark.locator("#services[open]").waitFor();
  assert.equal(await field(bookmark, "title").inputValue(), "kimi-k3.1-pro");
  await owner.setViewportSize({ width: 360, height: 780 });
  await expand(owner, "routes");
  await fits(owner);
  await owner.setViewportSize({ width: 1280, height: 820 });
}

async function profileSaves(owner, other) {
  await visit(owner, "/river?view=manage");
  await field(owner, "ageBand").selectOption({ label: "Under 8" });
  for (let i = 0; i < 2; i++) {
    const submitted = owner.waitForResponse((response) => response.request().method() === "POST");
    await button(owner, "Save profile").click();
    await submitted;
    await owner.getByText("Profile settings saved.").waitFor();
    assert.equal(await field(owner, "ageBand").inputValue(), "under 8");
  }
  await owner.waitForLoadState("networkidle");
  await owner.reload();
  assert.equal(await field(owner, "ageBand").inputValue(), "under 8");

  await visit(other, "/river?view=manage");
  await field(other, "password").fill(randomUUID());
  await field(owner, "password").fill(randomUUID());
  await button(owner, "Save sign-in details").click();
  await owner.getByText("Sign-in details saved.").waitFor();
  await button(other, "Save sign-in details").click();
  await other.getByText(/Sign-in details changed in another tab/).waitFor();
}

async function memberChat(river, owner) {
  const question = "Why does ice float?";
  await river.getByLabel("Message Sammy").fill(question);
  await button(river, "Send message").click();
  const response = river.getByText(/Ice floats because water expands/);
  await response.waitFor();
  await river.reload();
  await response.waitFor();
  assert.equal(await response.count(), 1);
  assert.equal(await river.getByText(question, { exact: true }).count(), 1);
  // Streaming can finish before the independent review is persisted. The
  // owner's connection status is rendered on request, so revisit it to check.
  await visit(owner, "/account/household/models#services");
  const reviewed = owner.getByText(/Reviewed reply saved/);
  for (let i = 0; i < 12; i++) {
    await owner.locator("#services[open]").waitFor();
    if (await reviewed.isVisible()) return;
    await owner.waitForTimeout(500);
    await owner.waitForLoadState("networkidle");
    await owner.reload();
  }
  await reviewed.waitFor({ timeout: 2500 });
}

export function prepareBrowser(name) {
  const engine = { chromium, webkit }[name];
  return async (url, credentials) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
    const browser = await engine.launch({ headless: true }).catch(() => {
      throw new Error(`Cannot launch ${name}. Run pnpm exec playwright install ${name} and check OS support.`);
    });
    const errors = new Set();
    let step = "opening isolated browser profiles";
    async function session(width) {
      const context = await browser.newContext({
        baseURL: url,
        viewport: { width, height: 820 },
        serviceWorkers: "block",
        reducedMotion: "reduce",
        timezoneId: "Asia/Tokyo",
      });
      context.setDefaultTimeout(15_000);
      context.on("page", (page) => {
        page.on("pageerror", (error) => {
          const code = error.message.match(/React error #\d+/u)?.[0] ?? "page error";
          errors.add(code + " during " + step);
        });
      });
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === url) return route.continue();
        errors.add("unexpected network request during " + step);
        return route.abort();
      });
      await context.routeWebSocket("**/*", (socket) => {
        errors.add("unexpected web socket during " + step);
        socket.close();
      });
      return context.newPage();
    }
    try {
      const owner = await session(1280);
      const river = await session(390);
      const other = await owner.context().newPage();
      step = "owner and member sign-in";
      await signIn(owner, "owner@example.test", credentials.OWNER_PASSWORD);
      await signIn(river, "river", credentials.RIVER_PASSWORD);
      step = "saving help, time zone and retention";
      await editHousehold(owner, river);
      step = "instruction drafts and concurrent edits";
      await instructions(owner, other);
      step = "separate profile rules and drafts";
      await parentalControls(owner, other);
      step = "model saves, tool audience and old bookmarks";
      await models(await owner.context().newPage());
      step = "one reviewed demo reply on a narrow screen";
      await memberChat(river, owner);
      step = "repeat profile saves and concurrent password changes";
      await profileSaves(owner, other);
      step = "the browser error and network check";
      assert.equal(errors.size, 0);
      console.log(`${name} ${browser.version()} passed owner, member, model, conflict and chat checks.`);
    } catch (error) {
      // Playwright diagnostics can include field values and session URLs.
      const failure = error.name === "TimeoutError" ? "timed out" : "failed";
      const reason = errors.size ? [...errors].join(", ") : "during " + step;
      throw new Error(
        `${name} ${failure} (${reason}). See docs/development/browser.md to reproduce privately.`,
      );
    } finally {
      await browser.close();
    }
  };
}
