import fs from "node:fs";
import path from "node:path";

const ENDPOINT = "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer";
const DEFAULT_INSTRUCTION = "亲近自然，温柔活泼，像和熟悉的人聊天；停顿自然，避免播音腔和夸张表演。";
const SUPPORTED_MODELS = [
  { id: "cosyvoice-v3.5-plus", supportsFreeInstruction: true },
  { id: "cosyvoice-v3.5-flash", supportsFreeInstruction: true },
  { id: "cosyvoice-v3-plus", supportsFreeInstruction: false },
  { id: "cosyvoice-v3-flash", supportsFreeInstruction: true }
];
const INSTRUCTION_SYSTEM_PROMPT = [
  "你是细腻的语音表演导演，为 CosyVoice 写一条自然、可执行的中文表演指令。",
  "先理解最近对话中的关系、气氛和潜台词，再判断本次文本真正想传达的情绪。",
  "根据文本自身节奏自由安排整体基调和一到三个情绪阶段；有转折时写出情绪如何变化，没有明显转折就保持自然连贯。",
  "可以灵活描述语速、轻重、停顿、笑意、犹豫或收尾方式，但只写确实有帮助的控制，不要为了格式堆砌术语。",
  "像给配音演员的简短现场指导，不使用固定模板，不必机械写“前半句/后半句”。",
  "避免播音腔、夸张舞台腔、过度撒娇，也不要要求模仿具体真人。",
  "只输出一行指令，不解释、不加标题、不加引号、不复述文本；尽量控制在45个汉字内。"
].join("");

export const name = "speak";
export const description = [
  "将简短回复合成为当前 Agent 的复刻声音，并作为当前聊天的原生音频发送。",
  "仅在用户明确要求语音、说“用语音回答/发条语音”，或当前场景明显适合语音时调用。",
  "朗读文本不得超过25个字符；调用前必须压缩成自然、完整的口语短句。",
  "instruction 可按当前情绪填写，例如开心、温柔安慰、认真、害羞或轻微嗔怪。"
].join("");

export const parameters = {
  type: "object",
  properties: {
    text: {
      type: "string",
      maxLength: 25,
      description: "要朗读的纯文本，最多25个字符。应自然完整，不包含 Markdown、链接或代码。"
    },
    instruction: {
      type: "string",
      description: "可选的表演意图，例如“先嘴硬，后来温柔”。开启自动语气时会作为分析参考，而不是直接替代自动指令。"
    },
    rate: {
      type: "number",
      minimum: 0.5,
      maximum: 2,
      description: "本次语速，默认使用插件设置。"
    },
    pitch: {
      type: "number",
      minimum: 0.5,
      maximum: 2,
      description: "本次音调，默认使用插件设置。"
    }
  },
  required: ["text"]
};

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function resolveVoiceModel(voiceId) {
  const value = String(voiceId || "").trim().toLowerCase();
  return SUPPORTED_MODELS.find((model) => value.startsWith(`${model.id}-`)) || null;
}

function weightedLength(value) {
  let length = 0;
  for (const char of value) {
    length += /[\u3400-\u9fff\uf900-\ufaff]/u.test(char) ? 2 : 1;
  }
  return length;
}

function trimToWeightedLength(value, maxLength) {
  let result = "";
  let length = 0;
  for (const char of String(value || "")) {
    const charLength = /[\u3400-\u9fff\uf900-\ufaff]/u.test(char) ? 2 : 1;
    if (length + charLength > maxLength) break;
    result += char;
    length += charLength;
  }
  return result.replace(/[，、；:：\s]+$/u, "").trim();
}

