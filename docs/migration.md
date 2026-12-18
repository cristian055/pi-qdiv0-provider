# Migrating from qdivzero-cli

Every command of the `qdivzero-cli` you used before has a plugin command or a Pi equivalent:

| CLI | Plugin |
| --- | --- |
| `me` | `/qdiv0:me` |
| `accounts list` / `accounts use` | `/qdiv0:accounts` / `/qdiv0:account-use` |
| `instances list` / `show` | `/qdiv0:deployments` / `/qdiv0:deployment` |
| `instances create` / `start` / `stop` / `delete` | `/qdiv0:create` / `start` / `stop` / `delete` |
| `serving-endpoints list` / `create` | `/qdiv0:serving` / `/qdiv0:serving-create` |
| `models list` | `/qdiv0:models` |
| `api-keys list` / `create` / `revoke` | `/qdiv0:keys` / `key-create` / `key-revoke` |
| `chat` | Pi itself, using the `qdiv0` provider |

Not ported: password or session-cookie login and token refresh (use `/login qdiv0` with a key), the private-beta token header, the CLI's plaintext credential file (keys stay in Pi's credential store), and deletes without confirmation.

Also out of scope: schedules, firewalls, vector DBs, volumes, target groups, balancers, billing checkout, passkeys/TOTP and `/v1/huggingface/*` search.
