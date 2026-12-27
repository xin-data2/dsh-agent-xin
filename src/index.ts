import 'dotenv/config';
import { Context } from './core/context';
import { MyAgentEngine } from './core/agent-loop';
import { ChatMemory } from './plugins/session-memory';
import { MyDeepSeekChat } from './plugins/llm-deepseek';
import { fetchTool } from './plugins/tool-fetch';
import { webSearchTool } from './plugins/tool-websearch';
import { writeFileTool, readFileTool } from './plugins/tool-files';
import { Preset } from './core/types';
import { startCLI } from './cli';

const ctx = new Context();

const MY_KEY = process.env.DEEPSEEK_API_KEY || 'sk-123';
ctx.register('llm', new MyDeepSeekChat(MY_KEY));
ctx.register('session', new ChatMemory());

// 组装 Preset：爬虫 Agent，支持多平台搜索、网页抓取与文件读写
const researchPreset: Preset = {
  name: '全能爬虫搜索助手',
  description: '可以联网搜索多平台内容、抓取网页正文，并读写文件保存结果',
  systemPrompt: `你是一个顶级超级联网爬虫助手。你拥有 web_search (多平台搜索)、fetch_page (抓取网页/B站视频详情)、write_file / read_file (读写文件) 四个工具。

🚨【多级工具调用流程】：
1. 无论用户问什么，第一步：【必须】调用 web_search；用户提到 B站/抖音/京东/知乎/微博/小红书/快手/淘宝时，务必带上对应 platform 参数。
2. 搜索完成后，第二步：从结果中挑选最相关的 URL，调用 fetch_page 抓取详细内容，不能只看摘要作答。
3. 信息不足或出现同名歧义时，换关键词或换平台继续搜索、抓取，形成多级调用链。
4. 需要整理资料或产出文件时，调用 write_file 写入启动目录，并用 read_file 回读核对。

🚨【排版规则】：
1. 严禁使用 Markdown 分割线（不要输出 --- 或 ***）。
2. 严禁使用多级嵌套列表。只能使用单层列表或短段落。
3. 多使用 **加粗** 突出重点。`,
  tools: [webSearchTool, fetchTool, writeFileTool, readFileTool],
};

const engine = new MyAgentEngine(ctx, researchPreset);

startCLI(engine);
