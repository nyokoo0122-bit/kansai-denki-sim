#!/usr/bin/env node
/**
 * 関西エリア 電気料金・燃調費比較シミュレーター
 * 安心モード（半自動）単価更新スクリプト
 *
 * 機能:
 * 1. sources.json に登録された各電力会社の公式URLを巡回
 * 2. 対象月の最新PDFリンク／お知らせ記事を自動検出
 * 3. Gemini API（標準fetch・依存パッケージゼロ）で単価と根拠抜粋を構造化抽出
 * 4. 3重ガード（範囲チェック・前月差アラート・税込/政府支援チェック）で検証
 * 5. rates.json を更新し、PRレビュー用レポート（pr_body.md）を生成
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const RATES_PATH = path.join(ROOT_DIR, 'rates.json');
const SOURCES_PATH = path.join(ROOT_DIR, 'sources.json');
const PR_BODY_PATH = path.join(ROOT_DIR, 'pr_body.md');

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const DRY_RUN = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';
const TARGET_MONTH_ENV = (process.env.TARGET_MONTH || '').trim();
const FORCE_RECHECK = process.env.FORCE_RECHECK === '1' || process.env.FORCE_RECHECK === 'true';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function getJstNow() {
  const now = new Date();
  const jstMs = now.getTime() + 9 * 60 * 60 * 1000;
  return new Date(jstMs);
}

function formatYearMonth(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function addMonths(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return formatYearMonth(d.getUTCFullYear(), d.getUTCMonth() + 1);
}

function buildFuelPeriodMeta(ym) {
  const [y, m] = ym.split('-').map(Number);
  const start = addMonths(ym, -5);
  const end = addMonths(ym, -3);
  const sm = Number(start.split('-')[1]);
  const em = Number(end.split('-')[1]);
  return `${y}年${m}月検針分（${sm}〜${em}月平均燃料・原料価格）`;
}

function getLatestMonthKey(ratesData) {
  const keys = Object.keys(ratesData.months || {}).sort();
  return keys[keys.length - 1] || null;
}

function getPreviousMonthKey(ratesData, targetYm) {
  const keys = Object.keys(ratesData.months || {})
    .filter((k) => k < targetYm)
    .sort();
  return keys[keys.length - 1] || null;
}

function determineTargetMonths(ratesData) {
  if (TARGET_MONTH_ENV) {
    if (!/^\d{4}-\d{2}$/.test(TARGET_MONTH_ENV)) {
      throw new Error(`TARGET_MONTH は YYYY-MM 形式で指定してください（指定値: ${TARGET_MONTH_ENV}）`);
    }
    return [TARGET_MONTH_ENV];
  }
  const jst = getJstNow();
  const currentYm = formatYearMonth(jst.getUTCFullYear(), jst.getUTCMonth() + 1);
  const nextYm = addMonths(currentYm, 1);
  const targets = new Set();

  // 現在月に暫定値（電気またはガス）があれば確定版を再チェック
  const curObj = ratesData.months[currentYm];
  const hasElecProv = !curObj || Object.values(curObj.rates || {}).some((r) => r && r.provisional);
  const hasGasProv = !curObj || !curObj.gasRates || Object.values(curObj.gasRates || {}).some((r) => r && r.provisional);
  if (hasElecProv || hasGasProv) {
    targets.add(currentYm);
  }
  // 翌月分がすでに発表されているかチェック
  targets.add(nextYm);

  return Array.from(targets).sort();
}

async function fetchWithTimeout(url, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'ja,en;q=0.8'
      },
      redirect: 'follow',
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} (${url})`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function extractLinks(html, baseUrl) {
  const links = [];
  const regex = /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = regex.exec(html)) !== null) {
    const rawHref = (m[1] || m[2] || m[3] || '').trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:')) {
      continue;
    }
    let absUrl;
    try {
      absUrl = new URL(rawHref, baseUrl).href;
    } catch {
      continue;
    }
    const text = m[4].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    links.push({ url: absUrl, text });
  }
  return links;
}

function htmlToCleanText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(tr|p|div|li|h[1-6]|br)\b[^>]*>/gi, '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 45000);
}

function scoreLinkForMonth(link, targetYm, hints = []) {
  const [yearStr, monthStr] = targetYm.split('-');
  const monthNum = Number(monthStr);
  const reiwa = Number(yearStr) - 2018; // 2026 = 令和8年, 2027 = 令和9年
  const haystack = `${link.url} ${link.text}`.toLowerCase();

  let score = 0;
  const isPdf = /\.pdf(\?|$|#)/i.test(link.url);
  if (isPdf) score += 20;

  // 年月の一致パターン
  const ymCompact = `${yearStr}${monthStr}`;
  const ymHyphen = `${yearStr}-${monthStr}`;
  const ymUnder = `${yearStr}_${monthStr}`;
  const ymSlash = `${yearStr}/${monthStr}`;
  const jpFull = `${yearStr}年${monthNum}月`;
  const jpPad = `${yearStr}年${monthStr}月`;
  const reiwaJp = `令和${reiwa}年${monthNum}月`;
  const reiwaShort = `r${reiwa}`;

  if (haystack.includes(ymCompact) || haystack.includes(ymHyphen) || haystack.includes(ymUnder) || haystack.includes(ymSlash)) {
    score += 60;
  }
  if (haystack.includes(jpFull) || haystack.includes(jpPad) || haystack.includes(reiwaJp)) {
    score += 65;
  }
  if (haystack.includes(yearStr)) score += 15;
  if (haystack.includes(reiwaShort)) score += 10;
  if (link.text.includes(`${monthNum}月`) || link.text.includes(`${monthStr}月`)) {
    score += 25;
  }

  for (const h of hints) {
    if (haystack.includes(h.toLowerCase())) {
      score += 12;
    }
  }

  // 別エリア（明らかに他エリアのみ）を減点
  if (/北海道|東北|東京電力|中部電力|九州電力/.test(link.text) && !/関西/.test(link.text)) {
    score -= 30;
  }

  return score;
}

async function fetchSourcePayload(source, targetYm) {
  let lastErr = null;
  const [yStr, mStr] = targetYm.split('-');
  for (const rawUrl of source.urls) {
    const pageUrl = rawUrl
      .replace(/\{YYYYMM\}/g, `${yStr}${mStr}`)
      .replace(/\{YYYY\}/g, yStr)
      .replace(/\{MM\}/g, mStr);
    try {
      const res = await fetchWithTimeout(pageUrl);
      const contentType = res.headers.get('content-type') || '';

      // ページ自体がPDFだった場合
      if (contentType.includes('application/pdf') || /\.pdf(\?|$)/i.test(pageUrl)) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length <= 15 * 1024 * 1024) {
          return {
            sourcePageUrl: pageUrl,
            fetchedUrl: pageUrl,
            kind: 'pdf',
            base64Pdf: buf.toString('base64')
          };
        }
      }

      const html = await res.text();
      const links = extractLinks(html, pageUrl);

      // 1) お知らせ記事リンクを辿る設定がある場合（新日本エネルギー等）
      if (source.followArticleHints && source.followArticleHints.length > 0) {
        const articleCandidates = links
          .filter((l) => !/\.pdf(\?|$)/i.test(l.url))
          .map((l) => ({ link: l, score: scoreLinkForMonth(l, targetYm, source.followArticleHints) }))
          .filter((x) => x.score >= 55)
          .sort((a, b) => b.score - a.score);

        if (articleCandidates.length > 0) {
          const bestArticle = articleCandidates[0].link;
          try {
            const artRes = await fetchWithTimeout(bestArticle.url);
            const artHtml = await artRes.text();
            const artLinks = extractLinks(artHtml, bestArticle.url);
            const artPdfs = artLinks
              .filter((l) => /\.pdf(\?|$)/i.test(l.url))
              .map((l) => ({ link: l, score: scoreLinkForMonth(l, targetYm, source.pdfKeywordHints || []) }))
              .sort((a, b) => b.score - a.score);

            if (artPdfs.length > 0) {
              const pdfRes = await fetchWithTimeout(artPdfs[0].link.url);
              const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
              if (pdfBuf.length <= 15 * 1024 * 1024) {
                return {
                  sourcePageUrl: pageUrl,
                  fetchedUrl: artPdfs[0].link.url,
                  kind: 'pdf',
                  base64Pdf: pdfBuf.toString('base64')
                };
              }
            }

            return {
              sourcePageUrl: pageUrl,
              fetchedUrl: bestArticle.url,
              kind: 'html',
              text: htmlToCleanText(artHtml)
            };
          } catch {
            // 記事取得失敗時は一覧ページにフォールバック
          }
        }
      }

      // 2) PDFリンクを自動検出
      if (source.preferPdf) {
        const excludeHints = Array.isArray(source.pdfExcludeHints)
          ? source.pdfExcludeHints.map((h) => String(h).toLowerCase())
          : [];
        const pdfCandidates = links
          .filter((l) => /\.pdf(\?|$)/i.test(l.url))
          .filter((l) => {
            if (!excludeHints.length) return true;
            const hay = `${l.url} ${l.text}`.toLowerCase();
            return !excludeHints.some((h) => hay.includes(h));
          })
          .map((l) => ({ link: l, score: scoreLinkForMonth(l, targetYm, source.pdfKeywordHints || []) }))
          .filter((x) => x.score >= 45)
          .sort((a, b) => b.score - a.score);

        if (pdfCandidates.length > 0) {
          const bestPdf = pdfCandidates[0].link;
          try {
            const pdfRes = await fetchWithTimeout(bestPdf.url);
            const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
            if (pdfBuf.length > 1024 && pdfBuf.length <= 15 * 1024 * 1024) {
              return {
                sourcePageUrl: pageUrl,
                fetchedUrl: bestPdf.url,
                kind: 'pdf',
                base64Pdf: pdfBuf.toString('base64')
              };
            }
          } catch {
            // PDF取得失敗時はHTML本文にフォールバック
          }
        }
      }

      // 3) 一覧ページのHTML本文をそのまま渡す
      return {
        sourcePageUrl: pageUrl,
        fetchedUrl: pageUrl,
        kind: 'html',
        text: htmlToCleanText(html)
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('すべてのURLの取得に失敗しました');
}

async function callGeminiApi(model, source, targetYm, payload) {
  if (!GEMINI_API_KEY) {
    throw new Error('環境変数 GEMINI_API_KEY が設定されていません');
  }

  const [y, m] = targetYm.split('-');
  const isGas = source.kind === 'gas';
  const groupTemplate = {};
  for (const g of source.groups) {
    groupTemplate[g] = isGas ? { adj: 0.0 } : { adj: 0.0, adjMin15: null };
  }

  const prompt = isGas
    ? `あなたは日本の関西エリア（大阪ガスエリア）都市ガス料金の原料費調整単価を正確に読み取る専門アナリストです。

【対象月】
${y}年${Number(m)}月分（${targetYm}）

【対象ガス会社・グループ】
${source.name}
対象グループID一覧: ${source.groups.join(', ')}

【抽出ルール】
${source.instructions}

【厳守事項】
1. 必ず「${y}年${Number(m)}月分」かつ「関西エリア（大阪ガス供給エリア）」の単価のみを抽出してください。
2. 対象月の記載がページ／PDF内にまだ存在しない場合は、絶対に推測や別月の流用をせず、found: false としてください。
3. 税込単価（円/m³）を数値で返してください。税抜しか載っていない場合は taxIncluded: false にしてください。
4. 国の電気・ガス料金支援（補助金）による値引きが既に差し引かれた単価しか載っていない場合は isGovDiscountIncluded: true にしてください（値引き前の通常単価が載っていればそちらを優先し isGovDiscountIncluded: false にしてください）。
5. 確認用として、読み取った元の箇所を短い原文（quote）としてそのまま抜粋してください（120文字以内）。

【出力JSONスキーマ例】
${JSON.stringify({
  found: true,
  targetMonth: targetYm,
  taxIncluded: true,
  isGovDiscountIncluded: false,
  confidence: 'high',
  quote: '該当箇所の原文抜粋',
  notes: '補足（なければ空文字）',
  groups: groupTemplate
}, null, 2)}`
    : `あなたは日本の関西エリア電気料金の燃料費調整単価・電源調達調整単価を正確に読み取る専門アナリストです。

【対象月】
${y}年${Number(m)}月分（${targetYm}）

【対象電力会社・グループ】
${source.name}
対象グループID一覧: ${source.groups.join(', ')}

【抽出ルール】
${source.instructions}

【厳守事項】
1. 必ず「${y}年${Number(m)}月分」かつ「関西エリア（関西電力送配電エリア）」の単価のみを抽出してください。
2. 対象月の記載がページ／PDF内にまだ存在しない場合は、絶対に推測や別月の流用をせず、found: false としてください。
3. 税込単価（円/kWh）を数値で返してください。税抜しか載っていない場合は taxIncluded: false にしてください。
4. 国の電気・ガス料金支援（補助金）による値引きが既に差し引かれた単価しか載っていない場合は isGovDiscountIncluded: true にしてください（値引き前の通常単価が載っていればそちらを優先し isGovDiscountIncluded: false にしてください）。
5. 確認用として、読み取った元の箇所を短い原文（quote）としてそのまま抜粋してください（120文字以内）。

【出力JSONスキーマ例】
${JSON.stringify({
  found: true,
  targetMonth: targetYm,
  taxIncluded: true,
  isGovDiscountIncluded: false,
  confidence: 'high',
  quote: '該当箇所の原文抜粋',
  notes: '補足（なければ空文字）',
  groups: groupTemplate
}, null, 2)}`;

  const parts = [{ text: prompt }];
  if (payload.kind === 'pdf') {
    parts.push({
      inline_data: {
        mime_type: 'application/pdf',
        data: payload.base64Pdf
      }
    });
  } else {
    parts.push({
      text: `\n--- 取得元URL: ${payload.fetchedUrl} ---\n${payload.text}`
    });
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const maxAttempts = 4;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // 連続呼び出しによる 429 / 503 を避けるため少し間隔を空ける
    await new Promise((r) => setTimeout(r, attempt === 1 ? 2500 : 4000 * attempt));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json'
          }
        }),
        signal: controller.signal
      });

      if (!res.ok) {
        const errBody = await res.text();
        if ((res.status === 429 || res.status === 503 || res.status === 500) && attempt < maxAttempts) {
          console.warn(`  ⏳ Gemini API HTTP ${res.status} (${source.id}) - ${4 * (attempt + 1)}秒後に再試行 (${attempt}/${maxAttempts - 1})`);
          continue;
        }
        throw new Error(`Gemini API HTTP ${res.status}: ${errBody.slice(0, 300)}`);
      }

      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        throw new Error('Gemini APIから有効なJSON応答が得られませんでした');
      }

      const cleaned = text.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
      return JSON.parse(cleaned);
    } finally {
      clearTimeout(timer);
    }
  }
}

function fmtDiff(prevVal, nextVal) {
  if (typeof prevVal !== 'number' || Number.isNaN(prevVal)) return '新規';
  const d = nextVal - prevVal;
  const sign = d > 0 ? '+' : '';
  return `${sign}${d.toFixed(2)}円`;
}

function escapeMd(str) {
  return String(str || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function writeGithubOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  fs.appendFileSync(outPath, `${key}=${value}\n`, 'utf8');
}

async function main() {
  if (!GEMINI_API_KEY) {
    console.error('❌ 環境変数 GEMINI_API_KEY が設定されていません。GitHub の Settings → Secrets and variables → Actions に GEMINI_API_KEY を登録してください。');
    process.exit(1);
  }
  const ratesData = JSON.parse(fs.readFileSync(RATES_PATH, 'utf8'));
  const config = JSON.parse(fs.readFileSync(SOURCES_PATH, 'utf8'));

  const model = process.env.GEMINI_MODEL || config.geminiModel || 'gemini-3.5-flash-lite';
  const anomalyThreshold = Number(config.anomalyThresholdYen) || 5.0;
  const minYen = Number(config.hardRange?.minYen ?? -20);
  const maxYen = Number(config.hardRange?.maxYen ?? 80);
  const gasAnomalyThreshold = Number(config.gasAnomalyThresholdYen) || 15.0;
  const gasMinYen = Number(config.gasHardRange?.minYen ?? -30);
  const gasMaxYen = Number(config.gasHardRange?.maxYen ?? 120);

  const targetMonths = determineTargetMonths(ratesData);
  console.log(`対象月候補: ${targetMonths.join(', ')} (model=${model}, DRY_RUN=${DRY_RUN})`);

  let totalUpdatedGroups = 0;
  let totalWarnings = 0;
  const reportSections = [];

  for (const targetYm of targetMonths) {
    const prevYm = getPreviousMonthKey(ratesData, targetYm);
    const prevRates = prevYm ? ratesData.months[prevYm].rates : {};
    const prevGasRates = prevYm ? (ratesData.months[prevYm].gasRates || {}) : {};
    const existingMonth = ratesData.months[targetYm];

    const monthRows = [];
    const gasMonthRows = [];
    const newMonthUpdates = {};
    const newGasMonthUpdates = {};
    let monthUpdatedCount = 0;
    let gasMonthUpdatedCount = 0;

    async function processSourceList(sourceList, isGas) {
      const prevMap = isGas ? prevGasRates : prevRates;
      const existingMap = isGas ? existingMonth?.gasRates : existingMonth?.rates;
      const rows = isGas ? gasMonthRows : monthRows;
      const updates = isGas ? newGasMonthUpdates : newMonthUpdates;
      const curMin = isGas ? gasMinYen : minYen;
      const curMax = isGas ? gasMaxYen : maxYen;
      const curThreshold = isGas ? gasAnomalyThreshold : anomalyThreshold;
      const unitLabel = isGas ? '円/m³' : '円';

      for (const source of sourceList) {
        const allFinalized =
          !FORCE_RECHECK &&
          existingMap &&
          source.groups.every((g) => existingMap?.[g] && existingMap[g].provisional === false);

        if (allFinalized) {
          for (const g of source.groups) {
            const cur = existingMap[g];
            const prevVal = prevMap?.[g]?.adj;
            rows.push({
              status: '✅ 確定済',
              group: `${source.name.split('（')[0]} (${g})`,
              change: `${prevVal ?? '-'}${unitLabel} → **${cur.adj}${unitLabel}** (${fmtDiff(prevVal, cur.adj)})`,
              url: source.urls[0],
              quote: '変更なし（確定済のためスキップ）'
            });
          }
          continue;
        }

        console.log(`[${targetYm}] 取得中: ${source.id} ...`);
        let payload;
        try {
          payload = await fetchSourcePayload(source, targetYm);
          console.log(`  ↳ 取得成功 (${payload.kind}): ${payload.fetchedUrl}`);
        } catch (err) {
          totalWarnings++;
          console.error(`  ❌ 取得失敗 (${source.id}): ${err.message}`);
          for (const g of source.groups) {
            const prevVal = prevMap?.[g]?.adj;
            rows.push({
              status: '❌ 取得失敗',
              group: `${source.name.split('（')[0]} (${g})`,
              change: `前月 ${prevVal ?? '-'}${unitLabel}（維持）`,
              url: source.urls[0],
              quote: `エラー: ${err.message}`
            });
          }
          continue;
        }

        let extracted;
        try {
          extracted = await callGeminiApi(model, source, targetYm, payload);
        } catch (err) {
          totalWarnings++;
          console.error(`  ❌ AI解析失敗 (${source.id}): ${err.message}`);
          for (const g of source.groups) {
            const prevVal = prevMap?.[g]?.adj;
            rows.push({
              status: '❌ AI解析失敗',
              group: `${source.name.split('（')[0]} (${g})`,
              change: `前月 ${prevVal ?? '-'}${unitLabel}（維持）`,
              url: payload.fetchedUrl,
              quote: `エラー: ${err.message}`
            });
          }
          continue;
        }

        if (!extracted.found) {
          console.log(`  ⏳ 未公開 (${source.id}): ${extracted.notes || '対象月の公開データ未検出'}`);
          for (const g of source.groups) {
            const prevVal = prevMap?.[g]?.adj;
            rows.push({
              status: '⏳ 未公開',
              group: `${source.name.split('（')[0]} (${g})`,
              change: `前月 ${prevVal ?? '-'}${unitLabel}（暫定維持）`,
              url: payload.fetchedUrl,
              quote: extracted.notes || '対象月の公開データ未検出'
            });
          }
          continue;
        }

        // 3重ガード検証
        for (const g of source.groups) {
          const gObj = extracted.groups?.[g];
          const prevVal = prevMap?.[g]?.adj;
          const adj = gObj && typeof gObj.adj === 'number' ? Number(gObj.adj.toFixed(isGas ? 2 : 3)) : NaN;
          const adjMin15 =
            !isGas && gObj && typeof gObj.adjMin15 === 'number' && !Number.isNaN(gObj.adjMin15)
              ? Number(gObj.adjMin15.toFixed(2))
              : undefined;

          const warnings = [];
          if (Number.isNaN(adj) || adj < curMin || adj > curMax) {
            totalWarnings++;
            rows.push({
              status: '❌ 異常値保留',
              group: `${source.name.split('（')[0]} (${g})`,
              change: `抽出値 ${String(gObj?.adj)}${unitLabel}（許容範囲 ${curMin}〜${curMax}${unitLabel}外）`,
              url: payload.fetchedUrl,
              quote: extracted.quote || ''
            });
            continue;
          }

          if (typeof prevVal === 'number' && Math.abs(adj - prevVal) >= curThreshold) {
            warnings.push(`前月差 ${fmtDiff(prevVal, adj)}（±${curThreshold}円以上）`);
          }
          if (extracted.taxIncluded === false) {
            warnings.push('税抜表示の可能性');
          }
          if (extracted.isGovDiscountIncluded === true) {
            warnings.push('国の値引き込み単価の可能性');
          }
          if (extracted.confidence && extracted.confidence !== 'high') {
            warnings.push(`信頼度: ${extracted.confidence}`);
          }

          const entry = { adj, provisional: false };
          if (!isGas) {
            if (typeof adjMin15 === 'number') {
              entry.adjMin15 = adjMin15;
            } else if (prevMap?.[g] && typeof prevMap[g].adjMin15 === 'number') {
              entry.adjMin15 = Number((adj * 15).toFixed(2));
            }
          }

          updates[g] = entry;
          if (isGas) gasMonthUpdatedCount++;
          else monthUpdatedCount++;

          const statusLabel = warnings.length > 0 ? '⚠️ 要確認' : '✅ 確定取得';
          if (warnings.length > 0) totalWarnings++;

          const warnText = warnings.length > 0 ? `【${warnings.join(' / ')}】 ` : '';
          rows.push({
            status: statusLabel,
            group: `${source.name.split('（')[0]} (${g})`,
            change: `${prevVal ?? '-'}${unitLabel} → **${adj}${unitLabel}** (${fmtDiff(prevVal, adj)})`,
            url: payload.fetchedUrl,
            quote: `${warnText}${extracted.quote || ''}`
          });
        }
      }
    }

    await processSourceList(config.sources || [], false);
    await processSourceList(config.gasSources || [], true);

    const totalMonthUpdated = monthUpdatedCount + gasMonthUpdatedCount;
    // 1つ以上新しく取得できた月だけ rates.json に反映
    if (totalMonthUpdated > 0) {
      totalUpdatedGroups += totalMonthUpdated;
      const [y, m] = targetYm.split('-');
      if (!ratesData.months[targetYm]) {
        // 新月を作成：未公開グループは前月値を provisional: true で引き継ぐ
        const clonedRates = {};
        for (const [gKey, prevObj] of Object.entries(prevRates)) {
          clonedRates[gKey] = { ...prevObj, provisional: true };
        }
        const clonedGasRates = {};
        for (const [gKey, prevObj] of Object.entries(prevGasRates)) {
          clonedGasRates[gKey] = { ...prevObj, provisional: true };
        }
        ratesData.months[targetYm] = {
          label: `${y}年${Number(m)}月分`,
          meta: buildFuelPeriodMeta(targetYm),
          govDiscount: 0,
          gasGovDiscount: 0,
          govEnabled: false,
          govSub: '国の値引き対象外（必要に応じて設定）',
          rates: clonedRates,
          gasRates: clonedGasRates
        };
      }
      if (!ratesData.months[targetYm].gasRates) {
        const clonedGasRates = {};
        for (const [gKey, prevObj] of Object.entries(prevGasRates)) {
          clonedGasRates[gKey] = { ...prevObj, provisional: true };
        }
        ratesData.months[targetYm].gasRates = clonedGasRates;
      }
      for (const [gKey, val] of Object.entries(newMonthUpdates)) {
        ratesData.months[targetYm].rates[gKey] = val;
      }
      for (const [gKey, val] of Object.entries(newGasMonthUpdates)) {
        ratesData.months[targetYm].gasRates[gKey] = val;
      }

      // 最新月のラベルに「（最新）」を付け直す
      const sortedMonths = Object.keys(ratesData.months).sort().reverse();
      sortedMonths.forEach((mk, idx) => {
        const [my, mm] = mk.split('-');
        const hasProv =
          Object.values(ratesData.months[mk].rates || {}).some((r) => r && r.provisional) ||
          Object.values(ratesData.months[mk].gasRates || {}).some((r) => r && r.provisional);
        ratesData.months[mk].label =
          idx === 0
            ? `${my}年${Number(mm)}月分（最新${hasProv ? '・一部暫定' : '確定'}）`
            : `${my}年${Number(mm)}月分`;
      });
    }

    if (monthRows.length > 0) {
      const tableLines = [
        `### ${targetYm} 電気の巡回結果（更新: ${monthUpdatedCount}件）`,
        '',
        '| ステータス | 電力会社・グループ | 単価変化（前月差） | 参照元 | AI読み取り根拠・警告 |',
        '|---|---|---|---|---|',
        ...monthRows.map(
          (r) =>
            `| ${r.status} | ${escapeMd(r.group)} | ${r.change} | [公式リンク](${r.url}) | ${escapeMd(r.quote).slice(0, 140)} |`
        ),
        ''
      ];
      reportSections.push(tableLines.join('\n'));
    }

    if (gasMonthRows.length > 0) {
      const gasTableLines = [
        `### ${targetYm} 都市ガスの巡回結果（更新: ${gasMonthUpdatedCount}件）`,
        '',
        '| ステータス | ガス会社・グループ | 単価変化（前月差） | 参照元 | AI読み取り根拠・警告 |',
        '|---|---|---|---|---|',
        ...gasMonthRows.map(
          (r) =>
            `| ${r.status} | ${escapeMd(r.group)} | ${r.change} | [公式リンク](${r.url}) | ${escapeMd(r.quote).slice(0, 140)} |`
        ),
        ''
      ];
      reportSections.push(gasTableLines.join('\n'));
    }
  }

  const hasChanges = totalUpdatedGroups > 0;
  const hasWarnings = totalWarnings > 0;

  if (hasChanges) {
    ratesData.updatedAt = new Date().toISOString();
    // months を新しい月順に並べ替えて保存
    const orderedMonths = {};
    for (const k of Object.keys(ratesData.months).sort().reverse()) {
      orderedMonths[k] = ratesData.months[k];
    }
    ratesData.months = orderedMonths;

    if (!DRY_RUN) {
      fs.writeFileSync(RATES_PATH, JSON.stringify(ratesData, null, 2) + '\n', 'utf8');
      console.log(`rates.json を更新しました（更新グループ数: ${totalUpdatedGroups}）`);
    } else {
      console.log(`[DRY_RUN] rates.json の書き込みをスキップしました（更新候補: ${totalUpdatedGroups}）`);
    }
  } else {
    console.log('新しく公開された単価はありませんでした（rates.json 変更なし）');
  }

  const headerBadge = hasWarnings
    ? '> [!WARNING]\n> **要確認項目が ' + totalWarnings + ' 件あります。** 下表の「公式リンク」から該当社の単価を確認のうえ Merge してください。'
    : '> [!TIP]\n> **全項目で異常値なし（自動検証クリア）。** 数値に問題がなければ「Merge pull request」をクリックして公開できます。';

  const prBody = [
    '## 電気料金・燃調費 自動巡回レポート（安心モード）',
    '',
    headerBadge,
    '',
    `- 実行日時 (UTC): ${new Date().toISOString()}`,
    `- 使用モデル: \`${model}\``,
    `- 更新件数: **${totalUpdatedGroups} グループ** / 警告・失敗: **${totalWarnings} 件**`,
    '',
    ...reportSections,
    '---',
    '### Merge 前チェックリスト',
    '- [ ] 「⚠️ 要確認」または「❌」が付いた項目がある場合、公式リンクで実数を確認した',
    '- [ ] 国の値引き（政府支援）がある月は、`rates.json` の `govDiscount` / `govEnabled` も必要に応じて確認した',
    '- [ ] 問題なければ **Merge pull request** を押して Cloudflare Pages へ自動反映'
  ].join('\n');

  if (!DRY_RUN) {
    fs.writeFileSync(PR_BODY_PATH, prBody + '\n', 'utf8');
  }

  writeGithubOutput('has_changes', String(hasChanges));
  writeGithubOutput('has_warnings', String(hasWarnings));
  writeGithubOutput('updated_count', String(totalUpdatedGroups));
  writeGithubOutput('warning_count', String(totalWarnings));
}

main().catch((err) => {
  console.error('更新スクリプトエラー:', err);
  process.exit(1);
});
