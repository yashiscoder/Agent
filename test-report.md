# Test Report — {{TICKET_ID}}

> Filled by the **playwright-tester** agent. All screenshots are masked per `config/masking-rules.json`.

**Date:** {{YYYY-MM-DD}} · **Verdict:** ☐ Test-Pass ☐ Test-Fail · **Ticket status (after):** {{status}}

## 1. Test environment

| Item | BEFORE run | AFTER run |
| --- | --- | --- |
| Branch / commit | {{base branch}} @ {{sha}} | {{fix branch}} @ {{sha}} |
| KDBE | {{url}} | {{url}} |
| KDFE | {{url}} | {{url}} |
| Sandbox DB | {{db name; change file applied by a person?}} | {{db name; change file applied by a person?}} |
| Viewport / browser | {{e.g. 1920×1080, chromium}} | {{same — must match}} |

## 2. Step-by-step comparison (from the investigation's steps of replication)

| # | Step | Expected | BEFORE (evidence) | AFTER (evidence) | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | {{step}} | {{expected}} | `artifacts/{{TICKET_ID}}/before/step-1.png` — {{observed}} | `artifacts/{{TICKET_ID}}/after/step-1.png` — {{observed}} | ☐ pass |
| 2 | {{step}} | {{expected}} | `artifacts/{{TICKET_ID}}/before/step-2.png` — {{observed}} | `artifacts/{{TICKET_ID}}/after/step-2.png` — {{observed}} | ☐ pass |
| 3 | {{impact-list regression step}} | {{expected}} | {{evidence}} | {{evidence}} | ☐ pass |

## 3. Console / network

| Run | Console errors | Failed requests (4xx/5xx) |
| --- | --- | --- |
| BEFORE | {{list or “none”}} | {{list or “none”}} |
| AFTER | {{list or “none”}} | {{list or “none”}} |

## 4. Masking applied

- Config used: `config/masking-rules.json` ({{n}} selectors + {{n}} regex redactions)
- Spot-check result: {{“verified step-1/2/3 screenshots show no PII”}}

## 5. Mobile (KDMobile) coverage

> Playwright cannot drive Android — Flutter tests are the mobile evidence.

- `flutter analyze`: {{result}} · `flutter test` ({{files}}): {{result}}
- Impacted screens from impact-analysis.md covered: {{list, or “not covered — reason”}}

## 6. Conclusion

{{Verdict paragraph: which steps pass before/after, which fail, and the exact failing behavior if Test-Fail — the developer resumes from this.}}
