# Credits, account and API keys

## Signing in with `/login qdiv0`

Run `/login qdiv0` in Pi. Login opens the personal key page (`https://platform.qdiv0.com/en/settings/user/api-keys`) and shows the link, then asks for one key:

- Paste a personal key (`uk_…`). Login checks it with `GET /v1/auth/me` and greets you with your email. Some deployments only accept session credentials on that endpoint and answer 401 to API keys; login then verifies the key with `GET /v1/accounts/current` and greets with the account owner email from `GET /v1/accounts/current/members`. A 401 or 403 from both, a network error or an unexpected HTTP error shows a clear message and stores nothing.
- If you belong to more than one account, login asks which account the models are billed to and selects it in memory the same way `/qdiv0:account-use` does. With one account there is no question.
- Login offers to create a models key (`tk_…`) with the suggested description `Pi · <hostname without .local> · <YYYY-MM-DD>` (for example `Pi · MacBook-de-Cristian · 2026-12-18`). The name is editable and Enter accepts it. The key is created with `POST /v1/api-keys`, the account as `X-Account-Id` and `{ "description": "<name>" }`, stored as the account key and never printed. Declining stores only the personal key and says chat needs a models key.
- A pasted models key (`tk_…`) is accepted by prefix and stored as the account key; login explains that commands and tools still need the personal key. Any other value is rejected and nothing is stored.
- When both keys are already stored, login shows the status of each key (`✓ saved`) and lets you replace one key without losing the other. Pasting a models key manually stays available as the advanced option.
- Login closes with a summary that names you, the selected account and the created key name. If a key was created but saving the login fails, revoke it by that name in the QDivZero console under <https://platform.qdiv0.com/en/account/api-keys>.

Cancelling any prompt or a failed step leaves the stored credential as it was. `QDIV0_API_KEY` and `QDIV0_USER_API_KEY` keep working as fallbacks; both keys live in Pi's credential store.

## Checking your AI-credit balance

Run `/qdiv0:credits` inside Pi to see your subscription's AI-credit balance:

```text
/qdiv0:credits
```

It calls `GET /v1/billing/subscriptions/credits` with your resolved API key (stored credential first, then `QDIV0_API_KEY`) and shows your allowance in the reported unit (`ai_credits` by default), plus the available balance, reserved amount, subscription status, and current billing-period end when the endpoint reports them. Fields the endpoint does not report are omitted, and a missing available balance is shown as an allowance line instead.

If no key is configured it tells you to run `/login qdiv0` or set `QDIV0_API_KEY`; if the request fails it reports the HTTP status or network error. The API key itself is never printed. `/qdiv0:credits` uses the account (`tk_`) key and has no agent tool.

## Balance and public pricing

`/qdiv0:balance [--json]` (tool `qdiv0_balance` with `json: true`) calls `GET /billing/balance`, then also `GET /billing/subscriptions` to show banked resets: the count of active (unexpired) resets, the expiry as local date and time with the time zone, and "expires in …". Expired entries are mentioned separately as expired and are never counted as usable resets. It also shows the credits consumed this period (`allowance - available - reserved`) and the period end. When active resets exist, the default call adds one hint line: `Redeem one reset with /qdiv0:balance use-reset (asks for confirmation).`

The default text names the unit of each figure: the first line is `qdiv0 balance: 12.5 (euro balance) (account acc_1)` and the euro balance is never AI credits. When `/billing/balance` reports `ai_credits` and/or `ai_credits_remaining`, a separate line appears: `AI credits (separate from the euro balance): 1326.972 available · 1433.819 remaining`, where `available` is spendable now (same meaning as `available` from `/billing/subscriptions/credits`) and `remaining` includes reserved credits (`ai_credits_remaining = available + reserved`). Structured output carries the same figures as `credits.available`, `credits.remaining` and `credits.unit` (`ai_credits`), plus `credits.allowance`, `credits.reserved`, `credits.consumed` (allowance − available − reserved) and `credits.periodEnd` from `/billing/subscriptions`. A field is `null` when it is unknown: the payload omits it or the lookup failed.