function cleanSpeechText(value) {
  return String(value || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^[#>*+\-\d.)\s]+/gm, "")
    .replace(/[*_~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanContextText(value, maxLength = 400) {
  return cleanSpeechText(value).slice(0, maxLength);
}

async function readConfig(config, key, fallback = undefined) {
  if (!config?.get) return fallback;
  const value = await config.get(key);
  return value === undefined || value === null || value === "" ? fallback : value;
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

function sanitizeGeneratedInstruction(value) {
  let instruction = String(value || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^(?:指令|语气指令|instruction)\s*[:：]\s*/i, "")
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  instruction = trimToWeightedLength(instruction, 100);
  return instruction;
}

async function generateContextualInstruction({
  toolCtx,
  text,
  instructionHint,
  fallbackInstruction,
  contextMessageCount,
  timeoutMs
}) {
  if (!toolCtx.bus?.request) {
    return { instruction: fallbackInstruction, source: "fallback", error: "plugin bus request unavailable" };
  }

  try {
    const deadline = Date.now() + timeoutMs;
    const remainingTime = (stage) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`${stage}超时`);
      return remaining;
    };
    const historyResult = await withTimeout(
      toolCtx.bus.request("session:history", {
        sessionPath: toolCtx.sessionPath,
        limit: 200
      }),
      remainingTime("读取会话上下文"),
      "读取会话上下文超时"
    );
    const sourceMessages = Array.isArray(historyResult?.messages) ? historyResult.messages : [];
    const recentMessages = sourceMessages
      .filter((message) => message && (message.role === "user" || message.role === "assistant"))
      .slice(-contextMessageCount)
      .map((message) => ({
        role: message.role,
        content: cleanContextText(message.content)
      }))
      .filter((message) => message.content);

    const context = recentMessages.length
      ? recentMessages.map((message) => `${message.role === "user" ? "用户" : "助理"}：${message.content}`).join("\n")
      : "（没有可用的最近对话）";
    const userPrompt = [
      "最近对话：",
      context,
      "",
      `即将朗读：${text}`,
      instructionHint ? `额外表演意图：${cleanContextText(instructionHint, 100)}` : "",
      "",
      "请生成本次语音的分段语气指令。"
    ].filter(Boolean).join("\n");

    const sampleResult = await withTimeout(
      toolCtx.bus.request("model:sample-text", {
        pluginId: toolCtx.pluginId,
        sessionPath: toolCtx.sessionPath,
        operation: "cosyvoice-auto-instruction",
        systemPrompt: INSTRUCTION_SYSTEM_PROMPT,
        messages: [{ role: "user", content: userPrompt }],
        temperature: 0.35,
        maxTokens: 100
      }),
      remainingTime("生成语气指令"),
      "生成语气指令超时"
    );
    const generated = sanitizeGeneratedInstruction(sampleResult?.text);
    if (!generated) {
      throw new Error("实用模型没有返回可用的语气指令");
    }
    return { instruction: generated, source: "context-model", error: null };
  } catch (error) {
    toolCtx.log?.warn?.(`自动语气分析失败，使用默认语气：${error.message}`);
    return { instruction: fallbackInstruction, source: "fallback", error: error.message };
  }
}

async function parseError(response) {
  const raw = await response.text();
  try {
    const body = JSON.parse(raw);
    return body.message || body.code || raw;
  } catch {
    return raw || `${response.status} ${response.statusText}`;
  }
}

export async function execute(input = {}, toolCtx) {
  if (!toolCtx.sessionPath) {
    throw new Error("语音只能在有效的 Hana 会话中生成。");
  }
  if (!toolCtx.stageFile) {
    throw new Error("当前 HanaAgent 版本不支持语音文件投递，请更新后重试。");
  }

  const apiKey = await readConfig(toolCtx.config, "apiKey", process.env.DASHSCOPE_API_KEY);
  const voiceId = await readConfig(toolCtx.config, "voiceId");
  if (!apiKey || !voiceId) {
    return "请先配置阿里云百炼 API Key 和复刻音色 ID（voice_id）。其余参数会由插件自动填写。";
  }

  const voiceModel = resolveVoiceModel(voiceId);
  if (!voiceModel) {
    throw new Error(
      "无法从 voice_id 自动识别绑定模型。支持 cosyvoice-v3.5-plus、cosyvoice-v3.5-flash、"
      + "cosyvoice-v3-plus 和 cosyvoice-v3-flash 创建的复刻音色。"
    );
  }
  const model = voiceModel.id;

  const text = cleanSpeechText(input.text);
  if (!text) {
    throw new Error("没有可合成的朗读文本。");
  }

  const configuredMaxTextLength = Number(await readConfig(toolCtx.config, "maxTextLength", 25)) || 25;
  const maxTextLength = Math.min(25, Math.max(1, Math.round(configuredMaxTextLength)));
  if ([...text].length > maxTextLength) {
    throw new Error(`朗读文本超过 ${maxTextLength} 字符，请压缩为不超过 ${maxTextLength} 字的自然短句后重新调用。`);
  }

  const configuredInstruction = String(
    await readConfig(toolCtx.config, "defaultInstruction", DEFAULT_INSTRUCTION)
  ).trim();
  const autoInstruction = await readConfig(toolCtx.config, "autoInstruction", true) !== false;
  const contextMessageCount = Math.round(clampNumber(
    await readConfig(toolCtx.config, "contextMessageCount", 6),
    6,
    2,
    12
  ));
  const instructionTimeoutMs = Math.round(clampNumber(
    await readConfig(toolCtx.config, "instructionTimeoutMs", 8000),
    8000,
    2000,
    30000
  ));

  let instructionResult;
  if (autoInstruction && voiceModel.supportsFreeInstruction) {
    instructionResult = await generateContextualInstruction({
      toolCtx,
      text,
      instructionHint: input.instruction,
      fallbackInstruction: configuredInstruction || DEFAULT_INSTRUCTION,
      contextMessageCount,
      timeoutMs: instructionTimeoutMs
    });
  } else {
    instructionResult = {
      instruction: voiceModel.supportsFreeInstruction
        ? String(input.instruction || configuredInstruction || DEFAULT_INSTRUCTION).trim()
        : "",
      source: voiceModel.supportsFreeInstruction
        ? (input.instruction ? "tool-input" : "default")
        : "unsupported-by-model",
      error: null
    };
  }
  const instruction = instructionResult.instruction;
  if (weightedLength(instruction) > 100) {
    throw new Error("语气指令超过 CosyVoice 的 100 字符限制，请缩短后重试。");
  }

  const language = await readConfig(toolCtx.config, "language", "zh");
  const rate = clampNumber(
    input.rate,
    clampNumber(await readConfig(toolCtx.config, "rate", 1), 1, 0.5, 2),
    0.5,
    2
  );
  const pitch = clampNumber(
    input.pitch,
    clampNumber(await readConfig(toolCtx.config, "pitch", 1), 1, 0.5, 2),
    0.5,
    2
  );
  const volume = Math.round(clampNumber(await readConfig(toolCtx.config, "volume", 50), 50, 0, 100));

  const requestBody = {
    model,
    input: {
      text,
      voice: voiceId,
      format: "mp3",
      sample_rate: 24000,
      volume,
      rate,
      pitch,
      language_hints: [language]
    }
  };
  if (instruction && voiceModel.supportsFreeInstruction) {
    requestBody.input.instruction = instruction;
  }

  let synthesisResponse;
  try {
    synthesisResponse = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(120_000)
    });
  } catch (error) {
    throw new Error(`连接阿里云百炼失败：${error.message}`);
  }

  if (!synthesisResponse.ok) {
    throw new Error(`CosyVoice 合成失败：${await parseError(synthesisResponse)}`);
  }

  const result = await synthesisResponse.json();
  const audioUrl = result?.output?.audio?.url;
  if (!audioUrl) {
    throw new Error(`CosyVoice 未返回音频地址，请求 ID：${result?.request_id || "未知"}`);
  }

  let audioResponse;
  try {
    audioResponse = await fetch(audioUrl, { signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    throw new Error(`下载合成音频失败：${error.message}`);
  }
  if (!audioResponse.ok) {
    throw new Error(`下载合成音频失败：${await parseError(audioResponse)}`);
  }

  const outputDir = path.join(toolCtx.dataDir, "generated-audio");
  fs.mkdirSync(outputDir, { recursive: true });
  const filename = `hanako-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`;
  const filePath = path.join(outputDir, filename);
  fs.writeFileSync(filePath, Buffer.from(await audioResponse.arrayBuffer()));

  const staged = toolCtx.stageFile({
    sessionPath: toolCtx.sessionPath,
    filePath,
    label: filename
  });
  if (!staged?.mediaItem) {
    throw new Error("音频已经生成，但 HanaAgent 无法登记媒体文件。");
  }

  const characters = result?.usage?.characters;
  const requestId = result?.request_id;
  return {
    content: [{
      type: "text",
      text: `语音已生成${Number.isFinite(characters) ? `（计费字符：${characters}）` : ""}。`
    }],
    details: {
      media: {
        items: [staged.mediaItem]
      },
      cosyvoice: {
        model,
        requestId: requestId || null,
        characters: Number.isFinite(characters) ? characters : null,
        instruction,
        instructionSource: instructionResult.source,
        instructionError: instructionResult.error
      }
    }
  };
}
