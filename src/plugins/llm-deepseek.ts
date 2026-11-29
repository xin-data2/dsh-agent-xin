import OpenAI from 'openai';
import { LLM, Tool, Message } from '../core/types';

export class MyDeepSeekChat implements LLM {
  private openai: OpenAI;

  constructor(apiKey: string) {
    this.openai = new OpenAI({ apiKey, baseURL: 'https://api.deepseek.com' });
  }

  async chat(messages: Message[], tools: Tool[]): Promise<{ type: 'text', content: string } | { type: 'tool_call', toolName: string, args: any }> {
    
    
    console.log('🚀 [LLM插件] 收到可用工具列表:', tools.map(t => t.name));

    
    const openAITools = tools.map(t => {
      const paramName = t.name === 'web_search' ? 'query' : 'url';
      const paramDesc = t.name === 'web_search' ? '搜索关键词' : '要抓取的网页URL';
      
      return {
        type: 'function' as const,
        function: {
          name: t.name, 
          description: t.description,
          parameters: { 
            type: 'object', 
            properties: { 
              [paramName]: { type: 'string', description: paramDesc } 
            }, 
            required: [paramName] 
          }
        }
      };
    });

    
    const hasWebSearch = tools.some(t => t.name === 'web_search');

    const response = await this.openai.chat.completions.create({
      model: 'deepseek-chat',
      messages: messages,
      tools: openAITools.length > 0 ? openAITools : undefined,
    tool_choice: 'auto',
    });
    
    const message = response.choices[0].message;
    
    if (message.tool_calls && message.tool_calls.length > 0) {
      const toolCall = message.tool_calls[0] as any;
      return { type: 'tool_call' as const, toolName: toolCall.function.name, args: JSON.parse(toolCall.function.arguments) };
    }
    
    return { type: 'text' as const, content: message.content || '模型没有返回内容' };
  }
}