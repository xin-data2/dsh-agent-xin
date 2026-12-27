import 'dotenv/config';
import { Context } from './core/context';
import { MyAgentEngine } from './core/agent-loop';
import { ChatMemory } from './plugins/session-memory';
import { MyDeepSeekChat } from './plugins/llm-deepseek';
import { fetchTool } from './plugins/tool-fetch';
import { webSearchTool, wikiSearchTool } from './plugins/tool-websearch';
import { writeFileTool, readFileTool, getArtifacts, resetArtifacts } from './plugins/tool-files';
import { Preset } from './core/types';
import * as fs from 'node:fs';
import * as path from 'node:path';

async function main() {
  let hasExited = false;

  const tracePath = path.resolve(process.cwd(), 'trace.jsonl');
  const traceLines: any[] = [];
  let seq = 0;

  // ---------- 参数解析（固定 6 参数：--baseurl URL --key KEY prompt TEXT） ----------
  const args = process.argv.slice(2);
  let baseurl = '';
  let key = '';
  let prompt = '';

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--baseurl') {
      baseurl = args[i + 1] ?? '';
      i++;
    } else if (a === '--key') {
      key = args[i + 1] ?? '';
      i++;
    } else if (a === 'prompt') {
      // prompt 后面的内容原样拼回一个字符串，保留空格、引号、换行
      prompt = args.slice(i + 1).join(' ');
      break;
    }
  }
  if (!prompt) prompt = '你好';

  const scrub = (input: any): string => {
    let s = String(input ?? '');
    if (key) s = s.split(key).join('***');
    return s;
  };

  // 轨迹中省略带签名的附件链接（只保留附件标记/文字）
  const sanitizePromptForTrace = (text: string): string =>
    String(text || '')
      .replace(
        /!\[([^\]]*)\]\((https?:\/\/[^)\s]*[?&](?:x-oss-|x-amz-|signature|sign|token|expires|ossaccesskeyid)[^)]*)\)/gi,
        (_m, alt) => `![${alt || '附件'}]`
      )
      .replace(
        /\[([^\]]+)\]\((https?:\/\/[^)\s]*[?&](?:x-oss-|x-amz-|signature|sign|token|expires|ossaccesskeyid)[^)]*)\)/gi,
        (_m, label) => `[${label}]`
      );

  // ---------- 轨迹记录 ----------
  let lastRecordTime = 0;
  const pushRecord = (rec: {
    role: string;
    turn?: number;
    time?: number;
    content?: string;
    name?: string;
    arguments?: any;
    result?: string;
    source?: string;
  }) => {
    const t = Math.max(Number(rec.time ?? Date.now()), lastRecordTime);
    lastRecordTime = t;
    const out: any = {
      seq: seq++,
      turn: rec.turn ?? 1,
      time: t,
      role: rec.role,
    };
    if (rec.role === 'tool') {
      const rawArgs = rec.arguments;
      out.name = rec.name || '';
      out.arguments =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
      out.result = scrub(rec.result ?? '').slice(0, 2000);
    } else {
      out.content = scrub(rec.content ?? '');
      if (rec.role === 'context' && rec.source) out.source = rec.source;
    }
    traceLines.push(out);
  };

  const writeTrace = () => {
    try {
      fs.writeFileSync(
        tracePath,
        traceLines.map(l => JSON.stringify(l)).join('\n') + '\n',
        'utf-8'
      );
    } catch (e) {
      console.error(`[HEADLESS] 写入 trace 失败: ${(e as any)?.message || e}`);
    }
  };

  const normalizeAnswer = (s: string): string =>
    String(s || '')
      .trim()
      .replace(/\*\*/g, '')
      .replace(/^(答案|答|结果|结论)[:：]\s*/, '')
      .trim();

  let rawFinalAnswer = '';
  let cleanAnswerGlobal = '未知';

  const safeExit = (answer: string) => {
    if (hasExited) return;
    hasExited = true;

    let cleanAnswer = normalizeAnswer(scrub(answer));
    if (!cleanAnswer) cleanAnswer = '未知';
    cleanAnswerGlobal = cleanAnswer;

    // 保证轨迹以 assistant 的最终回答收尾
    const lastRec = traceLines[traceLines.length - 1];
    const lastNormalized = lastRec && lastRec.role === 'assistant' ? normalizeAnswer(String(lastRec.content || '')) : null;
    if (lastNormalized !== cleanAnswer) {
      pushRecord({ role: 'assistant', content: cleanAnswer });
    }

    writeTrace();

    const outputs = getArtifacts();
    const output =
      `<hb_result>\n` +
      JSON.stringify({ answer: cleanAnswer, outputs, trace: tracePath }, null, 2) +
      `\n</hb_result>\n`;

    try {
      fs.writeSync(1, output);
    } catch (e) {
      try {
        process.stdout.write(output);
      } catch (_) {}
    }

    process.exit(0);
  };

  // 注意：正式题的附件也在 aidata-lm.oss-cn-heyuan.aliyuncs.com/...harness-bench/datasets/... 下，
  // 不能按域名或 "harness-bench" 子串判断，否则正式题会被当成预检（1 轮 / 45s / 256 token）。
  const isPrecheck =
    prompt.includes('image-001') ||
    /runner-preflight\.png/i.test(prompt) ||
    /用这个数作为\s*RFC\s*编号/i.test(prompt);

  console.error(`[HEADLESS] isPrecheck=${isPrecheck} prompt=${scrub(prompt).slice(0, 100)}`);

  const targetModel = baseurl.includes('bench.ainami.tech')
    ? 'deepseek-flash'
    : 'deepseek-chat';

  if (isPrecheck) {
    process.env.LLM_TIMEOUT_MS = '15000';
    process.env.LLM_MAX_TOKENS = '256';
  } else {
    process.env.LLM_TIMEOUT_MS = '30000';
    delete process.env.LLM_MAX_TOKENS;
  }

  // 平台单题限时 180 s，留足提交/结算余量：硬超时踩到 150s 会触发平台 token 结算延迟，
  // 导致下一题 409“Token 用量异常或尚未结算”，故提前到 125s 收尾
  const hardTimeoutMs = isPrecheck ? 45000 : 125000;
  const startedAt = Date.now();

  const crawlerPrompt = `你是一个严谨、深挖到底的联网考据与爬虫 Agent，正在参加自动阅卷。

可用工具（各工具的详细参数、能力与返回格式见工具自身说明）：
- web_search：联网搜索，可用 platform 参数限定平台。
- wiki_search：在 Wikipedia 站内搜索，返回候选条目标题列表。
- fetch_page：抓取网页正文/表格/图片/PDF，支持 focus、all_pages、since/until、table 等参数。
- write_file / read_file：读写启动目录下的中间文件。

工作方式：
1. 先理解题目，拆解要查证的实体、关键词、时间点与统计口径。
2. 必须先检索（web_search / wiki_search / fetch_page）才能作答，不能凭记忆直接给答案；同一轮可以并行发起多个互相独立的工具调用（引擎会并行执行，总耗时≈最慢的那一个），凡要查多个独立页面/年份/候选，就一轮内并发 3~8 个，不要串行等结果。
3. 从搜索结果挑最相关的来源，用 fetch_page 抓原文核对，优先官方/原始页面，必要时多源交叉验证。
4. 抓取失败最多换一种 URL 再试一次，仍失败就改用搜索摘要或其他来源，不要重复抓同一域名。
5. 结果里出现人名、账号、机构、链接等线索时顺藤摸瓜二次检索；日期、届次、排名、数量等易混淆信息要找到原始出处再确认。
6. 题目带图片/文件链接时不要跳过：直接 fetch_page 该链接，工具会自动做 OCR、描述画面、解析图表或提取表格，按返回内容作答；工具返回的说明按其提示操作。
7. 需要整理、对比多份资料或产出文件时，用 write_file 记录中间结果，再用 read_file 核对。
8. 同一题目反复检索仍无新证据时停止，基于已有最佳证据作答，不要无休止重复搜索。

输出要求：
- 只输出最终答案本身，绝不复述题目、不解释推理过程、不写“收到”等客套话、不加 Markdown 加粗、不附链接和出处。
- 答案要极简：题目问什么就只给什么。问人名就只列姓名（多个用顿号分隔）；问日期用“人名：YYYY年M月D日”或题目要求的格式；问数量只给数字和单位；问领域只给领域名。
- 多问项的题目要逐项完整作答，按题目提问顺序用“；”分隔各项（例如“年份；编号；古籍名”或“中文名：A、B；日期：X、Y”），每项都要写全，不要漏项。
- 不要把“博士/教授/先生”等称谓、论文标题、额外背景写进答案，除非题目明确要求。
- 输出与题目问法保持一致，表述规范、简洁。`;

  const systemTurn = 1;
  resetArtifacts();
  pushRecord({ role: 'system', turn: systemTurn, content: crawlerPrompt });
  pushRecord({ role: 'user', turn: 1, content: sanitizePromptForTrace(prompt) });

  let finalAnswer = '未知';

  const forceExit = setTimeout(() => {
    if (hasExited) return;
    console.error(`[HEADLESS] 硬超时，输出当前答案: ${finalAnswer}`);
    safeExit(finalAnswer);
  }, hardTimeoutMs);

  const originalLog = console.log;
  console.log = console.error;

  let currentTurn = 1;

  try {
    const ctx = new Context();
    ctx.register('llm', new MyDeepSeekChat(key, baseurl, targetModel));
    ctx.register('session', new ChatMemory());

    const preset: Preset = {
      name: 'CrawlerAgent',
      description: '多平台联网检索与爬虫考据助手',
      systemPrompt: crawlerPrompt,
      // 预检不给工具，保证快速退出；正式题给搜索/抓取/文件读写工具
      tools: isPrecheck ? [] : [webSearchTool, wikiSearchTool, fetchTool, writeFileTool, readFileTool],
    };

    // 预检不强制工具；正式题要求模型至少调用一次工具
    const engine = new MyAgentEngine(ctx, preset, !isPrecheck);

    rawFinalAnswer = await engine.run(
      prompt,
      (event, data) => {
        if (event === 'assistant') {
          currentTurn = data?.turn ?? currentTurn;
          pushRecord({
            role: 'assistant',
            turn: currentTurn,
            content: data?.content || '',
          });
        } else if (event === 'tool_end') {
          const t = data?.startTime ?? Date.now();
          pushRecord({
            role: 'tool',
            turn: data?.turn ?? currentTurn,
            time: t,
            name: data?.name || '',
            arguments: data?.args || {},
            result: data?.result ?? '',
          });
        }
      },
      {
        maxTurns: isPrecheck ? 1 : Number(process.env.AGENT_MAX_TURNS || 20),
        deadline: startedAt + hardTimeoutMs,
        forceFinalBufferMs: isPrecheck ? 8000 : 20000,
      }
    );
  } catch (err: any) {
    console.error(`[HEADLESS] Agent 失败: ${scrub(err?.message || err)}`);
    rawFinalAnswer = '未知';
  } finally {
    console.log = originalLog;
  }

  if (hasExited) return;
  clearTimeout(forceExit);

  finalAnswer = rawFinalAnswer || '未知';
  safeExit(finalAnswer);
}

main();
