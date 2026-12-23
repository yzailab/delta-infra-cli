---
name: delta-shared
description: "delta-cli shared global rules: configuration and authentication checks, security boundaries, error handling, and sandbox destruction."
---

# delta-cli Shared Rules

General guidance for AI agents using `delta-cli`. Core principles: **check, do not guess or expose credentials**.

## Before any operation

1. Verify the server address:
   ```bash
   delta-cli config show
   ```
2. Inspect the local authentication configuration:
   ```bash
   delta-cli auth status
   ```

- If `auth status` reports `method: apikey`, a credential is configured locally; **run the requested command directly without logging in or initialising configuration again**.
- `auth status` reads local configuration and environment overrides; it does not validate the credential with the remote server. If it reports `method: none`, follow “Complete configuration” below. If a requested command returns `error.type: auth` or `permission`, follow the matching recovery action below.

## Complete configuration

If the server address or credentials are missing, **ask the user once**, then initialise with the API key flag:

```bash
delta-cli config init --base-url <server-url> --apikey <api-key>
```

Do not use interactive `config init` (without flags), as it may hang when stdin is unavailable.

### Priority of information sources

1. Environment variables: `DELTA_INFRA_BASE_URL`, `DELTA_INFRA_API_KEY`
2. `base_url` and `apikey` in `~/.delta-infra/config.json` (environment values override file values)
3. Only `base_url` has a built-in default.
4. If none of the above are available, **you must ask the user**; do not make anything up

### Runtime credentials

The CLI sends the API key in the `Authorization: Bearer <apikey>` header. Identity is resolved server-side by the gateway from the API key; the CLI does not send `X-User-Uid`.

Environment overrides apply per field. Check `delta-cli auth status` for the effective local method. Never print the credential. `config init` can retain an existing credential when its flag is omitted. `auth login` refuses to save credentials when the temporary base URL differs from the stored server. For temporary use, supply `DELTA_INFRA_API_KEY`. For persistent changes, confirm the intended server first. A login status of `apikey_saved` means the saved value may be shadowed by `DELTA_INFRA_API_KEY`. Legacy configs that stored an API key in `token` are migrated automatically; a stored JWT token is discarded on load (run `delta-cli auth login --apikey <api-key>` to authenticate with an API key).

## Querying user information and remaining credits

```bash
delta-cli usage
```

This returns the current user's information and remaining credits (through the gateway `/infra/api/users/me`; the CLI automatically attaches the configured credentials). Keep only these three fields in the output:

- `data.display_name`: display name (fall back to `user_id` if missing)
- `data.user_id`: user ID
- `data.resources.credit`: remaining balance in credits

`usage` reports **credits only** — it does not include hardware quota. Use `quota` below for that.

