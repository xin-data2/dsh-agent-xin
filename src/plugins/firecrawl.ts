import axios from 'axios';

/**
 * Firecrawl（火爬）托管抓取/搜索客户端。
 * 通过海外托管浏览器与代理抓取页面，可绕过本机出口 IP 被 Google/YouTube/知乎 等风控或 JS 壳的问题。
 * 需在 .env 配置 FIRECRAWL_API_KEY（可选 FIRECRAWL_API_URL 指向自托管实例）。
 */

const base = () => (process.env.FIRECRAWL_API_URL || 'https://api.firecrawl.dev').replace(/\/+$/, '');

let disabledReason = '';

function log(msg: string) {
  console.error(`🔥 [firecrawl] ${msg}`);
}

export function firecrawlEnabled(): boolean {
  return !!process.env.FIRECRAWL_API_KEY?.trim() && !disabledReason;
}

export function firecrawlDisabledReason(): string {
  return disabledReason;
}

export interface FcSearchItem {
  title: string;
  url: string;
  description: string;
  markdown?: string;
}

export interface FcSearchOptions {
  limit?: number;
  includeDomains?: string[];
  tbs?: string;
  country?: string;
  location?: string;
  timeoutMs?: number;
}

/** Firecrawl 搜索：返回 web 结果（标题 / URL / 摘要） */
export async function firecrawlSearch(query: string, opts: FcSearchOptions = {}): Promise<FcSearchItem[] | null> {
  const key = process.env.FIRECRAWL_API_KEY?.trim();
  if (!key || disabledReason) return null;
  const limit = Math.max(1, Math.min(opts.limit ?? 8, 20));
  const body: Record<string, any> = {
    query: String(query || '').slice(0, 500),
    limit,
    sources: ['web'],
  };
  if (opts.includeDomains?.length) body.includeDomains = opts.includeDomains;
  if (opts.tbs) body.tbs = opts.tbs;
  if (opts.country) body.country = opts.country;
  if (opts.location) body.location = opts.location;

  try {
    const res = await axios.post(`${base()}/v2/search`, body, {
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      timeout: opts.timeoutMs ?? 25000,
    });
    const d = res.data;
    const web: any[] = d?.data?.web || (Array.isArray(d?.data) ? d.data : []);
    const items: FcSearchItem[] = (web || [])
      .map((x: any) => ({
        title: String(x?.title || '').trim(),
        url: String(x?.url || '').trim(),
        description: String(x?.description || x?.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 500),
        markdown: x?.markdown ? String(x.markdown) : undefined,
      }))
      .filter((x: FcSearchItem) => /^https?:\/\//i.test(x.url));
    log(`搜索「${String(query).slice(0, 40)}」返回 ${items.length} 条`);
    return items.length ? items : null;
  } catch (e: any) {
    const st = e?.response?.status;
    const msg = String(e?.response?.data?.error || e?.message || e).slice(0, 200);
    if (st === 401 || st === 402 || (st === 403 && /credit|unauthor|forbidden|payment/i.test(msg))) {
      disabledReason = `HTTP ${st}`;
      log(`Key 无效或额度不足(${st})，本次进程内停用 Firecrawl: ${msg}`);
    } else {
      log(`搜索失败${st ? `(${st})` : ''}: ${msg}`);
    }
    return null;
  }
}

export interface FcScrapeOptions {
  waitFor?: number;
  timeoutMs?: number;
  onlyMainContent?: boolean;
  actions?: any[];
  mobile?: boolean;
  includeLinks?: boolean;
  headers?: Record<string, string>;
  dismissCookies?: boolean;
  maxAgeMs?: number;
}

export interface FcScrapeResult {
  markdown: string;
  title: string;
  url: string;
  statusCode?: number;
  links?: string[];
}

/** Firecrawl 抓取：托管浏览器渲染 + 反爬代理，返回 markdown */
/** 单题进程内的抓取缓存：同一 URL 反复抓（换 focus 重试等）时直接复用，避免重复等待 Firecrawl 渲染 */
const scrapeCache = new Map<string, FcScrapeResult>();

export async function firecrawlScrape(url: string, opts: FcScrapeOptions = {}): Promise<FcScrapeResult | null> {
  const key = process.env.FIRECRAWL_API_KEY?.trim();
  if (!key || disabledReason) return null;
  const cacheKey = `${opts.onlyMainContent ?? true ? 'mc' : 'full'}|${opts.includeLinks ? 'lnk' : 'nolink'}|${opts.mobile ? 'mob' : 'web'}|${url}`;
  const hit = scrapeCache.get(cacheKey);
  if (hit) {
    log(`scrape 命中缓存（${hit.markdown.length} 字）`);
    return hit;
  }
  const timeoutMs = Math.max(3000, Math.min(opts.timeoutMs ?? 30000, 60000));
  const body: Record<string, any> = {
    url,
    formats: opts.includeLinks ? ['markdown', 'links'] : ['markdown'],
    onlyMainContent: opts.onlyMainContent ?? true,
    waitFor: opts.waitFor ?? 0,
    timeout: timeoutMs,
  };
  if (opts.actions?.length) body.actions = opts.actions;
  if (opts.mobile) body.mobile = true;
  if (opts.headers) body.headers = opts.headers;
  if (opts.dismissCookies) body.dismissCookies = true;
  if (typeof opts.maxAgeMs === 'number') body.maxAge = opts.maxAgeMs;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await axios.post(`${base()}/v2/scrape`, body, {
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        timeout: timeoutMs + 8000,
      });
      const d = res.data;
      const data = d?.data;
      if (!d?.success || !data) {
        log(`scrape 返回异常: ${JSON.stringify(d).slice(0, 160)}`);
        return null;
      }
      const md = String(data.markdown || '');
      let host = '';
      try {
        host = new URL(url).hostname;
      } catch {}
      log(`scrape ${host} 成功，${md.length} 字`);
      const result: FcScrapeResult = {
        markdown: md,
        title: String(data.metadata?.title || ''),
        url: String(data.metadata?.sourceURL || data.metadata?.url || url),
        statusCode: data.metadata?.statusCode,
        links: Array.isArray(data.links) ? data.links.map(String) : undefined,
      };
      scrapeCache.set(cacheKey, result);
      return result;
    } catch (e: any) {
      const st = e?.response?.status;
      const msg = String(e?.response?.data?.error || e?.message || e).slice(0, 200);
      if (
        st === 403 &&
        /not allowed by default in your country/i.test(msg) &&
        (body.actions || body.headers || body.dismissCookies)
      ) {
        log('当前区域不支持 actions/headers/dismissCookies，去掉后重试');
        delete body.actions;
        delete body.headers;
        delete body.dismissCookies;
        continue;
      }
      if (st === 401 || st === 402) {
        disabledReason = `HTTP ${st}`;
        log(`Key 无效或额度不足(${st})，本次进程内停用 Firecrawl: ${msg}`);
      } else {
        log(`scrape 失败${st ? `(${st})` : ''}: ${msg}`);
      }
      return null;
    }
  }
  return null;
}
