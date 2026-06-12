import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { execute } from "../tools/speak.js";

function createConfig(values = {}) {
  return {
    async get(key) {
      return values[key];
    }
  };
}

function createContext(configValues = {}, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hana-cosyvoice-test-"));
  const busCalls = [];
  const context = {
    pluginId: "hana-cosyvoice-tts",
    sessionPath: "sessions/test",
    dataDir,
    config: createConfig(configValues),
    stageFile({ filePath, label }) {
      return {
        mediaItem: {
          id: "test-media",
          kind: "audio",
          path: filePath,
          label
        }
      };
    },
    bus: {
      async request(name, payload) {
        busCalls.push({ name, payload });
        if (name === "session:history") {
          return {
            messages: [
              { role: "user", content: "今天有点累。" },
              { role: "assistant", content: "那就早点休息。" }
            ]
          };
        }
        if (name === "model:sample-text") {
          return { text: "先轻声关心，末尾放慢，温柔收住。" };
        }
        throw new Error(`Unexpected bus request: ${name}`);
      }
    },
    log: { warn() {} },
    ...options
  };
  return { context, dataDir, busCalls };
}

function installFetchMock() {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("/SpeechSynthesizer")) {
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({
        output: { audio: { url: "https://example.invalid/test.mp3" } },
        usage: { characters: 4 },
        request_id: "test-request"
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200 });
  };
  return {
    requests,
    restore() {
      globalThis.fetch = originalFetch;
    }
  };
}

async function withSynthesis(configValues, input = { text: "你好呀" }) {
  const fetchMock = installFetchMock();
  const { context, dataDir, busCalls } = createContext(configValues);
  try {
    const result = await execute(input, context);
    return { result, request: fetchMock.requests[0], busCalls };
  } finally {
    fetchMock.restore();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test("asks for only API key and voice ID when configuration is missing", async () => {
  const { context, dataDir } = createContext();
  try {
    const result = await execute({ text: "你好" }, context);
    assert.match(result, /API Key/);
    assert.match(result, /voice_id/);
    assert.match(result, /其余参数会由插件自动填写/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

for (const model of [
  "cosyvoice-v3.5-plus",
  "cosyvoice-v3.5-flash",
  "cosyvoice-v3-plus",
  "cosyvoice-v3-flash"
]) {
  test(`detects ${model} from voice ID`, async () => {
    const { request } = await withSynthesis({
      apiKey: "test-only-key",
      voiceId: `${model}-public-test-voice`,
      autoInstruction: false
    });
    assert.equal(request.model, model);
  });
}

test("uses contextual instruction on a supported model", async () => {
  const { request, result, busCalls } = await withSynthesis({
    apiKey: "test-only-key",
    voiceId: "cosyvoice-v3.5-plus-public-test-voice",
    autoInstruction: true
  });
  assert.equal(request.input.instruction, "先轻声关心，末尾放慢，温柔收住。");
  assert.equal(result.details.cosyvoice.instructionSource, "context-model");
  assert.deepEqual(
    busCalls.map((call) => call.name),
    ["session:history", "model:sample-text"]
  );
});

test("omits unsupported free instruction for v3-plus", async () => {
  const { request, result, busCalls } = await withSynthesis({
    apiKey: "test-only-key",
    voiceId: "cosyvoice-v3-plus-public-test-voice",
    autoInstruction: true
  }, {
    text: "知道啦",
    instruction: "开心一点"
  });
  assert.equal("instruction" in request.input, false);
  assert.equal(result.details.cosyvoice.instructionSource, "unsupported-by-model");
  assert.equal(busCalls.length, 0);
});

test("rejects unsupported voice IDs before synthesis", async () => {
  const fetchMock = installFetchMock();
  const { context, dataDir } = createContext({
    apiKey: "test-only-key",
    voiceId: "unknown-model-public-test-voice"
  });
  try {
    await assert.rejects(() => execute({ text: "你好" }, context), /无法从 voice_id 自动识别/);
    assert.equal(fetchMock.requests.length, 0);
  } finally {
    fetchMock.restore();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("accepts 25 characters and rejects 26", async () => {
  const config = {
    apiKey: "test-only-key",
    voiceId: "cosyvoice-v3.5-plus-public-test-voice",
    autoInstruction: false
  };
  const accepted = await withSynthesis(config, { text: "一".repeat(25) });
  assert.equal(accepted.request.input.text, "一".repeat(25));

  const { context, dataDir } = createContext(config);
  try {
    await assert.rejects(() => execute({ text: "一".repeat(26) }, context), /超过 25 字符/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
