/**
 * Remote OpenAI-compatible text model (Settings › Remote model; user request 08.10.2026): a chat can use a model served
 * elsewhere (OpenAI, OpenRouter, DeepSeek, Groq, or a vLLM / Ollama / LM Studio server on another computer) instead of
 * the local llama-server, or only while the GPU is busy with an image/video job. Requests go to <address>/chat/completions
 * with the key as a bearer token; answers come back in the shape LocalLlm.req gives ({ code, json }), streamed the same
 * way (streamCollector), so the chat loop does not tell them apart. Claude (api.anthropic.com) speaks its own Messages
 * API (claudeRequest below).
 */
import { LlmError, streamCollector } from './llm.mjs';
import { CancelError } from './errors.mjs';

/** A chat's model value for the remote model (local model files end in .gguf, so it cannot clash). */
export const REMOTE_MODEL = 'remote';

/** Fields only llama-server knows: OpenAI rejects unknown fields. */
const LOCAL_FIELDS = ['chat_template_kwargs', 'thinking_budget_tokens', 'cache_prompt', 'id_slot', 'n_probs', 'reasoning_format'];

/** Checks the address typed in Settings and returns what is stored ('' removes it); a pasted ".../chat/completions" or ".../messages" keeps its base. */
export function checkRemoteAddress(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`);
  } catch {
    throw new Error(`Not a web address: ${s}`);
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('The remote model address must start with http:// or https://.');
  u.search = '';
  u.hash = '';
  u.pathname = u.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/, '') || '/';
  return u.href.replace(/\/+$/, '');
}

/** An API key as stored: one word of printable characters ('' removes it). */
export function checkRemoteKey(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (s.length > 400 || !/^[\x21-\x7e]+$/.test(s)) throw new Error('The API key looks wrong: paste the key alone (letters, digits and signs, no spaces).');
  return s;
}

/** A model name as the server knows it (e.g. gpt-4o-mini, deepseek-chat, qwen2.5:14b). */
export function checkRemoteModelName(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (s.length > 200 || /[\x00-\x1f\x7f]/.test(s)) throw new Error('The model name looks wrong: write it as the server lists it (e.g. gpt-4o-mini).');
  return s;
}

/** The text of a server's error answer (OpenAI: { error: { message } }; others: error, message or detail). */
function errorText(json, text, status) {
  const e = json?.error;
  const found = (typeof e === 'string' ? e : e?.message) ?? json?.message ?? (typeof json?.detail === 'string' ? json.detail : null);
  return String(found ?? (String(text ?? '').trim().slice(0, 300) || `HTTP ${status}`));
}

/** Streamed "data:" events of a fetch answer, each as parsed JSON. */
async function readEvents(stream, onEvent, onPart = null) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const part of stream) {
    onPart?.();
    buffer += decoder.decode(part, { stream: true });
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      try {
        onEvent(JSON.parse(d));
      } catch {
        /* a broken event line: skipped */
      }
    }
  }
}

/**
 * A server that stops answering is given up on (user 19.12.2026: "Takıldılar mı kontrol et": Kimi on NVIDIA took the
 * requests and never answered, and three chats waited an hour and a half). A stream that sends nothing for STALL_MS, or
 * a whole answer that does not come in NO_STREAM_MS, ends as a gateway error, which remoteRequest sends again.
 */
export const STALL_MS = 300000;
const NO_STREAM_MS = 900000;

async function post(config, payload, signal, onChunk) {
  const collector = onChunk ? streamCollector(onChunk) : null;
  const inner = new AbortController();
  const cancel = () => inner.abort();
  if (signal?.aborted) throw new CancelError();
  signal?.addEventListener?.('abort', cancel, { once: true });
  let stalled = false;
  let timer = null;
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      inner.abort();
    }, ms);
  };
  const quiet = () => new LlmError(`The remote model sent nothing for ${Math.round((collector ? STALL_MS : NO_STREAM_MS) / 60000)} minutes (${config.url})`, 504);
  arm(collector ? STALL_MS : NO_STREAM_MS);
  try {
    let response;
    try {
      response = await fetch(`${config.url}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: collector ? 'text/event-stream' : 'application/json', ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}) },
        body: JSON.stringify(payload),
        signal: inner.signal,
      });
    } catch (e) {
      if (signal?.aborted) throw new CancelError();
      if (stalled) throw quiet();
      throw new LlmError(`The remote model cannot be reached (${config.url}): ${e.cause?.code ?? e.cause?.message ?? e.message}`, 503);
    }
    return await answer(response, collector, signal, onChunk, () => stalled, quiet, () => collector && arm(STALL_MS));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', cancel);
  }
}

