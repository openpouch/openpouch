# OpenPouch preview decisions

Use the first matching row. A star matches any value. A slash separates alternatives. The lane `fresh` means `static` for files, `build` for static source, and `dynamic` for Node.js or real-time apps. The result always grants zero upload permissions.

| need | project | goal | access | capacity | decision | lane | Next step |
|---|---|---|---|---|---|---|---|
| local | * | * | * | * | stay-local | none | Stay on the device. Skip external checks. |
| provider | * | * | * | * | use-another-environment | none | Follow the chosen provider and protect the required address. |
| private | * | * | * | * | use-another-environment | none | Use an approved environment with access control. |
| uptime | * | * | * | * | use-another-environment | none | Use production hosting with the required availability and recovery. |
| storage | * | * | * | * | confirm-storage | none | Confirm storage rights, backups and recovery. Temporary files can disappear. |
| unsure | * | * | * | * | clarify | none | Clarify audience and duration before proposing a host. |
| preview | unsupported | * | * | * | use-another-environment | none | Use a compatible runtime for the whole application. |
| preview | * | unsure | * | * | clarify | none | Check whether a link or its browser data must survive. |
| preview | * | keep | guest | * | account-needed | owned | Preserve the link. An eligible owner must use their private recovery instructions locally or ask support. |
| preview | unknown | keep | * | * | review-runtime | owned | Identify the original app and backend with its owner. |
| preview | unknown | new | * | * | review-runtime | none | Check the entry point, API and build output locally. |
| preview | * | keep | * | * | verify-owner | owned | Match the exact URL, account, app name, runtime, revision and supportsExactUpdate locally. Resolve conflicts and back up data before any approved update. New-link capacity does not decide this case. |
| preview | * | new | * | unchecked | check-availability | fresh | Check current capacity for the required lane. |
| preview | * | new | * | full/busy/disabled/unavailable | wait | fresh | Explain the block. Keep local or choose an approved alternative. No retry loop or guessed wait time. |
| preview | * | new | guest/unknown | open_account | account-needed | fresh | Confirm that an account is acceptable or use an approved alternative. |
| preview | * | new | * | open_guest/open_account | review-upload | fresh | Recheck access, quota and expiry. Review public files, exclude secrets, confirm consent and check capacity again before any transfer. |

## Read a fresh new-link status

For a requested check only, use the public availability URL in the skill. Accept a complete JSON response without redirects. Require exactly these keys. `ok` must be true, `version` must be 1, `scope` must be `new`, `anonymous` and `supportsExactUpdate` must be booleans. `static` may be `open`, `busy`, `full` or `unavailable`. `build` matches `static` or is `disabled`. `dynamic` matches `build` or is `full` while `build` is `open`. When the relevant lane is `open`, `anonymous` true means `open_guest`, false means `open_account`. Treat any ambiguity as `unavailable`. No field proves ownership of an app. Never send project information with a check.

## Match the test to the app

- Standalone files need a real page, assets and navigation.
- A static build needs a reviewed build step and proof its output works without a server.
- Node.js needs the start command, a listener on the assigned PORT and a safe API interaction in the real UI.
- Real-time apps need two clients, a WebSocket reconnect and a check of saved state in the original browser profile.

Use [the preflight guide](https://openpouch.dev/docs/PREFLIGHT.md) for additional background. For existing addresses see [resuming a project](https://openpouch.dev/deploy-tool-for-agents#resume). A status check cannot verify a working release.
