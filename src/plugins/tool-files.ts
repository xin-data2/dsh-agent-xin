import * as fs from 'node:fs';
import * as path from 'node:path';
import { Tool } from '../core/types';

export interface Artifact {
  /** 相对启动目录的路径，或绝对路径 */
  path: string;
  /** 非空的文件文字简介，供 hb_result.outputs 使用 */
  content: string;
}

const artifacts: Artifact[] = [];

export function getArtifacts(): Artifact[] {
  return artifacts.map(a => ({ ...a }));
}

export function resetArtifacts(): void {
  artifacts.length = 0;
}

/** 只允许读写启动目录内的文件，防止 ../ 逃逸 */
function resolveInWorkspace(input: string): { abs: string; rel: string } {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('path 不能为空');
  if (raw.includes('\0')) throw new Error('path 非法');
  const cwd = process.cwd();
  const abs = path.resolve(cwd, raw);
  const rel = path.relative(cwd, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`只允许读写启动目录内的文件: ${raw}`);
  }
  return { abs, rel: rel.split(path.sep).join('/') };
}

function recordArtifact(rel: string, description: string) {
  const existing = artifacts.find(a => a.path === rel);
  if (existing) existing.content = description;
  else artifacts.push({ path: rel, content: description });
}

export const writeFileTool: Tool = {
  name: 'write_file',
  description:
    '把文本内容写入启动目录下的文件（自动创建父目录），写入的文件会登记为输出产物。' +
    '用于保存中间笔记、整理多条检索结果，或生成题目要求提交的文件。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对启动目录的路径，例如 notes.md、answer.txt' },
      content: { type: 'string', description: '要写入的完整文本内容' },
      description: { type: 'string', description: '可选，文件内容的简短文字简介（不超过 100 字）' },
    },
    required: ['path', 'content'],
  },
  execute: async (args) => {
    try {
      const { abs, rel } = resolveInWorkspace(args.path);
      let content: string;
      if (typeof args.content === 'string') content = args.content;
      else if (args.content === undefined || args.content === null) return '写入失败: content 不能为空。';
      else content = JSON.stringify(args.content, null, 2);

      if (!content.trim()) return '写入失败: content 不能为空。';

      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');

      const cleanDesc = String(args.description || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100);
      const summary =
        cleanDesc || `文件 ${rel} 的文本内容，共 ${content.length} 字符：${content.slice(0, 50).replace(/\s+/g, ' ')}`;
      recordArtifact(rel, summary);

      const bytes = Buffer.byteLength(content, 'utf8');
      const lines = content.split('\n').length;
      return `写入成功: ${rel}（${bytes} 字节，${lines} 行）。已登记为输出产物。`;
    } catch (e: any) {
      return `写入失败: ${e?.message || e}`;
    }
  },
};

export const readFileTool: Tool = {
  name: 'read_file',
  description: '读取启动目录下已写入的文本文件（可配合 write_file 回读核对内容）。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对启动目录的路径，例如 notes.md' },
    },
    required: ['path'],
  },
  execute: async (args) => {
    try {
      const { abs, rel } = resolveInWorkspace(args.path);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return `读取失败: 文件不存在 ${rel}`;
      }
      const content = fs.readFileSync(abs, 'utf8');
      const max = 8000;
      const out = content.length > max ? content.slice(0, max) + `\n...(已截断，共 ${content.length} 字符)` : content;
      return `【文件 ${rel}（${content.length} 字符）】:\n${out}`;
    } catch (e: any) {
      return `读取失败: ${e?.message || e}`;
    }
  },
};
