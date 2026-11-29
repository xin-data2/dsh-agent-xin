import { tavily } from '@tavily/core';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { Tool } from '../core/types';

const tvlyKey = process.env.TAVILY_API_KEY;
const tvly = tvlyKey ? tavily({ apiKey: tvlyKey }) : null;

export const webSearchTool: Tool = {
  name: 'web_search',
  description: '当需要搜索实时信息、新闻时调用此工具。输入搜索关键词。',
  execute: async (args) => {
    const query = args.query;
    console.log(`🔎 [执行工具] 正在搜索: ${query}`);
    
    let finalResult = `搜索关键词: ${query}\n\n`;

    // 👇 策略 1：优先尝试使用 Tavily（质量高）
    if (tvly) {
      try {
        const response = await tvly.search(query, {
          searchDepth: 'basic',
          maxResults: 3,
          includeAnswer: true,
        });

        if (response.answer) finalResult += `【Tavily 直接答案】: ${response.answer}\n\n`;
        finalResult += `【Tavily 相关网页】:\n`;
        response.results.forEach((item, index) => {
          finalResult += `${index + 1}. ${item.title}\n   URL: ${item.url}\n   摘要: ${item.content}\n\n`;
        });
        return finalResult; // 如果成功，直接返回
      } catch (error: any) {
        console.log(`⚠️ [Tavily 失败] ${error.message}，正在切换到 Bing 兜底搜索...`);
      }
    }

    // 👇 策略 2：Tavily 失败，无缝降级到 Bing 网页版抓取（国内直连，免Key）
    try {
      // 使用 Bing 的国内域名 cn.bing.com
      const bingUrl = `https://cn.bing.com/search?q=${encodeURIComponent(query)}`;
      const response = await axios.get(bingUrl, { 
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        timeout: 8000 
      });
      
      const $ = cheerio.load(response.data);
      finalResult += `【Bing 兜底搜索结果】:\n`;
      
      let count = 0;
      // 解析 Bing 的搜索结果列表（li.b_algo 是 Bing 的搜索结果标签）
      $('li.b_algo').each((i, el) => {
        if (count >= 3) return; // 只取前 3 个
        
        const title = $(el).find('h2').text().trim();
        const url = $(el).find('h2 a').attr('href');
        const snippet = $(el).find('.b_caption p').text().trim();
        
        if (title && url) {
          finalResult += `${count + 1}. ${title}\n   URL: ${url}\n   摘要: ${snippet}\n\n`;
          count++;
        }
      });

      if (count === 0) {
        finalResult += `未能解析到有效结果。`;
      }
      
      return finalResult;
    } catch (error: any) {
      return `所有搜索引擎均失败: ${error.message}`;
    }
  }
};