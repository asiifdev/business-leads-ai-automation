import test from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import type { AddressInfo } from "net";
import { AI_USER_AGENT, aiDefaultHeaders, isOpenCodeGateway, openCodeSessionId, parseExtraHeaders } from "./ai-headers";

const GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";

test("extra headers: a JSON object of strings is read and lower-cased", () => {
  assert.deepEqual(parseExtraHeaders('{"X-Opencode-Session":"ses_example"}'), { "x-opencode-session": "ses_example" });
});

test("extra headers: empty means none", () => {
  assert.deepEqual(parseExtraHeaders(""), {});
  assert.deepEqual(parseExtraHeaders("   "), {});
  assert.deepEqual(parseExtraHeaders(undefined), {});
});

test("extra headers: broken JSON, a list or a number is refused at boot", () => {
  assert.throws(() => parseExtraHeaders("{"), /JSON object/);
  assert.throws(() => parseExtraHeaders("[]"), /JSON object/);
  assert.throws(() => parseExtraHeaders('"x"'), /JSON object/);
  assert.throws(() => parseExtraHeaders('{"x-test":1}'), /must be a string/);
});

test("extra headers: a line break or an odd name is refused, so no request can be split", () => {
  assert.throws(() => parseExtraHeaders('{"x-test":"a\\nX-Evil: 1"}'), /line break/);
  assert.throws(() => parseExtraHeaders('{"bad name":"v"}'), /invalid header name/);
  assert.throws(() => parseExtraHeaders('{"authorization":"Bearer x"}'), /must not set/);
  assert.throws(() => parseExtraHeaders(JSON.stringify({ "x-test": "v".repeat(513) })), /longer than/);
});

test("only the OpenCode gateway is recognised", () => {
  assert.equal(isOpenCodeGateway(GO_BASE_URL), true);
  assert.equal(isOpenCodeGateway("https://opencode.ai/inference/openai/v1"), true);
  assert.equal(isOpenCodeGateway("https://api.openai.com/v1"), false);
  assert.equal(isOpenCodeGateway("https://not-opencode.ai/v1"), false);
  assert.equal(isOpenCodeGateway("not a url"), false);
  assert.equal(isOpenCodeGateway(undefined), false);
});

test("the session id is stable per workspace, opaque and different for another workspace", () => {
  const id = openCodeSessionId("ws-one");
  assert.match(id, /^ses_[0-9a-f]{32}$/);
  assert.equal(id, openCodeSessionId("ws-one"));
  assert.notEqual(id, openCodeSessionId("ws-two"));
  assert.ok(!id.includes("ws-one"));
});

test("every request identifies itself, and the session header goes only to OpenCode", () => {
  const go = aiDefaultHeaders({ baseURL: GO_BASE_URL, workspaceId: "ws-one" });
  assert.equal(go["user-agent"], AI_USER_AGENT);
  assert.match(AI_USER_AGENT, /^Prospex\//);
  assert.equal(go["x-opencode-session"], openCodeSessionId("ws-one"));

  const openai = aiDefaultHeaders({ baseURL: "https://api.openai.com/v1", workspaceId: "ws-one" });
  assert.equal(openai["x-opencode-session"], undefined);
});

test("a session id written down by the operator wins over the derived one", () => {
  const headers = aiDefaultHeaders({ baseURL: GO_BASE_URL, workspaceId: "ws-one", extra: { "X-Opencode-Session": "ses_manual" } });
  assert.equal(headers["x-opencode-session"], "ses_manual");
});

test("the client really sends the user agent and the session header", async () => {
  let received: http.IncomingHttpHeaders = {};
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    received = req.headers;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const { WorkspaceAi } = await import("./ai-client.service");
    const ai = new WorkspaceAi(
      { source: "server", apiKey: "test-key", baseURL: `http://127.0.0.1:${port}/v1`, chatModel: "m", embeddingModel: "e" },
      { defaultHeaders: aiDefaultHeaders({ baseURL: GO_BASE_URL, workspaceId: "ws-one" }) },
    );
    assert.equal(await ai.chat([{ role: "user", content: "hola" }]), "ok");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.equal(received["x-opencode-session"], openCodeSessionId("ws-one"));
  assert.match(String(received["user-agent"]), /^Prospex\//);
});
