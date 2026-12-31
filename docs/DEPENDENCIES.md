# Dependency ownership and exposure

The root `package.json` owns the supported controller's exact runtime dependency set, Node 24 engine and CommonJS format. `deployment/deployment-package.json` must mirror it; its independent production lock is staged as the controller's `package-lock.json`. Root tooling and private webhook/cleanup workspaces exercise tests and compatibility wrappers. Their manifests are not independent deployment entry points. The two source-reference locks remain separate offline qualification contexts.

`npm run check:dependencies` checks ownership/parity and the generated [four-lock inventory](../deployment/dependency-inventory.json). `npm run check:archive` also enforces runtime manifest parity before packaging. Extra runtime declaration channels cannot silently bypass the canonical dependency set. Packaging receipts bind the new checker and every root/workspace manifest it reads, in addition to their existing source/lock bindings.

The inventory contains fixed lock paths/hashes, roles, all direct runtime declarations, and relevant package occurrences at their physical nested lock locations. Immediate owner edges retain runtime/optional/peer kinds; representative shortest root paths distinguish production, tooling, compatibility and reference reachability. This is declared lock reachability, not proof that a vulnerable API executes. Shared hoisted packages can serve several contexts. Never classify a dependency solely from `dev: false` or use one global name-to-version map.

After an intended lock change, run `node scripts/dependency-inventory.cjs --write`, review the source facts, and run `npm run check:dependencies`. Generation is offline and does not install, dismiss alerts or produce advisory judgments. Refresh the separately authored [dated assessment](../deployment/dependency-status.json) against the new lock hashes and current public advisories; checks reject an assessment bound to different locks. Do not replace historical observations with claims that a new revision was tested.

## Current maintenance acceptance

[Issue #48](https://github.com/malsabbagh/gcp-github-runners/issues/48) limits dependency maintenance to compatible Node 24/CommonJS updates, existing SDK and framework contracts, normal raw-body/signature behavior and accurate dependency records. Reuse PR43 and PR44 for their reference-lock scopes. Broad framework or SDK migrations require a separate decision.

The standalone dependency suite now checks a normal signed JSON request through its installed Functions Framework, retaining whitespace and Unicode bytes and rejecting a signature made from reserialized JSON. The two reference installations retain their existing HTTP/signature tests. `scripts/qualify-source-profile.py` already invokes these suites after their separate lock installations.

New vulnerability investigations, crash reproducers and adversarial payload campaigns remain deferred. The earlier body-parser review condition is retained as `historicalReviewCondition` in the dated assessment; its current `reviewCondition` follows #48. Deferred checks remain incomplete, and this alignment does not clear the recorded execution hold or change the dated exposure findings, dependency versions or lock hashes.

## Dated assessment: 24 October 2026

The authorized GitHub API observation at 07:36 UTC reported 18 open alert records across three detected manifests: UUID (3), body-parser (3) and four fast-uri advisories (12). These are records rather than distinct advisories or locked occurrences. The custom standalone lock also contains affected versions even though it contributes no detected-manifest alert records. The machine-readable assessment records this observation and its limitations; it is not a live badge or security clearance.

| Family | Locked state and inspected API path | Disposition |
|---|---|---|
| UUID | All four locks contain 8.3.2 and three nested 9.0.1 occurrences. Inspected CloudEvents, gaxios, google-gax and teeny-request calls use `v4()` without output buffers. The [advisory](https://github.com/advisories/GHSA-w5hq-g745-h8pq) concerns v3/v5/v6 buffer handling. | Affected versions remain locked; the vulnerable API path was not observed in these consumers. Seek compatible owner updates and review residuals explicitly in #48. This is not a patched or universally unreachable claim. |
| body-parser | Root/standalone lock 2.3.0; references lock 1.20.8. Framework parsers inflate request bodies before the controller handler, so later HMAC checks do not prevent parser-level failures. [Advisory](https://github.com/advisories/GHSA-27r3-jxmh-p828). | Prioritize compatible 2.4.0 / 1.20.9 fixes and real-middleware compression/raw-body regressions. Reuse [PR43](https://github.com/malsabbagh/gcp-github-runners/pull/43) for its existing scope. |
| fast-uri | All four locks contain 3.1.8 through CloudEvents/AJV. The inspected CloudEvents validator is precompiled; a bounded initialization trace did not load AJV core or fast-uri. Attacker-controlled schema URI resolution was not demonstrated. [Scheme](https://github.com/advisories/GHSA-w74x-v6f9-j3xg), [path](https://github.com/advisories/GHSA-xhq7-xmqj-769h), [host](https://github.com/advisories/GHSA-wjr9-j795-jxcr), [suffix](https://github.com/advisories/GHSA-333x-w4r6-6crp) advisories. | Affected packages remain locked. Use compatible 3.1.9 and preserve schema contracts; reuse [PR44](https://github.com/malsabbagh/gcp-github-runners/pull/44) for its hybrid-reference scope. |
| form-data | 2.5.6 and hybrid-reference 4.0.6 meet the [reviewed patch versions](https://github.com/advisories/GHSA-hmw2-7cc7-3qxx). | Fresh API records now report the relevant alerts fixed, resolving the earlier patched-lock/open-record discrepancy. No alert was dismissed or edited. |
| `@tootallnate/once` | Scoped package 2.0.1 in every lock meets its [reviewed patch](https://github.com/advisories/GHSA-vpq2-c234-7xj6). | Relevant API records are now fixed. Earlier shorthand “once” referred to this scoped package. |
| `once` | Distinct unscoped package 1.4.0. | Do not transfer the scoped package's advisory or invent an unscoped 2.0.1 upgrade. This distinction is not a general safety assertion. |

PR43 and PR44 were open with failing qualification at this observation. Their lock changes need their exact failure/integrity prerequisites reconciled before review and merge; they do not fix every affected closure or UUID. The inventory PR changes no package versions. Remediation follows in separate reviewed closure changes, not a blanket transitive-major override.

## Independent installation evidence

`python3 scripts/qualify-source-profile.py` now first invokes `scripts/qualify-standalone.py`, then qualifies both reference closures. The standalone helper stages only controller inputs outside the repository, runs `npm ci --ignore-scripts --engine-strict`, verifies the lock is unchanged, and checks SDK APIs, Functions Framework registration and disabled routes. Every runtime dependency must resolve inside that fresh installation; `NODE_PATH`/`NODE_OPTIONS` are removed. A refusal test proves populated root modules cannot satisfy a missing standalone install.

These checks establish source/install contracts with no provider calls. They do not establish live IAM, ingress behavior, private networking, App/JIT lifetime, an image boot or a vulnerability-free installation. Reassess the dated API conclusions when owners, APIs, trust boundaries or advisories change.

## Planned dependency retirement (`v0.2.0`)

As tracked in the [legacy deprecation roadmap](MIGRATION.md#legacy-deprecation-and-retirement-roadmap), removing `cloud_build_legacy` and the offline `source-compatible/` tree in `v0.2.0` will drop `@google-cloud/cloudbuild` from `package.json`, `deployment/deployment-package.json`, `cloud-functions/webhook-handler/package.json`, and their locks, and retire the two legacy `source-compatible/templates/` reference locks (along with reference-only Dependabot alerts `#94`, `#155`, `#234`, and `#235`).
