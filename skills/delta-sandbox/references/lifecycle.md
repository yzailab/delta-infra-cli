> **Prerequisite:** Read [`../../delta-shared/SKILL.md`](../../delta-shared/SKILL.md) first for authentication, configuration and general error handling.

# Delta Sandbox lifecycle

## Complete workflow

1. **Choose an image** when the request does not specify one. Check `delta-cli sandbox images` for the runtime and `sandbox resources` for GPU inventory. For `--gpu 0` choose `supports_cpu_only=true` from `delta-cli sandbox images --cpu-only`. Older servers may recommend a GPU-only image. Newer servers return `NO_IMAGE_FOUND` if no eligible image matches. Omit GPU model and memory flags for a CPU-only request.
2. **List existing sandboxes (optional)** `delta-cli sandbox list` — check the active sandboxes already created by the current user to avoid creating duplicates.
3. **Create** with a fresh key saved for this logical request. For example, `delta-cli sandbox create --image-name <image-name> --cpu 2 --memory 8Gi --gpu 1 --gpu-mem 8000 --gpu-type "RTX 4090" --max-life 120 --idempotency-key <key>`. Check account limits with `delta-cli quota` when needed. If the account has a GPU allowlist, specify an allowed model. The server chooses the backend. `--ready-timeout` bounds readiness separately from lifetime (default 600 seconds, range 10–1800).
   - A fresh success has `ok=true`, a nonempty `data.sandbox_id` and `data.operation_status=succeeded` when supplied. Use that ID without a separate connect step. For an error, lost response, nonterminal receipt or replay, [recover the create](#recover-a-create) first.
4. **Write code and data** with `delta-cli sandbox write <id> --source <filename>`. Use a relative local source. Without `--path` the destination is the sandbox working directory. Relative remote paths resolve there, and absolute remote paths are used as given. Inline `--data` requires `--path`. Use `--mode 755` for executables. Check `size_verified` when relying on the size. For partial `write-multiple` failures inspect `data.files` and `data.errors`. Confirm uncertain entries before retrying only the failed ones.
5. **Run a command** — first use `delta-cli sandbox working-directory <id>` to get `<wd>`, then construct a command for a runtime in the image. Common examples: `python <wd>/train.py` (Python), `node <wd>/app.js` (Node.js), `go run <wd>/main.go` (Go), `bash <wd>/run.sh` (Shell).
   - **Short tasks ≤60s**. Use `delta-cli sandbox run <id> --command "<command>" --timeout <seconds> --format json`. With the default SSE output, check the complete frame and process exit status.
   - **Long tasks >60s**. Use `delta-cli sandbox run-bg <id> --command "<command>" --timeout <seconds> --wait --format json` for a single result envelope. For manual polling omit `--wait` and retain the returned execution ID.
6. **Save results**. Check the task-specific result and [verify downloads](#verify-downloads), including any required logs, before cleanup.
7. **Release the instance** with `delta-cli sandbox kill <id>` or `delta-cli sandbox finish <id> --results '{"status":"ok"}'` when the result is successful. [Check the receipt](#confirm-destruction).

> **Note:** sandboxes **do** get reclaimed automatically, but when and from which starting point depends on the backend:
> - Private compute: `--max-life` (default 30 minutes) starts when the create request is accepted and the platform reclaims the sandbox at expiry; image pull / readiness time counts towards it too.
> - Third-party compute: the clock starts when the sandbox is ready, and the server-side cleanup reclaims it at max-life plus up to 10 minutes of grace.
> - The platform may still reclaim a sandbox early (cluster eviction, node failure; `termination_reason` = `platform_expired` / `platform_failed` / `platform_terminated` / `platform_gone`, with the underlying k8s reason in `termination_remark`), and automatic reclamation **does not** write back to OSS, so artifacts that were not pulled are lost.
> - Always release the task's sandbox explicitly when done. `sandbox status` includes expiration and termination information when available.
> - `--no-auto-cleanup` disables both the platform TTL and the server-side cleanup, so `expires_at`/`remaining` are null.

## Private images (filesystem snapshots)

1. Check permission first: private images are disabled by default. `delta-cli quota` (`data.private_images.allowed`) or `sandbox image list` (`data.quota.allowed`) must be `true`; an admin can grant the user (user override takes precedence over tier) or enable the user's tier. Admin role does not bypass access control.
2. Create the source sandbox with `--shared-workspace=false` (required for saving), configure dependencies, then save:
   `delta-cli sandbox image save <sandbox_id> --name <name> [--description <text>] --wait --idempotency-key <save-key>`.
   Without `--wait`, `save` only returns the accepted state (usually `creating`) and does not confirm final success.
3. Wait for `status=ready` (use `--wait` or poll `sandbox image get <private_image_id>`). `creating/verifying` cannot be used; `failed` reports `error_code/error_message`; `failed_cleanup` means failure with cleanup still retrying (the CLI `--wait` keeps polling until timeout). Keep the immutable `private_image_id` returned by the save.
4. Create any number of new sandboxes with `delta-cli sandbox create --private-image-id <private_image_id> ...`. Each is a new instance with new resources/lifecycle/identity; the source sandbox remains running until you release it.
5. Snapshot captures the root filesystem only (no processes, memory, GPU memory or connections). Deleting/creating from a version does not modify the version.
6. Before deleting a version, stop/finish all sandboxes created from it; otherwise delete returns `PRIVATE_IMAGE_IN_USE`. A version still saving returns `PRIVATE_IMAGE_BUSY`. Delete is idempotent once `deleted` and remains available when snapshot access is denied.
7. Quota limits (versions, single/total storage, concurrent saves) and resources depend on the user's tier; check `sandbox image list` `quota` or `delta-cli quota` `private_images` (`unlimited=true` means limit fields are `null`). `PRIVATE_IMAGE_DISABLED` means global feature off; `PRIVATE_IMAGES_DISABLED` means the account lacks permission.

## Recover a create

- Save the request parameters and key. A new CLI process generates a different automatic key. Use `error.details.idempotency_key` when available to recover an automatic key. Treat `error.details.error_code=IdempotencyConflict` separately. Its request ID belongs to a different payload, even if that operation succeeded. Check the parameters and never use that operation's sandbox as this request's result.
- For `pending`, `running`, `uncertain`, a missing ID or an ambiguous transport error, look up `delta-cli sandbox operation <request_id>` using `error.request_id` or `data.request_id`. Without a request ID, use `delta-cli sandbox operation --operation create --limit 20` and match `data.operations[].idempotency_key`. No match in a recent page does not prove that creation failed.
- Check `data.status` on the individual operation. Treat `pending`, `running`, `uncertain` and `finalizing` as nonterminal. The **create receipt** can suggest a short delay in `error.details.retry_after_seconds` (typically 5 or 15 seconds).
- On **operation lookup**, `data.retry_after_seconds` counts down to the server's reconciliation deadline. It may start at 900 or even 1920 seconds. Do not sleep for that countdown or treat zero as a terminal state. Poll with bounded backoff (for example 5, 10, then 15 seconds), stopping at the task deadline. Report unresolved IDs.
- Never switch keys during an uncertain outcome. If a retry is needed after a lost response, reuse the **same parameters and original key** with `--idempotency-key`. If neither the key nor a matching operation can be recovered, report uncertainty instead of creating another instance.
- On `data.replayed=true` or a recovered successful operation, run `delta-cli sandbox status <id>`. Check for `running`, no end timestamp and a matching `create_request_id` when supplied. Older servers can replay an ended sandbox. If the request IDs conflict, do not use or destroy the instance. A failed status lookup alone cannot confirm release.
- An ended original instance (`error.details.already_gone=true` or confirmed matching terminal record) needs a new key if a replacement is still requested. For terminal `failed` inspect `data.diagnostics`, `error.details.retryable` and `error.hint` when available. Resolve quota, parameter or admission conflicts before another attempt. Changed specifications require a new key.

## Verify downloads

- Pull to a fresh destination. On older CLIs, slice the full download locally for exact ranges. Check process exit 0 and `ok=true`. **Directory pulls can succeed with missing files.** Inspect `data.incomplete`, `warnings`, `files` and `entries`. An unmatched `--pattern` can yield zero files without `incomplete`. `extracted` includes directories.
- For required files, match each expected remote path to a file entry and verify the actual local file and size. Check `data.digest_verified` separately. If absent or false (for example on a legacy server), compare remote and local hashes independently before claiming integrity. Avoid `--no-verify` for deliverables.
- For example, after `delta-cli sandbox pull <id> --source <remote-dir> --target <local-dir>`, verify each requested file against the task or an independent manifest. If the task requires `model.pt` and `metrics.json`, both must appear as files in `data.entries` and exist locally under `data.target` with matching byte counts. For a single file, `data.target` is the actual local file path.
- On any issue, **pause cleanup**. Inspect the warnings, correct the path or pattern and retry missing files individually while the sandbox is available. Verify the recovered files. If recovery is exhausted, report exactly what is missing, the sandbox ID and the remaining lifetime. Respect the user's retention instructions and resource deadline. Never claim missing files were saved.

## Confirm destruction

1. Use the blocking form for final cleanup when possible. On `--no-wait`, `ok=true` may acknowledge only submission. Check `data.operation_status` on the receipt. For pending, interrupted or ambiguous requests, use `delta-cli sandbox operation <request_id>`. Without that ID, look up `delta-cli sandbox operation --sandbox-id <id> --operation destroy` and identify the correct request. Check `data.status` on that individual operation until terminal or the task deadline.
2. A successful destroy operation or a matching `already_gone=true` confirms the service's recorded outcome. For `kill_failed` or conflicting evidence, report the ID and request ID, check status, and seek provider verification if unresolved. Older servers can record `finish` as successful despite a remote cleanup failure. Do not claim independent verification or destroy a replacement instance.
3. Evaluate persistence separately. Check `data.writeback_status` on the receipt, `error.details.writeback_status` on failure, or `data.result.writeback_status` on the operation when available. Only `succeeded` confirms write-back. Report `failed`, treat `skipped` as no sync and missing as unknown. A release can succeed even when saving files failed.

## Background tasks

For long-running tasks (>60 seconds, such as training, compilation or data processing), run `run-bg` asynchronously in the background:

### Method 1. Wait for a single JSON result

```bash
delta-cli sandbox run-bg <id> --command "<command>" --timeout 7200 --wait --format json
```

Ensure the sandbox lifetime covers startup, execution and saving results. Check the process exit status, `ok` and the execution fields. Validate the [task-specific result](../SKILL.md#general-structured-output-convention) before presenting metrics. For reliable recovery across turns, use method 2.

### Method 2. Save the submission ID before following the task

```bash
# 1. Start the background command
delta-cli sandbox run-bg <id> --command "<command>" --timeout 7200
# Save the returned execution_id. Stop here if submission is unconfirmed.

# 2a. Follow the live stream (SSE, recommended):
delta-cli sandbox logs <id> --execution-id <exec_id> --stream
# Inspect the complete frame and the process exit. A successful log query can describe a failed command.

# 2b. Poll a snapshot manually (use --tail N / --grep <pattern> to filter large output)
delta-cli sandbox logs <id> --execution-id <exec_id>
# ↑ Returns {sandbox_id, execution_id, stderr_tail, stderr_size, cursor, running, finished, exit_code, log_file?}
#   --execution-id may be omitted: if omitted, the query is by sandbox only; because sandbox_id and execution_id are not both passed, the server automatically uses ES;
#   the response is then an **array** grouped by execution_id (each item contains execution_id/stdout/stderr/exit_code/command/finished/error/log_file),
#   rather than a single snapshot object; the CLI also applies 800/200-byte tail trimming and --tail/--grep/--context filters to each item

# Only after confirming the outcome and verifying required downloads, release the sandbox.
delta-cli sandbox kill <id>

# Only if the destroy receipt is pending or ambiguous, check the operation.
delta-cli sandbox operation <request_id>
# or list the create/destroy records for a sandbox
delta-cli sandbox operation --sandbox-id <id>
```

### How to interpret polling results

The data structure returned by `sandbox logs` looks like this:

```json
{"ok":true,"data":{"sandbox_id":"...","execution_id":"...","stdout_tail":"...","stderr_tail":"...","stdout_size":1234,"stderr_size":1234,"cursor":5,"running":false,"finished":true,"exit_code":0,"log_file":"/workspace/{user_id}/sandbox_logs/delta-result-{sandbox_id}-{execution_id}.json"}}
```

Field descriptions:
- `sandbox_id` / `execution_id` identify the execution. A sandbox-only query returns an array grouped by execution ID. A missing record is inconclusive.
- `stdout_tail` — the last **800 bytes** of stdout, retained by default by the CLI to keep context small.
- `stderr_tail` — the last **200 bytes** of stderr, retained by default by the CLI (the CLI hard-codes `tailString(s, n)` to slice by byte; for ASCII, this is n characters, while multibyte UTF-8 may be truncated). This keeps context small. If no range flag is passed, the CLI clears the raw `stdout`/`stderr` fields and exposes only `stdout_tail`/`stderr_tail` and `stdout_size`/`stderr_size`.
- `stdout_size` — number of bytes in the original stdout (calculated by the CLI).
- `stderr_size` — number of bytes in the original stderr (calculated by the CLI).
- `cursor` indicates log position. An unchanged cursor does not prove the task has stalled.
- `last_updated` — most recent activity time (RFC3339). On the SSE streaming path, the CLI sets this to the arrival time of the last data frame. On the snapshot polling path, it is supplied by the server (which may currently omit it); if missing, fall back to changes in `cursor`/`stdout_tail` when checking for a stall.
- `running` — whether the command is still running.
- `finished` indicates reported completion. Both state flags can be missing when logs are unavailable.
- `exit_code` may be absent even after completion. A missing or null value leaves the outcome unknown.
- `log_file` is the server-provided path when available. Read it with `delta-cli sandbox read <id> --path <log_file>` before releasing the instance.

Treat `stdout_tail` and `stderr_tail` as previews. When you need more detail, use the returned `log_file` before release. Very large logs can be truncated.

Use `--tail` or `--grep` to select output. `--context` requires `--grep`.

```bash
# Show the last 50 lines of stdout and stderr
delta-cli sandbox logs <id> --execution-id <eid> --tail 50
# Filter ERROR/warning lines (applies to both stdout and stderr)
delta-cli sandbox logs <id> --execution-id <eid> --grep "ERROR|warning" --context 2
```

## Recover a background command

1. **Submission**. The initial request has its own 60-second deadline. A network error (exit 6) without an execution ID leaves execution unconfirmed. Inspect `delta-cli sandbox logs <id>` and task-specific output markers. An empty index cannot rule out execution. Do not automatically repeat a command with side effects.
2. **Waiting**. Explicit `--timeout` requests a server timeout and sets the local wait budget. When omitted, `--wait` defaults to 300 seconds locally while the server can allow 7200 seconds for background execution. Older servers round the requested command timeout down to whole minutes with a one-minute minimum. For example, both 45 and 90 seconds can become 60 seconds remotely. Prefer whole minutes on these servers.
3. **Wait expired** (exit 11). In default SSE mode the CLI can emit an `ok=true` snapshot followed by the timeout error. Read through process exit. JSON mode emits a single error envelope. Read `error.details.execution_id` and `error.details.remote_state`. For `not_cancelled` or `cancel_failed`, check the same execution using `delta-cli sandbox logs <id> --execution-id <eid>`. Use `delta-cli sandbox cancel <id> --execution-id <eid>` only if interruption is intended. `--cancel-on-timeout` applies to the original submission. Never resubmit a command just to set this flag.
4. **Cancellation**. `cancelled` or `status=interrupted` indicates the service acknowledged interruption. It may still report `finished=false`. Check logs or an independent completion marker before claiming a terminal state. Some backends cannot interrupt commands.
5. **Unknown result**. Treat `available=false` or `upstream_unavailable` as unknown even if a legacy response includes exit 127. The CLI can return exit 7 for unavailable snapshots or exit 13 for an unknown wait result. Check `data.execution_id`, `error.details.execution_id` or the saved ID. If a stream error accompanies exit 0, recheck the same execution and its result file before deciding.

6. **Stream recovery**. Capture `id` or `execution_id` from `init` if available. An error before `init` may hide a successful submission's ID. Inspect existing logs and output markers before acting.
   - `run-bg --wait` can poll the **same execution** after a network error, a missing stream endpoint or `execution_not_found` within the remaining wait budget. If the stream ends cleanly with neither a `complete` frame nor an error frame, the CLI exits 13 without automatic polling. Query the saved execution manually.
   - For `run` and `run-bg --wait`, a dispatch error alone can yield a classified error such as `not_found` (exit 5). A confirmed command failure typically yields `command_failed` (exit 8). A foreground `run` can fall back to blocking execution on a missing stream endpoint. Do not assume it will poll a lost stream.
   - A successful SSE stream normally ends at `complete`. Read all frames, any subsequent envelopes and the process status. Standalone `logs --stream` reports the log query's status, so inspect the remote exit even on CLI exit 0.
7. **Final result**. For the matching execution, require a successful response, `finished=true`, numeric `exit_code=0` and no error. A confirmed nonzero exit indicates command failure. Save logs and outputs before cleanup. Historical records can omit the exit code.

If `running=true`, poll at a reasonable interval (for example 15–30 seconds). After several silent checks, inspect `delta-cli sandbox status <id>`. A healthy sandbox alone does not establish command progress.

Stop at the task deadline and report any unresolved execution and cleanup state with the IDs needed for follow-up.
