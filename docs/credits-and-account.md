# Credits, account and API keys

## Checking your AI-credit balance

Run `/qdiv0:credits` inside Pi to see your subscription's AI-credit balance:

```text
/qdiv0:credits
```

It calls `GET /v1/billing/subscriptions/credits` with your resolved API key (stored credential first, then `QDIV0_API_KEY`) and shows your allowance in the reported unit (`ai_credits` by default), plus the available balance, reserved amount, subscription status, and current billing-period end when the endpoint reports them. Fields the endpoint does not report are omitted, and a missing available balance is shown as an allowance line instead.

If no key is configured it tells you to run `/login qdiv0` or set `QDIV0_API_KEY`; if the request fails it reports the HTTP status or network error. The API key itself is never printed. `/qdiv0:credits` uses the account (`tk_`) key and has no agent tool.

## Balance and public pricing

`/qdiv0:balance [--json]` (tool `qdiv0_balance` with `json: true`) calls `GET /billing/balance`. It needs a personal `uk_` key; without one the tool returns the setup message instead of failing.

`/qdiv0:pricing [gpus|models] [query] [--json]` (tool `qdiv0_pricing` with `kind` `"gpus"` or `"models"`, optional `query` for models and `json: true`) shows public prices from QDivZero's public endpoints. No key is read or sent. It shows at most 15 rows and accepts only `gpus` (default) or `models`; any other first word shows the usage line. `--json` payloads are capped at 8000 characters with a truncation suffix.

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
