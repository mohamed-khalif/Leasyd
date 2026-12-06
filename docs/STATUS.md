# Status

Where the project stands, what is running on AWS, and how to pick it up.
Last updated: 2026-10-16. Detail: `docs/observability-plan.md` (the plan, with results per phase)
and `infra/README.md` (deploy and test commands per phase).

## What exists

A serverless, multi-tenant observability back end on AWS (us-east-1, account 199301651524):

| Area | Phase | State |
|---|---|---|
| Storage, IAM boundary, budget ($50, alerts to AWSkhalif@gmail.com) | 0 | live |
| Compaction: raw OTLP JSON -> sorted Parquet, crash-safe | 2 | live, tested |
| Index lookups with bloom filters | 3 | live, tested |
| Tenant-aware storage and IAM isolation | T1 | live, tested |
| Authenticated ingest: API Gateway + API keys + per-tenant Firehose | T2 | live, tested |
| Fast lane: data searchable in ~30 s | T3 | live, tested |
| Traces and metrics | T4 | live, tested |
| Tenant operations: create, rotate, revoke, usage, delete | T5 | live, tested |
| Scale: day + hour ID filters, faster fast lane, fixes found under load | T6 | live, tested at 1, 10, 50 GB/h |
| Query engine with fan-out (`obs-query`), column-only reads | 4-5 | live, tested |
| Firehose cost cut (compress before Firehose) | T6 | live, tested: $0.143 -> $0.077/GB at 10 GB/h |
| Fast lane writes Parquet; per-tenant Firehose buffer (`tune`) | T6 | live, tested at 50 GB/h: freshness p99 38 s, queries pass |
| Failure visibility: fast-lane dead-letter queue + redrive, compaction/ingest/query alarms, freshness canary | T7 | live, each alarm proven by an injected failure |
| Watching Leasyd itself (more of it): the canary also loads the web app and checks the app API every 15 minutes (alarm after 2 failed checks in a row); error alarms on every function (adds recent indexer, tenant admin, account API, synthetics API, demo, AI); "stopped running" alarms on the synthetics scheduler, alert evaluator, demo and tenant sweep; Lambda throttling, obs-tenants throttling, SES bounce/complaint rates; CloudWatch dashboard Leasyd-health. All alarms email the obs-alerts subscriber | T7 | built (canary tests, cfn-lint); deployed; the cost budget is phase0's obs-account-monthly and check each new alarm on AWS |
| Free trial, no card: a self-service sign-up gets 7 days (trial_ends_at); after it ingest answers 403 "trial ended" (not retried) and the account's synthetic checks stop; data stays searchable. A banner shows days left / ended with the contact address (support@leasyd.com); Settings shows "Free trial". `infra/tenant.sh upgrade <tenant>` (pay as you go: standard plan, keys moved to its usage plan, no cap) and `extend-trial <tenant> <days>` | TR1 | live, verified on AWS 2026-10-01 end to end with a real sign-up: trial set 7 days out and shown in the app; data accepted; trial ended early: 403 "free trial ended ... contact support@leasyd.com"; upgrade: key moved, data accepted again, app shows pay as you go. New API keys take ~90 s to work (AWS; Settings says so) |
| Website: landing page (product, screenshots of the demo, three-step setup, why Leasyd, trial) and pricing page (prices, included, estimator, trial, FAQ) in `site/`; obs-site (S3 + CloudFront, pretty URLs, CSP, 404 page) at www.leasyd.com via a delegated zone; leasyd.com forwarded by GoDaddy | WEB1 | built; to deploy: `infra/deploy-site.sh leasyd.com`, then the DNS records it prints |
| Security review (docs/SECURITY-REVIEW.md): per-tenant query limits (600 a minute on standard, 300 on the trial: a burst guard, one page runs 20-40 queries; 10 in the background; a daily search allowance of 20,000 units, none charged for a query with nothing to read; shown in Settings) and test-run limits; users can't change their email; 15-minute sign-in tokens; strict Content-Security-Policy on the web app | SEC1 | fixed and tested (unit tests; CSP checked in Chromium against real data; email change reproduced on AWS before the fix); live, verified on AWS 2026-10-01: 10 background searches a minute then 429 (another tenant unaffected); a tenant with an 11-unit allowance refused after it, Settings showing 11 of 11; 10 test runs a minute then 429; email change refused; 15-minute tokens; CSP header served |
| Customer query API: `POST /v1/query` with read-scoped keys (`infra/tenant.sh read-key`) | Q1 | live, tested on AWS (`infra/query-api-test.py`) |
| Customer logins: Cognito users per tenant (invite/remove), `/v1/app/me`, `/v1/app/query` | U1 | live, tested on AWS (`infra/login-test.py`) |
| Faults, soak | T6 | crash safety covered by tests and a real stuck-chunk recovery; soak not run |
| Web app (Leasyd): overview dashboards, logs explorer, trace view, sign-in; S3 + CloudFront, `/v1/*` proxied to the API | W1 | live, checked with real data through the API |
| Customer quick start (`docs/QUICKSTART.md`): any OpenTelemetry SDK over OTLP/HTTP; gRPC via the Collector | S1 | tested on AWS: Python, Node, Go, Java agent, Collector (gRPC in) |
| Own names: `https://ingest.leasyd.com` (API), `https://app.leasyd.com` (web app); only these two are delegated to Route 53 (`obs-dns`), leasyd.com's website stays at GoDaddy/Vercel | P1 | live; the canary sends through ingest.leasyd.com every minute (sent and found) |
| One-command up/down (`infra/up.sh`, `infra/down.sh`); data in `obs-state` survives a down | P1 | written, not yet run: this account still has the old stack layout (the full down/up was postponed) |
| Metrics explorer: every metric with its type; charts per kind (gauge avg/max/min/p95, counter rate per second from cumulative or delta points, histogram average and rate), split by service or any attribute. Query engine: `increase` aggregate (reset-aware, stitched across workers) | M1 | live; checked on AWS: a known counter sent through ingest reads back exactly (0.70/s, restart handled), histogram average and gauge exact; real load-test data split over 12 deployed workers equals 1 worker |
| Demo tenant `leasyd-demo`: live, realistic shop telemetry every minute (`obs-demo`), 24 h backfill; the canary also sends metrics | D1 | live: 24 h backfilled (4,320 requests, all accepted), 12 services, ~670k spans, 264k logs, 143k metric points a day; queries 2.6-3.5 s |
| Query engine: workers planned by file count too (a week of small files: 27 s -> 6 s, 1.7 s warm); counter increases never split inside a time overlap (was +7% on some days) | M1 | live; checked on the demo week against the generator's exact totals: every day equal |
| Synthetic HTTP checks, configured by customers in the portal: 1-10 steps, variables, values captured from responses (JSON path, regex, header) for later steps, headers, basic/bearer auth, KMS-encrypted secrets, assertions; every 1/5/15 min from us-east-1; each run is the tenant's own trace, metrics and (on failure) an ERROR log | S1 | live; checked on AWS 2026-09-29: a 3-step login flow ran every minute (run now + 7 scheduled, all passed, ~0.4 s); another tenant got 404 on every route and saw no data; 7 internal-address tricks refused (metadata IP, 10.x, localhost, ::1, DNS name to 169.254, redirect inside, decimal IP); a secret echoed back 4 times came out masked, and no secret appears in the stored check or telemetry. Found and fixed: request bodies arrive base64-encoded (`5a596d6`) |
| Browser checks: headless Chrome goes through the customer's site (open, click, type, choose, press, wait, check text/element/URL, save values); page speed (first byte, paints, load, layout shift), console and request errors, screenshots (on failure or every step, 30 days); desktop or mobile. Its own Lambda (container image built by CodeBuild) with no AWS access; every connection the page makes must go to a public address. Checks run every 1/5/15/30/45/60 min | S1 | live; checked on AWS 2026-09-30: a 4-step journey on pypi.org via the API (11 s cold, 1.8 s warm), a redirect to 169.254.169.254 refused, the typed secret painted over in the screenshot and absent from results, screenshots stored and served (other tenant: 404), scheduled runs recorded. Found and fixed: Chromium's --single-process made pages take 20 s in Lambda |
| 30-day retention: every tenant's data (all signals, every synthetic run) deleted nightly after 30 days plus today; queries never read earlier; 35-day bucket backstop | R1 | live; checked on AWS: logs sent dated 40 days back were indexed, then the retention job deleted their index entry and file (recent data kept); a full pass over 102 tenants took 41 s |
| Exclude a synthetic run (false alarm) with a reason, undo; maintenance windows (once / weekly in a time zone) whose runs don't count; SLOs over checks (availability or performance, 7/14/30 days): current level, error budget, bad vs allowed runs, burn rate, per day | R1 | live; checked on AWS: excluding a run took the check's counted runs from 4 to 3 (its run id matches exactly one result); a run inside a maintenance window was recorded excluded (5 runs, 4 counted); SLOs saved per tenant (another tenant sees none) |
| Alerts: email (SNS, confirmed once), Slack, signed webhooks; rules for a check failing N runs in a row and an SLO burning fast or low on budget; fire once, resolve; history as the tenant's logs; excluded runs never alert | A1 | live; checked on AWS 2026-09-30: a check failing on purpose fired on its 2nd failure (19:28) and resolved on its 1st pass (19:29), to a confirmed email and a webhook; an SLO alert fired on the next 5-minute evaluation with 60% good (3 of 5 runs, exactly the raw results); an internal webhook address refused; another tenant saw no channels or rules and couldn't use ours |
| Portal redesign: Home (services, failing checks, volumes, folding tracing/logging/metrics/alerting sections); Logs (views, severity counts, stacked severity chart, group by any field, Table/Groups/Patterns, column picker); Traces (views: traces, errors, DB, Gen AI, gRPC, HTTP, server spans; duration heat map with errors in red, click a cell for its spans; rate/errors/duration); Metrics (tree map by series or data points, list grouped by name); a synthetic check's Overview / Check runs / Settings, each run's steps, request and response in a side panel. Engine: `log:` duration buckets, `hash:attributes` series keys, `collapse` (series per metric). Runs record each step's request/response headers and a 2 KB body sample, credentials hidden | W2 | live; checked on AWS 2026-09-30 with the demo tenant, driving the deployed bundle against the live API: every page loads real data; the heat map's cells add up to the span count exactly (25,521) and its errors to the error count (82); a cell's span list returns exactly its count (74; 29 in the UI); series per metric equal distinct (service, attributes) in the raw points (17, 12, 4); a real 3-step run shows each step's request/response with Authorization, the bearer token, the password and the extracted user masked, and none of the secret values anywhere in the stored telemetry; another tenant can't read the run. Note: synthetic metrics count one series per run (each point carries its run id, needed to exclude runs) |
| Query data: PromQL across logs, spans and metrics (`leasyd.logs`, `leasyd.spans`, `leasyd.span.duration`, metrics by name; attributes as labels; `sum by` pushed down to the engine) in a Query Builder (Tracing / Logging / Metrics builders write the PromQL; several queries per chart; chart type, unit, legend, threshold; shareable link); read-only SQL (DuckDB) over the tables logs / spans / metrics, locked down to the tenant's own files. Guide: `docs/QUERYING.md` | Q2 | built and tested (26 PromQL tests against known data: exact counter rates with restarts, log counts by severity, span error %, p50/p99 within 5%; 16 SQL tests incl. file, network, settings and extension escapes refused even past the checker); live; checked on AWS 2026-09-30 against the JSON engine on the demo tenant: spans in an hour 23,074 = 23,074, server spans per service, error ratio, p95 per service (13 services), logs per severity range, a counter's increase (381 = 381) and CPU per service all identical; queries 1-3 s (7 days hourly 3.9 s); SQL counts identical (21,220), joins logs to root spans, 1 h in 3.6 s, 30 days (2,770 files) in 27 s (near the 29 s limit: longer ranges need async queries); every file / S3 / extension / settings escape refused; other tenants see only their own data. Found and fixed on AWS: SQL downloaded files one at a time (35 s for an hour); per-series PromQL labelled the service service.name; a rare DuckDB crash in a fresh worker (4 in a week, ~1 in 3,000 runs) now retried once |
| Check rules: alerts on any PromQL query (logs, spans, metrics); each series critical / degraded by threshold, held N minutes, checked every 1/5/15 min; firing, escalation and recovery grouped per rule; email, Slack, webhook; history; 'Create check rule' from the Query Builder; rule form with a 3-hour preview and each series' level now | A2 | live; checked on AWS 2026-10-01 on the demo tenant: spans/s by service, critical > 0.5, degraded > 0.2: the preview showed each service's level; on the first evaluation 4 services fired critical and 2 degraded (two messages, webhook delivered), the next 3 evaluations sent nothing (levels unchanged), raising the threshold resolved all 6 in one message; another tenant saw no rules and its previews only its own data; no state left behind for healthy series. Found and fixed: a broken query on save gave a 502 instead of a clear 400 (needs phaseA1 deployed) |
| Dashboards: per-tenant, versioned (a save over someone else's newer version is refused, not lost); list with search, favorites and create; a Service Name filter ($service_name) for every panel; grid of line / stacked-bar / number / text panels with titles, descriptions, legends and units (ms → years, bytes → MB, %); edit mode (add, edit, move, resize, remove panels; panel editor with live preview); clone; built-in read-only dashboards (service RED, process & HTTP metrics, synthetic checks); 'Add to dashboard' from the Query Builder. API /v1/app/dashboards (obs-alerts) | D2 | live, verified on AWS: create / list / edit / delete; a stale save gets 409 with who saved; another tenant gets 404 and an empty list; built-ins render on the demo's real data; Clone and edit + save work from the UI (fixed: built-in panel ids had hyphens the API refused). Pending deploy: compaction (SQL accepts epoch-second times, was a 502; clearer PromQL 'ends too early' error), alerts (panel ids may contain - and _), web (error-rate panels show 0 when nothing failed; check page counts failed runs over the whole range, not the latest 200; uptime shows 98.96% rather than a rounded 99.0%) |
| Span events in traces (markers on the waterfall, exceptions with stack traces in span details; the demo sends exceptions, cache misses and order milestones); `histogram_quantile` over customers' histogram metrics (`<name>_bucket` or the plain name, Prometheus' interpolation; engine aggregate `buckets`, cumulative rises stitched across workers); p50-p99 for histograms in the Query Builder, p95 on the Metrics page and the built-in HTTP dashboard | G1 | live, verified on AWS 2026-10-01: the demo's span events (exceptions, cache misses, order steps) show on the waterfall and in span details; PromQL p95 of http.server.request.duration equals a hand calculation from the raw buckets for all 10 services |
| Long queries: any query still running after 20 s (or sent with `async: true`) carries on as a job in obs-query-worker (up to 5 min); `GET /v1/app/query/{job}` (or `/v1/query/{job}`, read keys) answers 202 then the result; answers under `_results/jobs/<tenant>/`, expire after a day; the portal waits on its own, the SQL page sends ranges of a day or more as jobs | L1 | live, verified on AWS: a 30-day SQL over the demo (3,054 files, used to time out) answers 202 after 20 s and its job finishes in 54 s; sent as async, 27 s; same rows; another tenant gets 404 for the job |
| Self-service: public sign-up (`POST /v1/signup`, company + email) makes a free-plan tenant in the background and emails its owner a temporary password; never reveals who has an account; limited per address, per day and per email; Settings page (plan and today's data against the daily limit, connect-your-app snippet, API keys created and revoked by owners, team: invite as member or owner, remove) via `/v1/app/account` (obs-account-api, which only checks who may ask and calls obs-tenant-admin) | SS1 | live, verified on AWS: a sign-up through the public route made a free tenant and its owner in 42 s and sent the welcome email (SES simulator); the owner created a key and invited a member (emailed); existing users are owners; a tenant can't revoke another's key; Settings shows real usage |
| Daily data caps: ingest meters bytes per tenant per UTC day (`meter#<tenant>#<day>`, flushed every 10 s per container) and answers 429 + Retry-After once a capped tenant reaches its limit (free plan: 1 GB a day; standard: none; `infra/tenant.sh set-cap`); metering never fails a request | C1 | live, verified on AWS: with a 200 KB cap, 10 requests (400 records, all queryable) were accepted, then 429 with Retry-After until midnight UTC; refused bytes counted |
| Emails from Leasyd itself (invitations, welcome, "you already have an account") with Amazon SES from `no-reply@app.leasyd.com` (DKIM records in the app.leasyd.com Route 53 zone; obs-phaseE1) instead of Cognito's ~50 a day | E1 | live: SES sends from app.leasyd.com (DKIM); still in the SES sandbox until AWS grants production access (only verified recipients until then) |
| Uptime the same everywhere: check pages and dashboards follow the page's time range; dashboards group checks by id under their current name and count passed / all runs; PromQL's `check_excluded=""` also leaves out runs excluded by hand (read per query), so dashboards and check rules count exactly as check pages and SLOs | U2 | live, verified on AWS: 24 h 98.96% on both; excluding 1 then 2 real failures moved both to 99.31% then 99.65%; restored, both back to 98.96% |
| AI SRE ("Ask Leasyd AI"): ask in plain words; Claude Opus 5.5 on Amazon Bedrock (Messages API endpoint, IAM role; model configurable), or the Claude API directly when an Anthropic API key is in SSM `/obs/anthropic/api_key` (testing while Bedrock access is sorted; delete the parameter to go back) investigates with read-only tools over the tenant's data only (services overview, PromQL, log and span search, a trace, top values, SQL, synthetic checks, alerts), each step shown as it happens (polled), answers with evidence and links to traces; follow-ups keep the conversation (append-only, so thinking carries over); a refusal or missing model access shown plainly; per-tenant daily limit (free 20, standard 200), 25 tool rounds / 10 min a turn; live insights (error rate, p95, traffic, check uptime vs the period before) with Investigate; "Ask Leasyd AI" on traces and "Why did it fail?" on failed check runs. obs-ai (obs-phaseAI), routes /v1/app/ai/conversations | AI1 | live on the Claude API (Bedrock access still pending); verified on AWS 2026-10-12 through API Gateway on a qa tenant with a planted fault (found it, cited the trace) and by the owner on the demo; prompt caching on (measured $0.093 a question vs $0.108); every model call logged as `ai_usage`. Fixed after the demo test: SQL steps used 'SERVER'/'ERROR' on integer columns (8d8bf30, redeploy phaseAI) |
| Service map (services and their calls from spans, health, a side panel with tiles, summary and operations); trace view (span table with a collapsible tree, span panel with tabs, duration compare) | W1 | built, checked on the demo's real data; pending deploy (`infra/deploy-phaseW1.sh`) |
| JVM monitoring: built-in dashboard *Leasyd - JVM* (heap used / committed / max, heap and non-heap pools, GC count / time / pause, threads by state, classes, CPU) over the OpenTelemetry Java agent's `jvm.*` metrics; "JVM dashboard" button on Java services in the service map; `examples/java` (a small Java service + `run.sh` with the agent, straight to Leasyd) | W1 | built; every panel checked against a real Java service (agent 2.31.1) sending to AWS; pending deploy (`infra/deploy-phaseW1.sh`, and phase4 for: SQL/PromQL times in ms/ns answer 400, were a 502) |
| Node.js and hosts dashboards: *Leasyd - Node.js* (event loop delay p50/p90/p99 and utilization, V8 heap used / allocated and by space, GC count / time / pause, active resources) over OpenTelemetry's Node.js runtime metrics; *Leasyd - Hosts* (CPU, memory, load, disk I/O, network, file systems, processes, TCP connections) over the Collector's hostmetrics, with a Host filter (`$host_name`, values from `host.name`); service map buttons: Node.js dashboard for Node services, Host dashboard for any service with a host.name; `examples/nodejs` | W1 | built; every panel checked against a real Node.js service (auto-instrumentations-node 0.80) and Collector 0.161 hostmetrics sending to AWS; pending deploy (`infra/deploy-phaseW1.sh`) |
| **Retired 2026-12-06 (endpoint off, code kept):** AWS Lambda: a customer's CloudWatch metrics through a metric stream and their Firehose (`examples/aws/cloudwatch-metrics.yaml`) to `POST /v1/aws/cloudwatch-metrics` (Firehose HTTP endpoint; key in X-Amz-Firehose-Access-Key, its own authorizer), stored as `aws.<service>.<metric>` delta histograms, each Lambda function as a service; AWS Lambda page (functions; per function: header, requests / errors / duration from traces or CloudWatch, invocations from spans with search, invocation panel with duration compare, payload, logs, trace); *Leasyd - AWS Lambda* dashboard; `examples/aws/lambda-sample.yaml` (a function sending its invocations) | T2, W1 | built; tested with Leasyd's own Lambda metrics read from CloudWatch (18 functions) in the stream's JSON format, and the sample function's code run locally; setup stack checked in a real account 2026-10-19 (`infra/cloudwatch-metrics-test.sh`: the stream delivered within about 5 minutes; invocations, duration, errors, throttles and concurrency under the function's name; nothing refused); `lambda-sample.yaml` not yet deployed for real |
| **Retired 2026-12-06 (endpoint off, code kept):** AWS logs: a customer's CloudWatch Logs through subscription filters (listed groups, or one account-wide policy) and their Firehose (`examples/aws/cloudwatch-logs.yaml`) to `POST /v1/aws/cloudwatch-logs` (same key header and authorizer as metrics); services from the log group (Lambda function, ECS container, RDS database, API Gateway), severity, trace ids (OpenTelemetry or X-Ray), Lambda REPORT duration, memory and cold start; Get started › AWS logs; design `docs/cloudwatch-logs-design.md` | T2, W1 | live (2026-10-19); checked on AWS with a Firehose-shaped request on a qa- tenant (services, severity, trace ids, Lambda REPORT) and with the setup stack itself in a real account (`infra/cloudwatch-logs-test.sh`) |
| Zero-code APM (eBPF): OpenTelemetry eBPF Instrumentation v0.14.0 in the Kubernetes install (DaemonSet, `examples/kubernetes/ebpf.yaml`; node collector `otlp/ebpf` on 14318 with tail sampling: errors, >1 s, 10%), the Linux server install (`setup.sh`, systemd, checksum-verified binary) and ECS on EC2 (`examples/aws/ecs-ebpf.yaml`, daemon service); service map and service panel from its service-graph and RED metrics (one aggregate query, merged with the SDK trace view: larger count wins), databases and outside APIs as their own nodes; Get started (Kubernetes, Linux server, new Amazon ECS on EC2); demo `services/demo/ebpf.py`; design `docs/ebpf-design.md` | W1, D1 (install files, web, demo) | verified on a real node (infra/ebpf-lab.sh: k3s, Ubuntu 24.04, kernel 7.0; Python, Node.js, PostgreSQL, Redis with no OpenTelemetry): every connection found, routes grouped, every error trace kept; capture in testdata; ECS template and setup.sh eBPF linted and their collector configs validated, not yet run for real |
| AI agents: OpenTelemetry GenAI spans' agent fields as their own Parquet columns (compaction and fast lane; `session_id` bloom-indexed); `#/agents` with sessions, transcripts, tokens and cost (reported or list-price estimate), and issues found without AI (hidden tool errors, LLM errors, empty replies, loops); 3 alert templates; Get started › AI agents; demo support assistant (`services/demo/agents.py`); design `docs/agents-design.md` | T3/T4 (engine), W1, D1 | built and tested on the local engine; pending deploy of the engine, web and demo |
| Python and Ruby dashboards: *Leasyd - Python* (CPU, memory, GC by generation, objects collected, threads, open files, context switches; opentelemetry-instrumentation-system-metrics) and *Leasyd - Ruby* (CPU, memory, minor / major GC, time in GC, allocations, object heap, threads; `examples/ruby/leasyd_runtime_metrics.rb`, as Ruby's OpenTelemetry has no runtime metrics); service map buttons for Python and Ruby services; `examples/python`, `examples/ruby`. Stats showing a latest value read the last 2 minutes (a restarted process no longer counts twice) | W1 | built; every panel checked against real Python (Flask, OTel 0.66b0) and Ruby (Sinatra, metrics SDK 0.19) services sending to AWS; pending deploy (`infra/deploy-phaseW1.sh`) |
| Get started (onboarding): an in-app page (first in the menu; Home links to it when there is no data) in 3 steps: an API key (create one, shown once, or paste one), what to monitor (Linux server via the Collector, Java, Node.js, Python, Ruby, AWS Lambda, any other OTel SDK) with copy-paste setup that has the key and endpoint filled in, and a live check (records received today from the account meter; services searchable in the last 15 minutes). Install files served by the app at `/install/` (collector.sh, leasyd_runtime_metrics.rb, cloudwatch-metrics.yaml, lambda-sample.yaml), copied from `examples/` by `deploy-phaseW1.sh` | W1 | built, checked in the browser; pending deploy (`infra/deploy-phaseW1.sh`) |
| Drop rules and two-part pricing: customers discard data as it arrives (rules per signal on service, severity, message, span name/kind/status/duration, metric name, any attribute; = != < <= > >= in contains; first matching rule decides; keep a % sample, whole traces together). Ingest applies them (`services/ingest/droprules.py`, rules re-read every 30 s) and meters received and dropped per signal (`meter#`: `in_<signal>`, `dropped_<signal>`). Account API: GET/PUT `/v1/app/account/drop-rules` (owners change), GET `/v1/app/account/meters`. Drop rules page (templates, 24-hour preview and monthly saving per rule, order, on/off). Prices: ingest on everything received, storage on what is kept (spans/logs $0.05 + $0.45 per million, metric points $0.015 + $0.15, API checks $0.18/k, browser $3/k), in the app (`pricing.ts`, Usage & Cost with savings) and on the site | T2, T5, W1, site | live; verified on AWS 2026-10-05: a rule saved through the app API (an invalid op refused 400), 5 marked log lines of each request dropped and never searchable, 3 kept and searchable, meter counted in_logs and dropped_logs. Meter counts are now written at most 1 s after a request (a container recycled loses at most that) |
| MCP server (obs-mcp) and the name *Leasyd Vault* for the store: AI agents (Claude Code, Claude Desktop via mcp-remote, Cursor, VS Code) read a tenant's data at `POST /v1/mcp` with a read key (authorizer read scope now covers `*/v1/mcp`); Streamable HTTP, stateless (one JSON response per POST, 202 for notifications, 405 for GET/DELETE); initialize, ping, tools/list, tools/call; the AI SRE's 9 read-only tools (`services/ai/sre.py` Tools) with the last hour by default, arguments checked against each tool's schema, tool failures and calls over 24 s returned as tool errors; 60 calls/min and 5,000/day per tenant (`rate#mcp#`); server instructions say tool output is data, never instructions. Settings panel *Connect your AI tools*, docs section `/docs#mcp`, homepage mention | T2, AI, W1, site | live; verified on AWS 2026-10-05 with the official MCP Python SDK 2.3 client and a temporary read key on leasyd-demo: initialize (2025-06-18), 9 tools, list_services / search_logs / alerts returned the demo data; no key 401 (key revoked after) |
| Billing with Stripe (usage-based): owners add payment details in Settings › Billing (Stripe Checkout, subscription with a metered price per meter; no upfront charge) and manage card, invoices and cancelling in Stripe's customer portal. Webhook `POST /v1/stripe/webhook` (public, Stripe-signed, 5-minute tolerance) → obs-tenant-admin `set-billing`: a paid checkout upgrades the trial (standard plan, no trial end, no cap); `canceled`/`unpaid` makes ingest refuse data (403) and stops checks; events of an older subscription ignored. Daily 02:05 UTC `report-usage`: for each subscribed tenant, the last 3 days not yet reported (`billed#<tenant>#<day>`) as Stripe meter events (ingest from `meter#` in_<signal>, stored from obs-usage, check runs `checks_http`/`checks_browser` now counted by the synthetics runner). Meter counts now written at most 1 s after a request (was 10 s). Deleting a tenant cancels its subscription (final invoice). Settings in SSM `/obs/stripe/*` (never in the repo), made by `infra/stripe-setup.py` (product, 8 billing meters, prices at list price, portal configuration, webhook endpoint; idempotent). Site: Docs (`/docs`), Terms (`/terms`) and Privacy (`/privacy`) pages (legal pages are drafts: [bracketed] items and a lawyer's review needed), linked from every page and the sign-up form | T2, T5, S1, W1, site | live in Stripe test mode; verified on AWS 2026-10-05: test checkout on leasyd-demo upgraded it (standard plan, no trial end or cap, billing_status active, customer and subscription stored) from Stripe's signed checkout.session.completed and customer.subscription.updated; unsigned webhook calls refused 400. Still to see: the first daily usage report (02:05 UTC) arriving on Stripe's meters. Then: roll the test keys (shared in chat), run `infra/stripe-setup.py` with live keys (STRIPE_APP_KEY = a live restricted key), finish the [bracketed] items of /terms and /privacy |

Code: `services/` (compaction incl. query engine, ingest, tenants, loadgen), each with `pytest` tests.
Infra: `infra/*.yaml` (one CloudFormation stack per phase), `infra/deploy-*.sh`, `infra/*-test.*`.

### No false "all clear" (2026-10-18; deployed: web, and obs-alerts at 19:39 UTC after the bundle fix)
Alerts: missing data or a failed evaluation never resolves a firing alert; it shows "no data", and one NO DATA
(after 3 checks without data) or CAN'T EVALUATE (after 3 failed evaluations) message is sent; SLOs without runs and
check alerts whose check stopped running do the same. Web: Home, SLOs, Usage & cost, Kubernetes, GPUs, Drop rules and
the AI list show "couldn't load" instead of healthy, $0 or empty when a request fails. Checked on AWS after the deploy:
obs-alerts runs every minute with 0 errors and 0 failed evaluations; no alert was firing, so nothing changed state.
End to end on a qa- tenant (2026-10-18 20:00 UTC, then deleted): an alert fired; its query then returned nothing and it
stayed firing, with one NO DATA after 3 checks; a broken query then sent one CAN'T EVALUATE after 3 failures, still
firing; the rules list and the history showed all three.
The alerts deploy had been failing since 2026-10-14 (bundle missing rum.py; fixed in deploy-phaseA1.sh and -S1.sh).

### Web app clean-up verified (2026-10-18, Phase 7)
Before/after on production builds and in CloudWatch: `docs/phase7-report.md`. Three fixes from it (a 300 ms wait on each
page's first visit, one "now" on Dashboards and SLOs, Usage & cost not waiting for the account); pending deploy (web).

### Settings redesign (2026-10-18, built and tested locally; pending deploy)
Settings has its own menu: Account (Profile, Security: change password) and Organization (Organization,
Team, Usage & cost, Billing, API keys, GPU prices, AI tools), one page each at `#/settings/<page>`, every section
with its explanation on the left and controls on the right. Billing shows the plan (trial days left, pay
as you go, ended, overdue), Stripe buttons, an estimate of this month so far, prices and "Book a demo".
API keys can have a name (`POST /v1/app/account/keys {scope, name?}`, up to 60 characters). The separate
Usage & Cost page moved into Settings (the old `#/usage` link still works). Deploy:
tenants stack (key names, Stripe return address) and the web app.

### Live demo (2026-10-14, live; verified on AWS)

`www.leasyd.com` → **Explore the live demo** → `app.leasyd.com/#/demo`: the real app, signed in as the
read-only viewer `demo@leasyd.com` of `leasyd-demo` (no sign-up). `POST /v1/demo/session` (public,
throttled 5/s, 30 sessions an hour per address, 3,000 a day) returns only a 15-minute ID token, never
the password or a refresh/access token. Role `viewer`: every change refused in account, checks,
windows, SLOs, alerts, dashboards (test / run now too); Settings show no users or keys. Leasyd AI: 3
questions per visit, 100 a day across all visitors (~$10/day at most); each visit sees only its own
conversations. Banner with "Start your free trial"; "Book a demo" is an email until there's a booking link.
Verified 2026-10-14 through the API: a session gives only an ID token (viewer of leasyd-demo);
Settings show no users or keys; queries return live demo data; all 9 writes tried (checks, test, SLOs,
channels, rules, dashboards, keys, users, drop rules) answered 403; Leasyd AI answered 3 questions
(grounded: one expired-card decline, with its trace) and refused the 4th; a second visitor saw none
of them (list empty, open 404). Gateway DEFAULT_5XX / INTEGRATION_FAILURE answer 503; obs-schedule-disabled OK.
Deploy order: phase0 (boundary), phaseT5, `infra/demo-viewer.sh`, phaseT5 again, phaseT2, phase4,
phaseS1, phaseA1, phaseAI, phaseT7, phaseW1, site; keep `obs-demo-schedule` enabled.
Also in this batch: gateway 5xx answered 503 + Retry-After (T2), clear 503 when query workers are
unavailable (phase4), alarm obs-schedule-disabled (phase0 + T7).

### Demo account removed (2026-10-16): "Book a demo" only

No public demo and no demo tenant. Site and sign-in page: "Book a demo" (a mailto); old #/demo links show a note.
Code removed: POST /v1/demo/session (T2 route, DeploymentV20; account.py; T5 parameters and SSM permission),
the obs-demo alarms and dashboard line (T7), `infra/demo-viewer.sh`. Kept: the generator `services/demo/` (tests and the
local preview use it) and `infra/deploy-phaseD1.sh`, to build a demo account only when a customer asks
(`DEMO=1 infra/up.sh`, then delete the stack afterwards). The "viewer" role stays (read-only users).
AWS cleanup (in order): deploy T7, T5, T2, W1, site; delete stack obs-phaseD1; delete tenant leasyd-demo
(obs-tenant-admin "delete"); delete Cognito user demo@leasyd.com; delete SSM /obs/demo/viewer-password,
/obs/demo/viewer-user, /obs/demo/api-key. Older notes below that mention the demo tenant are history.

### Kubernetes and GPU monitoring (2026-10-16, built and tested locally; pending deploy and the real-cluster test)

GPU lab (infra/gpu-lab.sh), verified 2026-10-17 on a real cluster: k3s 1.36 on g4dn.12xlarge (4x Tesla T4), installed
with `leasyd-k8s.sh --gpu` exactly as a customer would. Every page query answers correctly on the real data (fleet, GPU
states active / idle / free over time, GPU hours per workload and team, pods waiting for a GPU, nodes, pods, workloads,
events, usage). Found and fixed on the way: the cluster collector's chart Service had no ports (install failed); the
agent lacked `nodes/pods` / `nodes/proxy` for the kubelet's pod list (Kubernetes 1.33+: no node or pod usage at all);
dcgm-exporter 4.x labels the host `hostname`, not `Hostname`. Lab-only fixes: node label for NVIDIA's device plugin,
NVIDIA as k3s default runtime, no xtrace (it printed the key; key rotated), quiet benchmark (a failing loop filled the
daily cap). 21 minutes of the real output in `services/compaction/testdata/k8s-gpu-capture.json.gz` (no secrets),
checked by `test_k8s_capture.py` (8 tests); compaction suite 232 passed. Deploy W1 for the installer fixes.

Design and data contract: `docs/gpu-kubernetes.md`. Collection: `examples/kubernetes/leasyd-k8s.sh` installs the official
OpenTelemetry Collector Helm chart (0.176.0, contrib image) twice: an agent DaemonSet (kubeletstats, pod logs, k8sattributes
with the pod labels team / app.kubernetes.io/name, apps' OTLP on each node, and dcgm-exporter scraped on the same node) and a
cluster Deployment (k8s_cluster, k8s_events); `--gpu` adds NVIDIA's dcgm-exporter (Leasyd's fields: `dcgm-counters.csv`) unless
the GPU Operator runs one. `setup.sh --gpu` does GPUs on plain servers (Docker). Rendered with `helm template` and checked with
`otelcol-contrib validate` 0.162.0. Served at app.leasyd.com/install/kubernetes/ (deploy-phaseW1.sh copies them).
App: **Infrastructure › Kubernetes** (overview with what needs attention, nodes, workloads, pods, events; a pod drawer with
containers, usage against limits, events, logs, traces) and **Infrastructure › GPUs** (fleet, device distribution, every GPU;
workloads and teams with cost, idle spend and recommendations, pods waiting for GPUs; health: XIDs with what to do, ECC, row
remapping, throttling, heat; planning: daily peaks, never-needed GPUs, 30-day trend; a GPU drawer). Costs: AWS list prices per
GPU hour (`infra/model.ts`) or the account's own (**Settings › GPU prices**, `GET/PUT /v1/app/account/gpu-prices`). Built-in
dashboards Leasyd - Kubernetes and Leasyd - NVIDIA GPUs; 11 alert templates; Get started sources Kubernetes and NVIDIA GPUs;
site docs; Leasyd AI knows the metric names. Query engine: SQL takes an optional `services` hint (the pages read only the
kubernetes / dcgm-exporter services' files). Demo: `services/demo/cluster.py` adds cluster shop-prod (6 nodes, 16 GPUs:
busy training, inference, idle notebooks, unallocated GPUs, a job waiting for GPUs, a daily XID 48, a hot throttled GPU,
a crash loop, OOM kills) to the demo tenant (+~0.6 GB a day).
Tests: `test_infra_queries.py` runs every page query, dashboard query and alert template on the real engine over the
demo cluster and checks the answers (15 tests); `npm test` (analysis), account API tests for GPU prices; the local preview
(`mock/engine_server.py`) runs the pages' SQL on the real engine. Bugs found by them and fixed: unstable row order on ties,
an INT32 overflow on large counters, workload names cut by the pod-name heuristic ("node-exporter" -> "node").
**Not yet done**: the real cluster (`infra/gpu-lab.sh up`: k3s on a g4dn.12xlarge with 4 T4, workloads in
`infra/gpu-lab/workloads.yaml`) needs the deployer policy `infra/iam/deployer-gpulab.json`; then capture its data as a
fixture (`gpu-lab.sh capture`) and run the tests on it too.
Deploy: phase4 (services hint), phaseT5 (GPU prices), phaseAI (prompt), phaseD1 (demo; then backfill the cluster:
`aws lambda invoke --function-name obs-demo --payload '{"backfill_hours":24,"only":"cluster"}' ...`), phaseW1 (app).

### UI audit (2026-10-15, deployed)

Every page walked in the browser (mock data). Menu regrouped (Telemetry, Applications, Analyze, Alerting &
uptime, Account). Fixed: Get started step 3 layout (the second check's text wrapped under an empty tick);
tables say "Send to", not "send to", lose a sort arrow that sorted nothing, and keep status dots narrow so
names aren't cut; alert-rule checkboxes spaced so each sits with its label; trace span tabs no longer cut
"Links"; built-in dashboard title reads "v1 · Built-in · read-only"; Service Map guards missing numbers
(NaN); Lambda "Data from" column no longer cut, and its empty state links to Get started › AWS Lambda
(`#/start?source=…` opens a source) instead of a repo path; copy: "From Leasyd" views, "Alerting &
uptime" on Home, SQL "in the selected time range", Settings no longer says "Leasyd Vault". Mock API now
answers drop rules and meters (the Drop rules page had crashed in mock mode only).

### Web monitoring (real users) (2026-10-14, live; verified on AWS)

Browser script `examples/web/leasyd-rum.js` (served at app.leasyd.com/install/leasyd-rum.js, 3.8 KB
gzipped, no cookies, query strings stripped): page views and load timing, Core Web Vitals (LCP, INP,
CLS, FCP, TTFB), JavaScript errors, failed or slow fetch/XHR calls; calls to the page's own origin and
`data-trace-origins` carry `traceparent`, so they link to backend traces. Public **browser keys**
(scope `browser`, `pub_...`, 1-10 allowed origins; Settings and Get started create them; no API Gateway
key) send to `POST /v1/rum` (public route, throttled 500/s; the ingest (leasyd-engine `crates/ingest/src/rum.rs`) checks key and
Origin, CORS) which stores events as the tenant's logs (service = the site, telemetry.sdk.name =
leasyd-rum, rum.type page_view | web_vital | js_error | api_call), so drop rules, metering, caps,
search, PromQL, alerts and the AI SRE apply. App: **Explore › Web** (visits, vitals p75 with % good,
pages, JS errors with a visit replay, failing API calls linked to traces, browsers). Demo shop sends a
website too (shop-web; failed checkouts link to the backend traces). Tested: unit tests (ingest 74,
tenants 50, demo 6, AI 14) and the script in Chromium against a local server (beacons, traceparent,
SPA route change, query strings stripped). Verified on AWS 2026-10-15: a browser key from Settings'
API; POST /v1/rum from the allowed origin 200 (CORS header), other or no origin 403, bad key 401,
preflight 204, the browser key refused on /v1/logs (401); the 4 events stored (LCP poor WARN, the
503 call ERROR with its trace id, the JS error, the page view; browser Safari from the User-Agent);
the demo's shop-web answers the page's queries (vitals p75, pages, JS errors, browsers). Paths group
by route (/product/{id}: ID-like segments become {id}). First phaseT2 deploy rolled back: a per-path
MethodSetting can't use HttpMethod "*" (fixed: POST).

## Stacks on AWS

Everything is CloudFormation, brought up and taken down by one command each (`infra/up.sh`,
`infra/down.sh`; see `infra/README.md`). `obs-state` holds data, tenants and logins and survives a
plain `down.sh`; `obs-dns` holds the domain and is never deleted by the scripts. The rest is compute:
`obs-phase0`, `obs-phase2`, `obs-phase3`, `obs-phase4`, `obs-phaseT2`, `obs-phaseT5`, `obs-phaseT7`,
`obs-phaseW1`, `obs-phaseS1` (synthetics) and `obs-phaseS1-build` (browser image), `obs-phaseD1` (demo), plus test tools `obs-phase1` and `obs-phaseT6` (`TEST_TOOLS=1`). `up.sh`/`down.sh`
need admin credentials; `obs-deployer` runs tests. Lambda concurrency limit: 1000.

## Key results (details in the plan)

- 50 GB/h across 100 tenants: every request accepted, freshness p99 44 s (target 60 s),
  ingest + fast lane $0.117/GB then; after compressing before Firehose, $0.077/GB at 10 GB/h.
- Query, largest tenant (1.26 GB/day): 1 day in 1.3 s with 19 workers reading only the needed
  columns (target < 5 s); trace ID across 30 days in 1.0 s (target < 3 s); results identical to Athena.
- Compaction 1.7x faster (profiled: JSON parsing, not the ID loops), identical output.

## Next

0. **Pre-launch QA (2026-10-06, run r1006): three blockers fixed, deployed and verified on AWS (22:20-23:00 UTC).**
   - BUG-1 Synthetics: bundles include ingest.py's modules (`infra/check-bundle.py` guards it). Checks,
     SLOs, windows, alert rules answer 200; an HTTP check against www.leasyd.com passed (test and run now);
     SSRF still refused (metadata IP, localhost, 10.x, DNS name to 127.0.0.1).
   - BUG-3 New API keys: borrow an aged gateway key from `keypool#<plan>` (10 per plan, sweep refills).
     3 new keys answered 200 from the first send (79/79); upgrade swapped 5 keys to standard pool keys,
     no failed send. With no aged key, a key answers 429 + Retry-After 30 (retried) for ~1 min, never 403.
     After `infra/up.sh` recreates the API, `infra/tenant.sh restore` puts pool keys back in their plans.
   - BUG-4 Query workers: clients reused per tenant; a worker out of file descriptors exits. 10/20/30
     concurrent 24 h queries for 8.5 min: 12,482 worker runs (2.8x the run that broke it), 0 errors,
     0 "Too many open files", results exact afterwards.
   Follow-ups (2026-10-12), deployed: `infra/deploy-phaseT7.sh` (route check),
   `infra/deploy-phase4.sh` (fast lane), `infra/deploy-phaseT2.sh` (ingest), `infra/deploy-phaseA1.sh` (alerts),
   `infra/deploy-phaseW1.sh` (alert email wording):
   - Monitoring: the alarms did fire on 2026-10-06 (synthetics-api, query-worker, query-api, recent-indexer
     all went to ALARM and emailed obs-alerts); the gap was a function nobody calls: Synthetics was
     broken 41 h with no traffic, so no errors. New: obs-canary {"check":"routes"} every 5 min signs in
     as the canary tenant's login and reads every app backend; alarm obs-app-routes (also if it stops).
   - Fast lane: raw-file records in parts of 300, so a file with thousands of services is searchable at
     once (was > 400 KB, failed, ~45 min until compaction). obs-fastlane-failed still holds 2 messages
     from the QA run: redrive or purge them (their files are compacted and the tenant deleted).
   - Ingest: items older than 30 days, in the wrong time unit or > 1 h ahead are refused with OTLP
     partial_success (count + reason), not billed, counted as rejected_<signal>; a JSON payload of
     another signal gets 400 naming the right path. Every request is metered at once (was 0.27% lost).
   - Alert emails to the account's own users go by SES at once; other addresses still confirm via SNS.

1. Freshness at 50 GB/h fixed: p99 38 s (was 74 s) with the fast parse in the fast lane and 15 s
   Firehose buffers for the 10 largest tenants (`infra/tenant.sh tune <tenant> 15`). Details and
   all benchmarks: `docs/REPORT-2026-09-28.md`. Still to do: Lambda memory above 3008 MB (ask AWS), compaction chunks capped by record count
   before testing 100 GB/h.
2. Soak run 2026-10-12 21:28 -> 2026-10-13 09:58 UTC (`infra/deploy-soak.sh`, `infra/t6/soak.py`): a real
   customer (OpenTelemetry Demo 2.2.0 on EC2, its Collector exporting to ingest.leasyd.com as qa-soak-2) and an
   exact ledger (qa-soak-1) for 12 h across midnight UTC. Ledger: 359,700 records in 13 hours, every hour
   sent = stored = distinct (no loss, no duplicates). Customer: 1.37 M spans, 0.58 M logs, 4.4 M metric
   points, steady per hour; the Collector reports 0 failed exports to Leasyd (its 877 'Dropping data' errors
   were to the demo's own Prometheus/OpenSearch). Leasyd: 0 errors in ingest (174,784 calls), fast lane,
   compaction, day sealer, alerts; 14 authorizer 'Unauthorized' (bad keys, by design); 1 index-lookup
   Runtime.ExitError during the stopped 100-tenant run (21:35). Caveat: the demo's frontend-proxy crash-looped,
   so the shop's own traffic was mostly load-generator errors. Fault tests 2026-10-13 (`infra/t6/faults.py`, each
   function paused with concurrency 0, ledger sending throughout; every accepted record stored exactly once):
   ingest 3 min: alarms obs-ingest-5xx + obs-lambda-throttles in ~2 min; clients got HTTP 500, which OTLP
   exporters do NOT retry (they retry 429/502/503/504) -> fix: gateway 5xx as 503 + Retry-After.
   Fast lane 10 min: obs-fastlane-failed in 3 min, canary alarms in 4-5 min, cleared 3 min after resume;
   events past the 5-minute retry window went to the queue (by design; replayed, all already compacted).
   Compaction 20 min: data stayed searchable, queries normal; obs-compaction-stuck fires at 95 min (not reached).
   Query workers 5 min: queries failed fast (0.1 s), obs-query-errors in 2.5 min; the error shown is AWS's
   raw 'TooManyRequestsException: Rate Exceeded' -> should be a clear 'temporarily unavailable, retry'. Then delete the 100 `t6-*` tenants then delete the 100 `t6-*` tenants
   (`python3 infra/t6/loadtest.py tenants delete`) and the `obs-phaseT6` stack.

## Known limits (customer-facing)

- A new API key borrows an aged API Gateway key from a pool (`keypool#<plan>`, 10 per plan, refilled
  by the sweep), so it works at once. If the pool is empty (more than 10 new keys within 30 minutes),
  a key gets its own gateway key and some requests get 429 "still being activated" for a few minutes
  (exporters retry 429; measured before the pool: 403 for 2 to 12+ minutes).
- Ingest is OTLP over HTTP only. gRPC senders and other agents' formats (Prometheus, Fluent Bit, ...)
  go through an OpenTelemetry Collector (`docs/QUICKSTART.md`).
- Invitations and sign-up emails go through SES (once obs-phaseE1 is deployed and SES production access granted). Password-reset codes still come from Cognito's own sender (~50/day): moving those needs the user pool's email settings changed (in obs-state when the account moves there).
- `/v1/app/*` (signed-in users) has no per-tenant rate limit, only the stage throttle.
- Queries run up to 5 minutes (past 20 s they continue as background jobs); longer ones fail with a
  message to shorten the range.

## Loose ends

- 2026-10-13: found `obs-canary-schedule` and `obs-synthetics-schedule` DISABLED since about 2026-10-03/04
  (cause unknown): no canary and no customer synthetic checks ran for 9 days; the canary alarms sat in
  ALARM all that time. The route check (obs-app-routes) had not been deployed. All three enabled /
  deployed 2026-10-13 22:20 UTC. Worth an alarm on "an obs-* schedule is disabled" (the "stopped"
  alarms only exist for some schedules, and one long ALARM is easy to stop noticing).
- Old test tenants from before tenant records (`probe-*`, `t2a/t2b/t2tiny-*`, `t3-110448`, `t3-110957`,
  `t3dbg`, `t4-120402`, `t4-120927`) are being deleted (2026-09-28; purge passes finish on their own).
  Kept on purpose: `t6-000`..`t6-099` and the `obs-phaseT6` stack (load tests; idle cost ~0),
  `canary` (freshness canary), `seed-acme` / `seed-globex` (T1 isolation test data),
  `_bench/chunk-2m/` (the 2M-record benchmark chunk).
- Phase 0 locked down (2026-09-28): `AllowTestAssume=false EnableLifecycleTest=false`. Platform
  roles are assumable only by their AWS services (tenant reader: only `obs-query`). The Phase 0 / T1
  deny tests need `AllowTestAssume=true` temporarily to run again.
- Pull request #1 merged into `main` (d832b05). New work: same branch, new pull request.

## Findings worth remembering

- New AWS accounts start with a Lambda concurrency limit of 10; raise it before any real traffic.
- New API keys take ~1 minute to work everywhere (they flicker 200/403 meanwhile); revocation ~1 minute.
- API Gateway may decompress gzip bodies but keep `Content-Encoding: gzip`; ingest checks the gzip magic bytes.
- Load testing found and fixed: colliding bloom file names, a race deleting fast-lane blooms mid-lookup,
  compaction failing whenever DuckDB spilled to disk, and slow fast-lane indexing of big files.