The extra subscriptions read is optional: balance needs a personal `uk_` key, and a missing `banked_resets` field in the subscriptions payload means zero resets (`Banked resets: 0`, structured `resets: []`, `resetsTotal: 0`, `resetsUnknown: false`), because the provider omits that field when the account has none. Only a real failure marks resets unknown: an HTTP or network error, or a `banked_resets` field present but malformed. Then the balance and AI-credit lines still print, followed by `Banked resets: unknown (the subscriptions lookup failed; this does not mean zero)`, structured output sets `resets` and `resetsTotal` to `null` and `resetsUnknown` to `true`, and the schema description says null means unknown, not zero. With `--json`, the output keeps the existing redaction and 8000-character cap and adds `banked_resets` (active resets only), `allowance`, `available`, `reserved`, `unit`, `credits_consumed` and `period_end` when reported; no account ids beyond the balance payload are added. Without a configured key the tool returns the setup message instead of failing.

Both `/billing/subscriptions` and its banked-reset redeem endpoint are not in qdiv0's public API reference and could change without notice. The provider omits `current.model_credit.banked_resets` when the account has no resets (banked resets were a limited-time offer and are over). The plugin treats that missing field as zero resets; if the provider offers resets again and includes the field, the same read and redeem paths work as before.

`/qdiv0:pricing [gpus|models] [query] [--json]` (tool `qdiv0_pricing` with `kind` `"gpus"` or `"models"`, optional `query` for models and `json: true`) shows public GPU deployment prices in €/hour from QDivZero's public endpoints; these are not chat prices. For chat model prices in AI credits per 1M tokens use `/qdiv0:models` or the `qdiv0_models` tool (see [models.md](models.md#chat-model-prices-in-qdiv0models-and-qdiv0_models)). No key is read or sent. It shows at most 15 rows and accepts only `gpus` (default) or `models`; any other first word shows the usage line, which says the prices are GPU deployment prices in €/hour and not chat prices. `--json` payloads are capped at 8000 characters with a truncation suffix.

## Spend and soft budget

`/qdiv0:spend [--json]` (tool `qdiv0_spend`) shows local spend per turn/task and the session total using actual gateway usage and official prices; `/qdiv0:budget [<ai credits>|off]` (tool `qdiv0_budget`) sets the session AI-credit soft budget (`QDIV0_SOFT_BUDGET` sets its initial value). See [spend-control.md](spend-control.md) for the breakdown, confirmation rules and limitations.

## Banked resets

`/qdiv0:balance use-reset` (tool `qdiv0_use_reset` with `confirmed: true`) redeems one banked reset. Each reset restores spent AI credits for the current period. Both need a personal `uk_` key; with only a `tk_` account key they show the missing-key message.

Before asking, it re-reads `GET /billing/subscriptions`; when there are no banked resets (including a missing `banked_resets` field) it says `No banked resets available for this account; nothing was changed.` and sends nothing. Otherwise it shows a short confirmation titled `Use 1 banked reset?` with the reset line (`6 resets available · next expires Dec 20, 7:00 PM GMT-5`), `Restores up to 7,234 spent credits.` when credits were spent and, when consumed credits are zero, the warning `Nothing was spent this period; a reset would be wasted.` It never sends the redeem request when the fresh read shows zero active resets or when you decline. Right after you confirm, it checks the clock again and refuses without sending the request if the resets expired while confirming. The tool also refuses without `confirmed: true`, and both refuse without an interactive Pi session.

After you confirm it sends `POST /billing/subscriptions/credits/banked-resets/redeem` with an empty JSON body, the active account as `X-Account-Id` and one fresh UUID `Idempotency-Key` per user action. On success it re-reads `/billing/subscriptions` and `/billing/balance` and shows the new available credits, remaining active resets and account balance; the redeem response body is ignored. An ambiguous outcome (timeout or network error) sends no automatic retry, re-reads the state and reports the active reset count before and after without claiming success or failure: unchanged, decreased by exactly one (consistent with the request being applied, but not proof; confirm in the QDivZero console), or changed in a way that cannot be attributed to this request. HTTP 409 reports `No banked resets available`; HTTP 401 or 403 says the key cannot redeem resets and points to the `Use 1 reset` button in the QDivZero console. Redeeming needs a personal `uk_` key.

