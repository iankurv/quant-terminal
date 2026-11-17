# Deployment plan for 20–30 concurrent users

Prepared 5 November 2026. This is a plan; no cloud resources, billing settings or production OAuth settings have been changed.

## Recommendation

Use **one Oracle Cloud Always Free Ampere A1 VM**, running **one Node.js process behind Caddy**, with persistent storage. Start with **2 OCPUs and 12 GB RAM**, subject to the account's actual entitlement and capacity. Oracle currently documents these Always Free compute limits; older guides describing 4 OCPUs/24 GB should not be used for this deployment. [Oracle Free Tier](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier.htm)

This is the strongest free candidate for the existing application, not a capacity guarantee. Approve the release only after a 30-user test on the actual VM. Oracle can reclaim idle free instances, capacity can be unavailable, and the free tier has no SLA. If uninterrupted availability is required, use the same architecture on a paid VM instead. [Resource restrictions](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm), [Free Tier FAQ](https://www.oracle.com/cloud/free/faq/)

## Hosting options checked

| Option | Current constraints | Decision |
| --- | --- | --- |
| Oracle Always Free VM | Persistent VM storage; capacity and idle-reclamation restrictions | Preferred free pilot, conditional on provisioning and load-test results |
| Render Free web service | 0.1 CPU/512 MB; sleeps after 15 minutes without inbound traffic; local files are lost on restart/redeploy/spin-down; no free persistent disk | Unsuitable for the current production target. [Compute plans](https://render.com/docs/compute-plans), [free restrictions](https://render.com/docs/free) |
| Google Cloud Run | Ephemeral writable filesystem, request-based CPU allocation, metered usage beyond free allowances | A possible future managed host after storage/worker changes; more work and not reliably $0 for this workload. [Container contract](https://docs.cloud.google.com/run/docs/container-contract), [billing settings](https://docs.cloud.google.com/run/docs/configuring/billing-settings), [pricing](https://cloud.google.com/run/pricing) |

Cloud Run's request-based free CPU allowance is 180,000 vCPU-seconds, or 50 allocated 1-vCPU hours per month. One instance held active by streaming connections for 8 hours/day over 22 days would use 176 hours. This is a usage estimate, not a price quote; concurrency can share an instance, but it does not eliminate active instance time. [Cloud Run pricing](https://cloud.google.com/run/pricing)

## Architecture

```mermaid
flowchart LR
    U[Users in browser] -->|HTTPS| C[Caddy reverse proxy]
    C --> N[One Node.js process]
    N --> D[Persistent private user files]
    N --> Q[Shared public-data cache and request budget]
    Q --> P[Public market-data providers]
    N --> G[Google sign-in]
    D --> B[Private encrypted backup]
```

- Ubuntu LTS, current supported Node.js LTS, and the existing application. Docker is optional; the initial plan uses a systemd service.
- Caddy handles TLS and response compression. Preserve the original Host header and verify that `/api/events` streams promptly. Caddy supports automatic HTTPS and reverse proxying. [Automatic HTTPS](https://caddyserver.com/docs/automatic-https), [reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
- Node listens on `127.0.0.1:3777`; only HTTPS, certificate-validation HTTP and restricted administrator SSH are exposed externally.
- Use a 50 GB boot volume and a separate 50 GB data volume, staying within Oracle's documented 200 GB combined allowance. Keep the data volume when replacing a VM. [Storage allowance](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)
- Put code in versioned release directories. Keep `QT_DATA_DIR=/var/lib/quant-terminal` outside them and protect it with the service account's filesystem permissions.
- Keep one application process. OAuth flows, session records, caches and alert state currently depend on one process; multiple replicas or PM2 cluster mode would need additional coordination.
- Choose the home region after checking where the intended users are located and testing US/Indian market-data access from that region. Do not select an irreversible home region solely because of a signup default.

## What the current code tells us

The application already shares in-flight market-data requests and caches results. Charts and indicators are largely rendered/calculated in each browser. That supports a small-server approach.

The main risks are upstream data traffic and avoidable persistence work:

| Current behavior | Consequence | Planned change |
| --- | --- | --- |
| A stock chart polls every 5 seconds; a visible watchlist page also polls every 5 seconds | 30 users with one chart each produce about 12.5 application requests/second; four charts each produce about 30.5, including health checks but excluding interactions | Keep the current chart cadence; add jitter and pause unnecessary work in hidden tabs |
| Indian watchlist quotes can fall back to separate candle requests for each symbol | 30 distinct 25-symbol pages can approach 150 upstream requests/second before chart traffic, absent useful cache overlap | Share quotes by canonical symbol across users, batch where supported, and enforce provider-wide concurrency/rate budgets with backoff |
| Frequent saves send the entire state | The current owner's compact state is about 320 KB; over 99% is lists/display names | Send only changed chart/settings fields; send watchlists only when they change. Preserve revision checks and account binding |
| Default lists are reread and validated during state requests | Repeated work for an unchanged catalog | Cache the validated snapshot, with explicit invalidation when it is replaced |
| Backtests/quant checks, imports and scans can consume substantial resources | One user's work can delay everyone else's chart requests | Bound inputs, uploads, storage and concurrent jobs; move blocking calculations/parsing to a small worker queue when needed to pass the responsiveness gate |

Relevant code: `public/js/chart.js`, `public/js/panels.js`, `public/js/app.js`, `lib/providers.js`, `lib/default-watchlists.js`, `lib/store.js`, and the scan/backtest/import routes in `server.js`.

The request estimates assume one active browser tab per user and no more than 25 visible watchlist rows. Extra tabs, expanded favorites, paper positions, alerts and 16-chart layouts must be represented in stress tests. These estimates are not hosted benchmarks.

## Work before public launch

1. **Prepare a reproducible release.** Commit the reviewed authentication and watchlist-default changes; confirm secrets, private user data and local backups stay outside Git. Run the existing functional suite and add focused tests for the persistence/cache changes.
2. **Reduce repeated work.** Implement the state-save and quote-sharing changes above before increasing traffic. Keep each user's layouts, scripts, favorites and personal lists separate. Do not introduce Redis or a database migration solely for 30 users; revisit storage if measurements show it is the constraint.
3. **Control resource use.** Add authenticated per-user request limits, stricter limits for expensive jobs, bounded upstream requests, upload/account storage quotas, and job timeouts. Keep slow work from blocking the HTTP event loop. When providers fail or throttle, retain the last valid value with a visible update time rather than making a stale price appear fresh.
4. **Prepare the public server.** Use Google auth only, a non-root service account, automatic restart, log rotation and basic latency/CPU/memory/disk monitoring. Reduce public health output to liveness; move filesystem paths, process IDs and provider diagnostics behind administrator access. Test that proxy headers do not weaken the existing origin/account checks.
5. **Protect persistent data.** Schedule encrypted, private backups with retention and size limits that fit the selected storage allowance. Include user files, default lists, auth user identities, custom scripts, layouts and alert definitions. Test a restore onto a clean directory; a second copy on the same VM is not a recovery plan. Initial recovery targets: at most 24 hours of lost changes and restoration within 2 hours, excluding a cloud-capacity outage.

## Google sign-in and migration

Use a separate production OAuth web client, preferably in a production project, so localhost development remains independent. Configure a stable HTTPS hostname and its exact callback:

```dotenv
HOST=127.0.0.1
PORT=3777
QT_AUTH_MODE=google
QT_APP_ORIGIN=https://YOUR_HOSTNAME
QT_DATA_DIR=/var/lib/quant-terminal
QT_ADMIN_EMAILS=iankurv@gmail.com
QT_OWNER_EMAIL=iankurv@gmail.com
```

Store the production Google client ID/secret in a protected server environment file, separate from Git. Register `https://YOUR_HOSTNAME/api/auth/callback` exactly. Keep scopes at `openid email profile`; publish/configure the intended production audience and complete applicable Google branding/domain requirements. Basic identity scopes have different testing/verification rules from sensitive scopes, so do not assume a blanket 100-user restriction. [Google OAuth app states](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview)

During migration, pause writes, take a final backup and preserve existing user UUIDs and Google subjects so private directories still match their owners. Copy the published default-list snapshot and required private application files through an encrypted channel. Clear migrated sessions so users sign in again. Verify both existing accounts, the administrator dashboard, private layouts/scripts, personal favorites, and a fresh user's seven default watchlists before reopening writes. The local and hosted copies will otherwise be independent; avoid two writable installations after cutover.

## Prove 30-user capacity before inviting 30 users

Use an isolated staging dataset with 30 synthetic authenticated accounts and mocked Google/provider responses. Do not load-test Google's sign-in endpoint or generate a stress test against public market-data services.

| Test | Workload |
| --- | --- |
| Baseline and normal load | Compare 1, 10, 20 and 30 active users; one chart then four charts each; different symbols/watchlist pages; five-second refresh; one event stream per tab |
| Interaction load | Symbol/timeframe changes, favorites, personal list edits, layout saves and indicator saves while charts continue updating |
| Stress and slow work | Supported 16-chart layouts, expanded favorite pages, multiple tabs, bounded alerts, scans, backtests and imports; test users requesting different data, not only a shared cached symbol |
| Reliability | A 60-minute normal-load run, a 4-hour soak, restart/reconnect, expiry/revocation, disk persistence, backup restoration, provider timeouts/429s and cache recovery |
| Real-provider smoke | A separately bounded test from the target VM during US and Indian market hours, including market open; record latency, data age and throttling |

Proposed release gates, to be measured on the actual host:

- Cached API responses and ordinary saves have p95 latency below 500 ms, with no more than 20% regression from the equivalent one-user baseline.
- A cached chart selection renders within 1 second at p95 on the reference test browser/network. Cold provider-dependent loads are reported separately, with upstream timing recorded.
- Unexpected application errors stay below 1%; no lost saves, cross-account data exposure or corrupted state.
- No sustained CPU saturation or swap pressure; keep at least 30% resource headroom. Record event-loop delay, p95/p99 latency, memory, disk growth, cache hit rate and provider request/error counts.
- The heavy-job stress test keeps chart APIs responsive. Event streams reconnect after restart and never deliver another account's alerts.
- Live-provider results show that the intended refresh cadence is sustainable. If they do not, hosting capacity alone has not met the requirement.

The existing **339 passing functional tests are not evidence of 30-user capacity**. Browser rendering speed also depends on each user's device and custom indicator code.

## Rollout, cost and decision points

Budget roughly 2–4 engineering days for preparation and qualification, followed by a one-week pilot. This is an initial estimate; account approval, VM capacity, hostname setup and failed acceptance gates can extend it. Invite 3–5 users first, then 15, then 30 only after the measured gates pass.

The target cloud bill is **$0 within the verified Always Free limits**. Oracle signup requires a supported verification card; free resources have no SLA. Confirm eligibility, capacity, every provisioned resource and the account's current quota before provisioning. Do not rely on trial credits for ongoing hosting. [Oracle FAQ](https://www.oracle.com/cloud/free/faq/)

Use an existing hostname if available. Domain registration, optional paid services and licensed market data are separate costs. Set quotas and cost alerts; an alert alone does not prevent charges. If free VM capacity is unavailable, idle reclamation is unacceptable, or the host fails the load gate, choose a paid VM with the same deployment layout rather than launch an undersized free service.

Public data can still be delayed, throttled or unavailable. If 30 users viewing different Indian watchlists cannot be served at the current cadence within provider limits, make the tradeoff explicit: more cached/delayed quotes or a suitable data service. A faster host cannot guarantee instantaneous public market data.

Next step: prepare and test the application changes above. Cloud provisioning follows only after confirming the hosting account, hostname and region. No deployment or hosted load test has been performed as part of this plan.
