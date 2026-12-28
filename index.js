const axios = require('axios');
const cheerio = require('cheerio');

const RAW_TARGET = process.env.TARGET_DOMAIN || 'https://taraftarium24bjk43.com/';
const TARGET_DOMAIN = RAW_TARGET.replace(/\/+$/, '');
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 60000);
const cache = new Map();

const YASAKLI_KELIMELER = [
    'gizlilik', 'iletisim', 'anasayfa', 'reklam', 'bonus', 'casino', 'slot',
    'bahis', 'freespin', 'deneme', 'yatirim', 'cekilis', 'giris', 'twitter',
    'telegram', 'app', 'indir', 'hakkimizda', 'etiket', 'iletiket', 'kategori',
    'cookie', 'copyright', 'taraftarium', 'canli mac izle', 'sponsor', 'promo'
];

const REKLAM_URL_DESENI = /(?:\/go\/|\/out\/|\/clk|aff=|affiliate|banner|popup|popunder|doubleclick|googlesyndication|adserver|vast|vpaid|ima3|preroll|midroll|postroll|ads\.)/i;

function resolveUrl(href, baseUrl) {
    if (!href) return null;
    try {
        return new URL(String(href).trim(), `${baseUrl}/`).toString();
    } catch {
        return null;
    }
}

function normalizeDomain(raw) {
    if (!raw) return TARGET_DOMAIN;
    try {
        const u = new URL(String(raw).trim());
        return `${u.protocol}//${u.host}`;
    } catch {
        return TARGET_DOMAIN;
    }
}

function buildHeaders(domain) {
    return {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': `${domain}/`,
        'Origin': domain,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7'
    };
}

function getCache(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    return {
        data: entry.data,
        expired: Date.now() > entry.expiresAt
    };
}

function setCache(key, data) {
    cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function reklamMi(title = '', href = '') {
    const t = String(title).toLowerCase();
    const u = String(href).toLowerCase();
    return YASAKLI_KELIMELER.some((k) => t.includes(k)) || REKLAM_URL_DESENI.test(u);
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
    res.setHeader(
        'Access-Control-Allow-Headers',
        'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
    );

    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
    }

    const activeDomain = normalizeDomain(req.query.domain);
    const headers = buildHeaders(activeDomain);

    try {
        // Maç detay veya yayın linkini (m3u8 veya iframe) çözme isteği
        if (req.query.getStream && req.query.url) {
            const pageUrl = resolveUrl(req.query.url, activeDomain);
            if (!pageUrl) {
                return res.status(400).json({ basarili: false, message: 'Geçersiz url.' });
            }

            const cacheKey = `stream:${pageUrl}`;
            const cached = getCache(cacheKey);
            if (cached && !cached.expired) {
                return res.status(200).json({ ...cached.data, cached: true });
            }

            const matchPage = await axios.get(pageUrl, { headers, timeout: 8000 });
            const html = String(matchPage.data || '');
            const $ = cheerio.load(html);

            let streamUrl = null;
            let type = null;

            const m3u8Match = html.match(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/i);
            if (m3u8Match && !REKLAM_URL_DESENI.test(m3u8Match[1])) {
                streamUrl = m3u8Match[1];
                type = 'hls';
            } else {
                const candidates = [];
                $('iframe').each((_, el) => {
                    const src = $(el).attr('src') || $(el).attr('data-src');
                    if (src) candidates.push(src);
                });

                const regexMatches = [...html.matchAll(/<iframe[^>]+(?:src|data-src)=["']([^"']+)["']/gi)];
                for (const m of regexMatches) {
                    if (m[1]) candidates.push(m[1]);
                }

                for (const rawSrc of candidates) {
                    const resolved = resolveUrl(rawSrc, pageUrl);
                    if (!resolved) continue;
                    if (REKLAM_URL_DESENI.test(resolved)) continue;
                    streamUrl = resolved;
                    type = 'iframe';
                    break;
                }
            }

            if (streamUrl) {
                const payload = { basarili: true, type, streamUrl };
                setCache(cacheKey, payload);
                return res.status(200).json({ ...payload, cached: false });
            }

            return res.status(200).json({ basarili: false, message: 'Yayın adresi çözülemedi.' });
        }

        // Ana sayfadan temiz maç ve kanal listesini çekme
        const listKey = `list:${activeDomain}`;
        const cachedList = getCache(listKey);
        if (cachedList && !cachedList.expired) {
            return res.status(200).json({ ...cachedList.data, cached: true });
        }

        const { data } = await axios.get(activeDomain, { headers, timeout: 8000 });
        const $ = cheerio.load(String(data || ''));
        const maclar = [];
        const seen = new Set();

        $('a').each((_, element) => {
            const href = $(element).attr('href');
            const title = $(element).text().trim().replace(/\s+/g, ' ');

            if (!href || title.length <= 3) return;
            if (reklamMi(title, href)) return;

            const lowerTitle = title.toLowerCase();
            const hasTime = /\d{2}:\d{2}/.test(title);
            const hasVs = lowerTitle.includes(' - ') || lowerTitle.includes(' v ') || lowerTitle.includes('vs');
            const isChannel =
                lowerTitle.includes('bein') ||
                lowerTitle.includes('spor') ||
                lowerTitle.includes('tivibu') ||
                lowerTitle.includes('s sport');

            if (!hasTime && !hasVs && !isChannel) return;

            const timeMatch = title.match(/\b\d{2}:\d{2}\b/);
            const time = timeMatch ? timeMatch[0] : 'CANLI';
            const fullUrl = resolveUrl(href, activeDomain);

            if (!fullUrl || REKLAM_URL_DESENI.test(fullUrl) || seen.has(fullUrl)) return;
            seen.add(fullUrl);

            maclar.push({
                title,
                time,
                pageUrl: fullUrl
            });
        });

        const payload = { basarili: true, toplam: maclar.length, maclar };
        setCache(listKey, payload);
        return res.status(200).json({ ...payload, cached: false });
    } catch (error) {
        const fallbackKey = req.query.getStream && req.query.url
            ? `stream:${resolveUrl(req.query.url, activeDomain)}`
            : `list:${activeDomain}`;
        const fallback = getCache(fallbackKey);

        if (fallback) {
            return res.status(200).json({ ...fallback.data, cached: true, stale: true });
        }

        return res.status(500).json({
            basarili: false,
            status: error.response?.status || null,
            hata: error.message
        });
    }
};
