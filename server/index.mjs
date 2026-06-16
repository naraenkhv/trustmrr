import Fastify from "fastify";
import fstatic from "@fastify/static";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_URL = process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5433/trustmrr";
const PORT = Number(process.env.PORT || 3000);

const pool = new pg.Pool({ connectionString: DB_URL });
const app = Fastify({ logger: false });

await app.register(fstatic, { root: join(__dirname, "..", "public") });

const SORTABLE = new Set([
  "mrr_cents", "asking_price_cents", "multiple", "mom_growth",
  "domain_rating", "visitors_30d", "founded_year", "name", "scraped_at",
]);

app.get("/api/categories", async () => {
  const { rows } = await pool.query(
    "SELECT category, count(*)::int n FROM startups WHERE category IS NOT NULL GROUP BY category ORDER BY n DESC"
  );
  return rows;
});

app.get("/api/stats", async () => {
  const { rows } = await pool.query(
    `SELECT count(*)::int total,
            count(*) FILTER (WHERE is_for_sale)::int for_sale,
            count(*) FILTER (WHERE mrr_cents IS NOT NULL)::int with_mrr,
            count(*) FILTER (WHERE description IS NOT NULL)::int with_detail
     FROM startups`
  );
  return rows[0];
});

app.get("/api/startups", async (req) => {
  const q = req.query;
  const where = [];
  const params = [];
  const add = (sql, val) => { params.push(val); where.push(sql.replace("?", `$${params.length}`)); };

  if (q.q) add("name ILIKE ?", `%${q.q}%`);
  if (q.category) add("category = ?", q.category);
  if (q.country) add("country = ?", q.country);
  if (q.minMrr) add("mrr_cents >= ?", Math.round(Number(q.minMrr) * 100));
  if (q.maxMrr) add("mrr_cents <= ?", Math.round(Number(q.maxMrr) * 100));
  if (q.minPrice) add("asking_price_cents >= ?", Math.round(Number(q.minPrice) * 100));
  if (q.maxPrice) add("asking_price_cents <= ?", Math.round(Number(q.maxPrice) * 100));
  if (q.maxMultiple) add("multiple <= ?", Number(q.maxMultiple));
  if (q.minGrowth) add("mom_growth >= ?", Number(q.minGrowth));
  if (q.minDr) add("domain_rating >= ?", Number(q.minDr));
  if (q.foundedAfter) add("founded_year >= ?", Number(q.foundedAfter));
  if (q.forSale === "true") where.push("is_for_sale = true");
  if (q.provider) add("? = ANY(payment_providers)", q.provider);

  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";

  const sort = SORTABLE.has(q.sort) ? q.sort : "mrr_cents";
  const dir = q.dir === "asc" ? "ASC" : "DESC";
  const limit = Math.min(Number(q.limit) || 100, 500);
  const offset = Number(q.offset) || 0;

  const countSql = `SELECT count(*)::int total FROM startups ${whereSql}`;
  const total = (await pool.query(countSql, params)).rows[0].total;

  const dataSql = `
    SELECT slug, name, category, country, founded_year,
           mrr_cents, asking_price_cents, multiple, mom_growth,
           domain_rating, visitors_30d, is_for_sale, payment_providers,
           (raw->>'mrr_estimated')::boolean AS mrr_estimated
    FROM startups
    ${whereSql}
    ORDER BY ${sort} ${dir} NULLS LAST, slug ASC
    LIMIT ${limit} OFFSET ${offset}`;
  const { rows } = await pool.query(dataSql, params);
  return { total, limit, offset, rows };
});

app.listen({ port: PORT, host: "0.0.0.0" }).then(() => {
  console.log(`trustmrr-local on http://localhost:${PORT}`);
});
