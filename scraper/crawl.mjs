import * as cheerio from "cheerio";
import pg from "pg";

const DB_URL = process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5433/trustmrr";
const BASE = "https://trustmrr.com";
const UA = "Mozilla/5.0 (compatible; local-trustmrr-mirror/1.0)";
const CONCURRENCY = Number(process.env.CONCURRENCY || 5);
const DELAY_MS = Number(process.env.DELAY_MS || 120);

const pool = new pg.Pool({ connectionString: DB_URL });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "$3.57M" / "$9.1k" / "$21" / "$4" -> integer cents
function moneyToCents(s) {
  if (!s) return null;
  const m = String(s).replace(/[, ]/g, "").match(/\$?([\d.]+)\s*([kKmMbB])?/);
  if (!m) return null;
  let n = parseFloat(m[1]);
  const suf = (m[2] || "").toLowerCase();
  if (suf === "k") n *= 1e3;
  else if (suf === "m") n *= 1e6;
  else if (suf === "b") n *= 1e9;
  return Math.round(n * 100);
}

async function fetchText(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html" } });
      if (res.status === 429 || res.status >= 500) {
        await sleep(800 * (i + 1));
        continue;
      }
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(600 * (i + 1));
    }
  }
  return null;
}

// Parse the consistent meta description present on every /startup/{slug} page.
// e.g. "QuickClip is a b2c productivity based in Pakistan, founded in 2026.
//       $4/month in verified Paddle revenue. $6 MRR. 289 visitors in the last 30 days.
//       Ahrefs Domain Rating 0/100. growing 100% month-over-month."
function parseDetail(html, slug) {
  const $ = cheerio.load(html);
  const title = $("title").text() || "";
  const desc =
    $('meta[name="description"]').attr("content") ||
    $('meta[property="og:description"]').attr("content") ||
    "";

  const name = (title.split(" - ")[0] || "").trim() || null;
  const out = {
    slug,
    name,
    description: desc || null,
    category: null,
    country: null,
    founded_year: null,
    mrr_cents: null,
    last30_cents: null,
    payment_providers: [],
    visitors_30d: null,
    domain_rating: null,
    mom_growth: null,
  };

  let m;
  if ((m = desc.match(/ is an? (.+?) based in (.+?),/i))) {
    out.category = m[1].trim();
    out.country = m[2].trim();
  } else if ((m = desc.match(/ is an? (.+?)\./i))) {
    out.category = m[1].trim();
  }
  if ((m = desc.match(/founded in (\d{4})/i))) out.founded_year = Number(m[1]);
  if ((m = desc.match(/\$([\d.,]+[kKmMbB]?)\/month in verified (\w+) revenue/i))) {
    out.last30_cents = moneyToCents(m[1]);
    out.payment_providers = [m[2]];
  } else if ((m = desc.match(/in verified (\w+) revenue/i))) {
    out.payment_providers = [m[1]];
  }
  if ((m = desc.match(/\$([\d.,]+[kKmMbB]?)\s*MRR/i))) out.mrr_cents = moneyToCents(m[1]);
  if ((m = desc.match(/([\d.,]+)\s*visitors/i))) out.visitors_30d = Number(m[1].replace(/,/g, ""));
  if ((m = desc.match(/Domain Rating (\d+)\/100/i))) out.domain_rating = Number(m[1]);
  if ((m = desc.match(/growing\s*(-?[\d.]+)%/i))) out.mom_growth = parseFloat(m[1]);

  // Some pages list only "$X/month in verified revenue" with no explicit "$X MRR".
  // Treat that monthly figure as MRR so the column is usable, but flag the estimate.
  let mrr_estimated = false;
  if (out.mrr_cents == null && out.last30_cents != null) {
    out.mrr_cents = out.last30_cents;
    mrr_estimated = true;
  }

  out.raw = { title, description: desc, mrr_estimated };
  return out;
}

