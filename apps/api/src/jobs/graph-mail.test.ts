import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  GraphMailError,
  clearGraphTokenCache,
  getGraphAccessToken,
  graphFailureMessage,
  graphMailFromSettings,
  isGraphConfigured,
  sendGraphMail,
} from "./graph-mail";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearGraphTokenCache();
});

test("isGraphConfigured requires all four fields", () => {
  assert.equal(isGraphConfigured({ tenantId: "t", clientId: "c", clientSecret: "s", sender: "a@b.com" }), true);
  assert.equal(isGraphConfigured({ tenantId: "t", clientId: "c", clientSecret: "s", sender: "" }), false);
  assert.equal(graphMailFromSettings({ mailMethod: "smtp", graphTenantId: "t", graphClientId: "c", graphClientSecret: "s", emailFromAddress: "order@iktva.sa" }), null);
  assert.equal(graphMailFromSettings({ mailMethod: "microsoft_graph", graphTenantId: "t", graphClientId: "c", graphClientSecret: "s", emailFromAddress: "order@iktva.sa" })?.sender, "order@iktva.sa");
});

test("getGraphAccessToken caches the token", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({ access_token: "token-1", expires_in: 3600 }),
    } as Response;
  }) as typeof fetch;
  const config = { tenantId: "t", clientId: "c", clientSecret: "s", sender: "order@iktva.sa" };
  assert.equal(await getGraphAccessToken(config), "token-1");
  assert.equal(await getGraphAccessToken(config), "token-1");
  assert.equal(calls, 1);
});

test("sendGraphMail posts to /users/{sender}/sendMail", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/oauth2/v2.0/token")) {
      return { ok: true, json: async () => ({ access_token: "token-1", expires_in: 3600 }) } as Response;
    }
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.message.toRecipients[0].emailAddress.address, "saadbhati1002@gmail.com");
    assert.equal(body.message.from.emailAddress.address, "order@iktva.sa");
    return { ok: true, status: 202, json: async () => ({}) } as Response;
  }) as typeof fetch;

  const result = await sendGraphMail(
    { tenantId: "t", clientId: "c", clientSecret: "s", sender: "order@iktva.sa" },
    { to: "saadbhati1002@gmail.com", subject: "Test", text: "hi", html: "<p>hi</p>", fromName: "iktva 2027" },
  );
  assert.match(result.providerMessageId, /^graph:/);
  assert.ok(urls.some((url) => url.includes("/users/order%40iktva.sa/sendMail")));
});

test("graphFailureMessage explains auth failures", () => {
  assert.match(graphFailureMessage(new GraphMailError("Microsoft login failed: AADSTS700016", "auth", 401)), /Mail\.Send/);
});
