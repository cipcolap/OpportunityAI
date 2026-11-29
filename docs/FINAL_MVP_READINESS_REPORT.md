# Final MVP Readiness Report

**Date:** 2026-11-27  
**Environment:** local disposable `opportunityai_test` database, development Clerk configuration, loopback API/Vite/proxy  
**Scope:** final read-only HTTP, repository integrity, source-rights, catalog, route, and no-key AI verification

## Executive verdict

The implementation is ready for a **local MVP acceptance session**, but it is **not yet launch-ready**.

The remaining blockers are external or acceptance-related, not failing automated gates:

1. A person must complete Clerk sign-in in the existing browser so authenticated UI workflows can be verified.
2. AI-powered discovery and model extraction require `TAVILY_API_KEY` and `OPENAI_API_KEY`; without them, only the deterministic fallback works.
3. NSF records remain private pending exact-host publisher approval, and SSP remains disabled pending written permission.
4. Production credentials, production database migration, deployment, and post-deployment verification have not been authorized or performed.

No deployment, commit, push, production-data change, credential reset, or restriction weakening was performed.

## Verified working features

### Research, persistence, and privacy

- The real queue/adapter/persistence path produced **20 genuine educational records** in the disposable database.
- SURP was restored through the real official-page pipeline and is the only public educational record.
- Two completed research runs remain readable to their owners:
  - Original run: 49 events.
  - Restored SURP run: 7 events.
- Cross-user HTTP checks passed:
  - Original owner catalog: 20 educational records.
  - Restored SURP owner catalog: 1 record.
  - Unrelated authenticated reader catalog: 1 record, SURP only.
  - Private opportunity details return 404 to unrelated users.
  - Private research-run details and events return 404 to unrelated users.
  - SSP remains link-only; its owner detail exposes zero evidence entries.
- Anonymous catalog access returns 401. In this implementation, **public means visible to any authenticated user**, not anonymously visible to the internet.

### Application and routes

- API health: `GET /api/healthz` returned `200 {"status":"ok"}`.
- All 13 frontend route shells returned SPA HTML through the local proxy:
  - `/`
  - `/sign-in`
  - `/sign-up`
  - `/onboarding`
  - `/dashboard`
  - `/discover`
  - `/opportunities/:id`
  - `/saved`
  - `/applications`
  - `/applications/:id`
  - `/agent`
  - `/settings`
  - NotFound fallback
- English, Russian, and Kazakh localization is implemented and covered by tests. The current Clerk screen is rendering in Russian.
- Protected routes redirect unauthenticated users to sign-in.
- Route-shell checks prove delivery and routing, not authenticated feature correctness; the browser acceptance session is still required.

### Quality gates

| Gate | Result |
| --- | --- |
| Guarded PostgreSQL integration suite | 134/134 passed |
| Non-database unit suite | 309/309 passed |
| Source restriction and publisher-trust rerun | 55/55 passed |
| No-key AI behavior rerun | 19/19 passed |
| Workspace typecheck | Passed |
| API build | Passed |
| Frontend build | Passed |
| Sandbox build | Passed |
| Read-only HTTP smoke checks | Passed |
| Frontend route-shell checks | 13/13 passed |
| API health | Passed |
| `git diff --check` | Passed |
| Conflict-marker scan | No matches |
| High-confidence secret-pattern scan | No matches |
| Credential-bearing URL review | Placeholders/templates only |
| Tracked environment files | Only `.env.example` |
| Local `.env.local` files | Gitignored |

The HTTP smoke harness used a test-only auth shim. It verified the shipped router and database behavior, but it is not represented as a real Clerk browser login.

## Final catalog state

| Category | Count | Visibility |
| --- | ---: | --- |
| All opportunities | 25 | 1 public, 24 private |
| Genuine educational opportunities | 20 | 1 public, 19 private |
| NSF educational records | 18 | Private |
| SSP educational record | 1 | Private |
| Case Western SURP | 1 | Public |
| TED procurement notices | 3 | Private; not educational |
| Legacy BCM/Brown records | 2 | Private; outside the final authorized educational set |

Additional integrity counts:

