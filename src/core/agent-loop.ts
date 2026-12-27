import { Context } from './context';
import { LLM, Session, Preset, Message, ChatResult } from './types';

export interface RunOptions {
  /** 最大模型调用轮数 */
  maxTurns?: number;
  /** 绝对截止时间（毫秒时间戳）；到点前会强制模型直接作答 */
  deadline?: number;
  /** 截止时间前预留的收尾时间 */
  forceFinalBufferMs?: number;
}

const NO_TOOL_NUDGE =
  '你还没有调用任何工具。请先调用 web_search 检索，并对相关结果调用 fetch_page 抓取正文，再基于结果作答。';
const EMPTY_REPLY_NUDGE =
  '你的上一条回复为空。请给出答案，或调用工具继续检索。';
const FINAL_NUDGE =
  '时间或轮数已到，请立即基于以上已经获得的信息直接给出最终答案，不要再调用任何工具，不要输出为空。对照题目把每个问项都答全（多份清单的交集/并集、多个年份、多人姓名等一项不漏）；已经查到多少就写多少，缺失项用 / 或最可能的值占位，绝对禁止只输出“未知”或空表。只输出答案本身。';

/**
 * 兜底：模型偶尔会把工具调用写成 DSML 文本而不是标准 tool_calls，例如：
 *   <｜DSML｜ calls> <｜DSML｜ invoke name="fetch_page"> <｜DSML｜ parameter name="url" string="true">https://...</｜DSML｜ parameter> </｜DSML｜ invoke>
 * 这里把它解析回标准 ToolCall，避免把这段“伪工具调用”当成最终答案输出。
 */
