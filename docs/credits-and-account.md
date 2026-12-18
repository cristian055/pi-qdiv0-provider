# Credits, account and API keys

## Checking your AI-credit balance

Run `/qdiv0:credits` inside Pi to see your subscription's AI-credit balance:

```text
/qdiv0:credits
```

It calls `GET /v1/billing/subscriptions/credits` with your resolved API key (stored credential first, then `QDIV0_API_KEY`) and shows your allowance in the reported unit (`ai_credits` by default), plus the available balance, reserved amount, subscription status, and current billing-period end when the endpoint reports them. Fields the endpoint does not report are omitted, and a missing available balance is shown as an allowance line instead.

If no key is configured it tells you to run `/login qdiv0` or set `QDIV0_API_KEY`; if the request fails it reports the HTTP status or network error. The API key itself is never printed. `/qdiv0:credits` uses the account (`tk_`) key and has no agent tool.

## Balance and public pricing

`/qdiv0:balance [--json]` (tool `qdiv0_balance` with `json: true`) calls `GET /billing/balance`, then also `GET /billing/subscriptions` to show banked resets: the count of active (unexpired) resets, the expiry as local date and time with the time zone, and "expires in …". Expired entries are mentioned separately as expired and are never counted as usable resets. It also shows the credits consumed this period (`allowance - available - reserved`) and the period end. When active resets exist, the default call adds one hint line: `Redeem one reset with /qdiv0:balance use-reset (asks for confirmation).` The extra read is optional: balance needs a personal `uk_` key, and with it, if the extra subscriptions read fails (HTTP 404, a network error or an unexpected payload), the existing balance output is unchanged and the reset lines are omitted. With `--json`, the output keeps the existing redaction and 8000-character cap and adds `banked_resets` (active resets only), `allowance`, `available`, `reserved`, `unit`, `credits_consumed` and `period_end` when reported; no account ids beyond the balance payload are added. Without a configured key the tool returns the setup message instead of failing.

Both `/billing/subscriptions` and its banked-reset redeem endpoint are not in qdiv0's public API reference and could change without notice.

`/qdiv0:pricing [gpus|models] [query] [--json]` (tool `qdiv0_pricing` with `kind` `"gpus"` or `"models"`, optional `query` for models and `json: true`) shows public prices from QDivZero's public endpoints. No key is read or sent. It shows at most 15 rows and accepts only `gpus` (default) or `models`; any other first word shows the usage line. `--json` payloads are capped at 8000 characters with a truncation suffix.

## Banked resets

`/qdiv0:balance use-reset` (tool `qdiv0_use_reset` with `confirmed: true`) redeems one banked reset. Each reset restores spent AI credits for the current period. Both need a personal `uk_` key; with only a `tk_` account key they show the missing-key message.

Before asking, it re-reads `GET /billing/subscriptions` and shows in the confirmation how many active resets exist, the nearest active expiry, the credits consumed this period (what could be restored), the period end and, when consumed credits are zero, the warning `Your allowance is full. Using a reset will still spend it.` It never sends the redeem request when the fresh read shows zero active resets or when you decline. Right after you confirm, it checks the clock again and refuses without sending the request if the resets expired while confirming. The tool also refuses without `confirmed: true`, and both refuse without an interactive Pi session.

After you confirm it sends `POST /billing/subscriptions/credits/banked-resets/redeem` with an empty JSON body, the active account as `X-Account-Id` and one fresh UUID `Idempotency-Key` per user action. On success it re-reads `/billing/subscriptions` and `/billing/balance` and shows the new available credits, remaining active resets and account balance; the redeem response body is ignored. An ambiguous outcome (timeout or network error) sends no automatic retry, re-reads the state and reports the active reset count before and after without claiming success or failure: unchanged, decreased by exactly one (consistent with the request being applied, but not proof; confirm in the QDivZero console), or changed in a way that cannot be attributed to this request. HTTP 409 reports `No banked resets available`; HTTP 401 or 403 says the key cannot redeem resets and points to the `Use 1 reset` button in the QDivZero console. Redeeming needs a personal `uk_` key.

The redeem endpoint is not in qdiv0's public API reference and could change without notice. Real-key redeem was not verified when this feature shipped; if the server rejects it, the command reports the HTTP status and never claims success.

Agents must never call `qdiv0_use_reset` unless the user explicitly asks to redeem a reset, and must set `confirmed: true` only after the user agreed in chat. Pi still shows its own confirmation dialog.

## User and accounts


All of these need a personal `uk_` key.

- `/qdiv0:me` (tool `qdiv0_me`, optional `json: true`) shows the user behind your personal key.
- `/qdiv0:accounts` (tool `qdiv0_accounts`, optional `json: true`) lists the accounts you belong to; the active one is marked `*`.
- `/qdiv0:account-use <id>` looks the account id up in your accounts list, then selects it in memory for later calls. It is never written to disk and does not survive a Pi restart. An unknown id returns `Unknown account id. Run /qdiv0:accounts to list your accounts.` Without an id it shows the usage line.

The selected account is sent as the `X-Account-Id` header on later API calls.

## API keys

All of these need a personal `uk_` key.

- `/qdiv0:keys [--json]` (tool `qdiv0_keys` with `json: true`) lists your API keys: id, prefix, and whether each is active or revoked.
- `/qdiv0:key-create` (tool `qdiv0_key_create` with `confirmed: true`) creates a personal API key. It asks for confirmation; the full key is shown to the user once and never to the agent.
- `/qdiv0:key-revoke <id>` (tool `qdiv0_key_revoke` with `id` and `confirmed: true`) revokes an API key by id. It cannot be undone, and clients using the key stop working.

Key payloads are redacted before display: `plaintext_key` is replaced with `[redacted]` and the current key is scrubbed from output. `--json` output is capped at 8000 characters with a visible `…(truncated)` suffix.

An account `tk_` key on these endpoints is rejected with HTTP 401/403; add a personal `uk_` key or set `QDIV0_USER_API_KEY`.