The redeem endpoint is not in qdiv0's public API reference and could change without notice. Real-key redeem was not verified when this feature shipped; if the server rejects it, the command reports the HTTP status and never claims success.

Agents must never call `qdiv0_use_reset` unless the user explicitly asks to redeem a reset, and must set `confirmed: true` only after the user agreed in chat. Pi still shows its own confirmation dialog.

Consent: every reset is redeemed only after an explicit confirmation by you, with one exception you choose yourself. When you turn on [automatic resets](#automatic-resets), that saved setting is your standing consent, and the plugin redeems one reset at a time without a dialog when a qdiv0 request runs out of AI credits, within the reserve you chose. No qdiv0 agent tool can turn automatic resets on or change the reserve; `/qdiv0:auto-reset`, the `Always reset automatically` option of the out-of-credits modal and the `autoReset` key of `qdiv0.json` are the ways to set it. The setting is a plain file in Pi's agent directory, so anything allowed to edit files there (you, or a general file or shell tool you let an agent use) can change it like any other setting; the safety guards below still apply.

## When credits run out

When a chat request on a qdiv0 model fails with HTTP 402 and the error says insufficient AI credits (case-insensitive, JSON or plain text), the plugin does one best-effort lookup of your banked resets with `GET /billing/subscriptions` (personal `uk_` key only, about 3 seconds maximum). The error text and the modal share that lookup, and the result is reused for the same failure text for about 30 seconds; once the run settles, one more fresh read checks whether credits already came back before any modal appears (see [Several Pi sessions on one account](#several-pi-sessions-on-one-account)). Account-key-only setups and any lookup failure or timeout skip the lookup silently, and the gateway error stays unchanged. Other 402 reasons, such as insufficient euro balance, are not treated as AI-credit exhaustion.

With an interactive Pi session and at least one active reset, one short modal appears after the failed run settles, at most three lines:

```text
Out of AI credits — use a banked reset?
6 resets available · next expires Dec 20, 7:00 PM GMT-5
Restores up to 7,234 spent credits.
```

The reset count is singular for one (`1 reset available`), the expiry is local time with zone and shows the year only outside the current year, and credits are rounded to whole numbers with thousands separators (up to two decimals only under 100). The third line appears only when credits were spent this period. The options are `Use 1 reset`, `Always reset automatically` (see [Automatic resets](#automatic-resets)) and `Not now`; while automatic resets are on, the modal only appears as their fallback and shows `Use 1 reset` and `Not now`. Because the modal already says everything, the 402 error text keeps the original gateway message unchanged.

When no credits were spent this period, a reset cannot help: no modal is shown and the error text adds one line, `A reset would not help: no credits were spent this period.`

`Use 1 reset` is the explicit confirmation of this action and runs the existing redeem path immediately, with no second dialog: a fresh read right before, a fresh clock, no request when zero active resets remain, the active account as `X-Account-Id`, one fresh UUID `Idempotency-Key`, the same 409/401/403 messages, no retry on an ambiguous outcome, and a re-read after success. When the re-read confirms the reset (available credits increased or the active reset count decreased by one), the plugin resumes the interrupted task with the message `One qdiv0 banked reset was applied. Continuing the interrupted task.`; an ambiguous or failed redeem never resumes by itself, and the session keeps waiting for credits as described below. `Not now` redeems nothing from this session but does not stop it: the session keeps waiting and continues on its own when credits come back. Retries within one minute never re-ask, and for two minutes after a confirmed reset no new modal appears (the session still resumes or waits as described below). One offer is shown per settled run, and a user abort never prompts or waits.

Without an interactive UI (for example print or RPC mode) or when the modal cannot be shown, the 402 error text keeps the original gateway message and, with at least one active reset, adds one line: `You have 6 banked resets (next expires Dec 20, 7:00 PM GMT-5). Run /qdiv0:balance use-reset to restore spent credits.` With zero active resets, no modal is shown, the session [waits for credits](#several-pi-sessions-on-one-account) all the same, and the error adds `AI credits renew on Dec 31, 12:00 AM UTC.` when the payload has `period_end`; with no resets and no renewal date, or after a failed lookup, the message stays unchanged. `/qdiv0:balance use-reset` and the `qdiv0_use_reset` tool keep their own confirmation dialog in the same short style and the same safeguards.

### Several Pi sessions on one account

A banked reset restores AI credits for the whole account, not for one session. When several Pi sessions use the same account (for example an orchestrator you talk to and background workers nobody watches), one reset is enough for all of them, and no session stays paused waiting for a click:

- **Before the modal.** After a 402, the session re-reads the balance. When credits are already back (another session redeemed, or a new period started), no modal appears: it notifies `AI credits were restored in another session (or a new period started); continuing.` and resumes the interrupted task. No reset is used.
- **While waiting.** Otherwise the session waits for credits, also when the account has no banked resets, whatever happens to the modal: open, answered `Not now`, dismissed, timed out, or never shown (no UI, print or RPC mode, or a reset offer still in its one-minute cooldown). The footer shows `qdiv0: waiting for AI credits`. Every redeem from this plugin, in any session (the modal, `/qdiv0:balance use-reset`, `qdiv0_use_reset`), writes a small signal file, `qdiv0-reset-signal.json`, in Pi's agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). Waiting sessions check it every second; on a signal they re-read the balance and, when it shows the credits came back, close an open modal, notify, and resume on their own. Every balance check is bounded by the same 3-second timeout as the error-path lookup, credential read included, and a signal whose check failed is checked again after 5 seconds. For credits restored where no signal is written (the QDivZero console, another machine, a new period), a waiting session also re-reads the balance after 30 seconds, then backs off to every 5 minutes.
- **Proof, not hope.** A session resumes only on evidence from the balance: spent credits (allowance minus available minus reserved) only grow during a period, even when finished requests refund part of a reservation, and drop only when a reset is redeemed or a new period starts. A plan upgrade keeps the spent credits, so a larger allowance together with more available credits counts as proof too. The one exception is a redeem signal written in the minute before the failure while credits are available, because the failed request may have been in flight while another session redeemed. When the 402 said how many credits the request needs, the session resumes only once at least that many are available. After a resume on restored credits, the next 402 within two minutes is only treated as restored on hard balance evidence, so a request that keeps failing cannot loop.
- **Never a second reset for the same shortage.** `Use 1 reset` on a modal that has been open for a while re-reads the balance right before redeeming. When credits already rose since the modal appeared, nothing is spent: it says `AI credits were already restored in another session, so no reset was used. Continuing.` and resumes. The redeem from the modal also holds a machine-wide lock file, `qdiv0-reset.lock`, so two sessions clicking at the same moment spend one reset; the second one sees the credits back and skips. When another process holds the lock for more than 15 seconds, nothing is spent and the session keeps waiting.
- **Stopping the wait.** Sending a message in that session (any new turn) or closing the session ends the wait. An aborted run never waits.
- **Limits.** The wait needs a personal `uk_` key to read the balance; with only a `tk_` account key, or when nothing was spent this period, the session does not wait. The signal and lock are local to one machine and one Pi agent directory. In print mode (`pi -p`) Pi exits when the run ends; the wait never keeps the process alive, so the parent process or agent sees the same 402 error text and reset hint line as before and must start a new run.

## Automatic resets

When AI credits run out, Pi normally pauses until you redeem a reset. With automatic resets on, the plugin redeems one banked reset by itself and continues the interrupted task, so agents keep working. It is off by default.

### Turning it on

- From the out-of-credits modal: choose `Always reset automatically`.
- From anywhere: run `/qdiv0:auto-reset` with no arguments and choose `Turn on automatic resets`.

Pi then asks right away how many banked resets to keep in reserve and shows how many you have:

```text
Keep how many banked resets in reserve?
You have 6 banked resets. Automatic resets stop when only this many are left.
```

The choices are `Keep 0 — use as many as needed`, `Keep 1`, `Keep 2`, `Keep 3`, `Keep 5` and `Keep 10` (only amounts up to your current count) and `Other amount…` for any whole number. `Keep 0` lets the plugin use every reset it needs so you can keep working; the reserve is your decision, there is no default reserve. Dismissing the question leaves automatic resets off and uses nothing. Choosing it from the modal also resets right away, within the reserve you just chose.

`/qdiv0:auto-reset` with no arguments opens a menu whose title shows the state, the reserve and your banked resets, for example `Automatic resets: ON · reserve 2 · 6 banked resets available`. When it is on, the menu offers `Change the reserve (now 2)`, `Turn off automatic resets` and `Done`, so changing the reserve later is one step. Without an interactive UI, use the typed forms: `/qdiv0:auto-reset on <resets to keep>` (the reserve is required, `on 0` uses as many as needed), `/qdiv0:auto-reset off`, `/qdiv0:auto-reset keep <resets to keep>`; with no arguments it prints the state and the usage line.

### What happens when credits run out

At the point where the modal used to appear (after the failed run settles), the plugin, with no click:

1. reads your banked resets again right before redeeming;
2. redeems one reset with the same request, account header and fresh `Idempotency-Key` as `Use 1 reset`;
3. continues the interrupted task with the message `One qdiv0 banked reset was applied automatically (5 left). Continuing the interrupted task.`

Every notification says how many resets were used and how many are left, for example `Automatic reset: used 1 banked reset · 5 left (reserve 2). Continuing the interrupted task.` This also works without an interactive UI (print mode, RPC and subagents): Pi waits for the reset and runs the resumed turn before the command finishes.

It does not redeem, says why and keeps the manual behavior (the modal with an interactive UI, the one-line hint otherwise, and the wait described in [Several Pi sessions on one account](#several-pi-sessions-on-one-account)) when:

- only your reserve is left: `Automatic reset paused: no reset used · 2 left, and your reserve is 2. Change it with /qdiv0:auto-reset.`
- nothing was spent this period: `Automatic reset skipped: no reset used · 6 left. A reset would not help: no credits were spent this period.`
- the 402 says the request needs more credits than a full period allowance, so a reset cannot cover it;
- no banked reset is left (`Automatic reset paused: no reset used · 0 left. No banked resets are available.`, said once per failed request); nothing is redeemed and no modal appears, the out-of-credits message stands (with the renewal date when the payload has it), and the session waits for credits and resumes on its own;
- a safety guard fires (see below), or another Pi session holds the reset lock for more than 15 seconds.

It does not redeem but still continues the task when credits are already back: before any redeem the session re-reads the balance, and the read right before the redeem (under the shared lock) shows that spent credits dropped since the failure (another Pi session redeemed, the QDivZero console, or a new period). The notification says `no reset used` with the count left. The automatic reset uses the same balance check, signal file and lock as the modal, so with automatic resets on in several sessions, the first one that runs out redeems once and every other one resumes without redeeming.

A redeem whose outcome is unknown (timeout or server error) is never retried and never resumes right away; the notification says `Automatic reset did not complete` with the details of the manual redeem, and no manual reset is offered for the next two minutes so a reset that did apply is not spent twice. The session keeps waiting and resumes on its own once the balance shows the credits came back.

### Safety guards

The guards exist only to stop a loop caused by a bug, never to ration resets; one reset restores the whole period allowance, which legitimate use does not spend again within two minutes.

- **Cooldown** (`cooldownSeconds`, default `120`): another out-of-credits error within this time after an automatic resume is treated as a possible loop. Nothing is spent automatically and the modal or hint is shown instead.
- **Hourly cap** (`maxPerHour`, default `10`): at most this many automatic resets per Pi session in one hour.
- **One at a time:** the machine-wide lock file next to `qdiv0.json` (`qdiv0-reset.lock`, shared with the modal's `Use 1 reset`) lets only one Pi process redeem at a time. The holder refreshes it while it works, and a lock not refreshed for a minute is treated as left behind by a crashed process; the others then see the restored credits and continue without redeeming. Every redeem writes `qdiv0-reset-signal.json`, which wakes the waiting sessions.

### The setting

The setting lives under `autoReset` in `qdiv0.json` (Pi's agent directory, next to the model filter):

```json
{
  "autoReset": { "enabled": true, "keepResets": 2, "maxPerHour": 10, "cooldownSeconds": 120 }
}
```

Only `enabled: true` turns it on. A missing `keepResets` means `0` (use as many as needed), because turning it on is your consent. Missing or invalid `maxPerHour` and `cooldownSeconds` use their defaults. An invalid `qdiv0.json` keeps automatic resets off and is never overwritten. Saving from the model filter or from `/qdiv0:auto-reset` keeps the other keys of the file.

The redeem endpoint is not in qdiv0's public API reference and could change without notice; tests use only mocked responses.

## User and accounts

All of these need a personal `uk_` key. The gateway rejects API keys with HTTP 401 on the session-only routes `GET /v1/auth/me` and `GET /v1/accounts`, so `me` and `accounts` try those first and fall back to the key-compatible `GET /v1/accounts/current` and `GET /v1/accounts/current/members`.

- `/qdiv0:me` (tool `qdiv0_me`, optional `json: true`) shows the user behind your personal key and the current account. When `GET /v1/auth/me` succeeds it prints the email and user id; when that route rejects API keys it takes the owner (or only) member email and user id from `GET /v1/accounts/current/members` and the account from `GET /v1/accounts/current`. `--json` returns `{ "user": …, "account": … }`.
- `/qdiv0:accounts` (tool `qdiv0_accounts`, optional `json: true`) lists the accounts you belong to; the active one is marked `*`. When the full list is unavailable with an API key it shows the current account and the line `showing the current account only; the full list needs the web (https://platform.qdiv0.com)`; `--json` returns `limited: true`, `source`, `note`, `current_account` and `memberships`. When the list is empty and the current account is unavailable it returns a warning instead of an empty success.
- `/qdiv0:account-use <id>` looks the account id up in your accounts list, then selects it in memory for later calls. It is never written to disk and does not survive a Pi restart. An unknown id returns `Unknown account id. Run /qdiv0:accounts to list your accounts.` With an API key only the current account is known, so it can be selected; another id adds the note that the full list needs the web. Without an id it shows the usage line.

If both the session route and the key-compatible route reject the key with HTTP 401 or 403, the message still says a personal `uk_` key is needed (a wrong or revoked key stays a clear error). The selected account is sent as the `X-Account-Id` header on later API calls.

## API keys

All of these need a personal `uk_` key.

- `/qdiv0:keys [--json]` (tool `qdiv0_keys` with `json: true`) lists your API keys: id, prefix, and whether each is active or revoked.
- `/qdiv0:key-create` (tool `qdiv0_key_create` with `confirmed: true`) creates a personal API key. It asks for confirmation; the full key is shown to the user once and never to the agent.
- `/qdiv0:key-revoke <id>` (tool `qdiv0_key_revoke` with `id` and `confirmed: true`) revokes an API key by id. It cannot be undone, and clients using the key stop working.

Key payloads are redacted before display: `plaintext_key` is replaced with `[redacted]` and the current key is scrubbed from output. `--json` output is capped at 8000 characters with a visible `…(truncated)` suffix.

`/qdiv0:keys` lists keys through `GET /v1/api-keys`, which accepts personal API keys. The gateway's `GET /v1/users/me/api-keys` route is session-only and answers 401 to API keys, so the plugin does not call it. An account `tk_` key on these endpoints is rejected with HTTP 401/403; add a personal `uk_` key or set `QDIV0_USER_API_KEY`.