// Parse the for-sale marketplace rows on the homepage.
// row text: "FOR SALE{Name}{Category}Revenue${MRR}Price${Price}Multiple{X}x"
function parseHomepage(html) {
  const $ = cheerio.load(html);
  const seen = new Map();
  $('a[href^="/startup/"]').each((_, el) => {
    const href = $(el).attr("href");
    const slug = href.replace("/startup/", "").replace(/[/?#].*$/, "");
    if (seen.has(slug)) return;
    let node = $(el);
    for (let d = 0; d < 6; d++) {
      node = node.parent();
      const t = node.text().replace(/\s+/g, " ").trim();
      if (/\$/.test(t) && t.length < 400) {
        const rev = t.match(/Revenue\s*\$([\d.,]+[kKmMbB]?)/i);
        const price = t.match(/Price\s*\$([\d.,]+[kKmMbB]?)/i);
        const mult = t.match(/Multiple\s*([\d.]+)x/i);
        seen.set(slug, {
          slug,
          is_for_sale: /FOR SALE/i.test(t),
          mrr_cents: rev ? moneyToCents(rev[1]) : null,
          asking_price_cents: price ? moneyToCents(price[1]) : null,
          multiple: mult ? parseFloat(mult[1]) : null,
        });
        break;
      }
    }
  });
  return [...seen.values()];
}

async function upsertDetail(r) {
  await pool.query(
    `INSERT INTO startups
       (slug,name,description,category,country,founded_year,mrr_cents,last30_cents,
        payment_providers,visitors_30d,domain_rating,mom_growth,raw,scraped_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
     ON CONFLICT (slug) DO UPDATE SET
       name=COALESCE(EXCLUDED.name,startups.name),
       description=COALESCE(EXCLUDED.description,startups.description),
       category=COALESCE(EXCLUDED.category,startups.category),
       country=COALESCE(EXCLUDED.country,startups.country),
       founded_year=COALESCE(EXCLUDED.founded_year,startups.founded_year),
       mrr_cents=COALESCE(EXCLUDED.mrr_cents,startups.mrr_cents),
       last30_cents=COALESCE(EXCLUDED.last30_cents,startups.last30_cents),
       payment_providers=CASE WHEN array_length(EXCLUDED.payment_providers,1) IS NOT NULL
                              THEN EXCLUDED.payment_providers ELSE startups.payment_providers END,
       visitors_30d=COALESCE(EXCLUDED.visitors_30d,startups.visitors_30d),
       domain_rating=COALESCE(EXCLUDED.domain_rating,startups.domain_rating),
       mom_growth=COALESCE(EXCLUDED.mom_growth,startups.mom_growth),
       raw=COALESCE(startups.raw,'{}'::jsonb) || EXCLUDED.raw,
       scraped_at=now()`,
    [r.slug, r.name, r.description, r.category, r.country, r.founded_year, r.mrr_cents,
     r.last30_cents, r.payment_providers, r.visitors_30d, r.domain_rating, r.mom_growth, r.raw]
  );
}

async function upsertMarket(r) {
  await pool.query(
    `INSERT INTO startups (slug,is_for_sale,mrr_cents,asking_price_cents,multiple,rank,scraped_at)
     VALUES ($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT (slug) DO UPDATE SET
       is_for_sale=EXCLUDED.is_for_sale,
       mrr_cents=COALESCE(EXCLUDED.mrr_cents,startups.mrr_cents),
       asking_price_cents=COALESCE(EXCLUDED.asking_price_cents,startups.asking_price_cents),
       multiple=COALESCE(EXCLUDED.multiple,startups.multiple),
       rank=COALESCE(EXCLUDED.rank,startups.rank)`,
    [r.slug, r.is_for_sale, r.mrr_cents, r.asking_price_cents, r.multiple, r.rank]
  );
}

async function getSlugs() {
  const idx = await fetchText(`${BASE}/sitemap.xml`);
  const maps = [...idx.matchAll(/<loc>([^<]+sitemap-\d+\.xml)<\/loc>/g)].map((m) => m[1]);
  const slugs = new Set();
  for (const map of maps) {
    const xml = await fetchText(map);
    for (const m of xml.matchAll(/\/startup\/([a-z0-9-]+)/g)) slugs.add(m[1]);
  }
  return [...slugs];
}

async function existingSlugs() {
  const { rows } = await pool.query("SELECT slug FROM startups WHERE description IS NOT NULL");
  return new Set(rows.map((r) => r.slug));
}

async function runPool(items, worker) {
  let i = 0, done = 0, errs = 0;
  const tick = setInterval(() => process.stdout.write(`\r  ${done}/${items.length} (err ${errs})   `), 1000);
  async function next() {
    while (i < items.length) {
      const item = items[i++];
      try { await worker(item); } catch { errs++; }
      done++;
      if (DELAY_MS) await sleep(DELAY_MS);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, next));
  clearInterval(tick);
  process.stdout.write(`\r  ${done}/${items.length} (err ${errs})   \n`);
}

async function main() {
  const mode = process.argv[2] || "--full";
  const force = process.argv.includes("--force");

  if (mode === "--homepage") {
    console.log("Fetching homepage marketplace…");
    const html = await fetchText(`${BASE}/`);
    const rows = parseHomepage(html);
    rows.forEach((r, idx) => (r.rank = idx + 1));
    for (const r of rows) await upsertMarket(r);
    console.log(`Upserted ${rows.length} marketplace rows.`);
  } else {
    console.log("Reading sitemaps…");
    const slugs = await getSlugs();
    console.log(`Found ${slugs.length} startup slugs.`);
    let todo = slugs;
    if (!force) {
      const have = await existingSlugs();
      todo = slugs.filter((s) => !have.has(s));
      console.log(`Already scraped ${have.size}; ${todo.length} remaining.`);
    }
    await runPool(todo, async (slug) => {
      const html = await fetchText(`${BASE}/startup/${slug}`);
      if (!html) return;
      await upsertDetail(parseDetail(html, slug));
    });
    console.log("Full crawl done.");
  }
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
