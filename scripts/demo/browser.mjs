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

async function editHousehold(owner, river) {
  // Open via client navigation. A direct page load can hide stale revisions.
  await link(owner, "Confirm household details").click();
  const longContact = "support-" + "example".repeat(7) + "@household.example.test";
  for (const contact of ["First helper", longContact]) {
    await field(owner, "contact").fill(contact);
    await owner.getByRole("button", { name: /household details/ }).click();
    await owner.getByText("Household details saved.").waitFor();
    assert.equal(await field(owner, "contact").inputValue(), contact);
  }
  await link(owner, "Overview").click();
  await owner.locator("#setup li").first().getByLabel("Set up").waitFor();
  await link(owner, "Settings").click();
  assert.equal(await field(owner, "contact").inputValue(), longContact);
  await river.goto("/account/about/privacy#operator");
  await river.getByText(longContact).waitFor();
  assert.ok(await river.evaluate(() => document.documentElement.scrollWidth <= 390));
  // A hard navigation can interrupt route prefetches. WebKit reports those
  // cancellations as page errors, so let this local page finish first.
  await river.waitForLoadState("networkidle");
  await river.goto("/river/chat");
}

async function instructions(owner, other) {
  await link(owner, "Sammy").click();
  await other.goto("/account/household/sammy");
  const draft = "Start with one hint when I ask about a puzzle.";
  const second = "Help me connect an idea to an everyday object.";
  await field(owner, "guidance").fill(draft);
  await field(other, "guidance").fill(second);
  await owner.getByText("Preview system instructions").click();
  const preview = owner.locator('pre[aria-label="Full system instructions"]');
  await preview.waitFor();
  assert.ok((await preview.innerText()).includes(draft));
  await button(owner, "Jump to guidance").click();
  assert.equal(JSON.parse(await preview.locator("mark").innerText()).household, draft);
  assert.ok(
    await preview.locator("mark").evaluate((line) => {
      const box = line.parentElement.getBoundingClientRect();
      const firstLine = line.getBoundingClientRect().top;
      return document.activeElement === line && firstLine >= box.top && firstLine < box.bottom;
    }),
  );
  await button(owner, "Project helper").click();
  await owner.getByText(/The helper does not receive/).waitFor();
  assert.ok(!(await preview.innerText()).includes(draft));
  assert.equal(await button(owner, "Jump to guidance").count(), 0);
  await button(owner, "Save instructions").click();
  await owner.getByText(/^Saved v1 ·/).waitFor();
  await button(other, "Save instructions").click();
  await other.getByText(/changed in another tab/).waitFor();
  assert.equal(await field(other, "guidance").inputValue(), second);
  assert.equal(await other.locator(".guidance-copy").first().innerText(), draft);
  assert.ok(await button(other, "Save instructions").isDisabled());
  await button(other, "Discard draft").click();
  assert.equal(await field(other, "guidance").inputValue(), draft);
}

async function parentalControls(owner, other) {
  await link(owner, "Parental controls").click();
  await owner.getByRole("heading", { name: "Rules for River", exact: true }).waitFor();
  const memory = owner.getByRole("combobox", { name: "Memory", exact: true });
  assert.equal(await memory.inputValue(), "off");
  assert.equal(await memory.locator('option[value="automatic"]:disabled').count(), 1);
  assert.equal(await owner.getByText(/recommend Automatic/).count(), 0);
  assert.equal(await field(owner, "streamNotes").count(), 0);
  const guidance = field(owner, "guidance");
  const draft = "Give me time to try a math problem.";
  await guidance.fill(draft);
  const note = "Allow thinking time.";
  await field(owner, "explanation").fill(note);
  // A separate form refresh can pick up instructions saved in another tab.
  await other.goto("/account/household/controls");
  await field(other, "guidance").fill("Ask about the shape first.");
  await button(other, "Save instructions").click();
  await other.getByText(/^Saved v1 ·/).waitFor();
  const web = field(owner, "permit_web");
  await web.selectOption({ label: "Keep off" });
  await button(owner, "Save rules for River").click();
  await owner.getByText("Rules saved for River.").waitFor();
  assert.equal(await guidance.inputValue(), draft);
  assert.equal(await field(owner, "explanation").inputValue(), note);
  assert.equal(await web.inputValue(), "off");
  await owner.getByText(/changed in another tab/).waitFor();
  assert.ok(await button(owner, "Save instructions").isDisabled());
  await button(owner, "Keep my draft").click();
  assert.equal(await field(owner, "explanation").inputValue(), note);
  await button(owner, "Save instructions").click();
  await owner.getByText(/^Saved v2 ·/).waitFor();
  assert.equal(await guidance.inputValue(), draft);
  await button(owner, "Switch profile, currently River").click();
  await owner.getByRole("menuitem", { name: "Sky" }).click();
  await owner.getByRole("heading", { name: "Rules for Sky", exact: true }).waitFor();
  assert.equal(await guidance.inputValue(), "");
  assert.equal(await web.inputValue(), "on");
  await owner.goto("/account/household/controls");
  assert.equal(await web.inputValue(), "off");
}

async function profileSaves(owner, other) {
  // The overview just became visible. Let its prefetches finish too.
  await owner.waitForLoadState("networkidle");
  await owner.goto("/river?view=manage");
  await field(owner, "ageBand").selectOption({ label: "Under 8" });
  for (let i = 0; i < 2; i++) {
    const submitted = owner.waitForResponse((response) => response.request().method() === "POST");
    await button(owner, "Save profile").click();
    await submitted;
    await owner.getByText("Profile settings saved.").waitFor();
    assert.equal(await field(owner, "ageBand").inputValue(), "under 8");
  }
  await owner.reload();
  assert.equal(await field(owner, "ageBand").inputValue(), "under 8");

  await other.goto("/river?view=manage");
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
  // owner's setup checklist is rendered on request, so revisit it to check.
  await owner.goto("/account/household");
  const reviewed = link(owner, "Reviewed reply saved");
  for (let i = 0; i < 12; i++) {
    await owner.locator("#setup").waitFor();
    if (await reviewed.isVisible()) return;
    await owner.waitForTimeout(500);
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
      step = "saving household details twice";
      await editHousehold(owner, river);
      step = "instruction preview and concurrent edits";
      await instructions(owner, other);
      step = "separate profile rules and drafts";
      await parentalControls(owner, other);
      step = "one reviewed demo reply on a narrow screen";
      await memberChat(river, owner);
      step = "repeat profile saves and concurrent password changes";
      await profileSaves(owner, other);
      step = "the browser error and network check";
      assert.equal(errors.size, 0);
      console.log(`${name} ${browser.version()} passed owner, member, preview, conflict and chat checks.`);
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