`username`/`id`/`email`/`role`/`quota`/`group`/`tier`/`status`/`created_at`/`is_admin`, `stats` and its `total_consumed_credits` (in the database's original quota units) are internal fields and must not be exposed externally.

## Querying hardware quota and GPU access

```bash
delta-cli quota          # the current account
delta-cli quota --pool   # parent account only: sub-account hardware allocation pool
```

Through the gateway `/infra/api/tasks/resource-quota` (read-only: it does not deduct credits or record a task). The response is the account's **effective** quota, using the same admission rules as sandbox creation:

- `data.gpu_access`: `allow_gpu`, and the `allowed_gpu_providers` / `allowed_gpu_types` / `allowed_gpu_images` allowlists, plus `denied_gpu_types` (a parent-set model denylist for sub-accounts). An **empty list means unrestricted**, not "nothing allowed". The denylist takes precedence over the allowlists: a matching model is rejected at create time.
- `data.per_sandbox`: the ceiling for one create request (`cpu_cores`, `memory_mib`, `gpu_cards`) — **not** the remaining amount.
- `data.account`: per dimension (`gpu_cards`, `gpu_mem_mib`, `cpu_cores`, `memory_mib`, `concurrency`, `gpu_duration_seconds`), each with `limit` / `used` / `remaining`.
- `data.active_sandboxes` / `data.gpu_running_seconds`: current occupancy included in `used`.
- `data.private_images`: private image (filesystem snapshot) quota: `versions_used` / `versions_limit`, `active_saves` / `concurrent_limit`, `single_limit_bytes`, `total_used_bytes` / `total_limit_bytes`, `total_reserved_bytes`, `allowed`, `unlimited`. Private images are disabled by default (`allowed=false`); an admin grant on the user takes precedence over the tier's `allow_private_images`, and an admin role still follows access control (it only makes resources unlimited). When `unlimited=true`, limit fields are `null`. Private-image quota is separate from compute quota; `sandbox image list` also returns this summary.

**`null` means unlimited; `0` means zero quota** (for example, GPU cards `0` = no GPU). Never collapse the two. `--pool` returns the parent's `pool` / `allocated` / `remaining` / `effective` plus `unallocated_children` and `warnings`; sub-accounts that inherit their tier do not consume the pool.

On a server without the endpoint the command fails with `error.type: not_found` and an upgrade hint; fall back to `usage` (credits only) and the create rejection codes in `delta-sandbox`.

## Security rules

- **Never output credentials**: API key values must not appear in logs, messages or the terminal.
- **Never construct URLs or make HTTP requests yourself**: route all requests through `delta-cli`.
- **Do not install the CLI proactively**: if the user says it is not installed, direct them to the README or `install.sh`; do not choose an installation method yourself.
- **Confirm intent before write or delete operations**: tell the user what commands such as `sandbox kill`, `sandbox finish` and `sandbox write` will affect.
- `~/.delta-infra/config.json` must have `0600` permissions; do not loosen them manually.
- **Release resources explicitly.** [Verify required downloads](../delta-sandbox/references/lifecycle.md#verify-downloads) before `sandbox kill` or `sandbox finish`. A successful directory pull can report missing files. A pending destroy request needs follow-up even with `ok=true`. Check [destruction and write-back separately](../delta-sandbox/references/lifecycle.md#confirm-destruction).

## JSON output conventions

```json
{"ok":true,"data":{...}}
{"ok":false,"error":{"type":"auth","message":"...","hint":"...","request_id":"..."}}
```

AI agent parsing rules:
- Check both the process exit status and `ok` for JSON envelopes. Even an error envelope may include useful `data`. A successful lookup can describe a failed or pending operation. With SSE, read until process exit. An `ok=true` snapshot can precede a timeout error.
- `error.type` is the stable field for branching on: `auth`, `permission`, `not_found`, `validation`, `network`, `api`, `command_failed`, `timeout`, `unknown_execution_state`, `content_integrity_mismatch`, `content_size_mismatch`, `internal`.
- Read `error.hint` and check whether the request could already have taken effect before retrying.
- Keep `error.request_id` when present. An operation ID identifies a create or destroy request. A command uses its own `execution_id`.
- Inspect `error.details.error_code` and any `data.error_code` when present. For example, `IdempotencyConflict` refers to a different payload, `kill_failed` leaves release unresolved, and `upstream_unavailable` leaves log status unknown. `already_gone=true` confirms absence for the matching destroy target. On create it can mean the original instance ended.
- On a failed `sandbox create` from a new server, `error.details` carries structured diagnostics: `diagnostics_version`, `stage`, `retryable` (whether a retry can help), `suggested_actions`, and a nested `details` map (for example `suggested_gpu_types`, `provider_label`). When the CLI has no built-in hint for the error code, the server-provided `hint` is used.

## Exit code conventions

| Type | Exit Code | Scenario |
|------|-----------|----------|
| validation | 2 | Invalid flag or argument |
| auth | 3 | Not authenticated or authentication failed |
| permission | 4 | Insufficient permissions |
| not_found | 5 | Sandbox or file does not exist |
| network | 6 | DNS, timeout or connection failure |
| api | 7 | HTTP or business error, unconfirmed operation, unavailable logs or incomplete file receipt. Inspect `error.details` and any returned `data`. |
| command_failed | 8 | Nonzero remote exit or reported command error. Recheck conflicting results before repeating work. |
| content_integrity_mismatch / content_size_mismatch | 12 | File transfer could not be verified. Inspect any partial receipt and verify affected paths before retrying. |
| timeout | 11 | A local wait deadline elapsed (`sandbox run-bg --wait`): the remote command may still be running — `error.details` keeps `sandbox_id`, `execution_id` and `remote_state` (`not_cancelled` / `cancelled` / `cancel_failed`) so it can be queried or cancelled |
| unknown_execution_state | 13 | Missing or conflicting execution identity, unavailable logs during a wait, or an unconfirmed command outcome. Never guess the exit code. |
| internal | 10 | Internal client error |

## Upgrade check

After completing the user's request, if the JSON contains `_notice.update`, you may recommend:

```bash
delta-cli upgrade
```

## Common recovery actions

| Error / symptom | Recovery action |
|-------------|----------|
| `error.type: auth` / `method: none` | Check the server address and local credential configuration. If no credential is configured or the server rejects it, ask the user once for a credential; use `--apikey` for an API key, or set `DELTA_INFRA_API_KEY`. An invalid, expired or unauthorised API key is reported as `error.type: auth` (with a hint to run `delta-cli auth login`) — do not treat it as a server failure or retry the same command unchanged. |
| `error.type: permission` | Check whether the current credential has sufficient permissions; if needed, ask for a credential with the required permissions. |
| `error.type: not_found` | Check `sandbox_id` / path. If the command was `delta-cli quota` / `quota --pool`, the server predates the hardware-quota endpoint — upgrade it, or fall back to `usage` (credits only) and the create rejection codes |
| `error.type: network` | Check the server address and connectivity. A lost response may hide successful submission. Recover the original operation or execution before repeating a mutation. |
| `error.type: validation` | Check required flags and argument formats |
| `error.type: command_failed` | Check the remote exit and stderr. If a stream error accompanies exit 0, verify the original logs and output before concluding failure or retrying. |
| `error.type: timeout` | Local waiting stopped. Check `error.details.remote_state` and follow the original `execution_id`. Do not resubmit just to enable cancellation. |
| `error.type: unknown_execution_state` | Keep any IDs from `data`, `error.details` or the original response. [Recover the command](../delta-sandbox/references/lifecycle.md#recover-a-background-command) before retrying. |
| `sandbox create` failed, pending or uncertain | [Check the operation](../delta-sandbox/references/lifecycle.md#recover-a-create) using the request ID or original key. Preserve the original parameters and key for a retry of the same request. Never assume an error rules out a live instance. |
| `sandbox create` rejected with `TIER_*` / `SUBACCOUNT_*` | Account/plan quota rejection, not a transient failure — do not retry the same request unchanged. See the quota row in `delta-sandbox`'s recovery table for which dimension to reduce or which model/provider/image to choose. |
| Private image errors (`PRIVATE_IMAGE_*`) | `PRIVATE_IMAGE_DISABLED` → global private-image feature is off; `PRIVATE_IMAGES_DISABLED` → current account lacks permission (default disabled, user override false, or tier not enabled); `PRIVATE_IMAGE_QUOTA_UNAVAILABLE` → quota service unavailable; `PRIVATE_IMAGE_VERSION_LIMIT` / `PRIVATE_IMAGE_CONCURRENT_LIMIT` → delete an unused ready version or wait for an active save to finish; `PRIVATE_IMAGE_SIZE_EXCEEDED` / `PRIVATE_IMAGE_TOTAL_LIMIT_EXCEEDED` → reduce the image or free quota; `PRIVATE_IMAGE_BUSY` → still creating, wait and retry; `PRIVATE_IMAGE_IN_USE` → kill/finish sandboxes created from the version first; `PRIVATE_IMAGE_NOT_READY` → wait for `ready`; `failed_cleanup` status → save failed while cleanup retries, check `sandbox image get` later. Never retry a rejected save unchanged expecting success. |
| Configuration file parsing failed | Check that `~/.delta-infra/config.json` contains valid JSON |
