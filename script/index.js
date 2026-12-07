/*
 * @LastEditTime: 2026-12-08 01:22:00
 * @Description: Fetch GitHub Trending with controlled concurrency, Keep-Alive, and rate-limit backoff
 * @Date: 2024-08-01 22:16:50
 * @Author: isboyjc
 */
const axios = require('axios');
const https = require('https');
const path = require('path');
const { readFileSync } = require('fs');
const { parse } = require('./parse');
const { BASE_URL, DATA_BASE_URL } = require('./base');
const { save } = require('./save');

const ALL_SINCES = ['daily', 'weekly', 'monthly'];

function parsePositiveInt(raw, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const num = Number.parseInt(raw, 10);
  if (!Number.isFinite(num) || num < min) return fallback;
  return Math.min(num, max);
}

function parseSinces(raw) {
  if (!raw) return [...ALL_SINCES];
  const parsed = raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(s => ALL_SINCES.includes(s));
  return parsed.length > 0 ? [...new Set(parsed)] : [...ALL_SINCES];
}

const CONCURRENCY = parsePositiveInt(process.env.FETCH_CONCURRENCY, 6, 1, 20);
const TIMEOUT_MS = parsePositiveInt(process.env.FETCH_TIMEOUT_MS, 15000, 1000, 120000);
const MAX_RETRIES = parsePositiveInt(process.env.FETCH_MAX_RETRIES, 4, 0, 10);
const LANG_LIMIT = parsePositiveInt(process.env.FETCH_LIMIT, 0, 0, 10000);
const LANG_SINCES = parseSinces(process.env.FETCH_SINCES);

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_SOCKET'
]);

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: CONCURRENCY * 2,
  keepAliveMsecs: 30000
});

const instance = axios.create({
  baseURL: BASE_URL,
  timeout: TIMEOUT_MS,
  httpsAgent,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Cache-Control': 'no-cache'
  }
});

let cooldownUntil = 0;

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function triggerCooldown(waitMs) {
  const target = Date.now() + waitMs;
  if (target > cooldownUntil) {
    cooldownUntil = target;
  }
}

async function waitForCooldown() {
  while (true) {
    const remaining = cooldownUntil - Date.now();
    if (remaining <= 0) return;
    await delay(remaining + Math.floor(Math.random() * 500));
  }
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.max(seconds * 1000, 1000), 120000);
  }
  const timestamp = Date.parse(headerVal);
  if (Number.isFinite(timestamp)) {
    const diff = timestamp - Date.now();
    return Math.min(Math.max(diff, 1000), 120000);
  }
  return null;
}

function convertToSlug(str) {
  return str
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/^-|-$/g, '');
}

const stats = {
  total: 0,
  succeeded: 0,
  failed: 0,
  retries: 0,
  rateLimits: 0
};

async function fetchWithRetry(reqPath) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await waitForCooldown();
    try {
      const { data } = await instance.get(reqPath);
      return data;
    } catch (error) {
      const status = error.response?.status;
      const code = error.code;
      const isRateLimit = status === 429;
      const isRetryable = RETRYABLE_STATUS.has(status) || (!status && RETRYABLE_CODES.has(code));

      if (isRateLimit) {
        stats.rateLimits++;
      }

      if (!isRetryable || attempt === MAX_RETRIES) {
        throw error;
      }

      stats.retries++;
      const jitter = Math.floor(Math.random() * 500);

      if (isRateLimit) {
        const retryAfterMs = parseRetryAfterMs(error.response?.headers?.['retry-after']);
        const waitMs = (retryAfterMs ?? Math.min(60000, 3000 * (2 ** attempt))) + jitter;
        triggerCooldown(waitMs);
        console.warn(`[429] ${reqPath} -> global cooldown ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1}/${MAX_RETRIES})`);
      } else {
        const waitMs = Math.min(15000, 1000 * (2 ** attempt)) + jitter;
        console.warn(`[retry] ${reqPath} (${status || code || error.message}) -> wait ${waitMs}ms (attempt ${attempt + 1}/${MAX_RETRIES})`);
        await delay(waitMs);
      }
    }
  }
}

async function run(since = 'daily', language = 'all') {
  const encodedLang = language === 'all' ? '' : `/${encodeURIComponent(language)}`;
  const reqPath = `/trending${encodedLang}${since === 'daily' ? '' : `?since=${since}`}`;
  const data = await fetchWithRetry(reqPath);
  await save(parse(data), since, language);
}

async function runPool(tasks, concurrency) {
  let nextIndex = 0;
  let completed = 0;
  const logStep = Math.max(50, Math.min(100, Math.ceil(tasks.length / 10)));

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= tasks.length) return;
      const { since, language } = tasks[idx];
      try {
        await run(since, language);
        stats.succeeded++;
      } catch (error) {
        stats.failed++;
        const status = error.response?.status;
        console.error(`Error [${since}/${language}]: ${status ? `HTTP ${status}` : error.code || error.message}`);
      } finally {
        completed++;
        if (completed % logStep === 0 || completed === tasks.length) {
          console.log(`Progress: ${completed}/${tasks.length} (ok: ${stats.succeeded}, failed: ${stats.failed}, 429: ${stats.rateLimits})`);
        }
      }
    }
  }

  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

(async () => {
  const startTime = Date.now();
  try {
    const rawLanguages = readFileSync(path.resolve(__dirname, DATA_BASE_URL, 'languages.json'), 'utf8');
    const languages = JSON.parse(rawLanguages);
    const uniqueSlugs = [...new Set(languages.map(langObj => convertToSlug(langObj.name)).filter(Boolean))];
    const targetSlugs = LANG_LIMIT > 0 ? uniqueSlugs.slice(0, LANG_LIMIT) : uniqueSlugs;

    const tasks = [];
    // Always fetch overall trending for all 3 periods (only 3 requests)
    for (const since of ALL_SINCES) {
      tasks.push({ since, language: 'all' });
    }
    // Fetch per-language trending for configured periods (daily first)
    for (const since of LANG_SINCES) {
      for (const slug of targetSlugs) {
        tasks.push({ since, language: slug });
      }
    }

    stats.total = tasks.length;
    console.log(
      `Start fetching | languages: ${targetSlugs.length} | langSinces: ${LANG_SINCES.join(',')} | totalTasks: ${tasks.length} | concurrency: ${CONCURRENCY}`
    );

    await runPool(tasks, CONCURRENCY);

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(
      `Finished in ${elapsedSec}s | total: ${stats.total} | ok: ${stats.succeeded} | failed: ${stats.failed} | retries: ${stats.retries} | 429: ${stats.rateLimits}`
    );

    if (stats.succeeded === 0 || (stats.total > 0 && stats.failed / stats.total > 0.3)) {
      console.error('Failure rate too high, exiting with error.');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error('Fatal error:', error);
    process.exitCode = 1;
  } finally {
    httpsAgent.destroy();
  }
})();