export function parseDsmlToolCalls(raw: string): ToolCall[] {
  const text = String(raw || '');
  if (!/invoke\s+name\s*=\s*/i.test(text)) return [];
  // DeepSeek 实际输出形如 `<｜｜DSML｜｜ invoke name="fetch_page">`（不一定含字面 DSML），两者都接受
  if (!/DSML|｜DSML｜/i.test(text) && !/<\/?\s*\w*\s*(?:calls|invoke|parameter)\b/i.test(text)) return [];
  const calls: ToolCall[] = [];
  const parts = text.split(/invoke\s+name\s*=\s*/i);
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    const nameM = seg.match(/^"([^"]+)"/);
    if (!nameM) continue;
    const name = nameM[1].trim();
    let body = seg.slice(nameM[0].length);
    const endIdx = body.search(/<\s*\/[^>]*invoke\s*>/i);
    if (endIdx >= 0) body = body.slice(0, endIdx);
    const args: Record<string, any> = {};
    const pRe = /parameter\s+name\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/[^>]*parameter\s*>/gi;
    let pm: RegExpExecArray | null;
    while ((pm = pRe.exec(body))) {
      const key = pm[1];
      const v = pm[2]
        .trim()
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&');
      try {
        args[key] = JSON.parse(v);
      } catch {
        args[key] = v;
      }
    }
    calls.push({
      id: `dsml_${i}_${Date.now()}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  return calls;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '\n...(已截断)' : text;
}

/**
 * 核心思考循环：模型驱动多级工具调用。
 * 每次 run 内：LLM 决策 -> 执行工具 -> 回填 tool 消息 -> 下一轮 LLM。
 * 不自动替模型抓取网页，保证 trace 里的每次工具调用都来自模型决策。
 */
export class MyAgentEngine {
  constructor(
    private ctx: Context,
    private preset: Preset,
    private requireTool: boolean = false
  ) {}

  /**
   * 保留 system 消息，并只截取以 user 消息开头的一段最近历史，
   * 避免把 assistant(tool_calls) 和对应 tool 消息拆散。
   * 同时做字符预算控制：上下文过长时压缩最早的工具结果，避免超出模型窗口。
   */
  private buildWindow(messages: Message[], limit: number): Message[] {
    let list: Message[];
    if (messages.length <= limit) {
      list = messages.slice();
    } else {
      const hasSystem = messages[0]?.role === 'system';
      const head = hasSystem ? [messages[0]] : [];
      const rest = hasSystem ? messages.slice(1) : messages;
      let start = Math.max(0, rest.length - (limit - head.length));
      while (start < rest.length && rest[start].role !== 'user') start++;
      if (start >= rest.length) start = Math.max(0, rest.length - 2);
      list = [...head, ...rest.slice(start)];
    }
    const MAX_CHARS = 50000;
    const total = () => list.reduce((n, m) => n + String(m.content || '').length, 0);
    for (let i = 0; i < list.length && total() > MAX_CHARS; i++) {
      const m = list[i];
      if (m.role === 'tool' && String(m.content || '').length > 1200) {
        list[i] = { ...m, content: String(m.content).slice(0, 1200) + '\n...(较早的工具结果已压缩)' };
      }
    }
    return list;
  }

  async run(
    userInput: string,
    onProgress?: (event: string, data?: any) => void,
    options: RunOptions = {}
  ): Promise<string> {
    const llm = this.ctx.get<LLM>('llm');
    const session = this.ctx.get<Session>('session');

    const maxTurns = Math.max(1, options.maxTurns ?? Number(process.env.AGENT_MAX_TURNS || 20));
    const deadline = options.deadline ?? 0;
    const bufferMs = options.forceFinalBufferMs ?? 18000;

    // system prompt 每个会话只加一次
    if (!session.getMessages().some(m => m.role === 'system')) {
      session.addMessage({ role: 'system', content: this.preset.systemPrompt });
    }
    session.addMessage({ role: 'user', content: userInput });

    let turns = 0;
    let usedTool = false;
    let nudgedNoTool = 0;
    let finalNudged = false;
    let lastText = '';
    let searchCalls = 0;
    let fetchCalls = 0;
    let nudgedFetch = false;
    // 单题 token 预算：超过后强制进入最终作答，避免无休止检索把单题用量顶到平台异常阈值
    const tokenBudget = Number(process.env.AGENT_TOKEN_BUDGET || 60000);
    let usedTokens = 0;

    while (turns < maxTurns) {
      turns++;
      const turnsLeft = maxTurns - turns + 1;
      const outOfTime = deadline > 0 && Date.now() > deadline - bufferMs;
      const overBudget = turns > 2 && usedTokens >= tokenBudget;
      // 只搜不抓的空转拦截：搜索多次仍未抓过任何页面，强制收尾，避免空转耗尽 token/时间后答“未知”
      const searchOnlyStuck = searchCalls >= 8 && fetchCalls === 0;
      const forceFinal = turnsLeft <= 1 || outOfTime || overBudget || searchOnlyStuck;

      // 连续只搜不抓时，强制提示抓取原文，避免一直只看搜索摘要最终答错/答“未知”
      if (!forceFinal && !nudgedFetch && searchCalls >= 3 && fetchCalls === 0) {
        nudgedFetch = true;
        session.addMessage({
          role: 'user',
          content:
            '你已连续多次只用搜索、没有抓取任何页面。搜索摘要往往不完整或不可靠。请立刻从最近结果里挑出最相关的 URL 调用 fetch_page 抓取原文（优先 Wikipedia 条目、官网、论文页、权威媒体报道）核对后，再继续判断。',
        });
      }

      let toolsForCall = this.preset.tools;
      if (forceFinal) {
        toolsForCall = [];
        if (!finalNudged && turns > 1) {
          finalNudged = true;
          session.addMessage({ role: 'user', content: FINAL_NUDGE });
        }
      }

      if (onProgress) onProgress('thinking', { turn: turns });

      let res: ChatResult;
      try {
        res = await llm.chat(this.buildWindow(session.getMessages(), 80), toolsForCall);
      } catch (err: any) {
        console.error(`[Agent] 第 ${turns} 轮模型调用失败: ${err?.message || err}`);
        if (lastText) {
          if (onProgress) onProgress('finished');
          return lastText;
        }
        throw err;
      }

      const callTokens = Number((res as any).usage?.total_tokens || 0);
      if (callTokens > 0) usedTokens += callTokens;

      if (res.type === 'text') {
        // 模型偶发把工具调用写成 DSML 文本：解析回标准 tool_calls 继续执行
        const dsmlCalls = parseDsmlToolCalls(res.content || '');
        if (dsmlCalls.length && toolsForCall.length && !forceFinal) {
          res = { type: 'tool_calls', content: '', toolCalls: dsmlCalls };
        }
      }

      if (res.type === 'text') {
        const text = (res.content || '').trim();
        if (onProgress) onProgress('assistant', { turn: turns, content: res.content || '', toolCalls: [] });
        if (text) lastText = text;

        // 正式题要求至少调用一次工具
        if (this.requireTool && !usedTool && !forceFinal && nudgedNoTool < 2) {
          nudgedNoTool++;
          session.addMessage({ role: 'user', content: NO_TOOL_NUDGE });
          continue;
        }

        // 空回复时催一下，避免直接返回“未知”
        if (!text && turnsLeft > 1 && !forceFinal) {
          session.addMessage({ role: 'user', content: EMPTY_REPLY_NUDGE });
          continue;
        }

        if (onProgress) onProgress('finished');
        return text || lastText || '未知';
      }

      // 工具调用：assistant(tool_calls) 后紧跟每个 tool 结果消息
      if (onProgress) onProgress('assistant', { turn: turns, content: res.content || '', toolCalls: res.toolCalls });
      session.addMessage({
        role: 'assistant',
        content: res.content || '',
        tool_calls: res.toolCalls,
      });

      // 同一轮的多个工具调用并行执行，缩短整体耗时（结果顺序仍与 tool_calls 对应）
      const executed = await Promise.all(
        res.toolCalls.map(async tc => {
          const toolName = tc.function?.name || '';
          const rawArgs = tc.function?.arguments ?? '{}';
          let args: any = {};
          try {
            const parsed = JSON.parse(rawArgs || '{}');
            args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
          } catch {
            args = {};
          }

          if (onProgress) onProgress('tool_start', { turn: turns, name: toolName, args });

          const tool = this.preset.tools.find(t => t.name === toolName);
          const startedAt = Date.now();
          let result = '';
          try {
            result = tool
              ? await tool.execute(args)
              : `找不到工具 ${toolName}，可用工具: ${this.preset.tools.map(t => t.name).join(', ')}`;
          } catch (e: any) {
            result = `工具执行失败: ${e?.message || e}`;
          }
          const duration = Date.now() - startedAt;
          result = String(result ?? '');

          if (onProgress) {
            onProgress('tool_end', {
              turn: turns,
              name: toolName,
              args,
              result,
              duration,
              startTime: startedAt,
              endTime: Date.now(),
            });
          }

          return { tc, result };
        })
      );

      for (const { tc, result } of executed) {
        usedTool = true;
        const tn = tc.function?.name || '';
        if (tn === 'web_search') searchCalls++;
        else if (tn === 'fetch_page') fetchCalls++;
        session.addMessage({
          role: 'tool',
          tool_call_id: tc.id,
          content: clip(result, 8000),
        });
      }
    }

    return lastText || '未知';
  }
}
