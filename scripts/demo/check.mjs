import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";

// Black-box requests exercise the same cookies, routes, queue and review path
// as the web app. Read persisted results only on the freshly created cluster.
export async function checkDemo({ url, credentials, reviews, dir, restart }) {
  const db = new Client({ user: "demo_owner", host: dir, database: "sammy_demo", port: 5432 });
  const request = (path, cookie = "", body) =>
    fetch(url + path, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: {
        cookie,
        origin: url,
        "sec-fetch-site": "same-origin",
        ...(typeof body === "string" && { "content-type": "application/json" }),
      },
      body,
    });
  async function login(fields) {
    const method = fields.email ? "email" : "username";
    const result = await request("/api/auth/sign-in/" + method, "", JSON.stringify(fields));
    assert.equal(result.status, 200, method + " sign-in failed");
    const cookie = result.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    assert.ok(cookie, "Missing session cookie");
    return cookie;
  }

  await db.connect();
  try {
    const {
      rows: [cluster],
    } = await db.query(
      `SELECT inet_server_addr() IS NULL AND current_setting('listen_addresses') = '' AS private,
        (SELECT count(*)::int FROM memberships WHERE role='owner') AS owners,
        (SELECT count(*)::int FROM profiles WHERE time_zone='UTC' AND NOT (
          memory_enabled OR allow_auto_memory OR allow_web OR allow_workspace OR allow_images OR
          allow_devices OR allow_location OR allow_weather OR allow_google OR allow_dictation)) AS restricted`,
    );
    assert.deepEqual(cluster, { private: true, owners: 1, restricted: 2 });
    const landing = await request("/sign-in");
    assert.equal(landing.status, 200);
    assert.ok((await landing.text()).includes("Local demo"), "Missing simulation label");
    assert.ok(landing.headers.get("content-security-policy")?.includes("connect-src 'self'"));
    const owner = await login({ email: "owner@example.test", password: credentials.OWNER_PASSWORD });
    const member = await login({ username: "river", password: credentials.RIVER_PASSWORD });
    const other = await login({ username: "sky", password: credentials.SKY_PASSWORD });
    const profiles = await db.query("SELECT id FROM profiles ORDER BY name");
    assert.equal(profiles.rowCount, 2);
    const profile = profiles.rows[0].id;
    const controls = "/account/household/controls?ruleProfile=" + profile;
    const reviewLog = "/account/household/reply-reviews?profile=" + profile + "&instructions=1";
    assert.equal((await request(controls, owner)).status, 200);
    assert.equal((await request(controls, member)).status, 307);
    assert.equal((await request(reviewLog, owner)).status, 200);
    assert.equal((await request(reviewLog, member)).status, 404);
    for (const [old, replacement] of [
      ["sammy", "settings#personality"],
      ["connections", "models#services"],
    ]) {
      for (const path of ["/account/household/" + old, "/?section=" + old]) {
        const response = await request(path, owner);
        assert.equal(response.status, 307);
        assert.ok(response.headers.get("location")?.endsWith("/account/household/" + replacement));
      }
    }
    const ownerPages = {
      "": "Household overview",
      "/models": "Household tools",
      "/settings": "Custom instructions",
    };
    for (const [section, title] of Object.entries(ownerPages)) {
      const path = "/account/household" + section;
      const page = await request(path, owner);
      assert.equal(page.status, 200, section);
      const content = await page.text();
      assert.ok(content.includes(title), "Missing " + title);
      assert.ok(!content.includes("Getting started"));
      assert.ok(!content.includes("Preview system instructions"));
      if (section === "/models") {
        assert.ok(content.includes("Connection details"));
        assert.ok(!content.includes("Reviewed reply saved"), "New demo should have no recorded review");
      }
      assert.ok(!content.includes("local-demo-only"), "Unexpected credential in owner page");
      assert.equal((await request(path, member)).status, 307, "Member must not see " + title);
    }
    await db.query("UPDATE households SET support_contact='Fictional support example'");
    const policy = "/account/about/privacy";
    assert.ok(!(await (await request(policy)).text()).includes("Fictional support example"));
    assert.ok((await (await request(policy, member)).text()).includes("Fictional support example"));
    await db.query("UPDATE households SET support_contact=NULL");
    console.log(
      "Verified owner pages, private contact visibility, member sign-in and restricted review access.",
    );

    const turn = randomUUID();
    const question = "Why does ice float?";
    const answer =
      "Ice floats because water expands as it freezes. That makes ice less dense than liquid water.";
    const send = (cookie) => {
      const form = new FormData();
      for (const [key, value] of Object.entries({ turn, question, profile })) form.set(key, value);
      return request("/api/chat-turns", cookie, form);
    };
    assert.equal((await send("")).status, 401);
    assert.equal((await send(other)).status, 404);
    const accepted = (await (await send(member)).json()).accepted;
    assert.equal(accepted?.id, turn, "Demo turn was not accepted");
    const history = `/api/conversations?profile=${profile}&conversation=${accepted.conversation}&first=1`;
    assert.equal((await request(history, other)).status, 404);
    async function read() {
      const response = await request(history, member);
      assert.equal(response.status, 200);
      return (await response.json()).page.items.find((item) => item.id === turn);
    }
    for (let count = 0; count < 100; count++) {
      const visible = await read();
      if (
        visible?.status === "complete" &&
        visible.answer === answer &&
        reviews.has("member") &&
        reviews.has("stream")
      )
        break;
      await delay(200);
    }
    assert.ok(reviews.has("member") && reviews.has("stream"), "Expected both simulated provider reviews");
    assert.equal((await read()).answer, answer);
    const saved = await db.query(
      `SELECT status, family_display_answer, family_display_question, typed_question_approved, web_reply_approved FROM turns WHERE profile_id=$1 AND id=$2`,
      [profile, turn],
    );
    assert.deepEqual(saved.rows, [
      {
        status: "complete",
        family_display_answer: answer,
        family_display_question: question,
        typed_question_approved: true,
        web_reply_approved: true,
      },
    ]);
    const models = await request("/account/household/models", owner);
    assert.ok(
      (await models.text()).includes("Reviewed reply saved"),
      "Connection details should recognize the first reviewed answer",
    );
    console.log("Verified cross-profile denial, simulated reply and both persisted reviewed messages.");

    await restart();
    assert.equal((await read()).answer, answer);
    const retry = (await (await send(member)).json()).accepted;
    assert.deepEqual(retry, { ...accepted, status: "complete" });
    assert.equal((await db.query("SELECT 1 FROM turns")).rowCount, 1);
    console.log("Verified session, history and a single receipt after restarting the web process.");
  } finally {
    await db.end();
  }
}
