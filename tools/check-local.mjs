// Connects to each local service from docker-compose.yml and reports. Exit 1 on any failure.
import pg from "pg";

const adminUrl =
  process.env.LOCAL_ADMIN_DATABASE_URL ??
  "postgres://postgres:postgres-dev-only@127.0.0.1:54322/partnersync";
const s3 = process.env.LOCAL_S3_ENDPOINT ?? "http://127.0.0.1:8333";
const mail = process.env.LOCAL_MAILPIT_URL ?? "http://127.0.0.1:8025";
let failed = false;
const report = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!ok) failed = true;
};

const client = new pg.Client({ connectionString: adminUrl });
try {
  await client.connect();
  await client.query("create extension if not exists vector");
  const v = await client.query(
    "select version() as v, (select extversion from pg_extension where extname = 'vector') as vec",
  );
  report("postgres", true, `${v.rows[0].v.split(",")[0]}, pgvector ${v.rows[0].vec}`);
} catch (e) {
  report("postgres", false, String(e.message));
} finally {
  await client.end().catch(() => {});
}

for (const [name, url, okStatuses] of [
  ["s3", s3, [200, 403]],
  ["mailpit", `${mail}/api/v1/info`, [200]],
]) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    report(name, okStatuses.includes(res.status), `HTTP ${res.status} from ${url}`);
  } catch (e) {
    report(name, false, String(e.message));
  }
}
process.exit(failed ? 1 : 0);
