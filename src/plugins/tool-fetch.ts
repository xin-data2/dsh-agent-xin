import axios from 'axios';
import * as cheerio from 'cheerio';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Tool } from '../core/types';
import { firecrawlEnabled, firecrawlScrape } from './firecrawl';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const FIREFOX_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0';
const MUA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

const BROWSER_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

function log(msg: string) {
  console.error(`🕸️ [fetch_page] ${msg}`);
}

/** 记录最近直连失败的 host，后续同 host 直接走 Firecrawl，避免每次重复等直连超时 */
const directFailHosts = new Map<string, number>();

/** 图片 OCR：下载图片后用本机 RapidOCR（python3）识别文字，返回按行文本 */
async function ocrImage(url: string, referer = ''): Promise<string> {
  const candidates = [
    process.env.OCR_SCRIPT || '',
    path.resolve(process.cwd(), 'src/ocr_image.py'),
    '/home/xin/my-agent/src/ocr_image.py',
  ].filter(Boolean);
  const script = candidates.find(p => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  if (!script) return '';
  const tmp = path.join(os.tmpdir(), `ocr-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.img`);
  try {
    const resp = await axios.get(url, {
      timeout: 12000,
      responseType: 'arraybuffer',
      maxContentLength: 12 * 1024 * 1024,
      headers: {
        'User-Agent': UA,
        Referer: referer || 'https://weibo.com/',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
    });
    const buf = Buffer.from(resp.data);
    if (buf.length < 1024) return '';
    fs.writeFileSync(tmp, buf);
    const out = await new Promise<string>(resolve => {
      execFile('python3', [script, tmp], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? '' : String(stdout || ''));
      });
    });
    return out
      .replace(/\r/g, '')
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean)
      .join('\n')
      .slice(0, 1600);
  } catch (e: any) {
    log(`OCR 失败: ${String(e?.message || e).slice(0, 80)}`);
    return '';
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

/** 无文字图片视觉兜底：OCR 无结果时统计骰子等彩色物体数量（透明底先合成白底） */
async function diceCount(url: string, referer = ''): Promise<string> {
  const candidates = [
    process.env.DICE_SCRIPT || '',
    path.resolve(process.cwd(), 'src/dice_count.py'),
    '/home/xin/my-agent/src/dice_count.py',
  ].filter(Boolean);
  const script = candidates.find(p => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  if (!script) return '';
  const tmp = path.join(os.tmpdir(), `dice-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.img`);
  try {
    const resp = await axios.get(url, {
      timeout: 12000,
      responseType: 'arraybuffer',
      maxContentLength: 12 * 1024 * 1024,
      headers: {
        'User-Agent': UA,
        Referer: referer || 'https://weibo.com/',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
    });
    const buf = Buffer.from(resp.data);
    if (buf.length < 1024) return '';
    fs.writeFileSync(tmp, buf);
    const out = await new Promise<string>(resolve => {
      execFile('python3', [script, tmp], { timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        resolve(err ? '' : String(stdout || ''));
      });
    });
    return out.replace(/\r/g, '').trim().slice(0, 600);
  } catch (e: any) {
    log(`图片视觉分析失败: ${String(e?.message || e).slice(0, 80)}`);
    return '';
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

/** 从 Firecrawl 返回的 markdown 中提取表格（以 | 开头的连续行），跳过分隔行，返回紧凑表格文本 */
function extractMarkdownTables(md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (buf.length >= 1) out.push(buf.join('\n'));
    buf = [];
  };
  for (const ln of lines) {
    const t = ln.trim();
    if (t.startsWith('|') && t.includes('|')) {
      if (/^\|[\s:\-|]+\|$/.test(t)) continue; // 分隔行 |---|---|
      // 去掉图片/链接噪声，只留文字，让表格更紧凑、省 token
      const clean = t
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      if (clean && clean !== '|') buf.push(clean);
    } else {
      flush();
    }
  }
  flush();
  return out.join('\n\n');
}

/** 图表解析：从折线/曲线图中按像素提取各颜色曲线、图例与刻度，逐点比较高低 */
async function chartRead(url: string, referer = ''): Promise<string> {
  const candidates = [
    process.env.CHART_SCRIPT || '',
    path.resolve(process.cwd(), 'src/chart_read.py'),
    '/home/xin/my-agent/src/chart_read.py',
  ].filter(Boolean);
  const script = candidates.find(p => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  if (!script) return '';
  const tmp = path.join(os.tmpdir(), `chart-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.img`);
  try {
    const resp = await axios.get(url, {
      timeout: 12000,
      responseType: 'arraybuffer',
      maxContentLength: 12 * 1024 * 1024,
      headers: {
        'User-Agent': UA,
        Referer: referer || 'https://www.baidu.com/',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
    });
    const buf = Buffer.from(resp.data);
    if (buf.length < 1024) return '';
    fs.writeFileSync(tmp, buf);
    const out = await new Promise<string>(resolve => {
      execFile('python3', [script, tmp], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? '' : String(stdout || ''));
      });
    });
    return out.trim().slice(0, 3200);
  } catch (e: any) {
    log(`图表解析失败: ${String(e?.message || e).slice(0, 80)}`);
    return '';
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

/** 按响应头 / meta 里的 charset 解码（兼容 GBK 老站点） */
function decodeBody(resp: any): string {
  const data = resp?.data;
  if (Buffer.isBuffer(data)) {
    const ct = String(resp.headers?.['content-type'] || '');
    let charset = (ct.match(/charset=["']?([\w-]+)/i) || [])[1];
    if (!charset) {
      const head = data.slice(0, 3000).toString('latin1');
      charset = (head.match(/charset=["']?([\w-]+)/i) || [])[1];
    }
    const cs = String(charset || 'utf-8').toLowerCase();
    if (/gbk|gb2312|gb18030/.test(cs)) {
      try {
        return new TextDecoder('gbk').decode(data);
      } catch {}
    }
    return data.toString('utf8');
  }
  return String(data ?? '');
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '\n...(已截断)' : text;
}

function formatCount(n: any): string {
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n ?? '未知');
  if (v >= 100000000) return `${(v / 100000000).toFixed(2)}亿`;
  if (v >= 10000) return `${(v / 10000).toFixed(1)}万`;
  return String(v);
}

/** 从 HTML 中提取正文、列表条目（带日期）与页面链接 */
function analyzeHtml(html: string, baseUrl: string): {
  text: string;
  listItems: string[];
  links: string[];
  pager: string[];
  isArticle: boolean;
  images?: string[];
} {
  const $ = cheerio.load(html);

  // 先在完整 DOM 上抽链接/列表，再删噪声抽正文
  const linkMap = new Map<string, string>();
  const listItems: string[] = [];
  const seenItems = new Set<string>();
  const pager: string[] = [];
  const seenPager = new Set<string>();

  $('a').each((_i, el) => {
    const a = $(el);
    const text = String(a.attr('title') || a.text() || '').replace(/\s+/g, ' ').trim();
    const href = String(a.attr('href') || '').trim();
    if (!href || /^(javascript:|#|mailto:|tel:)/i.test(href)) return;
    if (text.length < 2 || text.length > 90) return;
    let abs = '';
    try {
      abs = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(abs)) return;

    if (!linkMap.has(abs)) linkMap.set(abs, text);
    else if (text.length > linkMap.get(abs)!.length) linkMap.set(abs, text);

    // 翻页链接
    if (/^(下一页|上一页|下页|上页|尾页|末页|首页|第?\d+页|>>|<<|›|‹|»|«)/.test(text) && text.length <= 12) {
      if (!seenPager.has(abs)) {
        seenPager.add(abs);
        pager.push(`${text} -> ${abs}`);
      }
    }

    // 列表条目：最近的容器里带日期
    const ctx = a.closest('li, tr, dd, dl, p, .item, .list_item, .news_item, .wp_article_list, .article-list, .list, div').text().replace(/\s+/g, ' ').trim();
    const dm = ctx.match(/(20\d\d)[-/年.](\d{1,2})[-/月.](\d{1,2})/);
    if (dm && text.length >= 5) {
      const date = `${dm[1]}-${dm[2].padStart(2, '0')}-${dm[3].padStart(2, '0')}`;
      if (!seenItems.has(abs)) {
        seenItems.add(abs);
        listItems.push(`${date} | ${text.slice(0, 60)} | ${abs}`);
      }
    }
  });

  // 页面图片（供图表解析/OCR 图片链接）
  const images: string[] = [];
  const seenImg = new Set<string>();
  $('img').each((_i, el) => {
    const raw = String($(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-original') || '').trim();
    if (!raw || /^data:/i.test(raw)) return;
    let abs = '';
    try {
      abs = new URL(raw, baseUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(abs) || !/\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(abs)) return;
    if (seenImg.has(abs)) return;
    seenImg.add(abs);
    images.push(abs);
  });

  // 表格转成可读的 "单元格 | 单元格" 行，避免表格文本挤成一团（Dove/高校官网/数据页很常见）
  const tableTexts: string[] = [];
  $('table').each((_i, tbl) => {
    const rows = $(tbl).find('tr');
    if (rows.length < 2) return;
    const lines: string[] = [];
    rows.each((_j, tr) => {
      const cells = $(tr)
        .find('th, td')
        .map((_k, c) => $(c).text().replace(/\s+/g, ' ').trim())
        .get();
      if (cells.some(x => x)) lines.push(cells.join(' | '));
    });
    if (lines.length >= 2) tableTexts.push(lines.join('\n'));
  });

  // 正文提取
  // 注意：很多站点（ASP.NET / 搜索页）把正文包在 <form> 里，不能整块删除，只清理表单控件
  $('script, style, noscript, iframe, svg, nav, footer, header, aside, input, select, textarea, button, .comment, .recommend').remove();
  const selectors = [
    'article',
    'main',
    '.Post-RichText',
    '.RichContent-inner',
    '#js_content',
    '#content',
    '.article-content',
    '.content',
  ];
  let best = '';
  let articleTextLen = 0;
  const strongArticleSelectors = new Set(['article', 'main', '.Post-RichText', '.RichContent-inner', '#js_content', '.article-content']);
  for (const sel of selectors) {
    $(sel).each((_i, el) => {
      const t = $(el).text().replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
      if (t.length > best.length) best = t;
      if (strongArticleSelectors.has(sel) && t.length > articleTextLen) articleTextLen = t.length;
    });
  }
  // 文章页里常有一堆“相关推荐/热门”链接也带日期，不能因为 listItems>=3 就把正文当列表页压到 1800 字
  const pTextLen = $('p')
    .map((_i, el) => $(el).text().replace(/\s+/g, ' ').trim())
    .get()
    .join('').length;
  const isArticle = articleTextLen >= 500 || pTextLen >= 700;
  if (best.length < 150) {
    const body = $('body').text().replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    if (body.length > best.length) best = body;
  }
  if (tableTexts.length) {
    const tbl = `【表格】\n${tableTexts.slice(0, 8).join('\n\n')}`;
    best = `${tbl}\n\n${best}`;
  }

  const listSet = new Set(listItems.map(x => x.split(' | ').pop()));
  const links = [...linkMap.entries()]
    .filter(([url]) => !listSet.has(url))
    .map(([url, text]) => `${text.slice(0, 60)} -> ${url}`);

  return { text: best, listItems: listItems.slice(0, 30), links: links.slice(0, 30), pager: pager.slice(0, 8), isArticle, images: images.slice(0, 12) };
}

/** 对长文按 focus 关键词抽取命中位置前后文窗口，用于定位长页面里的关键信息 */
function extractFocusSnippets(text: string, focus: string, max: number): string {
  const terms = String(focus || '')
    .toLowerCase()
    .split(/[\s,，、;；]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2);
  if (!terms.length) return '';
  const raw = String(text || '');
  const low = raw.toLowerCase();
  const positions: number[] = [];
  for (const term of terms) {
    let from = 0;
    for (let k = 0; k < 6; k++) {
      const idx = low.indexOf(term, from);
      if (idx < 0) break;
      positions.push(idx);
      from = idx + term.length;
    }
  }
  if (!positions.length) return '';
  positions.sort((a, b) => a - b);
  const WIN = 500;
  const ranges: Array<[number, number]> = [];
  for (const pos of positions) {
    const s = Math.max(0, pos - WIN);
    const e = Math.min(raw.length, pos + WIN);
    const last = ranges[ranges.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else ranges.push([s, e]);
  }
  let out = '';
  for (const [s, e] of ranges) {
    out += (out ? '\n…\n' : '') + raw.slice(s, e).trim();
    if (out.length >= max) break;
  }
  return clip(out, max);
}

function composePageResult(p: { text: string; listItems: string[]; links: string[]; pager: string[]; isArticle?: boolean; images?: string[] }, url: string, focus = ''): string {
  const parts: string[] = [];
  const isListPage = p.listItems.length >= 3 && !p.isArticle;
  // 列表页把条目放前面，避免被导航正文挤掉
  if (isListPage) {
    parts.push(`【列表条目】:\n- ${p.listItems.join('\n- ')}`);
    if (p.pager.length) parts.push(`【翻页链接】:\n- ${p.pager.join('\n- ')}`);
    if (p.text) parts.push(`【网页正文】:\n${clip(p.text, 1800)}`);
    if (p.links.length) parts.push(`【页面链接】:\n- ${p.links.slice(0, 15).join('\n- ')}`);
  } else {
    if (p.text) {
      if (p.text.length > 9000) {
        parts.push(`【网页正文(开头)】:\n${clip(p.text, 4500)}`);
        if (focus) {
          const sn = extractFocusSnippets(p.text, focus, 6000);
          if (sn) parts.push(`【关键词「${focus}」相关段落】:\n${sn}`);
          else parts.push(`【提示】页面共 ${p.text.length} 字，未找到与「${focus}」直接匹配的段落，可换关键词重抓或参考开头内容。`);
        } else {
          parts.push(`【提示】页面较长（共 ${p.text.length} 字），仅返回开头 4500 字；如需定位具体信息，可重新调用 fetch_page 并传入 focus 关键词（如 "broad filter"）。`);
        }
      } else {
        parts.push(`【网页正文】:\n${clip(p.text, 9000)}`);
      }
    }
    if (p.listItems.length) parts.push(`【列表条目】:\n- ${p.listItems.join('\n- ')}`);
    if (p.pager.length) parts.push(`【翻页链接】:\n- ${p.pager.join('\n- ')}`);
    if (p.links.length) parts.push(`【页面链接】:\n- ${p.links.slice(0, 40).join('\n- ')}`);
  }
  if (p.images && p.images.length) parts.push(`【页面图片】:\n- ${p.images.slice(0, 10).join('\n- ')}`);
  if (!parts.length) return '';
  return `${parts.join('\n\n')}\n\n(来源: ${url})`;
}

/** YouTube 频道：直连不可达，改走 RSSHub 镜像获取频道名与最新视频标题 */
async function fetchYoutube(url: string): Promise<string | null> {
  try {
    const u = new URL(url);
    if (!/(^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname)) return null;
    let feed = '';
    let m = u.pathname.match(/^\/channel\/(UC[\w-]{10,})/);
    if (m) {
      feed = `https://rsshub.rssforever.com/youtube/channel/${m[1]}`;
    } else {
      const m2 = u.pathname.match(/^\/@([\w.\-]+)/) || u.pathname.match(/^\/(?:user|c)\/([\w.\-]+)/);
      if (m2) feed = `https://rsshub.rssforever.com/youtube/user/${m2[1]}`;
    }
    if (!feed) return null;
    const resp = await axios.get(feed, {
      timeout: 16000,
      responseType: 'text',
      headers: { 'User-Agent': UA, Accept: 'application/rss+xml,application/xml,text/xml,*/*' },
    });
    const xml = String(resp.data || '');
    if (!/<rss|<feed/i.test(xml)) return null;
    const $ = cheerio.load(xml, { xmlMode: true });
    const channelTitle = $('channel > title').first().text().trim();
    const lines: string[] = [];
    $('item').slice(0, 20).each((_i, el) => {
      const t = $(el).find('title').first().text().trim();
      const link = $(el).find('link').first().text().trim();
      const desc = $(el).find('description').first().text().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!t) return;
      lines.push(`- ${t}${link ? ` (${link})` : ''}${desc ? `\n  简介: ${desc.slice(0, 100)}` : ''}`);
    });
    if (!lines.length) return null;
    return (
      `【YouTube 频道（经 RSSHub 镜像获取）】\n频道名: ${channelTitle || '未知'}\n最新视频（${lines.length} 条）:\n${lines.join('\n')}` +
      `\n【提示】本网络 YouTube 直连不可达；以上为该频道最新视频标题与简介，可据此判断频道主题/视频领域。`
    );
  } catch (e: any) {
    log(`YouTube 镜像抓取失败: ${e?.message || e}`);
    return null;
  }
}

/** 解析 B站短链/bvid，并调用官方 view 接口获取结构化视频信息 */
async function fetchBilibili(url: string): Promise<string | null> {
  try {
    let target = url;
    let m = target.match(/BV[0-9A-Za-z]{10}/);
    if (!m && /(^|\/\/)(b23\.tv|bili2233\.cn)\//i.test(target)) {
      const r = await axios.get(target, {
        timeout: 7000,
        maxRedirects: 0,
        validateStatus: () => true,
        headers: { 'User-Agent': UA },
      });
      const loc = String(r.headers?.location || '');
      if (loc) target = loc;
      m = target.match(/BV[0-9A-Za-z]{10}/);
    }
    const bvid = m ? m[0] : '';
    if (!bvid) return null;

    const resp = await axios.get('https://api.bilibili.com/x/web-interface/view', {
      params: { bvid },
      timeout: 8000,
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
    });
    const body: any = resp.data;
    if (!body || body.code !== 0 || !body.data) {
      log(`B站接口返回异常 code=${body?.code} message=${body?.message}`);
      return null;
    }
    const d = body.data;
    const stat = d.stat || {};
    const lines = [
      `【B站视频信息】${d.title}`,
      `BV号: ${d.bvid} | av号: av${d.aid}`,
      `UP主: ${d.owner?.name || '未知'}`,
      `播放: ${formatCount(stat.view)} | 弹幕: ${formatCount(stat.danmaku)} | 点赞: ${formatCount(stat.like)} | 投币: ${formatCount(stat.coin)} | 收藏: ${formatCount(stat.favorite)} | 分享: ${formatCount(stat.share)} | 评论: ${formatCount(stat.reply)}`,
      `发布时间: ${d.pubdate ? new Date(d.pubdate * 1000).toISOString().slice(0, 10) : '未知'} | 时长: ${d.duration ? Math.floor(d.duration / 60) + '分' + (d.duration % 60) + '秒' : '未知'}`,
      `简介: ${String(d.desc || '').replace(/\s+/g, ' ').trim().slice(0, 400) || '（无）'}`,
    ];
    return lines.join('\n');
  } catch (e: any) {
    log(`B站接口抓取失败: ${e?.message || e}`);
    return null;
  }
}

/** 百度百科：桌面页有安全验证，改用移动版 wapbaike 抓取 */
async function fetchBaike(url: string): Promise<string | null> {
  try {
    const u = new URL(url);
    u.hostname = 'wapbaike.baidu.com';
    const resp = await axios.get(u.toString(), {
      timeout: 9000,
      responseType: 'arraybuffer',
      headers: { 'User-Agent': MUA, Referer: 'https://www.baidu.com/', Accept: 'text/html,application/xhtml+xml' },
    });
    const html = decodeBody(resp);
    const $ = cheerio.load(html);
    $('script, style, noscript').remove();
    const text = $('body').text().replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    if (text.length < 80) return null;
    const title = $('title').text().trim();
    log(`百科(wap)成功，${text.length} 字`);
    return `【百科正文】${title ? ` ${title}` : ''}:\n${clip(text, 6500)}`;
  } catch (e: any) {
    log(`百科抓取失败: ${e?.message || e}`);
    return null;
  }
}

/** 微博：把 weibo.com/detail/<id>、weibo.com/<uid>/<mid>、m.weibo.cn/detail/<id> 等转为移动端 statuses/show 接口 */
async function fetchWeibo(url: string): Promise<string | null> {
  let id = '';
  try {
    const u = new URL(url);
    if (/(^|\.)weibo\.(com|cn)$/i.test(u.hostname)) {
      const qid = u.searchParams.get('id');
      const detail = u.pathname.match(/\/detail\/([A-Za-z0-9]+)/);
      const uidMid = u.pathname.match(/^\/([^/]+)\/([A-Za-z0-9]+)\/?$/);
      if (detail) id = detail[1];
      else if (qid) id = qid;
      else if (uidMid && /^[A-Za-z0-9]{6,}$/.test(uidMid[2]) && uidMid[2] !== 'detail') id = uidMid[2];
    }
  } catch {}
  if (!id) return null;
  try {
    const resp = await axios.get('https://m.weibo.cn/statuses/show', {
      params: { id },
      timeout: 9000,
      responseType: 'text',
      headers: {
        'User-Agent': MUA,
        Referer: 'https://m.weibo.cn/',
        Accept: 'application/json, text/plain, */*',
        'MWeibo-Pwa': '1',
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    let j: any;
    try {
      j = JSON.parse(String(resp.data || ''));
    } catch {
      return null;
    }
    const d = j?.data;
    if (!d || !d.text) return null;
    const textHtml = String(d.longText?.longTextContent || d.text || '');
    const plain = cheerio.load(textHtml)('body').text().replace(/\s+/g, ' ').trim();
    const pics: string[] = (d.pics || [])
      .map((p: any) => p?.large?.url || p?.original?.url || p?.url || '')
      .filter((x: string) => /^https?:\/\//.test(x));
    if (!pics.length && d.pic_infos && typeof d.pic_infos === 'object') {
      for (const k of Object.keys(d.pic_infos)) {
        const pi: any = (d.pic_infos as any)[k];
        const u = pi?.largest?.url || pi?.original?.url || pi?.bmiddle?.url || pi?.thumbnail?.url;
        if (u && !pics.includes(u)) pics.push(u);
      }
    }
    const lines = [
      `【微博正文】`,
      `博主: ${d.user?.screen_name || '未知'} | 时间: ${d.created_at || '未知'}`,
      `正文: ${plain.slice(0, 1200)}`,
    ];
    if (pics.length) lines.push(`图片: ${pics.slice(0, 6).join(' ')}`);
    if (d.retweeted_status?.text) {
      const rt = cheerio.load(String(d.retweeted_status.text))('body').text().replace(/\s+/g, ' ').trim();
      lines.push(`转发内容: ${rt.slice(0, 400)}`);
    }
    // 对榜单/长图类微博图片做 OCR，直接把图上文字带给模型
    if (pics.length) {
      for (let i = 0; i < Math.min(pics.length, 2); i++) {
        const txt = await ocrImage(pics[i], 'https://weibo.com/');
        if (txt) lines.push(`【图片${i + 1} OCR 文字】:\n${txt}`);
      }
    }
    log(`微博接口成功，${plain.length} 字，图片 ${pics.length} 张`);
    return lines.join('\n');
  } catch (e: any) {
    log(`微博接口失败: ${e?.message || e}`);
    return null;
  }
}

/** 抖音用户主页：走 iesdouyin 公开接口拿昵称/抖音号/简介/作品数/获赞等 */
async function fetchDouyin(url: string): Promise<string | null> {
  const m = url.match(/douyin\.com\/user\/([A-Za-z0-9_\-]+)/) || url.match(/sec_uid=([^&]+)/);
  if (!m) return null;
  const secUid = m[1];
  try {
    const resp = await axios.get('https://www.iesdouyin.com/web/api/v2/user/info/', {
      params: { sec_uid: secUid },
      timeout: 10000,
      responseType: 'text',
      headers: { 'User-Agent': MUA, Referer: 'https://www.douyin.com/' },
    });
    const j: any = JSON.parse(String(resp.data || '{}'));
    const u = j?.user_info;
    if (!u || !u.nickname) return null;
    const lines = [
      `【抖音用户主页】${u.nickname}`,
      `抖音号: ${u.unique_id || u.short_id || '未知'} | 认证: ${u.enterprise_verify_reason || u.custom_verify || '无'}`,
      `粉丝: ${u.follower_count ?? '未知'} | 获赞: ${u.total_favorited ?? '未知'} | 作品: ${u.aweme_count ?? '未知'} | 关注: ${u.following_count ?? '未知'}`,
      `简介: ${String(u.signature || '').replace(/\s+/g, ' ').slice(0, 300) || '（无）'}`,
    ];
    log(`抖音用户接口成功: ${u.nickname}`);
    return lines.join('\n');
  } catch (e: any) {
    log(`抖音用户接口失败: ${e?.message || e}`);
    return null;
  }
}

/** Dove's Guide：首次访问会 429 反爬，需要带同一个会话 cookie 再提交 verified=Continue */
async function fetchDove(url: string, focus: string): Promise<string | null> {
  try {
    const jar: Record<string, string> = {};
    const client = axios.create({
      timeout: 12000,
      validateStatus: () => true,
      responseType: 'text',
      headers: {
        'User-Agent': FIREFOX_UA,
        'Accept-Language': 'en-GB,en;q=0.9',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    client.interceptors.request.use(cfg => {
      const c = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      if (c) cfg.headers = { ...(cfg.headers as any), Cookie: c };
      return cfg;
    });
    client.interceptors.response.use(resp => {
      const sc: any = resp.headers?.['set-cookie'];
      const list = Array.isArray(sc) ? sc : sc ? [sc] : [];
      for (const x of list) {
        const kv = String(x).split(';')[0];
        const i = kv.indexOf('=');
        if (i > 0) jar[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return resp;
    });
    let resp = await client.get(url);
    if (resp.status === 429 || String(resp.data || '').includes('Press button to continue')) {
      const sep = url.includes('?') ? '&' : '?';
      const verifyUrl = url + sep + 'ring_type=all&bells=all&verified=Continue';
      resp = await client.get(verifyUrl, { headers: { Referer: url } });
    }
    if (resp.status !== 200) {
      log(`Dove 返回 ${resp.status}`);
      return null;
    }
    const page = analyzeHtml(String(resp.data || ''), url);
    const out = composePageResult(page, url, focus);
    if (!out) return null;
    log(`Dove 抓取成功，正文 ${page.text.length} 字`);
    return out;
  } catch (e: any) {
    log(`Dove 抓取失败: ${e?.message || e}`);
    return null;
  }
}

/** 从列表页 HTML 中抽出带日期的条目（用于分页统计通知/公告数量） */
function extractDatedItems(html: string, baseUrl: string): Array<{ date: string; title: string; url: string }> {
  const $ = cheerio.load(html);
  const out: Array<{ date: string; title: string; url: string }> = [];
  const seen = new Set<string>();
  $('a').each((_i, el) => {
    const a = $(el);
    const title = String(a.attr('title') || a.text() || '').replace(/\s+/g, ' ').trim();
    const href = String(a.attr('href') || '').trim();
    if (!title || title.length < 5 || title.length > 120) return;
    if (!href || /^(javascript:|#|mailto:|tel:)/i.test(href)) return;
    let abs = '';
    try {
      abs = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(abs)) return;
    const ctx = a
      .closest('li, tr, dd, dl, p, .item, .list_item, .news_item, .wp_article_list, .article-list, .list, div')
      .text()
      .replace(/\s+/g, ' ')
      .trim();
    const dm = ctx.match(/(20\d\d)[-/年.](\d{1,2})[-/月.](\d{1,2})/);
    if (!dm) return;
    const date = `${dm[1]}-${dm[2].padStart(2, '0')}-${dm[3].padStart(2, '0')}`;
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push({ date, title, url: abs });
  });
  return out;
}

/** 找列表页的“下一页”链接 */
function findNextPageUrl(html: string, baseUrl: string): string | null {
  const $ = cheerio.load(html);
  let next = '';
  $('a').each((_i, el) => {
    const t = $(el).text().replace(/\s+/g, '').trim();
    const href = String($(el).attr('href') || '').trim();
    if (!href || /^(javascript:|#)/i.test(href)) return;
    if (/^(下一页|下页|下一页>>|下一页>|>>|›|»)/.test(t) || /下一页/.test(t)) {
      try {
        next = new URL(href, baseUrl).toString();
      } catch {}
    }
  });
  return next || null;
}

/**
 * 分页抓取栏目列表：沿“下一页”翻页（最多 45 页 / 40 秒），
 * 可用 since/until 过滤日期（YYYY-MM-DD）；遇到整页都早于 since 时自动停止。
 */
async function crawlListPages(startUrl: string, opts: { since?: string; until?: string }): Promise<string | null> {
  const t0 = Date.now();
  let url: string | null = startUrl;
  const visited = new Set<string>();
  const all: Array<{ date: string; title: string; url: string; page: number }> = [];
  const seen = new Set<string>();
  let pages = 0;
  const MAX_PAGES = 45;
  while (url && pages < MAX_PAGES && !visited.has(url) && Date.now() - t0 < 45000) {
    visited.add(url);
    let raw = '';
    try {
      const resp: any = await axios.get(url, {
        timeout: 9000,
        maxRedirects: 5,
        headers: BROWSER_HEADERS,
        maxContentLength: 15 * 1024 * 1024,
        responseType: 'arraybuffer',
      });
      raw = decodeBody(resp);
    } catch (e: any) {
      log(`分页抓取第 ${pages + 1} 页失败: ${e?.message || e}`);
      if (pages === 0) return null;
      break;
    }
    pages++;
    const items = extractDatedItems(raw, url);
    for (const it of items) {
      if (!seen.has(it.url)) {
        seen.add(it.url);
        all.push({ ...it, page: pages });
      }
    }
    const dated = items.filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date));
    if (opts.since && dated.length && dated.every(x => x.date < opts.since!)) break;
    url = findNextPageUrl(raw, url);
    if (url) await new Promise(r => setTimeout(r, 100));
  }
  if (!all.length) return null;
  const inRange = all.filter(
    x => (!opts.since || x.date >= opts.since) && (!opts.until || x.date <= opts.until)
  );
  const rangeText = opts.since || opts.until ? `日期范围 ${opts.since || '最早'} ~ ${opts.until || '最新'} 内共 ${inRange.length} 条` : `共 ${all.length} 条`;
  const lines = inRange.slice(0, 120).map(x => `- ${x.date} | ${x.title.slice(0, 70)} | ${x.url}`);
  let out = `【分页抓取汇总】共抓取 ${pages} 页，${rangeText}：\n${lines.join('\n')}`;
  if (inRange.length > 120) out += `\n…（其余 ${inRange.length - 120} 条略）`;
  log(`分页抓取完成: ${pages} 页, 共 ${all.length} 条, 范围内 ${inRange.length} 条`);
  return clip(out, 8800);
}

/** 常见简→繁字映射：港台/PDF 文档多为繁体，focus 关键词需要同时匹配繁体写法 */
const S2T: Record<string, string> = {};
{
  const pairs = [
    '开開', '报報', '业業', '绩績', '资資', '产產', '债債', '现現', '营營', '净淨',
    '亏虧', '损損', '润潤', '财財', '务務', '审審', '计計', '关關', '联聯', '东東',
    '际際', '发發', '长長', '间間', '时時', '门門', '问問', '题題', '说說', '证證',
    '书書', '额額', '价價', '钱錢', '银銀', '险險', '买買', '卖賣', '费費', '购購',
    '销銷', '员員', '团團', '队隊', '结結', '构構', '变變', '动動', '转轉', '让讓',
    '权權', '义義', '众眾', '优優', '传傳', '统統', '经經', '济濟', '环環', '类類',
    '别別', '无無', '为為', '与與', '这這', '个個', '们們', '来來', '对對', '实實',
    '见見', '观觀', '点點', '线線', '图圖', '标標', '页頁', '数數', '据據', '机機',
    '电電', '脑腦', '网網', '络絡', '软軟', '载載', '体體', '样樣', '专專', '项項',
    '规規', '划劃', '设設', '备備', '厂廠', '场場', '质質', '询詢', '诊診', '疗療',
    '药藥', '师師', '学學', '会會', '内內', '两兩', '广廣', '应應', '总總', '单單',
    '双雙', '选選', '择擇', '运運', '输輸', '车車', '辆輛', '货貨', '贸貿', '区區',
    '园園', '馆館', '讯訊', '账賬', '户戶', '条條', '节節', '录錄', '注註', '释釋',
    '声聲', '资資', '负負', '债債', '权權', '益益', '流流', '量量', '率率', '值值',
  ];
  for (const p of pairs) {
    const s = p[0];
    const t = p[1];
    if (s && t && s !== t && !S2T[s]) S2T[s] = t;
  }
}
function toTraditional(text: string): string {
  return String(text || '')
    .split('')
    .map(ch => S2T[ch] || ch)
    .join('');
}

/** 抓取并解析 PDF：下载后用 pdftotext 提取文本；长文档按 focus 关键词给相关段落 */
async function fetchPdfText(url: string, focus = ''): Promise<string | null> {
  const base = path.join(os.tmpdir(), `hb_pdf_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  try {
    const resp: any = await axios.get(url, {
      timeout: 35000,
      responseType: 'arraybuffer',
      maxContentLength: 60 * 1024 * 1024,
      maxRedirects: 5,
      headers: { ...BROWSER_HEADERS, Accept: 'application/pdf,application/octet-stream,*/*' },
    });
    const buf = Buffer.from(resp.data);
    const ct = String(resp.headers?.['content-type'] || '');
    const isPdf = /pdf/i.test(ct) || buf.slice(0, 5).toString('latin1').startsWith('%PDF');
    if (!isPdf || buf.length < 500) {
      log(`PDF 下载内容不是有效 PDF（content-type=${ct}, ${buf.length} bytes）`);
      return null;
    }
    fs.writeFileSync(base + '.pdf', buf);
    await new Promise<void>((resolve, reject) => {
      execFile('pdftotext', ['-layout', base + '.pdf', base + '.txt'], { timeout: 40000, maxBuffer: 4 * 1024 * 1024 }, err =>
        err ? reject(err) : resolve()
      );
    });
    let text = fs.readFileSync(base + '.txt', 'utf8');
    text = text.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return null;
    log(`PDF 解析成功，正文 ${text.length} 字`);
    if (text.length <= 9000) return `【PDF 正文（共 ${text.length} 字）】:\n${text}`;
    if (focus) {
      const head = clip(text, 3000);
      const focusAlt = toTraditional(focus);
      const sn = extractFocusSnippets(text, focus === focusAlt ? focus : `${focus} ${focusAlt}`, 7000);
      if (sn) return `【PDF 正文(开头)】:\n${head}\n\n【关键词「${focus}」相关段落】:\n${sn}`;
      return `【PDF 正文(开头)】:\n${head}\n\n【提示】PDF 共 ${text.length} 字，未找到与「${focus}」匹配的段落，可换关键词重抓。`;
    }
    return `【PDF 正文(开头)】:\n${clip(text, 7000)}\n\n【提示】PDF 较长（共 ${text.length} 字），仅返回开头部分；如需定位具体条目，请重新调用 fetch_page 并传入 focus 关键词（如 "上市开支"、"broad filter"）。`;
  } catch (e: any) {
    log(`PDF 解析失败: ${String(e?.message || e).slice(0, 100)}`);
    return null;
  } finally {
    for (const ext of ['.pdf', '.txt']) {
      try {
        fs.unlinkSync(base + ext);
      } catch {}
    }
  }
}

/** Firecrawl（火爬）渲染抓取：托管浏览器 + 海外代理，用于直连失败 / JS 壳 / 反爬站点 */
async function firecrawlPageResult(
  url: string,
  focus: string,
  opts: {
    waitFor?: number;
    timeoutMs?: number;
    mobile?: boolean;
    actions?: any[];
    dismissCookies?: boolean;
    headers?: Record<string, string>;
    includeLinks?: boolean;
    maxAgeMs?: number;
  } = {},
): Promise<string | null> {
  if (!firecrawlEnabled()) return null;
  const r = await firecrawlScrape(url, {
    waitFor: opts.waitFor ?? 1500,
    timeoutMs: opts.timeoutMs ?? 25000,
    onlyMainContent: true,
    includeLinks: opts.includeLinks ?? true,
    mobile: opts.mobile,
    actions: opts.actions,
    dismissCookies: opts.dismissCookies,
    headers: opts.headers,
    maxAgeMs: opts.maxAgeMs,
  });
  if (!r) return null;
  const md = r.markdown.trim();
  if (md.length < 40) return null;
  const head = md.slice(0, 400).toLowerCase();
  if (/before you continue to youtube|enable javascript|access denied|just a moment|安全验证|verify you are human/.test(head)) {
    log(`Firecrawl 返回反爬/同意页，视为失败（${md.length} 字）`);
    return null;
  }
  let body = md;
  // 列表/奖牌榜/汇总表页：保留更长内容，避免表格尾部被截断，影响“遍历统计”类题
  const isListPage =
    /wikipedia\.org\/wiki\/(List_of|.+_(medal_)?table)/i.test(url) ||
    /(list_of|medal_table|_table\b|standings|roster|statistics|records)/i.test(url);
  if (focus && md.length > 6000) {
    const terms = focus
      .split(/[\s,，]+/)
      .filter((t) => t.length >= 2)
      .slice(0, 6)
      .map((t) => t.toLowerCase());
    if (terms.length) {
      const paras = md.split(/\n{2,}/);
      const hit = paras.filter((p) => {
        const lp = p.toLowerCase();
        return terms.some((t) => lp.includes(t));
      });
      if (hit.length) {
        const joined = hit.join('\n\n');
        if (joined.length >= 80) body = joined.slice(0, isListPage ? 14000 : 7000);
      }
    }
  }
  body = clip(body, isListPage ? 16000 : 9000);
  let linkSection = '';
  if (r.links?.length) {
    let links = r.links.filter((l) => /^https?:\/\//i.test(l));
    if (/youtube\.com|youtu\.be/i.test(url)) {
      links = links.filter((l) => /\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\//i.test(l));
    }
    links = Array.from(new Set(links)).slice(0, 25);
    if (links.length) linkSection = `\n\n【页面链接（${links.length} 个）】\n${links.join('\n')}`;
  }
  const hasTableHint =
    /^\s*\|[^|]+\|/m.test(md) && (md.match(/^\s*\|/gm) || []).length >= 3
      ? '\n\n（本页含表格；若需要统计、求和、按行列取数，请改用 table:true 重新抓取，只返回表格、更省时更准。）'
      : '';
  return `【Firecrawl 渲染抓取】${r.title ? `标题: ${r.title}\n` : ''}URL: ${r.url}\n\n${body}${linkSection}${hasTableHint}`;
}

function toMobileYoutubeUrl(url: string): string {
  try {
    const u = new URL(url);
    if (/(^|\.)youtube\.com$/i.test(u.hostname)) u.hostname = 'm.youtube.com';
    return u.toString();
  } catch {
    return url;
  }
}

/** 从 Firecrawl 返回的 markdown（可能是 ```json 包裹的 JSON 文本）中解析 JSON */
function parseFcJson(md: string): any | null {
  const s = String(md || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(s);
  } catch {}
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try {
      return JSON.parse(s.slice(i, j + 1));
    } catch {}
  }
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(s.slice(a, b + 1));
    } catch {}
  }
  return null;
}

const INVIDIOUS_HOSTS = ['https://invidious.f5.si'];

/** 经 Firecrawl 访问 Invidious 公开 API（本机直连不可达），返回解析后的 JSON */
async function invidiousFetchJson(pathAndQuery: string): Promise<any | null> {
  if (!firecrawlEnabled()) return null;
  for (const host of INVIDIOUS_HOSTS) {
    const r = await firecrawlScrape(`${host}${pathAndQuery}`, { onlyMainContent: false, timeoutMs: 20000 });
    if (!r) continue;
    const j = parseFcJson(r.markdown);
    if (j) return j;
  }
  return null;
}

/** 解析 YouTube 频道 URL（/@handle、/channel/UC...、/c/、/user/）为 channelId */
async function resolveYoutubeChannelId(rawUrl: string): Promise<{ id: string; label: string } | null> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const mId = u.pathname.match(/^\/channel\/(UC[\w-]{22})/);
  if (mId) return { id: mId[1], label: u.pathname };
  const mHandle = u.pathname.match(/^\/(@[^/]+)/);
  const mCU = u.pathname.match(/^\/(?:c|user)\/([^/]+)/);
  const q = mHandle ? mHandle[1] : mCU ? decodeURIComponent(mCU[1]) : '';
  if (!q) return null;
  const arr = await invidiousFetchJson(`/api/v1/search?q=${encodeURIComponent(q)}&type=channel`);
  const list = Array.isArray(arr) ? arr : Array.isArray(arr?.items) ? arr.items : [];
  const hit = list.find((x: any) => x && /^UC[\w-]{22}$/.test(String(x.authorId || '')));
  if (hit) return { id: String(hit.authorId), label: String(hit.author || q) };
  return null;
}

/**
 * YouTube 频道热门视频：channelId → Invidious /api/v1/channels/ID/videos?sort_by=popular
 * 返回按播放量降序的前 12 条及第 1 名（播放量最高），供领域判断题直接依据。
 */
async function fetchYoutubeChannelPopular(rawUrl: string): Promise<string | null> {
  if (!firecrawlEnabled()) return null;
  const ch = await resolveYoutubeChannelId(rawUrl);
  if (!ch) {
    log('YouTube 频道 ID 解析失败，降级普通抓取');
    return null;
  }
  const data = await invidiousFetchJson(`/api/v1/channels/${ch.id}/videos?sort_by=popular`);
  const vids: any[] = Array.isArray(data?.videos) ? data.videos : [];
  if (!vids.length) return null;
  const seen = new Set<string>();
  const items = vids
    .filter((v) => v && v.videoId && !seen.has(v.videoId) && (seen.add(v.videoId), true))
    .map((v) => ({
      title: String(v.title || '').trim(),
      views: Number(v.viewCount) || 0,
      id: String(v.videoId),
      secs: Number(v.lengthSeconds) || 0,
      date: String(
        v.publishedText || (v.published ? new Date(Number(v.published) * 1000).toISOString().slice(0, 10) : ''),
      ),
      author: String(v.author || ''),
    }))
    .sort((a, b) => b.views - a.views);
  const fmt = (n: number) => n.toLocaleString('en-US');
  const dur = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  const top = items.slice(0, 12);
  const author = items[0].author || ch.label;
  let out = `【YouTube 频道热门视频（按播放量降序）】\n频道：${author}（${ch.id}）\n来源：Invidious 频道热门排序（sort_by=popular，经 Firecrawl 抓取）\n返回 ${items.length} 条，按播放量从高到低前 ${top.length} 条：\n`;
  top.forEach((v, i) => {
    out += `${i + 1}. ${fmt(v.views)} 次观看 | ${dur(v.secs)} | ${v.date ? `${v.date} | ` : ''}${v.title}\n   https://www.youtube.com/watch?v=${v.id}\n`;
  });
  const first = top[0];
  out += `\n【播放量最高】《${first.title}》—— ${fmt(first.views)} 次观看，${dur(first.secs)}，${first.date}。\n（题目问“播放量最高的视频属于什么领域”时，请根据第 1 名的标题/内容判断领域，可参考第 2~5 名辅助确认频道主线。）`;
  log(`频道 ${author} 热门视频 top1: ${first.title.slice(0, 40)} (${first.views})`);
  return out;
}

export const fetchTool: Tool = {
  name: 'fetch_page',
  description:
    '抓取网页内容，返回清洗后的正文；列表/栏目页还会返回带日期的【列表条目】、【翻页链接】和【页面链接】。' +
    '长页面可传 focus 关键词定位相关段落。' +
    '页面结果中的【页面图片】列出图片链接；若图片是折线图/曲线图，用该图片链接调用 fetch_page 并在 focus 中写 chart（或关键词含 曲线/epoch），会做像素级图表解析：识别各颜色曲线的图例名、坐标轴刻度，并逐点给出数值与哪条曲线更高。' +
    '要统计栏目的通知/公告数量（跨多页）时，传 all_pages=true 并配合 since/until（YYYY-MM-DD），工具会沿“下一页”翻页并按日期过滤汇总。' +
    '支持：B站视频（结构化数据）、百度百科（自动走移动版）、微博帖子（weibo.com/detail/...）、' +
    '抖音用户主页（抖音号/简介/作品数）、Dove’s Guide 钟楼查询（自动过反爬）、JSON 接口；' +
    'YouTube 频道链接（/@handle 或 /channel/UC...）会返回按播放量降序的热门视频列表（含每条播放量、时长、链接及【播放量最高】标注）。' +
    '统计/求和/清单题（奥运奖牌、排名、逐年列表）优先传 table:true，只返回页面里的表格数据，省 token、读行列更准。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '完整 URL，必须以 http 或 https 开头' },
      focus: {
        type: 'string',
        description: '可选。长页面（>9000字）时用于定位相关段落的关键词，如 "broad filter"',
      },
      all_pages: {
        type: 'boolean',
        description: '可选。列表/栏目页设为 true 时自动沿“下一页”翻页汇总（最多 45 页），用于统计多页通知数量',
      },
      since: { type: 'string', description: '可选。配合 all_pages 使用，起始日期 YYYY-MM-DD（含）' },
      until: { type: 'string', description: '可选。配合 all_pages 使用，截止日期 YYYY-MM-DD（含）' },
      table: {
        type: 'boolean',
        description: '可选。设为 true 时只提取页面的 Markdown 表格数据（奖牌榜/清单/排名表等），返回紧凑表格，适合统计求和、逐年逐国逐项填表类题目',
      },
    },
    required: ['url'],
  },
  execute: async (args) => {
    const url = String(args.url || '').trim();
    const focus = String(args.focus || '').trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      return `抓取失败: URL 格式错误 (${url})，必须以 http 或 https 开头。`;
    }

    // 0.5 表格提取模式：奖牌榜/清单/排名等表格类页面，只取表格，token 更省、不易读错行列
    const wantTable = args.table === true || args.table === 'true' || args.table === 1;
    if (wantTable) {
      if (firecrawlEnabled()) {
        const t = await firecrawlScrape(url, {
          waitFor: 0,
          timeoutMs: 25000,
          onlyMainContent: true,
          includeLinks: false,
        });
        if (t && t.markdown.trim().length >= 40) {
          const tables = extractMarkdownTables(t.markdown);
          if (tables.length >= 3) {
            log(`表格提取成功，${tables.length} 字`);
            return `【表格数据】URL: ${url}\n\n${clip(tables, 16000)}`;
          }
        }
      }
      log('table=true 未提取到表格，降级普通抓取');
    }

    // 0. 分页汇总模式：统计多页列表数量
    const allPages = args.all_pages === true || args.all_pages === 'true' || args.all_pages === 1;
    const since = String(args.since || '').trim();
    const until = String(args.until || '').trim();
    if (allPages || (since && until)) {
      const crawled = await crawlListPages(url, { since, until });
      if (crawled) return crawled;
      log('分页汇总未取到条目，降级普通抓取');
    }

    // 0.2 PDF 文档：下载后用 pdftotext 提取文本
    if (/\.pdf(\?|#|$)/i.test(url)) {
      const pdf = await fetchPdfText(url, focus);
      if (pdf) return pdf;
      log('PDF 解析未命中，降级普通抓取');
    }

    // 1. 图片 / 预检资源
    const looksImage = /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(url);
    const isPrecheckResource = !looksImage && (url.includes('oss-cn-heyuan.aliyuncs.com') || url.includes('harness-bench'));
    if (looksImage) {
      let referer = 'https://weibo.com/';
      try {
        const h = new URL(url).hostname;
        if (!/sinaimg\.cn|weibo\./i.test(h)) referer = new URL(url).origin + '/';
      } catch {}
      // 折线图/曲线图：优先做像素级曲线解析（识别图例、刻度、逐点比较两条曲线高低）
      const chartWanted =
        /(chart|plot|curve|graph|line[\s_-]?chart|epoch|折线|曲线|图表|对比图|比较图)/i.test(`${focus} ${url}`) ||
        /(chart|plot|curve|compare|comparison|acc|figure|fig\d)/i.test(url);
      if (chartWanted && !/sinaimg\.cn|weibo\./i.test(url)) {
        const chartText = await chartRead(url, referer);
        if (chartText && chartText.startsWith('【折线图解析】')) {
          const ocrText = await ocrImage(url, referer);
          return ocrText ? `${chartText}\n\n【图片 OCR 文字】:\n${ocrText.slice(0, 800)}` : chartText;
        }
      }
      const ocrText = await ocrImage(url, referer);
      if (ocrText) return `【图片 OCR 文字（共 ${ocrText.split('\n').length} 行）】:\n${ocrText}`;
      // 骰子计数（dice_count 内部有形状校验，只有确实像骰子时才返回，不会把普通图片误报）
      const diceText = await diceCount(url, referer);
      if (diceText) return diceText;
      return '【图片】未识别到可读文字。请不要重复抓取同一张图片 URL（附件签名约 4 分钟过期，重抓只会失败）；请结合题面文字线索用 web_search 搜索识别图中对象（雕塑/画作/地图/人物等），并给出最可能的答案。';
    }
    if (isPrecheckResource) {
      try {
        const resp = await axios.get(url, {
          timeout: 4000,
          responseType: 'text',
          maxContentLength: 5 * 1024 * 1024,
          headers: { 'User-Agent': UA },
        });
        return `【资源内容】:\n${String(resp.data).slice(0, 2000)}`;
      } catch (e: any) {
        return `预检资源抓取失败: ${e?.message || e}`;
      }
    }

    // 1.8 YouTube：频道页 → Firecrawl+Invidious 热门排序（含播放量）；其他页面 → Firecrawl 移动版渲染 → RSSHub 镜像
    if (/youtube\.com|youtu\.be/i.test(url)) {
      const isChannelPage =
        /youtube\.com\/(?:@[^/]+|channel\/UC[\w-]{22}|c\/[^/]+|user\/[^/]+)(?:\/(?:videos|shorts|streams|featured|about|playlists))?\/?(?:\?.*)?$/i.test(
          url,
        ) && !/\/(?:watch|playlist|results|search)\b/i.test(url);
      if (firecrawlEnabled() && isChannelPage) {
        const fcCh = await fetchYoutubeChannelPopular(url);
        if (fcCh) return fcCh;
        log('Firecrawl+Invidious 频道热门未命中，改用移动版渲染抓取');
      }
      if (firecrawlEnabled()) {
        const fcYt = await firecrawlPageResult(toMobileYoutubeUrl(url), focus, {
          waitFor: 2500,
          timeoutMs: 28000,
          mobile: true,
        });
        if (fcYt) return fcYt;
        log('Firecrawl YouTube 未命中，改用 RSSHub 镜像');
      }
      const yt = await fetchYoutube(url);
      if (yt) return yt;
      log('YouTube 镜像未命中，降级通用抓取');
    }

    // 2. B站视频：走官方接口，拿结构化数据
    if (/bilibili\.com|b23\.tv|bili2233\.cn/i.test(url)) {
      const bili = await fetchBilibili(url);
      if (bili) return bili;
      log('B站接口未命中，降级通用抓取');
    }

    // 3. 百度百科：桌面页有验证码，走移动版
    if (/baike\.baidu\.com/i.test(url)) {
      const bk = await fetchBaike(url);
      if (bk) return bk;
      log('百科移动版未命中，降级通用抓取');
    }

    // 4. 微博帖子：移动端 statuses/show 接口
    if (/(^|\.)weibo\.(com|cn)$/i.test((() => { try { return new URL(url).hostname; } catch { return ''; } })())) {
      const wb = await fetchWeibo(url);
      if (wb) return wb;
      log('微博接口未命中，降级通用抓取');
    }

    // 4.5 Dove's Guide：自动完成 429 反爬验证
    if (/(^|\.)dove\.cccbr\.org\.uk$/i.test((() => { try { return new URL(url).hostname; } catch { return ''; } })())) {
      const dv = await fetchDove(url, focus);
      if (dv) return dv;
      log('Dove 适配未命中，降级通用抓取');
    }

    // 4.6 抖音用户主页：走 iesdouyin 接口
    if (/douyin\.com/i.test(url)) {
      const dy = await fetchDouyin(url);
      if (dy) return dy;
      log('抖音接口未命中，降级通用抓取');
    }

    const host = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();

    // 4.9 海外大站直连必超时（白等 6-9 秒），或同 host 近期直连失败过：优先 Firecrawl 抓取
    const preferFirecrawl =
      firecrawlEnabled() &&
      (/(^|\.)(wikipedia\.org|wikimedia\.org)$/i.test(host) || (directFailHosts.get(host) || 0) > Date.now());
    if (preferFirecrawl) {
      log(`优先 Firecrawl 抓取: ${host}${focus ? ` focus=${focus}` : ''}`);
      // 并发抓取时 Firecrawl 偶发 408 超时，重试一次；不取 links 以减小返回/处理时间
      for (let i = 0; i < 2; i++) {
        const fcRes = await firecrawlPageResult(url, focus, {
          waitFor: 0,
          timeoutMs: 22000,
          includeLinks: false,
        });
        if (fcRes) return fcRes;
      }
      log('优先 Firecrawl 未命中，回退直连');
    }

    // 5. 通用网页：直连 axios + cheerio（Chrome UA 被 403 时换 Firefox UA 重试）
    try {
      log(`直连抓取: ${url}`);
      let resp: any;
      try {
        resp = await axios.get(url, {
          timeout: 6500,
          maxRedirects: 5,
          headers: BROWSER_HEADERS,
          maxContentLength: 15 * 1024 * 1024,
          responseType: 'arraybuffer',
        });
      } catch (firstErr: any) {
        const st = firstErr?.response?.status;
        if (st === 403 || st === 412 || st === 503) {
          log(`Chrome UA 被 ${st}，换 Firefox UA 重试`);
          resp = await axios.get(url, {
            timeout: 6500,
            maxRedirects: 5,
            headers: {
              'User-Agent': FIREFOX_UA,
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            },
            maxContentLength: 15 * 1024 * 1024,
            responseType: 'arraybuffer',
          });
        } else {
          throw firstErr;
        }
      }

      const raw = decodeBody(resp);
      const contentType = String(resp.headers?.['content-type'] || '');
      if (/json/i.test(contentType) || /^\s*[\[{]/.test(raw)) {
        log(`直连返回 JSON，${raw.length} 字符`);
        return `【接口返回】:\n${clip(raw, 8000)}`;
      }

      const page = analyzeHtml(raw, url);
      const result = composePageResult(page, url, focus);
      if (page.text.length >= 60 || page.listItems.length > 0 || page.links.length > 0) {
        log(`直连成功，正文 ${page.text.length} 字，列表 ${page.listItems.length} 条，链接 ${page.links.length} 个`);
        return result;
      }
      log(`直连内容过短(${page.text.length} 字)`);
      if (firecrawlEnabled()) {
        log('直连内容过短，尝试 Firecrawl 渲染抓取');
        const fcRes = await firecrawlPageResult(url, focus, { waitFor: 1500, timeoutMs: 25000 });
        if (fcRes) return fcRes;
      }
      return `网页抓取失败: ${url} 返回内容过短（${page.text.length} 字），该页面可能是 JS 渲染或有反爬限制。建议改用 web_search 摘要或换其他来源。`;
    } catch (e: any) {
      const status = e?.response?.status ? `HTTP ${e.response.status}` : e?.code || '';
      log(`直连失败: ${host} ${status || e?.message || e}`);
      if (host) directFailHosts.set(host, Date.now() + 10 * 60 * 1000);
      if (firecrawlEnabled()) {
        log('直连失败，尝试 Firecrawl 渲染抓取');
        const fcRes = await firecrawlPageResult(url, focus, { waitFor: 1500, timeoutMs: 25000 });
        if (fcRes) return fcRes;
      }
      let antiCrawlHint = '';
      if (/zhihu\.com|douyin\.com|xiaohongshu\.com|jd\.com|taobao\.com|dove\.cccbr|youtube\.com/i.test(url)) {
        antiCrawlHint = '（该站点直连被反爬/需登录/不可达，请勿重复抓取同一域名，改用 web_search 摘要或其他来源交叉验证）';
      } else if (e?.response?.status === 403) {
        antiCrawlHint = '（目标站点返回 403，可能限制直连，请改用 web_search 摘要或其他来源）';
      }
      return `网页抓取失败: ${url} ${status ? `(${status}) ` : ''}${String(e?.message || e).slice(0, 120)}${antiCrawlHint}`;
    }
  },
};
