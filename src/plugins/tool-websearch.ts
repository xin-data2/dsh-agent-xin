import { tavily } from '@tavily/core';
import axios, { AxiosInstance } from 'axios';
import * as cheerio from 'cheerio';
import { Tool } from '../core/types';
import { firecrawlEnabled, firecrawlSearch, firecrawlScrape } from './firecrawl';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MUA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

/** 平台名 -> 站内搜索域名 */
const PLATFORM_SITE: Record<string, string> = {
  知乎: 'zhihu.com',
  B站: 'bilibili.com',
  哔哩哔哩: 'bilibili.com',
  bilibili: 'bilibili.com',
  抖音: 'douyin.com',
  京东: 'jd.com',
  微博: 'weibo.com',
  小红书: 'xiaohongshu.com',
  快手: 'kuaishou.com',
  淘宝: 'taobao.com',
};

interface SearchItem {
  title: string;
  url: string;
  snippet: string;
  extra?: string;
}

let tavilyBroken = false;
let baiduBlockedUntil = 0;
let baiduLastRequestAt = 0;
let so360Blocked = false;

function log(msg: string) {
  console.error(`🔎 [web_search] ${msg}`);
}

function stripHtml(s: string): string {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePlatform(input: string): string {
  const p = String(input || '').trim();
  if (!p) return '';
  if (p === 'bilibili' || p === '哔哩哔哩' || p.toLowerCase() === 'b站') return 'B站';
  return p;
}

/** 带 cookie 的 axios 实例（百度 / 360 都需要先访问首页拿 cookie） */
function createCookieClient(baseURL: string): AxiosInstance {
  const jar: Record<string, string> = {};
  const client = axios.create({
    baseURL,
    timeout: 12000,
    validateStatus: () => true,
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  client.interceptors.request.use(cfg => {
    const cookie = Object.entries(jar)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookie) cfg.headers = { ...(cfg.headers as any), Cookie: cookie };
    return cfg;
  });
  client.interceptors.response.use(resp => {
    const setCookie: any = resp.headers?.['set-cookie'];
    const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
    for (const sc of list) {
      const kv = String(sc).split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) jar[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return resp;
  });
  return client;
}

let baiduClient: AxiosInstance | null = null;
let baiduQueue: Promise<any> = Promise.resolve();
/** 百度请求串行化（并行工具调用时避免瞬时并发触发验证码） */
function enqueueBaidu<T>(task: () => Promise<T>): Promise<T> {
  const run = baiduQueue.then(async () => {
    const wait = Math.max(0, 3000 - (Date.now() - baiduLastRequestAt));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    baiduLastRequestAt = Date.now();
    return task();
  });
  baiduQueue = run.then(() => undefined, () => undefined);
  return run;
}
async function getBaiduClient(): Promise<AxiosInstance> {
  if (!baiduClient) {
    baiduClient = createCookieClient('https://www.baidu.com');
    try {
      await baiduClient.get('/');
    } catch (e: any) {
      log(`百度首页初始化失败: ${String(e?.message || e).slice(0, 80)}`);
    }
  }
  return baiduClient;
}

function formatItems(query: string, platform: string, provider: string, items: SearchItem[]): string {
  let out = `【搜索结果】: ${query}${platform ? `（平台: ${platform}）` : ''}\n来源: ${provider}\n\n`;
  items.forEach((item, i) => {
    out += `${i + 1}. ${item.title}\n   URL: ${item.url}\n   摘要: ${item.snippet.slice(0, 320)}\n`;
    if (item.extra) out += `   ${item.extra}\n`;
    out += '\n';
  });
  return out.trim();
}

/** 把查询里的 site:xxx 去掉（百度对 site: 会直接弹验证码），平台限定改为补充域名关键词 */
function buildQuery(rawQuery: string, platform: string): string {
  let q = rawQuery.replace(/\bsite:\S+/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!q) q = rawQuery;
  const site = platform ? PLATFORM_SITE[platform] : '';
  if (site) {
    const domainToken = site.replace(/^www\./, '');
    const brand = domainToken.split('.')[0];
    if (!new RegExp(site.replace(/\./g, '\\.'), 'i').test(q) && !q.toLowerCase().includes(brand)) {
      q = `${q} ${domainToken}`;
    }
  }
  return q;
}

/** B站搜索：优先直连官方搜索接口，拿到标题/UP主/播放量等结构化数据 */
async function bilibiliSearch(keyword: string, maxResults = 8): Promise<SearchItem[] | null> {
  try {
    const http = axios.create({
      timeout: 8000,
      validateStatus: () => true,
      headers: { 'User-Agent': UA },
    });
    const home = await http.get('https://www.bilibili.com/');
    const setCookie = home.headers['set-cookie'];
    const cookie = Array.isArray(setCookie)
      ? setCookie.map(c => String(c).split(';')[0]).join('; ')
      : '';

    const resp = await http.get('https://api.bilibili.com/x/web-interface/search/type', {
      params: { search_type: 'video', keyword, page: 1 },
      headers: { Referer: 'https://search.bilibili.com/', Cookie: cookie },
    });
    const body: any = resp.data;
    if (!body || body.code !== 0 || !Array.isArray(body.data?.result)) {
      log(`B站接口返回异常 code=${body?.code} message=${body?.message}`);
      return null;
    }

    const items: SearchItem[] = body.data.result.slice(0, maxResults).map((r: any) => ({
      title: stripHtml(r.title),
      url: `https://www.bilibili.com/video/${r.bvid}`,
      snippet: stripHtml(r.description).slice(0, 200) || stripHtml(r.tag),
      extra: `UP主: ${r.author} | 播放: ${r.play} | 弹幕: ${r.danmaku} | 时长: ${r.duration}`,
    }));
    log(`B站接口返回 ${items.length} 条结果`);
    return items.length > 0 ? items : null;
  } catch (e: any) {
    log(`B站接口失败: ${e?.message || e}`);
    return null;
  }
}

/** Dove's Guide 站内搜索（英文查询很少被中文搜索引擎收录，直接查官网） */
async function doveSearch(rawQuery: string, maxResults = 6): Promise<SearchItem[] | null> {
  const text = rawQuery
    .replace(/dove['’]?s?\s*guide(\s+for\s+church\s+bell\s+ringers)?/gi, ' ')
    .replace(/church\s+bell\s+ringers?/gi, ' ')
    .replace(/dove\.cccbr\.org\.uk|dove/gi, ' ')
    .replace(/\b(bells?|tower|towers|ringers?|search|find|the|of|for|and|in|at|on)\b/gi, ' ')
    .replace(/[^\w\s\-']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = text.split(' ').filter(Boolean).slice(0, 2).join(' ');
  const term = words || 'Arundel Castle';
  try {
    const jar: Record<string, string> = {};
    const client = axios.create({
      timeout: 12000,
      validateStatus: () => true,
      responseType: 'text',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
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
    const url = `https://dove.cccbr.org.uk/towers?text=${encodeURIComponent(term)}`;
    let resp = await client.get(url);
    if (resp.status === 429 || String(resp.data || '').includes('Press button to continue')) {
      resp = await client.get(`${url}&ring_type=all&bells=all&verified=Continue`, { headers: { Referer: url } });
    }
    const html = String(resp.data || '');
    if (resp.status !== 200 || html.includes('Press button to continue')) return null;
    const $ = cheerio.load(html);
    const items: SearchItem[] = [];
    const seen = new Set<string>();
    $('a[href*="/tower/"]').each((_i, el) => {
      if (items.length >= maxResults) return;
      const a = $(el);
      const href = String(a.attr('href') || '');
      const idm = href.match(/\/tower\/(\d+)/);
      if (!idm) return;
      const title = a.text().replace(/\s+/g, ' ').trim();
      if (!title) return;
      const full = `https://dove.cccbr.org.uk/tower/${idm[1]}`;
      if (seen.has(full)) return;
      seen.add(full);
      const rowText = a.closest('tr').text().replace(/\s+/g, ' ').trim();
      items.push({
        title: `Dove's Guide: ${title}`,
        url: full,
        snippet: stripHtml(rowText).slice(0, 220),
      });
    });
    log(`Dove 站内搜索「${term}」返回 ${items.length} 条结果`);
    return items.length ? items : null;
  } catch (e: any) {
    log(`Dove 站内搜索失败: ${e?.message || e}`);
    return null;
  }
}

/** ---------- 微博站内搜索（访客 cookie + ajax/statuses/search，可定位榜单帖子） ---------- */
const WEIBO_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const weiboJar: Record<string, string> = {};
let weiboJarReady = false;

function mergeWeiboCookies(sc: any) {
  const list = Array.isArray(sc) ? sc : sc ? [sc] : [];
  for (const x of list) {
    const kv = String(x).split(';')[0];
    const i = kv.indexOf('=');
    if (i > 0) weiboJar[kv.slice(0, i)] = kv.slice(i + 1);
  }
}
function weiboCookieHeader(): string {
  return Object.entries(weiboJar).map(([k, v]) => `${k}=${v}`).join('; ');
}
async function ensureWeiboJar(): Promise<boolean> {
  if (weiboJarReady && (weiboJar.SUB || weiboJar.SUBP)) return true;
  try {
    const cli = axios.create({ timeout: 10000, validateStatus: () => true, responseType: 'text' });
    const base = { 'User-Agent': WEIBO_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' };
    const enter = await cli.get('https://passport.weibo.com/visitor/visitor', {
      params: { entry: 'miniblog', a: 'enter', url: 'https://m.weibo.cn/', domain: '.weibo.com', ua: 'iphone' },
      headers: base,
    });
    mergeWeiboCookies(enter.headers['set-cookie']);
    const gen = await cli.post(
      'https://passport.weibo.com/visitor/genvisitor',
      'cb=gen_callback&fp={}',
      { headers: { ...base, 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'https://passport.weibo.com/visitor/visitor' } }
    );
    mergeWeiboCookies(gen.headers['set-cookie']);
    const tid = (String(gen.data || '').match(/"tid":"([^"]+)"/) || [])[1];
    if (!tid) return false;
    const inc = await cli.get('https://passport.weibo.com/visitor/visitor', {
      params: { a: 'incarnate', t: tid, w: '2', c: '095', gc: '', cb: 'cross_domain', from: 'weibo', _rand: Math.random() },
      headers: { ...base, Referer: 'https://passport.weibo.com/visitor/visitor' },
    });
    mergeWeiboCookies(inc.headers['set-cookie']);
    try {
      const j = JSON.parse(String(inc.data || '').match(/\{.*\}/s)?.[0] || '{}');
      if (j?.data?.sub) weiboJar.SUB = j.data.sub;
      if (j?.data?.subp) weiboJar.SUBP = j.data.subp;
    } catch {}
    weiboJarReady = Object.keys(weiboJar).length > 0;
    return weiboJarReady;
  } catch (e: any) {
    log(`微博访客 cookie 获取失败: ${String(e?.message || e).slice(0, 80)}`);
    return false;
  }
}

function weiboStripHtml(s: string): string {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function weiboPics(s: any): string[] {
  const urls: string[] = [];
  for (const p of s?.pics || []) {
    const u = p?.large?.url || p?.original?.url || p?.url || '';
    if (/^https?:\/\//.test(u) && !urls.includes(u)) urls.push(u);
  }
  if (!urls.length && s?.pic_infos) {
    for (const k of Object.keys(s.pic_infos)) {
      const pi: any = s.pic_infos[k];
      const u = pi?.largest?.url || pi?.original?.url || pi?.bmiddle?.url || '';
      if (/^https?:\/\//.test(u) && !urls.includes(u)) urls.push(u);
    }
  }
  return urls;
}

async function weiboSearchOnce(q: string): Promise<any[]> {
  try {
    const r = await axios.get('https://weibo.com/ajax/statuses/search', {
      params: { q, page: 1 },
      timeout: 12000,
      responseType: 'text',
      validateStatus: () => true,
      headers: {
        'User-Agent': WEIBO_UA,
        Referer: 'https://weibo.com/',
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/plain, */*',
        Cookie: weiboCookieHeader(),
      },
    });
    let j: any;
    try {
      j = JSON.parse(String(r.data || ''));
    } catch {
      return [];
    }
    const sts = j?.statuses || j?.data?.statuses || [];
    return Array.isArray(sts) ? sts : [];
  } catch (e: any) {
    log(`微博搜索「${q}」失败: ${String(e?.message || e).slice(0, 80)}`);
    return [];
  }
}

async function weiboShow(id: string): Promise<any | null> {
  try {
    const r = await axios.get('https://weibo.com/ajax/statuses/show', {
      params: { id },
      timeout: 10000,
      responseType: 'text',
      validateStatus: () => true,
      headers: {
        'User-Agent': WEIBO_UA,
        Referer: 'https://weibo.com/',
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/plain, */*',
        Cookie: weiboCookieHeader(),
      },
    });
    try {
      return JSON.parse(String(r.data || ''));
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

function weiboMonthFromQuery(q: string): { year: number; month: number } | null {
  const ym = q.match(/(20\d\d)\s*年\s*(\d{1,2})\s*月/);
  if (ym) return { year: Number(ym[1]), month: Number(ym[2]) };
  const m = q.match(/(\d{1,2})\s*月/);
  if (m) {
    const month = Number(m[1]);
    if (month >= 1 && month <= 12) return { year: new Date().getFullYear(), month };
  }
  return null;
}

const WB_MONTHS: Record<string, number> = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
};

/** 微博 created_at 形如 "Tue Dec 01 17:30:00 +0800 2026"（Date.parse 不一定认，手动解析） */
function parseWeiboDate(s: any): { y: number; m: number } | null {
  const m = String(s?.created_at || '').match(/([A-Z][a-z]{2}) (\d{1,2}) \d{2}:\d{2}:\d{2} \+\d{4} (\d{4})/);
  if (!m) return null;
  const mo = WB_MONTHS[m[1]];
  if (!mo) return null;
  return { y: Number(m[3]), m: mo };
}

/**
 * 榜单帖相关度打分：无关热点返回 -1。
 * 要求：文本含“互动榜/榜单/月榜/名单”且（博主名或文本）命中实体词；
 * 再按“发布月份是否是目标月/次月”“是否明确写了目标月份”加分。
 */
function weiboBoardScore(s: any, cores: string[], month: { year: number; month: number } | null): number {
  const text = weiboStripHtml(s?.text || '');
  const uname = String(s?.user?.screen_name || '');
  if (!/互动榜|互动榜单|榜单|月榜|名单|榜/.test(text)) return -1;
  const userHit = cores.some(c => c && uname.includes(c));
  const textHit = cores.some(c => c && text.includes(c));
  if (cores.length && !userHit && !textHit) return -1;
  let score = 0;
  if (userHit) score += 3;
  if (textHit) score += 1;
  if (/互动榜|互动榜单|月榜|榜单/.test(text)) score += 2;
  const d = parseWeiboDate(s);
  if (month && d) {
    const pm = d.y * 12 + (d.m - 1);
    const tm = month.year * 12 + (month.month - 1);
    const diff = pm - tm;
    if (diff === 1) score += 6;
    else if (diff === 0) score += 4;
    else if (diff === 2) score += 1;
    else if (diff < 0 || diff > 3) score -= 5;
    // 只有“11月互动榜/9月互动榜单”这种紧邻写法才算明确指当月榜；“11月的互动榜礼品”不算
    if (new RegExp(`(^|[^0-9])${month.month}\\s*月\\s*(互动|榜单|月榜|名单|粉丝)`).test(text)) score += 5;
    else if (new RegExp(`(^|[^0-9])${month.month}\\s*月`).test(text)) score += 1;
    if (new RegExp(`(^|[^0-9])${month.month}\\s*月\\s*互动.{0,4}(榜|名单)`).test(text)) score += 3;
  }
  return score;
}

async function weiboSearch(rawQuery: string, maxResults = 6): Promise<SearchItem[] | null> {
  if (!(await ensureWeiboJar())) return null;
  const base = rawQuery.replace(/site:weibo\.com/gi, '').replace(/微博|weibo/gi, ' ').replace(/\s+/g, ' ').trim() || rawQuery;
  const month = weiboMonthFromQuery(base);
  // 实体词：去掉“粉丝/博主/年份/月份/互动榜”等修饰后的首个词
  const cleaned = base
    .replace(/粉丝|博主|大[Vv]|20\d\d\s*年?|\d{1,2}\s*月|互动榜|互动榜单|互动|榜单|月榜|排行榜|名单/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const entityRaw = (cleaned.split(' ')[0] || base.split(' ')[0] || '').trim();
  const cnRun = (entityRaw.match(/[\u4e00-\u9fa5]+/g) || []).sort((a, b) => b.length - a.length)[0] || '';
  const cnShort = cnRun.slice(0, 2);
  const hasLatin = /[A-Za-z]/.test(entityRaw);
  // 搜索用实体词：含拉丁字母的品牌（BILE比乐宠食）取中文短词（比乐）才搜得准
  const entities = [...new Set([hasLatin ? cnShort : entityRaw, cnRun, entityRaw].filter(x => x && x.length >= 2))];
  const cores = [...new Set([entityRaw, cnRun, cnShort, ...entities].filter(x => x && x.length >= 2))];
  // 候选查询：「短实体 + 月份 + 互动榜」最准（实测“比乐 9月互动榜”“王者世界包打听 11月互动榜”）
  const cands: string[] = [];
  const add = (q: string) => {
    const t = q.replace(/\s+/g, ' ').trim();
    if (t && !cands.includes(t)) cands.push(t);
  };
  if (month) {
    for (const e of entities) {
      add(`${e} ${month.month}月互动榜`);
      add(`${e} ${month.month}月互动`);
    }
    for (const e of entities) add(`${e} 互动榜`);
  } else {
    for (const e of entities) add(`${e} 互动榜`);
    add(cleaned);
  }
  add(base);

  const byId = new Map<string, any>();
  const scores = new Map<string, number>();
  let best = -1;
  let uid = '';
  let strongHit = false;
  const isStrong = (s: any): boolean => {
    if (!month) return false;
    const text = weiboStripHtml(s?.text || '');
    const d = parseWeiboDate(s);
    if (!d) return false;
    const diff = d.y * 12 + (d.m - 1) - (month.year * 12 + (month.month - 1));
    return (
      diff >= 0 &&
      diff <= 2 &&
      new RegExp(`(^|[^0-9])${month.month}\\s*月\\s*(互动|榜单|月榜|名单|粉丝)`).test(text)
    );
  };

  for (const q of cands.slice(0, 5)) {
    const sts = await weiboSearchOnce(q);
    for (const s of sts) {
      const id = String(s.idstr || s.id || '');
      if (!id) continue;
      const sc = weiboBoardScore(s, cores, month);
      if (sc < 0) continue;
      if (!byId.has(id)) {
        byId.set(id, s);
        scores.set(id, sc);
      }
      if (sc > best) {
        best = sc;
        uid = String(s.user?.idstr || s.user?.id || uid);
      }
      if (isStrong(s)) strongHit = true;
    }
    if (strongHit || best >= 12) break;
    await new Promise(r => setTimeout(r, 300));
  }

  // 图片墙兜底：目标博主当月榜单帖可能未被站内搜索索引（如 2026-12-01 发的 11 月榜）
  if (month && !strongHit && uid) {
    try {
      const r = await axios.get('https://weibo.com/ajax/profile/getImageWall', {
        params: { uid, page: 1 },
        timeout: 12000,
        responseType: 'text',
        validateStatus: () => true,
        headers: {
          'User-Agent': WEIBO_UA,
          Referer: `https://weibo.com/u/${uid}`,
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json, text/plain, */*',
          Cookie: weiboCookieHeader(),
        },
      });
      const wj = JSON.parse(String(r.data || '{}'));
      const list: any[] = wj?.data?.list || [];
      const mids: string[] = [];
      for (const it of list) {
        const mid = String(it.mid || '');
        if (mid && !mids.includes(mid) && !byId.has(mid)) mids.push(mid);
      }
      const tm = month.year * 12 + (month.month - 1);
      let fetched = 0;
      for (const mid of mids) {
        if (fetched >= 22) break;
        fetched++;
        const s = await weiboShow(mid);
        if (!s) continue;
        const d = parseWeiboDate(s);
        if (d) {
          const pm = d.y * 12 + (d.m - 1);
          // 榜单一般在次月月初发布：目标月之前（更早）的帖子直接停止扫描
          if (pm > tm + 1) continue;
          if (pm < tm) break;
        }
        const sc = weiboBoardScore(s, cores, month);
        if (sc < 0) continue;
        byId.set(mid, s);
        scores.set(mid, sc);
        if (sc > best) best = sc;
        if (isStrong(s)) strongHit = true;
      }
    } catch (e: any) {
      log(`微博图片墙兜底失败: ${String(e?.message || e).slice(0, 60)}`);
    }
  }

  const items: SearchItem[] = [];
  const all = [...byId.values()];
  const ymOf = (s: any): number => {
    const d = parseWeiboDate(s);
    return d ? d.y * 100 + d.m : 0;
  };
  all.sort((a, b) => {
    const sa = scores.get(String(a.idstr || a.id)) ?? 0;
    const sb = scores.get(String(b.idstr || b.id)) ?? 0;
    if (sb !== sa) return sb - sa;
    return ymOf(b) - ymOf(a);
  });
  for (const s of all) {
    if (items.length >= maxResults) break;
    const text = weiboStripHtml(s.text);
    const id = String(s.idstr || s.id || '');
    const mblogid = String(s.mblogid || '');
    const uid2 = String(s.user?.idstr || s.user?.id || '');
    const url = mblogid && uid2 ? `https://weibo.com/${uid2}/${mblogid}` : `https://weibo.com/detail/${id}`;
    const pics = weiboPics(s);
    const date = String(s.created_at || '').slice(0, 24);
    const dm = parseWeiboDate(s);
    items.push({
      title: `${text.slice(0, 60) || '(微博)'}`,
      url,
      snippet: `${text.slice(0, 300)}${pics.length ? ` ［含 ${pics.length} 张图片］` : ''}`,
      extra: `博主: ${s.user?.screen_name || '未知'} | 时间: ${dm ? `${dm.y}年${dm.m}月` : date}${pics.length ? ` | 图片: ${pics.slice(0, 2).join(' ')}` : ''}`,
    });
  }
  log(`微博搜索返回 ${items.length} 条结果（最高分 ${best}${strongHit ? '，命中目标月' : ''}）`);
  return items.length ? items : null;
}

/** Tavily（配额用完会自动停用，避免每次都白等一次失败） */
async function tavilySearch(query: string): Promise<SearchItem[] | null> {
  const key = process.env.TAVILY_API_KEY;
  if (!key || tavilyBroken) return null;
  try {
    const client = tavily({ apiKey: key });
    const resp: any = await client.search(query, {
      searchDepth: 'basic',
      maxResults: 8,
      includeAnswer: false,
    });
    const items: SearchItem[] = (resp?.results || []).map((r: any) => ({
      title: String(r.title || ''),
      url: String(r.url || ''),
      snippet: String(r.content || ''),
    }));
    log(`Tavily 返回 ${items.length} 条结果`);
    return items.length > 0 ? items : null;
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (/usage limit|exceeds your plan|quota/i.test(msg)) {
      tavilyBroken = true;
      log(`Tavily 配额已用尽，本次进程内改用其他搜索源: ${msg.slice(0, 80)}`);
    } else {
      log(`Tavily 失败: ${msg.slice(0, 120)}`);
    }
    return null;
  }
}

/**
 * 是否优先走 Firecrawl（海外托管搜索）：
 *  - 知乎/抖音/YouTube/小红书等本机直连被 403/JS 壳/超时拦截的平台；
 *  - 查询里带外网站点限定或英文为主的查询（外网准确率远高于国内引擎）。
 * 其余中文查询仍先走 360/百度/头条，失败后再由 Firecrawl 兜底。
 */
function shouldPreferFirecrawl(rawQuery: string, platform: string): boolean {
  if (/^youtube$/i.test(platform)) return true;
  if (/(youtube\.com|youtu\.be|twitter\.com|x\.com|wikipedia\.org|reddit\.com|github\.com)/i.test(rawQuery)) return true;
  // 纯英文/拉丁字母查询：国内引擎分词差，Firecrawl（Google 系）明显更好
  if (!/[\u4e00-\u9fff]/.test(rawQuery) && /[a-zA-Z]{3,}/.test(rawQuery)) return true;
  return false;
}

/** 平台限定查询改写为 site: 形式（Firecrawl/Google 对 “关键词 + 域名文本” 返回首页噪声） */
function buildFcQuery(rawQuery: string, platform: string, fallbackQuery: string): string {
  const domain = platform && PLATFORM_SITE[platform] ? PLATFORM_SITE[platform] : '';
  if (!domain) return fallbackQuery;
  const cleaned =
    rawQuery
      .replace(new RegExp(`\\b${domain.replace(/\./g, '\\.')}\\b`, 'gi'), ' ')
      .replace(/\s+/g, ' ')
      .trim() || rawQuery;
  return /site:/i.test(cleaned) ? cleaned : `site:${domain} ${cleaned}`;
}

/** 把 Firecrawl 搜索结果转成统一的 SearchItem，保持与 formatItems 一致的输出格式 */
function fcToSearchItems(items: Array<{ title: string; url: string; description: string }>): SearchItem[] {
  return items.map((it) => ({
    title: it.title || it.url,
    url: it.url,
    snippet: it.description || '',
  }));
}

/** 长查询精简：去掉“教授/博士/会议室/通知”等泛词与纯数字，保留人名/机构名等核心词（百度对长查询常只回 1 条） */
function shortenQuery(q: string): string | null {
  const STOP =
    /^(教授|博士|老师|先生|女士|专家|研究员|会议室|学科楼|校区|报告厅|学术报告|学术讲座|报告|讲座|通知|公告|论文|文章|发表|期刊|顶刊|第一作者|通讯作者|作者|简介|资料|信息|详情|介绍|\d{4}年?|\d+)$/;
  const toks = q.replace(/["“”']/g, ' ').split(/\s+/).filter(Boolean);
  if (toks.length < 4 && q.length < 16) return null;
  const kept = toks.filter(t => !STOP.test(t) && !/^\d+$/.test(t));
  if (kept.length === 0 || kept.length === toks.length) return null;
  const s = kept.slice(0, 4).join(' ').trim();
  return s && s !== q ? s : null;
}

/** 提取查询里的核心实体词（2~4 字中文短词，多为姓名；滤掉泛词/年份），用来判断百度结果是否跑题 */
function coreEntityTokens(q: string): string[] {
  const STOP =
    /^(教授|博士|老师|先生|女士|专家|研究员|会议室|学科楼|校区|报告厅|学术报告|学术讲座|报告|讲座|通知|公告|论文|文章|发表|期刊|顶刊|第一作者|通讯作者|作者|简介|资料|信息|详情|介绍|时间|地点|日期|题目|\d{4}年?|\d+)$/;
  const toks = q
    .replace(/["“”']/g, ' ')
    .split(/\s+/)
    .map(t => t.replace(/[，。,.：:；;（）()]/g, ''))
    .filter(t => /^[\u4e00-\u9fa5]{2,4}$/.test(t) && !STOP.test(t));
  return Array.from(new Set(toks)).sort((a, b) => a.length - b.length).slice(0, 2);
}

/** 内容词提取（判断搜索结果是否真相关）：剔除平台名、问法泛词、日期与短数字，保留实体/专名/限定词 */
function contentTokens(q: string): string[] {
  const PLAT = /^(知乎|微博|抖音|b站|哔哩哔哩|京东|小红书|快手|淘宝|百度|搜索|官网|首页|网页|网站)$/i;
  const STOP =
    /^(最高赞|最高|高赞|赞同|回答|答案|领域|排名|第一|第一名|粉丝|互动榜|互动榜单|榜单|主页|个人主页|年龄|所在地|论文|第一作者|作者|学术报告|学术讲座|报告|讲座|教授|博士|老师|通知|公告|文章|博客|视频|频道|播放量|什么|哪个|多少|问题|请问|分别|是什么|涉及|有关|相关|最新|个人|资料|简介|信息|详情|介绍|时间|地点|日期|题目|查看|查找|统计|发布|多少条)$/;
  const out: string[] = [];
  for (const raw of q.replace(/[“”"'（）()，。,.：:；;?？!！、【】\[\]]/g, ' ').split(/\s+/)) {
    const t = raw.trim();
    if (!t) continue;
    if (/^(19|20)\d{2}(年)?$/.test(t) || /^\d+(年|月|日|条|个)?$/.test(t)) continue;
    if (/^(site|www|com|cn|http|https|html|php|org|net)$/i.test(t)) continue;
    if (t.length > 16) continue;
    if (!/[a-zA-Z]{2,}|[\u4e00-\u9fa5]{2,}/.test(t)) continue;
    if (STOP.test(t) || PLAT.test(t)) continue;
    if (/^(19|20)\d{2}年\d{1,2}月/.test(t)) continue;
    out.push(t.toLowerCase());
  }
  return Array.from(new Set(out));
}

/** 搜索结果是否与查询有实质相关：有短实体词（人名/简称/关键限定词）时必须至少命中一个 */
function itemsLookRelevant(items: SearchItem[], rawQuery: string): boolean {
  const toks = contentTokens(rawQuery);
  if (!toks.length) return true;
  const text = items
    .slice(0, 8)
    .map(it => `${it.title} ${it.snippet || ''}`)
    .join(' ')
    .toLowerCase();
  const shortToks = toks.filter(t => t.length >= 2 && t.length <= 4);
  if (shortToks.length) return shortToks.some(t => text.includes(t));
  return toks.some(t => text.includes(t));
}

/** 百度搜索：中文结果质量最好，解析 mu 属性拿真实 URL */
async function baiduSearch(query: string, maxResults = 10): Promise<SearchItem[] | null> {
  if (Date.now() < baiduBlockedUntil) return null;
  const queryOnce = async (q: string): Promise<{ items: SearchItem[] | null; captcha: boolean }> => {
    try {
      const client = await getBaiduClient();
      const resp = await enqueueBaidu(() =>
        client.get('/s', {
          params: { wd: q, rn: Math.max(maxResults, 10), ie: 'utf-8' },
          headers: { Referer: 'https://www.baidu.com/' },
        })
      );
      if (Date.now() < baiduBlockedUntil) return { items: null, captcha: false };
      const html = String(resp.data || '');
      const pageTitle = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
      const captchaPage = /验证码|安全验证|seccaptcha|bioc-static|wappass\.baidu\.com/i.test(`${pageTitle} ${html.slice(0, 400)}`);
      if (/安全验证|验证码/.test(pageTitle) || html.length < 5000) {
        // 重新初始化 cookie 客户端再试一次（缺 Referer/cookie 时百度会回验证页）
        baiduClient = null;
        try {
          const c2 = await getBaiduClient();
          const r2 = await enqueueBaidu(() =>
            c2.get('/s', {
              params: { wd: q, rn: Math.max(maxResults, 10), ie: 'utf-8' },
              headers: { Referer: 'https://www.baidu.com/' },
            })
          );
          const h2 = String(r2.data || '');
          const t2 = (h2.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
          if (h2.length >= 5000 && !/安全验证|验证码/.test(t2)) return { items: parseBaiduHtml(h2, maxResults), captcha: false };
        } catch {}
        const coolDown = captchaPage ? 240_000 : 120_000;
        baiduBlockedUntil = Date.now() + coolDown;
        log(`百度触发安全验证，${Math.round(coolDown / 1000)} 秒内不再尝试（status=${resp.status} len=${html.length}）`);
        return { items: null, captcha: true };
      }
      return { items: parseBaiduHtml(html, maxResults), captcha: false };
    } catch (e: any) {
      log(`百度失败: ${e?.message || e}`);
      return { items: null, captcha: false };
    }
  };

  const first = await queryOnce(query);
  if (first.captcha) return null;
  const core = coreEntityTokens(query);
  const looksRelevant = (items: SearchItem[] | null) =>
    !core.length || (items || []).slice(0, 5).some(it => core.some(t => `${it.title} ${it.snippet}`.includes(t)));
  if (first.items && first.items.length >= 2 && looksRelevant(first.items)) return first.items;

  // 年份前置重试：百度对词序敏感，历史年份放句首更能召回旧通知（放句尾常只返回近期无关结果）
  const yearMatch = query.match(/(?:^|\s)((?:19|20)\d{2})(?=\s|$)/);
  if (yearMatch && !query.trim().startsWith(yearMatch[1])) {
    const year = yearMatch[1];
    const reordered = `${year} ${query.replace(new RegExp(`(?:^|\\s)${year}(?=\\s|$)`, 'g'), ' ').replace(/\s+/g, ' ').trim()}`.trim();
    if (reordered && reordered !== query) {
      const alt = await queryOnce(reordered);
      const altItems = alt.items && alt.items.length ? alt.items : null;
      if (altItems && looksRelevant(altItems)) {
        log(`百度年份前置重试命中: 「${query}」→「${reordered}」 ${altItems.length} 条`);
        return altItems;
      }
    }
  }

  const sq = shortenQuery(query);
  if (sq) {
    const second = await queryOnce(sq);
    if (second.items && second.items.length > (first.items?.length || 0)) {
      log(`百度长查询精简重试成功: 「${query}」→「${sq}」 ${second.items.length} 条`);
      return second.items;
    }
  }
  return first.items;
}

function parseBaiduHtml(html: string, maxResults = 10): SearchItem[] | null {
  const $ = cheerio.load(html);
  const items: SearchItem[] = [];
  const seen = new Set<string>();
  $('div.result, div.c-container').each((_i, el) => {
    if (items.length >= maxResults) return;
    const node = $(el);
    const a = node.find('h3 a').first();
    const title = stripHtml(a.text());
    if (!title) return;
    let url = String(node.attr('mu') || node.find('[mu]').first().attr('mu') || '').trim();
    if (!url) {
      const href = String(a.attr('href') || '');
      if (/^https?:\/\//i.test(href) && !/baidu\.com\/link/i.test(href)) url = href;
    }
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;
    if (/image\.baidu\.com/i.test(url)) return;
    seen.add(url);
    const abstract = node.find('.c-abstract').first().text().trim();
    let snippet = abstract || node.text().replace(/\s+/g, ' ').trim();
    if (snippet.startsWith(title)) snippet = snippet.slice(title.length).trim();
    const date = (snippet.match(/20\d\d[-年]\d{1,2}[-月]\d{1,2}/) || [])[0];
    items.push({
      title,
      url,
      snippet: stripHtml(snippet).slice(0, 320),
      extra: date ? `时间: ${date}` : undefined,
    });
  });
  log(`百度返回 ${items.length} 条结果`);
  return items.length > 0 ? items : null;
}

/** 360 移动搜索：目前中文结果质量最稳定、可直连的搜索源 */
let so360mBlockedUntil = 0;
let so360mLastAt = 0;
let so360mQueue: Promise<any> = Promise.resolve();
function enqueue360m<T>(task: () => Promise<T>): Promise<T> {
  const run = so360mQueue.then(async () => {
    const wait = Math.max(0, 650 - (Date.now() - so360mLastAt));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    so360mLastAt = Date.now();
    return task();
  });
  so360mQueue = run.then(() => undefined, () => undefined);
  return run;
}

function decodeJumpUrl(href: string): string {
  if (!href) return '';
  if (href.startsWith('#') || /^\/s\?q=/.test(href)) return '';
  try {
    const m = href.match(/[?&]u=([^&]+)/);
    if (m) {
      let target = m[1];
      try {
        target = decodeURIComponent(target);
      } catch {}
      return /^https?:\/\//i.test(target) ? target : '';
    }
    if (/(^|\.)so\.com$/i.test(new URL(href, 'https://m.so.com').hostname)) return '';
    return new URL(href, 'https://m.so.com').toString();
  } catch {
    return '';
  }
}

async function so360MobileSearch(query: string, maxResults = 10): Promise<SearchItem[] | null> {
  if (Date.now() < so360mBlockedUntil) return null;
  try {
    const resp = await enqueue360m(() =>
      axios.get('https://m.so.com/s', {
        params: { q: query },
        timeout: 12000,
        validateStatus: () => true,
        responseType: 'text',
        headers: {
          'User-Agent': MUA,
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          Referer: 'https://m.so.com/',
        },
      })
    );
    const html = String(resp.data || '');
    const $ = cheerio.load(html);
    const pageTitle = $('title').text();
    if (/访问异常|验证码|安全验证/.test(pageTitle) || html.length < 30000) {
      so360mBlockedUntil = Date.now() + 60_000;
      log(`360移动端触发异常，60 秒内不再尝试（status=${resp.status} len=${html.length}）`);
      return null;
    }
    const items: SearchItem[] = [];
    const seen = new Set<string>();
    $('div.res-list').each((_i, el) => {
      if (items.length >= maxResults) return;
      const node = $(el);
      const h3 = node.find('h3.res-title').first();
      if (!h3.length) return;
      const title = stripHtml(h3.text());
      if (!title || /(相关推荐|其他人还在搜|相关搜索|猜您关注|相关词语|相关书籍|相关节目|的相关)/.test(title)) return;
      const link = node.find('a[href*="/jump?"]').first().length
        ? node.find('a[href*="/jump?"]').first()
        : node.find('a').first();
      const url = decodeJumpUrl(String(link.attr('href') || ''));
      if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;
      if (/fanyi\.so\.com|m\.so\.com/i.test(url)) return;
      seen.add(url);
      let snippet = node.text().replace(/\s+/g, ' ').trim();
      if (snippet.startsWith(title)) snippet = snippet.slice(title.length).trim();
      // 去掉末尾的“展开”等噪声
      snippet = snippet.replace(/\s*展开\s*$/, '').trim();
      const date = (snippet.match(/20\d\d[-年]\d{1,2}[-月]\d{1,2}/) || [])[0];
      items.push({
        title,
        url,
        snippet: stripHtml(snippet).slice(0, 340),
        extra: date ? `时间: ${date}` : undefined,
      });
    });
    log(`360移动端返回 ${items.length} 条结果`);
    return items.length > 0 ? items : null;
  } catch (e: any) {
    log(`360移动端失败: ${e?.message || e}`);
    return null;
  }
}

/** 360 搜索（国内可直连，结果质量尚可；触发验证码后本进程内停用） */
async function so360Search(query: string, maxResults = 8): Promise<SearchItem[] | null> {
  if (so360Blocked) return null;
  try {
    const client = createCookieClient('https://www.so.com');
    try {
      await client.get('/');
    } catch {}
    const resp = await client.get('/s', { params: { q: query } });
    const html = String(resp.data || '');
    const $ = cheerio.load(html);
    const title = $('title').text();
    if (/访问异常|验证码/.test(title)) {
      so360Blocked = true;
      log('360 触发访问异常，本进程内不再使用 360');
      return null;
    }
    const items: SearchItem[] = [];
    const seen = new Set<string>();
    $('li.res-list').each((_i, el) => {
      if (items.length >= maxResults) return;
      const node = $(el);
      const link = node.find('h3 a').first();
      const titleText = stripHtml(link.text().trim() || node.find('h3').first().text().trim());
      const url = link.attr('href') || '';
      let snippet = node.find('p').first().text().trim();
      if (!snippet) snippet = node.find('.res-desc').first().text().trim();
      if (!titleText || !url || seen.has(url)) return;
      seen.add(url);
      items.push({ title: titleText, url, snippet: stripHtml(snippet) });
    });
    log(`360 搜索返回 ${items.length} 条结果`);
    return items.length > 0 ? items : null;
  } catch (e: any) {
    log(`360 搜索失败: ${e?.message || e}`);
    return null;
  }
}

/** 头条搜索（so.toutiao.com）：服务端渲染结果卡片；百度/360 被验证码限流时的中文搜索替代源 */
async function toutiaoSearch(query: string, maxResults = 8): Promise<SearchItem[] | null> {
  try {
    const resp = await axios.get('https://so.toutiao.com/search', {
      params: { dvpf: 'pc', source: 'input', keyword: query },
      timeout: 15000,
      responseType: 'text',
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        Referer: 'https://so.toutiao.com/',
      },
    });
    const html = String(resp.data || '');
    if (html.length < 20000) {
      log(`头条搜索页面异常（len=${html.length}）`);
      return null;
    }
    const $ = cheerio.load(html);
    const items: SearchItem[] = [];
    const seen = new Set<string>();
    const terms = query
      .split(/[\s,，、;；]+/)
      .map(t => t.replace(/^site:\S+$/i, '').trim())
      .filter(t => t.length >= 2);
    $('div.result-content').each((_i, card) => {
      if (items.length >= maxResults) return;
      const node = $(card);
      // 跳过页首“热榜/trending”卡片（不是搜索结果）
      const cardHead = String(node.html() || '').slice(0, 5000);
      if (/list_trending|trending_words_show|trending_show|hot_board/.test(cardHead)) return;
      let best: { title: string; url: string } | null = null;
      node.find('a[href*="sou.toutiao.com/search/jump"]').each((_j, a) => {
        const title = $(a).text().replace(/\s+/g, ' ').trim();
        if (!title || title.length < 3 || title.length > 120) return;
        const href = String($(a).attr('href') || '');
        let real = '';
        try {
          const m = href.match(/[?&]url=([^&]+)/);
          if (m) real = decodeURIComponent(decodeURIComponent(m[1]));
        } catch {}
        if (!/^https?:\/\//i.test(real)) return;
        if (/toutiao\.com\/trending|hot_board/i.test(real)) return;
        if (!best || title.length > best.title.length) best = { title, url: real };
      });
      if (!best) return;
      const b: { title: string; url: string } = best;
      if (seen.has(b.url)) return;
      seen.add(b.url);
      const clone = node.clone();
      clone.find('script, style').remove();
      let snip = clone.text().replace(/\s+/g, ' ').trim();
      let at = snip.indexOf(b.title.slice(0, Math.min(8, b.title.length)));
      if (at >= 0) snip = snip.slice(at + b.title.length);
      snip = snip.trim().slice(0, 180);
      if (terms.length && !terms.some(t => `${b.title} ${snip}`.includes(t))) return;
      items.push({ title: stripHtml(b.title), url: b.url, snippet: stripHtml(snip) });
    });
    log(`头条搜索返回 ${items.length} 条结果`);
    return items.length > 0 ? items : null;
  } catch (e: any) {
    log(`头条搜索失败: ${e?.message || e}`);
    return null;
  }
}

/** Bing 兜底（中文分词表现很差，只在其他源都失败时使用） */
let lastBingNoise = false;
function isBingNoiseTitle(title: string): boolean {
  return /（汉语(汉字|文字|词语)）|（[^）]{0,6}符号）_百度百科|汉语字典|汉典|新华字典|國語辭典|汉语国学|字的意思|怎么读|的拼音|部首|笔画|笔顺|词典|在线翻译|Cambridge/.test(title);
}
async function bingSearch(query: string, maxResults = 8): Promise<SearchItem[] | null> {
  lastBingNoise = false;
  try {
    const resp = await axios.get('https://www.bing.com/search', {
      params: { q: query, setlang: 'zh-hans', ensearch: '0', mkt: 'zh-CN' },
      timeout: 12000,
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    const $ = cheerio.load(String(resp.data || ''));
    const items: SearchItem[] = [];
    const seen = new Set<string>();
    const terms = query
      .split(/[\s,，、;；]+/)
      .map(t => t.trim())
      .filter(t => t.length >= 2);
    $('li.b_algo').each((_i, el) => {
      if (items.length >= maxResults) return;
      const node = $(el);
      const link = node.find('h2 a').first();
      const title = link.text().trim();
      const url = link.attr('href') || '';
      const snippet =
        node.find('.b_caption p').first().text().trim() ||
        node.find('.b_lineclamp2').first().text().trim() ||
        node.text().trim().slice(0, 200);
      if (!title || !url || seen.has(url)) return;
      if (isBingNoiseTitle(title)) return;
      // 相关性过滤：结果必须至少命中查询中的一个词（>=2字），否则视为 Bing 首字匹配的噪声
      if (terms.length && !terms.some(t => `${title} ${snippet}`.includes(t))) return;
      seen.add(url);
      items.push({ title: stripHtml(title), url, snippet: stripHtml(snippet) });
    });
    log(`Bing 返回 ${items.length} 条结果`);
    if (items.length === 0) lastBingNoise = true;
    return items.length > 0 ? items : null;
  } catch (e: any) {
    log(`Bing 失败: ${e?.message || e}`);
    return null;
  }
}

/** ---------- 港交所披露易（HKEXnews）公告检索：中期业绩/年报等 PDF ---------- */
async function hkexLookupStocks(rawQuery: string): Promise<Array<{ stockId: string; code: string; name: string }>> {
  const found: Array<{ stockId: string; code: string; name: string }> = [];
  const seen = new Set<string>();
  const add = (arr: any[]) => {
    for (const it of arr || []) {
      const code = String(it?.code || '');
      const stockId = String(it?.stockId || '');
      const name = String(it?.name || '');
      if (!stockId || !code || seen.has(code)) continue;
      if (!/^0\d{4}$/.test(code)) continue; // 只保留股本证券，排除权证/牛熊证
      seen.add(code);
      found.push({ stockId, code, name });
    }
  };
  const prefix = async (name: string): Promise<any[]> => {
    try {
      const r = await axios.get('https://www1.hkexnews.hk/search/prefix.do', {
        params: { callback: 'cb', lang: 'ZH', type: 'A', name, market: 'SEHK' },
        timeout: 9000,
        responseType: 'text',
        validateStatus: () => true,
        headers: { 'User-Agent': UA, Referer: 'https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh' },
      });
      const m = String(r.data || '').match(/\((\{.*\})\)\s*;?\s*$/s);
      if (!m) return [];
      const j = JSON.parse(m[1]);
      return j?.stockInfo || [];
    } catch {
      return [];
    }
  };
  // 1) 显式 5 位股票代码
  const codes = rawQuery.match(/(?<!\d)(\d{5})(?!\d)/g) || [];
  for (const c of codes.slice(0, 2)) add(await prefix(c));
  // 2) 公司名（英文词 / 中文连续词）
  if (!found.length) {
    const stop = new Set([
      '中期业绩', '中期報告', '中期报告', '年度业绩', '年度業績', '全年业绩', '年报', '年報',
      '季度业绩', '季度業績', '季报', '季報', '业绩', '業績', '公告', '报告', '報告',
      '上市开支', '上市開支', '美元', '港元', 'hkexnews', 'hkex', '港交所', '披露易',
    ]);
    const toks = rawQuery.match(/[A-Za-z][A-Za-z0-9.\-]{1,}|[\u4e00-\u9fa5]{2,}/g) || [];
    const cands = toks.filter(t => !stop.has(t) && !/^20\d\d$/.test(t)).slice(0, 4);
    for (const nm of cands) {
      add(await prefix(nm.replace(/[-—].*$/, '')));
      if (found.length) break;
    }
  }
  return found.slice(0, 2);
}

async function hkexSearch(rawQuery: string, maxResults = 6): Promise<SearchItem[] | null> {
  const wantsReport =
    /(中期业绩|中期報告|中期报告|年度业绩|年度業績|全年业绩|年报|年報|季度业绩|季度業績|季报|季報|业绩公告|業績公告|招股|招股书|招股書)/.test(rawQuery);
  if (!wantsReport) return null;
  try {
    const stocks = await hkexLookupStocks(rawQuery);
    if (!stocks.length) return null;
    const st = stocks[0];
    const ym = rawQuery.match(/(20\d\d)/);
    const year = ym ? Number(ym[1]) : new Date().getFullYear();
    const items: SearchItem[] = [];
    const seen = new Set<string>();
    const ranges: Array<[string, string]> = [
      [`${year - 1}0701`, `${year}1231`],
      [`${year}0101`, `${year}1231`],
    ];
    for (const [fromDate, toDate] of ranges) {
      if (items.length >= maxResults) break;
      const r = await axios.get('https://www1.hkexnews.hk/search/titleSearchServlet.do', {
        params: {
          sortDir: 0,
          sortByOptions: 'DateTime',
          category: 0,
          market: 'SEHK',
          stockId: st.stockId,
          documentType: -1,
          fromDate,
          toDate,
          title: '',
          searchType: 0,
          t1code: -2,
          t2Gcode: -2,
          t2code: -2,
          rowRange: 100,
          lang: 'ZH',
        },
        timeout: 12000,
        responseType: 'text',
        validateStatus: () => true,
        headers: { 'User-Agent': UA, Referer: 'https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh' },
      });
      let j: any;
      try {
        j = JSON.parse(String(r.data || '{}').replace(/^\uFEFF/, ''));
      } catch {
        continue;
      }
      let res: any[] = [];
      try {
        res = JSON.parse(j?.result || '[]');
      } catch {}
      for (const row of res) {
        const title = String(row?.TITLE || '').replace(/\s+/g, ' ').trim();
        const link = String(row?.FILE_LINK || '');
        const dt = String(row?.DATE_TIME || '');
        if (!title || !link || seen.has(link)) continue;
        if (!/(中期|年度|全年|季度|年報|年报|季報|季报|業績|业绩|招股|招股書|招股书)/.test(title)) continue;
        seen.add(link);
        items.push({
          title: `${title}（${dt.split(' ')[0]}）`,
          url: `https://www1.hkexnews.hk${link}`,
          snippet: `港交所披露易公告：${st.name}（${st.code}）${title}，发布日期 ${dt}，PDF 可直接用 fetch_page 抓取正文`,
          extra: `发布: ${dt} | 股票: ${st.name} ${st.code}`,
        });
      }
    }
    if (!items.length) return null;
    const wantMid = /中期/.test(rawQuery);
    if (wantMid) items.sort((a, b) => (/中期/.test(a.title) ? 0 : 1) - (/中期/.test(b.title) ? 0 : 1));
    log(`港交所披露易搜索 ${st.name}(${st.code}) 返回 ${items.length} 条结果`);
    return items.slice(0, maxResults);
  } catch (e: any) {
    log(`港交所披露易搜索失败: ${String(e?.message || e).slice(0, 80)}`);
    return null;
  }
}

export const webSearchTool: Tool = {
  name: 'web_search',
  description:
    '联网搜索网页/平台内容。输入关键词，返回标题、链接和摘要（中文搜索质量好）。' +
    '可通过 platform 限定平台：知乎、B站、抖音、京东、微博、小红书、快手、淘宝。' +
    'B站会直连官方搜索接口并返回 UP主、播放量、弹幕数、时长等结构化数据；' +
    '微博会走站内搜索返回博主当月帖子/榜单帖（含图片链接）；' +
    '搜港股公司中期业绩/年报/季报等会自动检索港交所披露易返回公告 PDF 链接。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索关键词（简洁的实体名 + 关键信息）' },
      platform: {
        type: 'string',
        enum: ['知乎', 'B站', '哔哩哔哩', '抖音', '京东', '微博', '小红书', '快手', '淘宝'],
        description: '限定搜索平台（可选）。题目提到平台时建议传入。',
      },
    },
    required: ['query'],
  },
  execute: async (args) => {
    const rawQuery = String(args.query || '').trim();
    if (!rawQuery) return '搜索失败: query 为空。';

    let platform = normalizePlatform(args.platform);
    if (!platform) {
      platform = Object.keys(PLATFORM_SITE).find(k => rawQuery.includes(k)) || '';
      platform = normalizePlatform(platform);
    }

    const query = buildQuery(rawQuery, platform);
    log(`query=${rawQuery}${platform ? ` platform=${platform}` : ''}${query !== rawQuery ? ` => ${query}` : ''}`);

    // 1. B站：官方搜索接口
    if (platform === 'B站') {
      const keyword = rawQuery
        .replace(/site:bilibili\.com/gi, '')
        .replace(/b站|哔哩哔哩|bilibili/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim() || rawQuery;
      const items = await bilibiliSearch(keyword);
      if (items) return formatItems(rawQuery, platform, 'B站搜索接口', items);
      log('B站接口无结果，降级通用搜索');
    }

    // 1.2 微博：站内搜索（含图片墙兜底），结果里直接带帖子链接与图片数
    if (platform === '微博') {
      const wbItems = await weiboSearch(rawQuery);
      if (wbItems) return formatItems(rawQuery, platform, '微博站内搜索', wbItems);
      log('微博站内搜索无结果，降级通用搜索');
    }

    // 1.5 Dove's Guide 钟楼查询：走官网站内搜索
    if (/dove/i.test(rawQuery) && /(guide|bell|ring|cccbr|tower)/i.test(rawQuery)) {
      const doveItems = await doveSearch(rawQuery);
      if (doveItems) return formatItems(rawQuery, platform, "Dove's Guide 站内搜索", doveItems);
    }

    // 1.6 港交所披露易公告（中期业绩/年报等 PDF）：直接查官方公告列表
    const hkItems = await hkexSearch(rawQuery);
    if (hkItems) return formatItems(rawQuery, platform, '港交所披露易', hkItems);

    // 1.8 Firecrawl（火爬）：外网/反爬平台优先走海外托管搜索
    let fcTried = false;
    const fcDomains = platform && PLATFORM_SITE[platform] ? [PLATFORM_SITE[platform]] : undefined;
    if (firecrawlEnabled() && shouldPreferFirecrawl(rawQuery, platform)) {
      fcTried = true;
      const fcQuery = buildFcQuery(rawQuery, platform, query);
      const fcItems = await firecrawlSearch(fcQuery, { limit: 8, includeDomains: fcDomains });
      if (fcItems?.length) return formatItems(rawQuery, platform, 'Firecrawl搜索', fcToSearchItems(fcItems));
      log('Firecrawl 无结果，降级其他搜索源');
    }

    // 2. Tavily（如有配额）
    const tavilyItems = await tavilySearch(query);
    if (tavilyItems) return formatItems(rawQuery, platform, 'Tavily', tavilyItems);

    // 3. 360 移动端（中文结果质量最稳定）
    const soMItems = await so360MobileSearch(query);
    if (soMItems) return formatItems(rawQuery, platform, '360搜索', soMItems);

    // 4. 百度
    const baiduItems = await baiduSearch(query);
    if (baiduItems) {
      if (itemsLookRelevant(baiduItems, rawQuery)) return formatItems(rawQuery, platform, '百度', baiduItems);
      // 百度结果虽非空但明显不相关（长查询分词失效）：先用头条搜索补一次，仍不行再退回百度结果
      log(`百度结果相关性低（内容词: ${contentTokens(rawQuery).join('/') || '无'}），尝试头条搜索`);
      const ttFirst = await toutiaoSearch(rawQuery);
      if (ttFirst) return formatItems(rawQuery, platform, '头条搜索', ttFirst);
      return formatItems(rawQuery, platform, '百度', baiduItems);
    }

    // 4.5 头条搜索（百度被验证码限流时的中文替代源）
    const ttItems = await toutiaoSearch(rawQuery);
    if (ttItems) return formatItems(rawQuery, platform, '头条搜索', ttItems);

    // 5. 360 桌面端
    const soItems = await so360Search(query);
    if (soItems) return formatItems(rawQuery, platform, '360搜索', soItems);

    // 5.5 Firecrawl 兜底（国内引擎无有效结果时，用海外搜索补一次）
    if (!fcTried && firecrawlEnabled()) {
      fcTried = true;
      const fcQuery = buildFcQuery(rawQuery, platform, query);
      const fcItems = await firecrawlSearch(fcQuery, { limit: 8, includeDomains: fcDomains });
      if (fcItems?.length) return formatItems(rawQuery, platform, 'Firecrawl搜索', fcToSearchItems(fcItems));
    }

    // 6. Bing 兜底
    const bingItems = await bingSearch(query);
    if (bingItems) return formatItems(rawQuery, platform, 'Bing', bingItems);

    if (lastBingNoise) {
      return `搜索无有效结果：通用搜索引擎对「${query}」只返回了无关结果（百度/360 被安全验证限流，Bing 对中文实体只能按首词匹配）。请不要再重复用相同关键词调用 web_search；改为：① 换用更短、更常见的关键词（如只保留人名/机构名）；② 用 Bing 的 site: 限定重试（如 site:douyin.com 密子君、site:zhihu.com 王武帝、site:njupt.edu.cn 盛胜利）；③ 直接用 fetch_page 打开已知的目标网站栏目页或站内搜索链接；④ 从题目给出的站点/平台入口进入查找。`;
    }
    return `搜索失败：${query} 在 百度 / 头条 / 360 / Bing 均未返回结果，请更换关键词或去掉平台限定后重试。`;
  },
};

/** Wikipedia 站内搜索：多跳事实题先用它定位候选实体，再 fetch_page 抓条目正文核对线索 */
export const wikiSearchTool: Tool = {
  name: 'wiki_search',
  description:
    '在 Wikipedia 站内搜索（query 含中文自动用中文维基，否则用英文维基），返回最相关的条目标题列表与摘要片段。' +
    '用于英文多跳人物/事实题先定位候选实体，再对最可能的条目 fetch_page 抓正文逐条核对线索。',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: '搜索关键词，用少量空格分隔的核心词，如 "masked wrestler lucha libre"',
      },
    },
    required: ['query'],
  },
  execute: async (args) => {
    const q = String(args.query || '').trim();
    if (!q) return '搜索失败: query 为空。';
    const lang = /[\u4e00-\u9fff]/.test(q) ? 'zh' : 'en';
    const api = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=6`;
    try {
      if (!firecrawlEnabled()) return '搜索失败: Firecrawl 未启用。';
      const r = await firecrawlScrape(api, {
        waitFor: 0,
        timeoutMs: 25000,
        onlyMainContent: false,
        includeLinks: false,
      });
      if (!r) return '搜索失败: 未获取到结果。';
      const md = String(r.markdown || '');
      // Firecrawl 返回的 JSON 可能被其 markdown 转换破坏，直接正则提取标题，避免 JSON.parse 失败
      const titles: string[] = [];
      for (const m of md.matchAll(/"title":"([^"]+)"/g)) {
        let t = m[1];
        try {
          t = JSON.parse('"' + t + '"'); // 解码 \u00e9 等转义
        } catch {}
        if (t && !titles.includes(t)) titles.push(t);
      }
      if (!titles.length) return `Wikipedia 无结果: ${q}`;
      return `【Wikipedia 搜索: ${q}】候选条目（按相关度）:\n${titles.map((t) => `- ${t}`).join('\n')}\n（请 fetch_page 抓取最可能条目的正文核对线索）`;
    } catch (e: any) {
      return `搜索失败: ${String(e?.message || e).slice(0, 120)}`;
    }
  },
};
