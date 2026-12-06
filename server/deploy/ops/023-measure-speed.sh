# Speed after the incremental-sync release (PR #111, live since
# 2026-12-04 17:05 UTC). Read-only, nothing personal leaves the server:
#   • how many documents the busiest school has;
#   • real users' response times from the API log, before vs after;
#   • opening the app the old way (every collection whole) vs the new way
#     (first visit, and a repeat visit that asks only for what changed),
#     run from inside the server against the live database.
# → /api/health → diag
set -o pipefail

sleep 60 # let the API settle after the update that brought this script

q() { docker compose exec -T db psql -U interno -d interno -At -c "$1"; }

# The school with the most students, and an active owner there — the bench
# signs a 10-minute token for that account itself (no password involved).
bench_user=$(q "
  SELECT e.id || ',' || e.tenant_id || ',' || e.token_version
    FROM employees e
    JOIN (SELECT tenant_id, count(*) n FROM students GROUP BY tenant_id ORDER BY n DESC LIMIT 1) t USING (tenant_id)
   WHERE e.role = 'owner' AND coalesce(e.status, '') NOT IN ('fired', 'pending', 'rejected')
     AND coalesce((e.data->>'deleted')::boolean, false) = false
   ORDER BY e.created_at LIMIT 1" 2>/dev/null)

volumes=$(q "SELECT json_build_object(
  'students', (SELECT count(*) FROM students), 'payments', (SELECT count(*) FROM payments),
  'groups', (SELECT count(*) FROM groups), 'employees', (SELECT count(*) FROM employees),
  'schools', (SELECT count(*) FROM tenants),
  'studentsMB', round(pg_total_relation_size('students') / 1048576.0, 1),
  'paymentsMB', round(pg_total_relation_size('payments') / 1048576.0, 1),
  'tombstones', (SELECT count(*) FROM doc_tombstones),
  'migration009', EXISTS (SELECT 1 FROM schema_migrations WHERE name = '009_sync.sql'))" 2>&1)

logs=$(docker compose logs --no-color --no-log-prefix api 2>/dev/null \
  | docker compose run --rm --no-deps -T -e DEPLOYED_AT=2026-12-04T17:05:00Z api node scripts/measure-speed.js logs 2>&1)

bench=$(docker compose run --rm -T -e API=http://api:3000 -e BENCH_USER="$bench_user" api node scripts/measure-speed.js bench 2>&1)

docker compose run --rm --no-deps -T api node -e '
  const [volumes, logs, bench] = process.argv.slice(1)
  const parse = (t) => { try { return JSON.parse(t) } catch { return { error: String(t).replace(/[0-9a-f]{20,}/gi, "…").slice(-400) } } }
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), kind: "speed",
    volumes: parse(volumes), live: parse(logs), bench: parse(bench) }))
' "$volumes" "$logs" "$bench" > state/diag.json.tmp
code=$?
[ -s state/diag.json.tmp ] && mv state/diag.json.tmp state/diag.json
exit $code
