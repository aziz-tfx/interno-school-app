# 023 found payments at 103 MB for ~1200 rows (~85 KB each) and a full
# load of the app at ~100 MB. Which fields are that big — names and sizes
# only, no values — and how much of it gzip saves on the way to browsers.
# Also the API's log level (023 found no request lines in its log).
# → /api/health → diag
set -o pipefail

q() { docker compose exec -T db psql -U interno -d interno -At -c "$1"; }

fields() { # top fields of a table by total size
  q "SELECT coalesce(json_agg(r), '[]') FROM (
       SELECT key AS field, count(*) AS docs,
              round(sum(pg_column_size(value)) / 1048576.0, 2) AS mb,
              round(avg(pg_column_size(value)))::int AS avg_bytes,
              max(pg_column_size(value)) AS max_bytes,
              max(left(jsonb_typeof(value), 6)) AS type,
              bool_or(value::text LIKE '\"data:%') AS data_url,
              bool_or(value::text ~ '^\"https?://') AS url
         FROM $1, jsonb_each(data) GROUP BY key ORDER BY sum(pg_column_size(value)) DESC LIMIT 8) r"
}

# one level deeper for the biggest object fields of payments
nested=$(q "SELECT coalesce(json_agg(r), '[]') FROM (
  SELECT f.key || '.' || n.key AS field, count(*) AS docs,
         round(sum(pg_column_size(n.value)) / 1048576.0, 2) AS mb,
         bool_or(n.value::text LIKE '\"data:%') AS data_url
    FROM payments, jsonb_each(data) f, jsonb_each(CASE WHEN jsonb_typeof(f.value) = 'object' THEN f.value ELSE '{}' END) n
   GROUP BY 1 ORDER BY sum(pg_column_size(n.value)) DESC LIMIT 8) r")

sizes=$(q "SELECT json_build_object(
  'payments', json_build_object('rows', count(*), 'mb', round(sum(pg_column_size(data)) / 1048576.0, 1),
     'p50_kb', round(percentile_cont(0.5) WITHIN GROUP (ORDER BY pg_column_size(data)) / 1024.0),
     'p90_kb', round(percentile_cont(0.9) WITHIN GROUP (ORDER BY pg_column_size(data)) / 1024.0),
     'over_100kb', count(*) FILTER (WHERE pg_column_size(data) > 102400),
     'since_2026_11', count(*) FILTER (WHERE data->>'date' >= '2026-11'),
     'mb_since_2026_11', round(sum(pg_column_size(data)) FILTER (WHERE data->>'date' >= '2026-11') / 1048576.0, 1)),
  'employees_mb', (SELECT round(sum(pg_column_size(data)) / 1048576.0, 1) FROM employees),
  'students_mb', (SELECT round(sum(pg_column_size(data)) / 1048576.0, 1) FROM students)) FROM payments")

payments=$(fields payments)
employees=$(fields employees)
level=$(docker compose exec -T api sh -c 'echo "${LOG_LEVEL:-info (default)}"' 2>/dev/null | tr -d '\r')

# gzip ratio of the documents themselves (what Caddy would save)
gzip_ratio=$(q "COPY (SELECT data FROM payments) TO STDOUT" | head -c 60000000 | {
  raw=$(tee >(gzip -6 | wc -c > /tmp/gz.$$) | wc -c); sleep 1; echo "{\"rawKB\":$((raw / 1024)),\"gzipKB\":$(( $(cat /tmp/gz.$$) / 1024 ))}"; rm -f /tmp/gz.$$; })

docker compose run --rm --no-deps -T api node -e '
  const [sizes, payments, nested, employees, level, gz] = process.argv.slice(1)
  const parse = (t) => { try { return JSON.parse(t) } catch { return { error: String(t).slice(-300) } } }
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), kind: "doc-sizes",
    sizes: parse(sizes), paymentFields: parse(payments), paymentNested: parse(nested),
    employeeFields: parse(employees), logLevel: level, paymentsGzip: parse(gz) }))
' "$sizes" "$payments" "$nested" "$employees" "$level" "$gzip_ratio" 2>/dev/null > state/diag.json.tmp
code=$?
[ -s state/diag.json.tmp ] && mv state/diag.json.tmp state/diag.json
exit $code
