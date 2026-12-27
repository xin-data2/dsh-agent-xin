import axios from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { LLM, Tool, Message, ToolCall, ChatResult } from '../core/types';

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 修复非法消息序列：丢弃孤立 tool 消息，补齐/移除不完整的 tool_calls 配对 */
function sanitizeMessages(messages: Message[]): Message[] {
  const out: Message[] = [];
  let pendingIds: string[] = [];
  let pendingAssistantIndex = -1;

  const closePending = () => {
    if (pendingIds.length > 0 && pendingAssistantIndex >= 0) {
      // 有 tool_call 没有对应 tool 回复：降级为普通 assistant 文本消息
      const msg = out[pendingAssistantIndex];
      out[pendingAssistantIndex] = { role: 'assistant', content: msg.content || '' };
    }
    pendingIds = [];
    pendingAssistantIndex = -1;
  };

  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      closePending();
      pendingAssistantIndex = out.length;
      pendingIds = m.tool_calls.map(tc => tc.id);
      out.push(m);
    } else if (m.role === 'tool') {
      if (m.tool_call_id && pendingIds.includes(m.tool_call_id)) {
        out.push(m);
        pendingIds = pendingIds.filter(id => id !== m.tool_call_id);
        if (pendingIds.length === 0) pendingAssistantIndex = -1;
      }
      // 孤立 tool 消息直接丢弃
    } else {
      closePending();
      out.push(m);
    }
  }
  closePending();
  return out;
}

function sameShape(a: Message[], b: Message[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class MyDeepSeekChat implements LLM {
  private apiKey: string;
  private baseURL: string;
  private modelName: string;
  private agent: any;

  constructor(
    apiKey: string,
    baseURL: string = 'https://api.deepseek.com',
    modelName: string = 'deepseek-chat'
  ) {
    this.apiKey = apiKey;
    const base = (baseURL || 'https://api.deepseek.com').replace(/\/+$/, '');
    this.baseURL = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    this.modelName = modelName;

    const proxyUrl =
      process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.HTTP_PROXY || process.env.http_proxy;

    if (proxyUrl) {
      this.agent = new HttpsProxyAgent(proxyUrl, { rejectUnauthorized: false });
    }
  }

  private serialize(messages: Message[]) {
    return messages.map(m => {
      if (m.role === 'tool') {
        return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
      }
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        return { role: 'assistant', content: m.content || '', tool_calls: m.tool_calls };
      }
      return { role: m.role, content: m.content };
    });
  }

  private buildPayload(messages: Message[], tools: Tool[]) {
    const openAITools = (tools || []).map(t => {
      const paramName = t.name === 'web_search' ? 'query' : 'url';
      const parameters = t.parameters || {
        type: 'object',
        properties: { [paramName]: { type: 'string' } },
        required: [paramName],
      };
      return {
        type: 'function' as const,
        function: {
          name: t.name,
          description: t.description,
          parameters,
        },
      };
    });

    const payload: any = {
      model: this.modelName,
      messages: this.serialize(messages),
    };
    if (openAITools.length > 0) {
      payload.tools = openAITools;
      payload.tool_choice = 'auto';
    }
    if (process.env.LLM_MAX_TOKENS) {
      const maxTokens = Number(process.env.LLM_MAX_TOKENS);
      if (maxTokens > 0) payload.max_tokens = maxTokens;
    }
    return payload;
  }

  private async post(messages: Message[], tools: Tool[]) {
    const timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 30000);
    return axios.post(this.baseURL, this.buildPayload(messages, tools), {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      httpsAgent: this.agent,
      httpAgent: this.agent,
      proxy: false,
      timeout: timeoutMs,
    });
  }

  async chat(messages: Message[], tools: Tool[] = []): Promise<ChatResult> {
    const maxRetries = Number(process.env.LLM_RETRIES ?? 2);
    let response: any;
    let attempt = 0;
    let current = messages;
    let triedSanitize = false;

    while (true) {
      try {
        response = await this.post(current, tools);
        break;
      } catch (err: any) {
        const status = err?.response?.status;
        const retryable = !status || status === 429 || status >= 500;

        if (status === 400 && !triedSanitize) {
          triedSanitize = true;
          const cleaned = sanitizeMessages(current);
          if (!sameShape(cleaned, current)) {
            console.error(
              `[LLM] 400，清理非法消息序列后重试，原消息数=${current.length} 新消息数=${cleaned.length}`
            );
            current = cleaned;
            attempt++;
            continue;
          }
        }

        if (retryable && attempt < maxRetries) {
          attempt++;
          console.error(
            `[LLM] 请求失败(${err?.code || status || err?.message})，第 ${attempt}/${maxRetries} 次重试`
          );
          await sleep(600 * attempt);
          continue;
        }
        throw err;
      }
    }

    const message = response.data?.choices?.[0]?.message;
    if (!message) throw new Error('模型未返回有效 message');
    const rawUsage = response.data?.usage;
    const usage = rawUsage
      ? {
          prompt_tokens: Number(rawUsage.prompt_tokens || 0),
          completion_tokens: Number(rawUsage.completion_tokens || 0),
          total_tokens: Number(rawUsage.total_tokens || 0),
        }
      : undefined;

    if (message.tool_calls && message.tool_calls.length > 0) {
      return {
        type: 'tool_calls',
        content: message.content || '',
        toolCalls: message.tool_calls as ToolCall[],
        usage,
      };
    }
    return { type: 'text', content: message.content || '', usage };
  }
}
