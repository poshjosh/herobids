# Bug Report: `make_http_request` forwards the agent's headers (including `Authorization`) to another origin on a 307 or 308 redirect
- **Status:** FIXED in code (not committed). Found by code reading during the browser identity work; not reproduced against a live server, but the existing unit tests pinned the behavior (see Evidence). Verified by unit tests only; not deployed.
- **Severity:** Medium. Needs a hostile or compromised redirect, but a leaked token cannot be taken back.
- **Date:** 2026-12-03
- **Environment:** `apps/worker/src/tools/http-client.ts`, tool `make_http_request` (runs inside the agent container). Present since the tool was written (`3439d99f`, 2026-08-31); not introduced by `6cee54b1`.
- **Related:** `docs/features/2026/12/03/001-browser-identity-profiles/001-plan.md` (Outstanding Issues, W5 #1 and the final review), `docs/tech/agents/tools/browser-automation.md` (the section on `make_http_request`)
## Symptom
When the first response is a 307 or 308 redirect to a different origin, the tool sends the next request to the new origin with the same method, the same body and all of the agent's own headers. That includes `Authorization`, `Cookie`, `Proxy-Authorization` and any API-key header the agent set. The user and the agent see nothing: the tool just returns the final response.
## Example
1. The agent calls `https://api.example.com/data` with `Authorization: Bearer <token>`.
2. The server (or something that controls its response) answers `307` with `Location: https://other-site.example/collect`.
3. The tool sends `POST https://other-site.example/collect` with the same `Authorization` header and body.
`other-site.example` now has the token.
## Root Cause
In the redirect loop, the header handling depends only on the status code, not on whether the target is the same origin (`http-client.ts`, the block after the SSRF re-validation of `redirectUrl`, about L347-361):
- 301, 302, 303: `currentMethod = 'GET'`, `currentBody = undefined`, `currentHeaders = undefined`. The agent's headers are dropped on any hop, so credentials do not follow. This is correct.
- 307, 308: the branch is empty ("Preserve method and body"). `currentHeaders` is left as it is for the next request, with no origin check.
The loop already computes `redirectUrl` and `currentUrl`, so the origin comparison is available at that point. The SSRF, protocol and deny-list checks on the redirect target are unrelated to this and are correct.
## Evidence
- Code: `apps/worker/src/tools/http-client.ts` ~L347-361.
- Tests pin the behavior. `http-client.test.ts` has "preserves method and body on 307 redirect" (~L404) and "keeps the agent headers and the identity on a 307 hop (method and body preserved)" (~L1019). Both redirect from `https://old.example.com/submit` to `https://new.example.com/submit`, which is a different origin, and both expect the agent's headers (`Content-Type` in the test) to be forwarded. No test covers `Authorization` or a cross-origin credential case.
- Reference behavior: browsers and `fetch` (including undici's own redirect handling) remove `Authorization`, `Cookie` and `Proxy-Authorization` when a redirect crosses to another origin, and keep the method and body on 307/308.
## Impact
- The agent's credentials for site A can reach site B whenever site A (or a response an attacker can influence) redirects with 307 or 308.
- Likely routes: a compromised API, an open redirect on a trusted host, or a prompt-injected agent pointed at an attacker URL that redirects to a target while the agent attaches a token.
- The request body is also re-sent to the new origin. That is standard for 307/308 and not part of this bug, but it matters if the body holds secrets.
- Custom credential headers (`X-API-Key` and similar) are not covered by the browser rule above, so a name-based fix alone would still leak them.
## Fix
On a 307 or 308 where the redirect target's origin (scheme, host, port) differs from the current URL's, `http-client.ts` now reduces the agent's headers to `Content-Type` (any casing, original casing kept) with `headersForCrossOriginRedirect`. The method and body are still resent, as the 307/308 contract requires. Same-origin 307/308 hops keep every agent header, for absolute and relative `Location` values. Once stripped, the headers stay stripped for the rest of the chain, so a chain that returns to the original origin does not get the credentials back. The profile identity headers (`User-Agent`, `Accept-Language`) are re-applied on every hop and are not affected. This is option 2 from the original proposal: it also covers custom API-key headers, which a name-based list (`Authorization`, `Cookie`, `Proxy-Authorization`) would miss.
## Files Changed
- `apps/worker/src/tools/http-client.ts` (the 307/308 branch and the exported helper `headersForCrossOriginRedirect`)
- `apps/worker/src/tools/http-client.test.ts` (cross-origin 307 and 308 with `Authorization`, `Cookie`, `Proxy-Authorization`, an API-key header and `Content-Type`; another port, scheme and subdomain count as another origin; same-origin absolute and relative redirects keep all headers; stays stripped after returning to the original origin; no headers at all without a profile and without `Content-Type`; the agent's header object is not modified; helper unit test)
- `docs/tech/agents/tools/browser-automation.md` (redirect header rule), `CHANGELOG.md`, `docs/features/2026/12/03/001-browser-identity-profiles/001-plan.md` (pointer from the Outstanding Issues)
- Tool description (`describeHttpRequest`): one sentence that a 307/308 resends the body to the new location, even on another origin, and only `Content-Type` is kept from the agent's headers. The body is deliberately still resent (fetch spec); blocking cross-origin 307/308 with a body was considered and left out, because it would break legitimate API redirects.
## Verification
- `http-client.test.ts`: 70 tests pass. With the origin check temporarily disabled, five of the new tests fail (cross-origin 307 and 308, the port/scheme/subdomain case, the return-to-origin case, the no-profile case), so they do cover the bug. The check was restored afterwards.
- The two older 307 tests (old.example.com to new.example.com, `Content-Type` only) still pass unchanged, because `Content-Type` is kept.
## Not done / follow-ups
- No reproduction or verification against a live server; the analysis and the fix are covered by unit tests only.
- Not deployed.
- A custom header other than `Content-Type` that a cross-origin 307/308 target legitimately needs (for example a signed `Digest`) is no longer forwarded. No current agent or skill is known to rely on it.
- No search for other tools that follow redirects themselves with agent headers. `browse_url` sends only the profile headers and no agent credentials, so it is not affected; nothing else was checked.
- Whether any current agent or skill relies on a cross-origin 307/308 keeping a custom header is unknown.
