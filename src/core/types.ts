export interface Tool {
  name: string;
  description: string;
  /** JSON Schema of tool arguments; defaults to {query} for web_search or {url} for others */
  parameters?: Record<string, any>;
  execute: (args: any) => Promise<string>;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface Message {
  role: Role;
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface Session {
  logs: string[];
  addLog: (log: string) => void;
  getMessages: () => Message[];
  addMessage: (msg: Message) => void;
}

export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export type ChatResult =
  | { type: 'text'; content: string; usage?: ChatUsage }
  | { type: 'tool_calls'; content: string; toolCalls: ToolCall[]; usage?: ChatUsage };

export interface LLM {
  chat: (messages: Message[], tools: Tool[]) => Promise<ChatResult>;
}

export interface Preset {
  name: string;
  description: string;
  systemPrompt: string;
  tools: Tool[];
}