- Opportunity sources: 25.
- Source documents: 27.
- Opportunities without a source: 0.
- Public educational ID: `91bcd68c-85e9-498e-97ec-8b9ddd498ae3`.
- Public educational title: `Summer Undergraduate Research Program (SURP) | Pharmacology | School of Medicine | Case Western Reserve University`.

The three TED records are procurement notices and must not be counted as educational opportunities.

## Source-rights and publication audit

### NSF

- **Publisher:** U.S. National Science Foundation.
- **Exact source host:** `www.nsf.gov`.
- **Policy:** [NSF Web Policies](https://www.nsf.gov/policies/digital), published 2024-12-19 and updated 2025-07-22.
- **Text license/status:** Most NSF-authored U.S. government text is not subject to copyright and may be freely copied. The policy suggests optional credit: `Courtesy: U.S. National Science Foundation`.
- **Exceptions:** Specifically identified third-party copyrighted text requires the rights holder's permission. Graphics, photos, and illustrations require case-by-case permission. Logos are governed separately by NSF brand standards.
- **Automated access:** No separate API/RSS-specific reuse prohibition was found in the cited policy. The integration uses NSF's official RSS feeds and fixed official opportunity URLs.
- **Permission decision:** Textual catalogue ingestion is supportable with attribution and exclusion of restricted third-party/media content.
- **Publication decision:** All 18 NSF records remain `run_private`. Content permission does not satisfy the separate exact-host publisher-trust requirement, and `www.nsf.gov` has no operator publisher approval.

### SSP

- **Publisher/legal entity:** SSP International.
- **Exact source host:** `ssp.org`.
- **Terms:** [SSP Terms and Conditions](https://ssp.org/terms-conditions/), effective 2026-02-01.
- **License/status:** Proprietary. The terms state that SSP content, designs, logos, and materials are SSP International property and may not be used without permission.
- **Automated access:** No general permission for scraping, automated ingestion, API use, cataloging, or republication was found. Availability of a public WordPress endpoint is not authorization.
- **Permission decision:** Insufficient for automated ingestion or content reuse.
- **Publication decision:** SSP remains disabled, `termsStatus="restricted"`, `contentTermsStatus="restricted"`, `reusePolicy="link_only"`, and private.

### Other non-negotiable restrictions

- JASA remains disabled and restricted. `JASA_INGESTION_APPROVED=true` alone cannot enable it.
- CanSUR remains private and is not covered by the SURP ownership confirmation.
- SURP approval remains limited to one exact `case.edu` canonical page and one exact publisher string.
- No publisher-trust, authority, privacy, or publication gate was weakened.

## AI Research without API keys

The no-key check made zero network calls and produced the following behavior:

| Component | Actual status without keys |
| --- | --- |
| Query planning | Working deterministic fallback; note: `AI provider is not configured.` |
| Tavily discovery | Disabled; `TAVILY_API_KEY is not configured.` |
| OpenAI model extraction | Skipped; `OPENAI_API_KEY is not configured.` |
| Deterministic extraction | Working for explicitly stated supported facts |
| Fabricated results | None |
| Network calls | 0 |

**Important distinction:** AI Research is not functioning as AI-powered discovery or model extraction without those keys. The application is functioning only in its non-AI deterministic mode. The UI and reports must not describe that state as working AI research.

## Manual Clerk authentication instructions

The existing in-app browser tab is open at:

`http://127.0.0.1:8088/sign-in?redirect=%2Fagent`

It currently shows Clerk's Russian email sign-in form.

1. Use that existing tab; do not open a new account flow and do not restart the services.
2. Enter the existing account email in **Электронная почта** and select **Продолжить**.
3. Complete the password and any Clerk verification manually in the browser. If the existing account uses Google, use **Continue with Google** instead.
4. Do not select **Зарегистрироваться**, reset credentials, or create another account.
5. Wait until the authenticated `/agent` page loads. If `/onboarding` appears, complete it with real profile information.
6. Return to the chat with only a confirmation that sign-in is complete. Do not paste passwords, codes, tokens, cookies, or secret keys.

After that confirmation, the remaining acceptance work is to exercise onboarding, discovery, opportunity details, save/unsave, dashboard, research status/events, settings, applications/plans, session persistence, logout/login, data isolation, and responsive layouts using the existing session.

## Remaining issues and limitations

### Release blockers

- Real Clerk-authenticated browser acceptance is incomplete.
- `TAVILY_API_KEY` and `OPENAI_API_KEY` are absent, so live AI discovery and model extraction are disabled.
- NSF publication requires a separate operator decision approving the exact `www.nsf.gov` host and publisher binding.
- SSP requires written permission covering automated access and content use before activation.
- Production configuration and deployment have not been performed.

### Known data-integrity residue

- A test-cleanup regression previously allowed exact-URL deduplication to delete retained live SURP data. It was fixed with suffix-isolated fixtures, retained-source guards, dynamic ownership, and scoped reevaluation. SURP was restored through the real pipeline.
- The corrective migration added one evidence-derived SURP `legacy_backfill` description claim. All original SURP opportunity, source, document, claim, and evidence rows remain unchanged; the claim count increased from 6 to 7.
- Two unreferenced legacy NSF documents remain because existing claims reference them:
  - GRFP document `0071ba147d516381ed75ad75f22ee525`, claim `86ccf9a3eae52a501465bfbf478013b1`.
  - Expeditions document `20780ed28851f975af76177290076d98`, claim `6a58d592bdef6870ebc8cb125ccf93ed`.
- These rows were deliberately preserved rather than deleting referenced provenance. Any cleanup requires a separate reviewed migration.
- The final database contains zero application plans, so a persisted plan workflow has not been demonstrated in this snapshot.
- The local research worker was intentionally disabled during final browser preparation. The worker implementation is covered by automated tests, but launch configuration must enable and monitor it.

### No unresolved automated failures

No failing tests, type errors, build errors, unresolved merge markers, or detected credential leaks remain in the final gates. That does not remove the external and acceptance blockers above.

## Exact steps before launch

1. **Complete Clerk browser acceptance.** Sign in manually using the existing tab and verify the authenticated workflows listed above. Use only authorized test accounts and preserve existing data.
2. **Decide the AI product scope.** If AI research is required, configure `TAVILY_API_KEY` and `OPENAI_API_KEY` in the server secret store, then verify real discovery, extraction, cost controls, and failure handling. If not, explicitly launch as deterministic-only and keep AI controls disabled.
3. **Resolve NSF publication separately.** After operator confirmation of publisher identity, approve only the exact `www.nsf.gov` host with the correct organizer binding, reevaluate the 18 sources, and verify the resulting visibility. Do not publish merely because text reuse is permitted.
4. **Keep SSP blocked unless written permission is obtained.** Permission must cover automated access and content use, not only linking. Until then, retain disabled/restricted/link-only/private state.
5. **Preserve JASA and CanSUR restrictions.** Do not enable JASA without an official feed or written permission, and do not publish CanSUR.
6. **Keep TED procurement out of the educational catalogue.** The three TED rows are private and must not be presented as educational programs.
7. **Decide whether the shared catalogue must be anonymous.** The current API requires authentication even for public records. If anonymous browsing is a launch requirement, implement and test an intentional public read path without weakening privacy or reuse controls.
8. **Review legacy provenance residue.** Either accept the two claim-referenced NSF documents and additive SURP claim as retained history, or authorize a separate reviewed cleanup migration. Do not delete them ad hoc.
9. **Prepare production configuration.** Provision production Clerk keys, database, CORS/proxy settings, secrets, backups, logging/monitoring, rate limits, and `RESEARCH_WORKER_ENABLED=true` in the authorized production secret store. Never print secrets in logs or reports.
10. **Apply migrations only to an authorized production database.** Verify backup/restore readiness, schema identity, and rollback/forward-fix procedures before deployment.
11. **Rerun all gates against the release candidate.** Unit tests, PostgreSQL integration tests, typecheck, builds, secret scan, source-restriction checks, live authorized-source checks, health checks, and authenticated browser acceptance must all pass.
12. **Deploy only after explicit authorization.** No deployment, commit, or push is included in this report.

## Final status

**Local implementation and automated verification: complete.**  
**Authenticated browser acceptance: blocked on manual Clerk sign-in.**  
**AI-powered research: blocked on missing provider keys.**  
**Public catalogue: one verified SURP record, visible to authenticated users.**  
**Production launch: not authorized and not ready until the steps above are completed.**