async function answer(response, collector, signal, onChunk, isStalled, quiet, alive) {
  try {
    if (response.status === 200 && collector && /event-stream/i.test(response.headers.get('content-type') ?? '')) {
      await readEvents(response.body, (j) => collector.event(j), alive);
      if (isStalled()) throw quiet();
      return { code: 200, json: collector.result() };
    }
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON: the text is the error */
    }
    if (response.status !== 200) return { code: response.status, retryAfter: response.headers.get('retry-after'), json: { error: { message: errorText(json, text, response.status) } } };
    if (!Array.isArray(json?.choices)) return { code: 502, json: { error: { message: `no answer in its reply: ${String(text).slice(0, 200)}` } } };
    // a server that does not stream sent the whole answer at once: it still shows in the chat
    const message = json.choices[0]?.message;
    if (onChunk && message?.reasoning_content) onChunk({ thinking: message.reasoning_content });
    if (onChunk && typeof message?.content === 'string' && message.content) onChunk({ text: message.content });
    return { code: 200, json };
  } catch (e) {
    if (signal?.aborted) throw new CancelError();
    if (isStalled()) throw quiet();
    if (e instanceof LlmError) throw e;
    throw new LlmError(`The remote model's answer broke off: ${e.message}`, 502);
  }
}

/* ── Claude (user request 10.10.2026: "Claude'u model olarak kullan") ──
 * Anthropic's own Messages API instead of its OpenAI-compatible layer: prompt caching and images work there. The
 * request is built from the OpenAI-shaped body and the answer (streamed or whole) comes back in the OpenAI shape, so
 * the chat loop does not tell it apart. Chosen by the address: api.anthropic.com, or a path ending in /anthropic
 * (DeepSeek's Anthropic endpoint, Cloudflare AI Gateway, LiteLLM). */

const ANTHROPIC_VERSION = '2023-06-01';
const CLAUDE_MAX_TOKENS = 16384;
/** Claude's context window: the chat's gauge and auto compact count against it instead of the local model's. */
export const CLAUDE_CONTEXT = 200000;

/** True when the remote model address speaks the Anthropic Messages API. */
export function anthropicApi(url) {
  try {
    const u = new URL(url);
    return /(^|\.)anthropic\.com$/i.test(u.hostname) || /\/anthropic(\/v1)?\/?$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/** A Claude model on the Messages API (DeepSeek's Anthropic endpoint speaks it too, with its own models). */
const claudeModel = (config) => Boolean(config?.url && anthropicApi(config.url) && /claude/i.test(config.model ?? ''));

/**
 * Context windows learned from the server (user request 18.12.2026: "bu bir api contexti buna göre ayarlamalı otomatik").
 * Most OpenAI-compatible servers do not list the window in /models, but they name it when max_tokens is too large
 * (NVIDIA NIM: "Max tokens must not exceed 1048576"; vLLM/OpenAI: "maximum context length is 131072 tokens").
 * Key: address + model; value: a number, null (not found), or a pending promise.
 */
const learned = new Map();
const contextKey = (config) => `${config?.url ?? ''}|${config?.model ?? ''}`;
const PROBE_MAX = 100000000;
/** How long a probe that failed for a passing reason waits before it is tried again. */
const CONTEXT_RETRY_MS = 120000;

/** The window named in a server's error text, or null. Output-only limits ("completion tokens") are not taken. */
export function contextFromError(text) {
  const s = String(text ?? '');
  if (/completion tokens|output tokens/i.test(s)) return null;
  const patterns = [
    /maximum context length is\s*(\d+)/i,
    /max_model_len[^0-9]{0,20}(\d+)/i,
    /context (?:window|length|size)[^0-9]{0,30}(\d+)/i,
    /max(?:imum)?[ _]?tokens?[^0-9]{0,40}?(?:exceed|than|be at most|<=?)\s*(\d+)/i,
  ];
  for (const re of patterns) {
    const n = Number(re.exec(s)?.[1]);
    if (Number.isFinite(n) && n >= 2048 && n < PROBE_MAX) return n;
  }
  return null;
}

/** Asks the server its window once per address + model (a tiny request with an oversized max_tokens) and remembers it. */
export async function learnRemoteContext(config, timeoutMs = 20000) {
  if (!config?.url || !config?.model || claudeModel(config) || anthropicApi(config.url)) return remoteContext(config);
  const key = contextKey(config);
  const had = learned.get(key);
  // a probe that failed for a passing reason (429, server error, no connection) is tried again after a while: the
  // window was read as unknown for good after a 429 at a restart, and three NVIDIA chats ran on a 32k window with
  // auto compact again and again (user 18.12.2026: "context niye düşük bunun, 3 sohbette kağnı gibi")
  if (had?.retryAt) {
    if (Date.now() < had.retryAt) return null;
  } else if (learned.has(key)) return had;
  const job = (async () => {
    try {
      const response = await fetch(`${config.url}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}) },
        body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: PROBE_MAX, stream: false }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      if (response.ok) return null;
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      const n = contextFromError(errorText(json, text, response.status)) ?? contextFromError(text);
      if (n == null && (response.status === 429 || response.status >= 500 || unavailable({ code: response.status, json: { error: { message: errorText(json, text, response.status) } } }))) return { retryAt: Date.now() + CONTEXT_RETRY_MS };
      return n;
    } catch {
      return { retryAt: Date.now() + CONTEXT_RETRY_MS };
    }
  })();
  learned.set(key, job);
  const n = await job;
  learned.set(key, n);
  return typeof n === 'number' ? n : null;
}

/** The context window of a remote model when it is known (Claude, or learned from the server), else null (the local model's is used). */
export function remoteContext(config) {
  if (claudeModel(config)) return CLAUDE_CONTEXT;
  if (!config) return null;
  const v = learned.get(contextKey(config));
  if ((v === undefined || (v?.retryAt && Date.now() >= v.retryAt)) && config.url && config.model) learnRemoteContext(config).catch(() => {});
  return typeof v === 'number' ? v : null;
}

/** Whether the remote model is sent the images of a chat (Claude reads them; for other servers it is not known). */
export function remoteReadsImages(config) {
  return claudeModel(config);
}

/** An OpenAI content part -> an Anthropic block (data: images as base64, web images by address). */
function claudePart(p) {
  if (typeof p === 'string') return p ? { type: 'text', text: p } : null;
  if (p?.type === 'text') return p.text ? { type: 'text', text: p.text } : null;
  if (p?.type === 'image_url') {
    const url = String(p.image_url?.url ?? '');
    const data = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    if (data) return { type: 'image', source: { type: 'base64', media_type: data[1], data: data[2] } };
    return /^https?:/i.test(url) ? { type: 'image', source: { type: 'url', url } } : null;
  }
  return null;
}

const claudeBlocks = (content) => (Array.isArray(content) ? content.map(claudePart) : [claudePart(String(content ?? ''))]).filter(Boolean);

/**
 * OpenAI chat body -> Anthropic Messages body. System messages join the system prompt; a tool result is a user turn's
 * tool_result block; turns of the same role are merged (the API wants user and assistant in turn). Cache marks go on
 * the system prompt, the last tool and the last message: each step reads the whole earlier prompt from the cache.
 */
export function claudeBody(body, model) {
  const system = [];
  const messages = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };
  for (const m of body.messages ?? []) {
    if (m.role === 'system') {
      const text = Array.isArray(m.content) ? m.content.map((p) => p?.text ?? '').join('') : String(m.content ?? '');
      if (text.trim()) system.push(text);
    } else if (m.role === 'tool') {
      const content = claudeBlocks(m.content);
      push('user', [{ type: 'tool_result', tool_use_id: String(m.tool_call_id ?? ''), content: content.length ? content : [{ type: 'text', text: '(no output)' }] }]);
    } else if (m.role === 'assistant') {
      const blocks = claudeBlocks(m.content).filter((b) => b.type === 'text' && b.text.trim());
      for (const t of m.tool_calls ?? []) {
        let input = {};
        try {
          input = typeof t.function?.arguments === 'string' ? JSON.parse(t.function.arguments || '{}') : t.function?.arguments ?? {};
        } catch {
          input = {};
        }
        blocks.push({ type: 'tool_use', id: String(t.id), name: t.function?.name, input: input && typeof input === 'object' && !Array.isArray(input) ? input : {} });
      }
      push('assistant', blocks);
    } else push('user', claudeBlocks(m.content));
  }
  // the conversation starts with the user (a chat whose first turns were summarized away may start with the model)
  if (messages[0]?.role === 'assistant') messages.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
  const last = messages.at(-1)?.content.at(-1);
  if (last) last.cache_control = { type: 'ephemeral' };
  const out = { model, max_tokens: Number(body.max_tokens ?? body.max_completion_tokens) || CLAUDE_MAX_TOKENS, messages };
  if (system.length) out.system = [{ type: 'text', text: system.join('\n\n'), cache_control: { type: 'ephemeral' } }];
  if (typeof body.temperature === 'number') out.temperature = Math.min(1, Math.max(0, body.temperature));
  if (body.stop) out.stop_sequences = [].concat(body.stop).filter(Boolean);
  const tools = (body.tools ?? []).filter((t) => t?.function?.name).map((t) => ({ name: t.function.name, description: t.function.description ?? '', input_schema: t.function.parameters ?? { type: 'object', properties: {} } }));
  if (tools.length && body.tool_choice !== 'none') {
    tools.at(-1).cache_control = { type: 'ephemeral' };
    out.tools = tools;
    const c = body.tool_choice;
    if (c === 'required') out.tool_choice = { type: 'any' };
    else if (c?.function?.name) out.tool_choice = { type: 'tool', name: c.function.name };
  }
  return out;
}

const CLAUDE_FINISH = { end_turn: 'stop', stop_sequence: 'stop', tool_use: 'tool_calls', max_tokens: 'length', pause_turn: 'stop', refusal: 'stop' };

/** Anthropic usage -> OpenAI usage: the cached prompt counts in the prompt. */
const claudeUsage = (u) => (u ? { prompt_tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), completion_tokens: u.output_tokens ?? 0, cached_tokens: u.cache_read_input_tokens ?? 0 } : null);

/** A whole Anthropic answer -> an OpenAI chat completion. */
export function claudeAnswer(json) {
  const text = [];
  const thinking = [];
  const calls = [];
  for (const b of json?.content ?? []) {
    if (b.type === 'text') text.push(b.text);
    else if (b.type === 'thinking') thinking.push(b.thinking);
    else if (b.type === 'tool_use') calls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
  }
  const message = { role: 'assistant', content: text.join(''), ...(thinking.length ? { reasoning_content: thinking.join('') } : {}), ...(calls.length ? { tool_calls: calls } : {}) };
  return { choices: [{ index: 0, message, finish_reason: CLAUDE_FINISH[json?.stop_reason] ?? 'stop' }], usage: claudeUsage(json?.usage) ?? undefined };
}

/**
 * Anthropic stream events -> the OpenAI chunks the collector reads. One translator per answer: it keeps the usage of
 * message_start (input) until message_delta brings the output, and gives each tool_use block its tool index.
 */
export function claudeStream() {
  let usage = null;
  let tools = 0;
  const kinds = new Map(); // content block index -> { type, tool }
  let error = null;
  return {
    get error() {
      return error;
    },
    chunks(e) {
      const delta = (d, finish = null) => [{ choices: [{ index: 0, delta: d, finish_reason: finish }] }];
      switch (e?.type) {
        case 'message_start':
          usage = { ...(e.message?.usage ?? {}) };
          return [];
        case 'content_block_start': {
          const b = e.content_block ?? {};
          if (b.type === 'tool_use') {
            const tool = tools++;
            kinds.set(e.index, { type: 'tool', tool });
            return delta({ tool_calls: [{ index: tool, id: b.id, type: 'function', function: { name: b.name, arguments: '' } }] });
          }
          kinds.set(e.index, { type: b.type });
          return b.type === 'text' && b.text ? delta({ content: b.text }) : [];
        }
        case 'content_block_delta': {
          const d = e.delta ?? {};
          if (d.type === 'text_delta') return delta({ content: d.text });
          if (d.type === 'thinking_delta') return delta({ reasoning_content: d.thinking });
          if (d.type === 'input_json_delta') {
            const k = kinds.get(e.index);
            return k?.type === 'tool' && d.partial_json ? delta({ tool_calls: [{ index: k.tool, function: { arguments: d.partial_json } }] }) : [];
          }
          return [];
        }
        case 'message_delta': {
          usage = { ...(usage ?? {}), ...(e.usage ?? {}) };
          const out = e.delta?.stop_reason ? delta({}, CLAUDE_FINISH[e.delta.stop_reason] ?? 'stop') : [];
          return [...out, { choices: [], usage: claudeUsage(usage) }];
        }
        case 'error':
          error = e.error ?? { message: 'error event' };
          return [];
        default:
          return [];
      }
    },
  };
}

async function postClaude(config, payload, signal, onChunk) {
  const collector = onChunk ? streamCollector(onChunk) : null;
  let response;
  try {
    response = await fetch(`${config.url}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: collector ? 'text/event-stream' : 'application/json', 'anthropic-version': ANTHROPIC_VERSION, ...(config.key ? { 'x-api-key': config.key } : {}) },
      body: JSON.stringify({ ...payload, ...(collector ? { stream: true } : {}) }),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw new CancelError();
    throw new LlmError(`The remote model cannot be reached (${config.url}): ${e.cause?.code ?? e.cause?.message ?? e.message}`, 503);
  }
  try {
    if (response.status === 200 && collector && /event-stream/i.test(response.headers.get('content-type') ?? '')) {
      const translate = claudeStream();
      await readEvents(response.body, (j) => {
        for (const c of translate.chunks(j)) collector.event(c);
      });
      // an error in the middle of the stream (overloaded): the answer so far is not used
      if (translate.error) return { code: translate.error.type === 'overloaded_error' ? 529 : 502, json: { error: { message: errorText({ error: translate.error }, '', 502) } } };
      return { code: 200, json: collector.result() };
    }
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON: the text is the error */
    }
    if (response.status !== 200) return { code: response.status, retryAfter: response.headers.get('retry-after'), json: { error: { message: errorText(json, text, response.status) } } };
    if (!Array.isArray(json?.content)) return { code: 502, json: { error: { message: `no answer in its reply: ${String(text).slice(0, 200)}` } } };
    const answer = claudeAnswer(json);
    const message = answer.choices[0].message;
    if (onChunk && message.reasoning_content) onChunk({ thinking: message.reasoning_content });
    if (onChunk && message.content) onChunk({ text: message.content });
    return { code: 200, json: answer };
  } catch (e) {
    if (signal?.aborted) throw new CancelError();
    throw new LlmError(`The remote model's answer broke off: ${e.message}`, 502);
  }
}

/** One Claude request: a temperature the model refuses (newer models fix their own) is left out once. */
async function claudeRequest(config, body, { signal, onChunk }) {
  let payload = claudeBody(body, config.model);
  let dropped = false;
  for (;;) {
    if (signal?.aborted) throw new CancelError();
    const r = await postClaude(config, payload, signal, onChunk);
    if (r.code === 400 && !dropped && payload.temperature !== undefined && /temperature/i.test(r.json.error.message)) {
      dropped = true;
      const { temperature: _t, ...rest } = payload;
      payload = rest;
      continue;
    }
    if (r.code !== 200) r.json.error.message = `The remote model answered HTTP ${r.code}: ${r.json.error.message}`;
    return r;
  }
}

/**
 * What the request asks that this server refused, changed once each: newer OpenAI models take max_completion_tokens
 * and only their own temperature; some servers do not know stream_options. null: nothing to change.
 */
function adjust(payload, message, done) {
  const without = (key) => Object.fromEntries(Object.entries(payload).filter(([k]) => k !== key));
  if (!done.has('max') && payload.max_tokens !== undefined && /max_tokens/.test(message)) {
    done.add('max');
    return { ...without('max_tokens'), max_completion_tokens: payload.max_tokens };
  }
  if (!done.has('temperature') && payload.temperature !== undefined && /temperature/i.test(message)) {
    done.add('temperature');
    return without('temperature');
  }
  if (!done.has('options') && payload.stream_options !== undefined && /stream_options/.test(message)) {
    done.add('options');
    return without('stream_options');
  }
  if (!done.has('effort') && payload.reasoning_effort !== undefined && /reasoning_effort/.test(message)) {
    done.add('effort');
    done.refused?.add('reasoning_effort');
    return without('reasoning_effort');
  }
  if (!done.has('kwargs') && payload.chat_template_kwargs !== undefined && /chat_template_kwargs/.test(message)) {
    done.add('kwargs');
    done.refused?.add('chat_template_kwargs');
    return without('chat_template_kwargs');
  }
  return null;
}

/**
 * The chat's thinking level for an OpenAI-style remote model: off as enable_thinking false (NVIDIA Nemotron 3 Ultra
 * then answers without reasoning_content), on as reasoning_effort from the budget (1024 low, 3072 medium, 8192 high).
 * A provider that refuses either field gets the request again without it (adjust).
 */
/** Thinking fields a server refused once (url|model): not sent to it again, so it costs one extra request only. */
const refusedFields = new Map();

export function remoteThinking(body) {
  const on = body?.chat_template_kwargs?.enable_thinking;
  if (on === false) return { chat_template_kwargs: { enable_thinking: false } };
  const budget = Number(body?.thinking_budget_tokens) || 0;
  if (on !== true || budget <= 0) return {};
  return { chat_template_kwargs: { enable_thinking: true }, reasoning_effort: budget <= 1024 ? 'low' : budget > 3072 ? 'high' : 'medium' };
}

/**
 * One chat completion from the remote model: body as for llama-server (its own fields are left out, the model name is
 * set), streamed to onChunk when given. A refused field is changed and the request sent again (adjust). An error
 * answer comes back with code and message like LocalLlm.req; an address that cannot be reached throws LlmError.
 */
export async function remoteRequest(config, body, { signal = null, onChunk = null, retry = true } = {}) {
  if (anthropicApi(config.url)) return claudeRequest(config, body, { signal, onChunk });
  let payload = Object.fromEntries(Object.entries(body).filter(([k]) => !LOCAL_FIELDS.includes(k) && k !== 'stream' && k !== 'stream_options'));
  payload.model = config.model;
  const refusedKey = `${config.url}|${config.model}`;
  if (!refusedFields.has(refusedKey)) refusedFields.set(refusedKey, new Set());
  const refused = refusedFields.get(refusedKey);
  for (const [k, v] of Object.entries(remoteThinking(body))) if (!refused.has(k)) payload[k] = v;
  // the local model's thinking stays here (DeepSeek refuses a message that carries reasoning_content)
  if (Array.isArray(payload.messages)) payload.messages = payload.messages.map(({ reasoning_content: _r, ...m }) => m);
  payload = onChunk ? { ...payload, stream: true, stream_options: { include_usage: true } } : { ...payload, stream: false };
  const done = new Set();
  done.refused = refused;
  let waits = 0;
  let faults = 0;
  // whether any of the answer reached the chat: a stream that broke off after that is not sent again (it would show twice)
  let shown = false;
  const chunk = onChunk && ((c) => {
    shown = true;
    onChunk(c);
  });
  for (;;) {
    if (signal?.aborted) throw new CancelError();
    let r;
    try {
      r = await post(config, payload, signal, chunk);
    } catch (e) {
      // the address could not be reached or the stream broke off before anything showed: wait and send again
      if (retry && signal && e instanceof LlmError && !shown && faults < FAULT_WAITS) {
        await pause(retryDelay(null, faults), signal);
        faults += 1;
        continue;
      }
      throw e;
    }
    // Too many requests / overloaded: wait and send again (NVIDIA's free tier answered 429 with two chats at once,
    // 18.12.2026, and both chats stopped; "Düzelt kalıcı"). Retry-After when the server gives one, else 5, 10, 20, 40,
    // then 60 s. A chat (it has a signal, so Stop ends the wait) waits as long as it takes; anything else gives up.
    // NVIDIA answers 400 "DEGRADED function cannot be invoked" while the model's own servers are down (19.12.2026,
    // all chats stopped): that passes too, so it waits like an overloaded server instead of ending the chat.
    if (retry && (r.code === 429 || r.code === 503 || unavailable(r)) && (signal || waits < RETRY_WAITS)) {
      await pause(retryDelay(r.retryAfter, waits), signal);
      waits += 1;
      continue;
    }
    // a gateway error is usually passing too, but not always: tried a limited number of times
    if (retry && signal && (r.code === 500 || r.code === 502 || r.code === 504) && faults < FAULT_WAITS) {
      await pause(retryDelay(r.retryAfter, faults), signal);
      faults += 1;
      continue;
    }
    if (r.code === 400 || r.code === 422) {
      const next = adjust(payload, r.json.error.message, done);
      if (next) {
        payload = next;
        continue;
      }
    }
    if (r.code !== 200) r.json.error.message = `The remote model answered HTTP ${r.code}: ${r.json.error.message}`;
    return r;
  }
}

/** A 400 that only says the model is out of service for now (NVIDIA's DEGRADED or INACTIVE function). */
export function unavailable(r) {
  return r.code === 400 && /\b(DEGRADED|INACTIVE)\b.*function|function.*\b(DEGRADED|INACTIVE)\b/i.test(r.json?.error?.message ?? '');
}

/** How many times a request refused for load (429, 503) is sent again (about five minutes of waiting in all). */
const RETRY_WAITS = 8;
/** How many times a request is sent again after a gateway error (500, 502, 504) or no connection: about 10 minutes. */
const FAULT_WAITS = 12;

/** Waits before each try again grow by 30 s: 30, 60, 90 s… (user, 18.12.2026: "30 saniyeden başla", "30 ar saniye koyarak gitsin"), at most 10 minutes. */
const RETRY_STEP = 30000;
const RETRY_MAX = 600000;

/** Milliseconds to wait before try n+1: the server's Retry-After (seconds or a date, at most 2 minutes), else 30 s more each time. */
export function retryDelay(retryAfter, n) {
  const sec = Number(retryAfter);
  if (retryAfter != null && retryAfter !== '' && Number.isFinite(sec)) return Math.min(120, Math.max(1, sec)) * 1000;
  const at = retryAfter ? Date.parse(retryAfter) : NaN;
  if (Number.isFinite(at)) return Math.min(120000, Math.max(1000, at - Date.now()));
  return Math.min(RETRY_MAX, RETRY_STEP * (n + 1)) + Math.floor(Math.random() * 1000);
}

/** A wait the chat's Stop ends at once. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelError());
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(t);
      reject(new CancelError());
    };
    signal?.addEventListener?.('abort', stop, { once: true });
  });
}

/** Settings › Remote model › Test: a short question; the answer's text and how long it took. */
export async function checkRemote(config, timeoutSec = 60) {
  const started = Date.now();
  const signal = AbortSignal.timeout(timeoutSec * 1000);
  let r;
  try {
    r = await remoteRequest(config, { messages: [{ role: 'user', content: 'Reply with the single word: OK' }], max_tokens: 16, temperature: 0 }, { signal, retry: false });
  } catch (e) {
    if (signal.aborted) throw new LlmError(`The remote model did not answer within ${timeoutSec} s.`, 504);
    throw e;
  }
  if (r.code !== 200) throw new LlmError(r.json.error.message, r.code);
  return { text: String(r.json.choices?.[0]?.message?.content ?? '').trim().slice(0, 200), ms: Date.now() - started };
}
