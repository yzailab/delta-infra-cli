> **Prerequisite:** Read [`../../delta-shared/SKILL.md`](../../delta-shared/SKILL.md) first for authentication, configuration and general error handling.

> **Paths inside the sandbox:** every path that points *inside* the sandbox — `--path`, the remote part of `write-multiple --entry`, `upload --target`, `pull --source`, and `run`/`run-bg --log-file` — is resolved against the sandbox working directory when it is relative; an absolute path is used as-is. Flags that point at the *local* machine (`write --source`, `upload --source`, `pull --target`, `read --output`) are local and are never rewritten.

# Command reference

## Discovery

| Command | Description |
|------|------|
| `sandbox list [--status <running/finished/killed/error>] [--start-time <ISO8601>] [--end-time <ISO8601>] [--sandbox-id <id>] [--days N]` | List the current user's sandboxes (unlike `ls`, this lists **sandbox instances**); filter by status, time or sandbox_id. Time-range precedence: start_time/end_time > days > the default of 7 days. **Filtering by compute backend (provider) is no longer supported**—provider selection is an internal detail and is automatic. |
| `sandbox resources` | Show the platform's **compute inventory** in each compute group (GPU/VRAM/cores) — this is platform inventory, **not the current user's remaining hardware quota**. In the response, `compute_sources[].source` is `private` or `third_party`; the `gpu_types` structure varies by group—`private` has `total/used/available` for `vgpu`/`core`/`memory_mib`, while `third_party` has `gpu_name`/`total_gpu_num`/`idle_gpu_num`. Account-level limits are enforced at create time; see "Account-level resource limits and GPU access" in the main skill, and run `delta-cli quota` for the account's own limits/remaining amounts plus the sub-account model denylist (`gpu_access.denied_gpu_types`). |
| `sandbox images [--cpu-only]` | List available images (returns the **image name**; the underlying image identifier is hidden from users). Each entry carries `supports_cpu_only`: `true` means the image can create a CPU-only sandbox with `--gpu 0`; `false` means GPU-only (fail-closed default for new catalog entries). `--cpu-only` filters to CPU-capable images. With an older server using the "original logic", the response contains the internal image name (URI), which can be passed directly to `--image-name` to create a sandbox successfully. A server using the new logic returns a sanitised display name. On new servers each entry may additionally carry `source` (always present: `private`/`third_party`), `provider_label` (when the visibility policy allows it) and `compatible_gpu_types` (GPU models the underlying compute source currently offers — useful for picking an allowlist-safe `--gpu-type`). |
| `sandbox recommend --cpu N --memory XGi [--gpu N] [--gpu-mem N]` | The response can include `source`, `provider_label`, `gpu_type`, `gpu_model` and `gpu_count`. `estimated_price_per_hour` can be null. Keep `credits` and `price_unit` together when supplied. For `--gpu 0` choose a CPU-capable image from `sandbox images --cpu-only` even if the recommendation names a GPU. |

## Lifecycle

| Command | Description |
|------|------|
| `sandbox create --image-name <image-name> [--idempotency-key <key>] [--cpu N] [--memory XGi] [--gpu N] [--gpu-mem N] [--gpu-type <model>] [--max-life M] [--ready-timeout N] [--shared-workspace=false] [--no-auto-cleanup]` | Save one key per logical create. Use `data.sandbox_id` after confirmation. For a replay, verify the original instance with `sandbox status`. For pending, uncertain or lost responses, [check the operation first](lifecycle.md#recover-a-create). |
| `sandbox create --private-image-id <private-image-id> [--idempotency-key <key>] [--cpu N] [--memory XGi] [--gpu N] [--gpu-mem N] [--gpu-type <model>] [--max-life M] [--ready-timeout N] [--shared-workspace=false] [--no-auto-cleanup]` | Create a new independent sandbox from an owned `ready` private image through the dedicated endpoint. Mutually exclusive with `--image-name`/`--image`; older servers fail explicitly instead of falling back to a default image. Resources, lifecycle and identity are newly allocated. |
| `sandbox connect <id>` | Connect to an existing sandbox. |
| `sandbox status <id>` | Check sandbox status (running / done). |
| `sandbox finish <id> [--results '<json-object>'] [--no-wait]` | Submit results and request destruction. Pull required files first. Check `writeback_status` separately when present. |
| `sandbox kill <id> [--no-wait]` | Request destruction. Both destroy commands can return pending with `ok=true`. [Check the receipt](lifecycle.md#confirm-destruction) before concluding cleanup. |
| `sandbox operation [request_id] [--sandbox-id <id>] [--operation create\|destroy] [--limit N]` | With a request ID, read `data.status` and any `data.result` or `data.diagnostics`. Without an ID, list recent `data.operations` using the filters. A missing record does not establish whether the sandbox exists. |
| `sandbox extend <id> [--max-life N]` | Query or extend the max lifetime of a running sandbox (N in minutes; **extension only** — the new lifetime must exceed the elapsed minutes and be ≤10080, and it must push the expiry later, otherwise the server rejects it with `422`; sandboxes with `--no-auto-cleanup` need no renewal; omit `--max-life` to query the current lifecycle). `status` also reports the lifecycle summary under `data.lifecycle`. |

## Private images

| Command | Description |
|------|------|
| `sandbox image save <sandbox-id> --name <name> [--description <text>] [--idempotency-key <key>] [--wait] [--timeout <seconds>]` | Save a running supported (private-compute) source sandbox's root filesystem as a new immutable private image version. The source sandbox must be created with `--shared-workspace=false`. Saving the same `--name` again creates a new version. Without `--wait`, the command only confirms the request was accepted (usually `status=creating`); poll `sandbox image get` for the final result. With `--wait`, it polls until `ready`, fails on `failed`/`deleted`/timeout, and keeps polling on `failed_cleanup` until timeout (check `image get` afterwards). Returns `private_image_id`. |
| `sandbox image list` | List the caller's own non-deleted private image versions with `name`, `description`, `version`, `status`, `size_bytes`, timestamps and a `quota` summary (`versions_used/limit`, `active_saves/concurrent_limit`, single/total limits and usage, `allowed`, `unlimited`). Private images are disabled by default (`allowed=false`) until an admin grants the user or enables the user's tier; a user-level grant takes precedence over the tier. Names are labels only; scripts must use `private_image_id`. |
| `sandbox image get <private-image-id>` | Get one owned private image version. Status values: `pending`, `creating`, `verifying`, `ready`, `failed`, `failed_cleanup`, `deleting`, `deleted`. Read `error_code` / `error_message` on failure; `failed_cleanup` means failure with resource cleanup still retrying. |
| `sandbox image delete <private-image-id>` | Delete an owned version. Rejects active source creating states with `PRIVATE_IMAGE_BUSY`; rejects versions referenced by an active sandbox with `PRIVATE_IMAGE_IN_USE`; removes the snapshot + image registry artifact and returns quota only after all confirmed. Repeat delete is idempotent after `deleted`; delete remains available when snapshot access is denied. |

Only `ready` versions can create sandboxes. User-facing responses intentionally omit internal snapshot/registry details (`snapshot_id`, `image_ref`, `manifest_digest`). `PRIVATE_IMAGE_DISABLED` means the global private-image feature is off; `PRIVATE_IMAGES_DISABLED` means the account lacks permission (default deny, user override false, or tier not enabled). Other quota/state codes include `PRIVATE_IMAGE_VERSION_LIMIT`, `PRIVATE_IMAGE_CONCURRENT_LIMIT`, `PRIVATE_IMAGE_SIZE_EXCEEDED`, `PRIVATE_IMAGE_TOTAL_LIMIT_EXCEEDED`, `PRIVATE_IMAGE_QUOTA_UNAVAILABLE`; `unlimited=true` means limit fields are `null`.

## Command execution

| Command | Description |
|------|------|
| `sandbox run <id> --command "..." [--timeout N] [--format sse\|json] [--json-result] [--summary/--no-summary] [--artifacts]` | Prefer `--format json` for automation. For SSE, read through process exit. Check `complete` and any error envelope. Dispatch errors can return exit 5, confirmed command failures exit 8 and a clean EOF without a terminal or error frame exit 13. See [execution recovery](lifecycle.md#recover-a-background-command). |
| `sandbox run-bg <id> --command "..." [--timeout N] [--wait] [--cancel-on-timeout] [--format sse\|json] [--json-result] [--summary/--no-summary] [--artifacts]` | For reliable recovery, submit without `--wait` and save the execution ID. `--wait --format json` gives one envelope. With SSE an interim `ok=true` snapshot can precede a timeout error. Submission and waiting have separate deadlines. Choose `--cancel-on-timeout` with `--wait` only when cancellation is desired. See [recovery](lifecycle.md#recover-a-background-command). |
| `sandbox logs <id> [--execution-id <eid>] [--tail N] [--grep <pattern>] [--context N] [--stream]` | Without an execution ID the response is a list. Use the ID to check one execution. `--context` requires `--grep`. Streaming requires the ID and excludes filtering. Missing logs or `available=false` cannot establish a command outcome. |
| `sandbox cancel <id> --execution-id <eid>` | Request interruption. An acknowledgement can carry `status=interrupted` with `finished=false`. Check the original execution before retrying. |

`--summary` and `--artifacts` control extra enrichment on non-JSON fallback responses. The streaming client detects trailing JSON independently. Validate any detected result against the [task requirements](../SKILL.md#general-structured-output-convention).

## File operations

| Command | Description |
|------|------|
| `sandbox read <id> --path <path> [--output <local-path>] [--tail N] [--grep <pattern>] [--offset N] [--limit N] [--context N] [--max-bytes N] [--parse-json]` | Unfiltered inline reads return text in `content` or binary in `content_base64`. Filtered `size` and `sha1` refer to the returned bytes. Binary ranges and ranges cutting a UTF-8 character use `content_base64`. Older CLIs may return the entire binary payload and original digest. Pull to a fresh destination and slice locally on those versions. |
| `sandbox working-directory <id>` | Get the sandbox's current working directory (absolute path `/workspace/{user_id}/{sandbox_id}`). |
| `sandbox write <id> [--path <path>] --source <filename>` | Defaults to the sandbox working directory. Relative paths resolve there. `size` is the source byte count. Inspect `size_verified` and compare `server_sha256` with `sha256` when supplied. Larger files may use `via=upload` and omit both digests. |
| `sandbox write <id> --path <absolute-path> --data "..."` | Write a small amount of inline content (`--data` has no source filename, so `--path` must be specified explicitly). |
| `sandbox write-multiple <id> --entry <remote-path>=<local-path> [--entry ...]` | A batch can partly succeed. Check `data.files` and `data.errors` when returned, including on exit 7. Verify uncertain paths before retrying only failed entries. |
| `sandbox pull <id> --source <sandbox-path> --target <local-path> [--pattern <glob>] [--concurrency N] [--no-resume] [--no-verify]` | Remote to local, recursive for directories. Single files pulled into an existing directory retain their name. Chunked transfers support resume and parallel downloads. `--no-verify` skips the remote SHA-256 comparison. Check `incomplete`, `warnings`, `files`, `entries` and `digest_verified` even on exit 0. [Verify required files](lifecycle.md#verify-downloads) before cleanup. |
| `sandbox upload <id> --source <local-directory> --target <sandbox-path>` | Upload and check the remote listing. On an integrity error inspect `data.warnings` and `data.incomplete` where present. Check remote files before repeating the upload. |
| `sandbox ls <id> --path <path>` | List directory contents (defaults to `.`). |
| `sandbox stat <id> --path <path>` | Get file metadata (size / mode / owner / group). |
| `sandbox mv <id> --entry <source=dest> [--entry ...]` | Check partial receipts for `entries`, `errors` and, when supplied, `not_attempted`. Check source and destination before retrying an uncertain move. |
| `sandbox replace <id> --path <path> --old <text> --new <text>` | Replace literal, case-sensitive text. If verification fails, inspect the file before repeating the replacement. |
| `sandbox chmod <id> --path <path> --mode <octal>` | Change file permissions. |
| `sandbox rm <id> --path <path> [--path ...]` | Delete files. Files only: a directory path is rejected (use `rmdir`), and a missing path is an error, not a silent success. |
| `sandbox rmdir <id> --path <path> [--path ...]` | Delete directories recursively (cannot be undone). Directories only: a file path is rejected and the file is left untouched; a missing path is an error. |
| `sandbox mkdir <id> --path <path> [--path ...]` | Create directories (`mkdir -p`). |
| `sandbox search <id> --path <root-directory> --pattern <glob>` | Search for files. An unterminated glob such as `[` is rejected instead of silently matching nothing. |

## Tunnelling (port exposure)

| Command | Description |
|------|------|
| `sandbox expose <id> [--port N]` | Expose a service port inside the sandbox to the public internet and return the `public_url` (the platform default inner port is 8700). |
| `sandbox exposes <id>` | List the public tunnels currently active for this sandbox. `data.sandbox_exists` is `false` when the sandbox is no longer running (killed/finished/terminated; the list is then empty): do not keep polling it — create a new sandbox instead. |
| `sandbox dispose <id> --port N` | Recycle one tunnel (stop frpc and release the public port); killing the sandbox also reclaims its tunnels. Disposing a tunnel on an already-destroyed sandbox is a no-op success (`data.already_gone: true`, `data.error_code: sandbox_already_gone`). |

## Notes

- `list` ≠ `ls`: `sandbox list` lists sandbox instances; `sandbox ls <id>` lists directories inside a sandbox.
- **Compute backend (provider) is an internal detail**: the system selects it automatically, and commands no longer support `--provider`. The legacy `providers` subcommand has also been removed.
- Older servers can omit verification fields. When independent confirmation matters, check the remote size with `sandbox stat <id> --path <path>` and compare hashes.
- Inline `sandbox read` can include `size`, `sha1` and `truncated`. It does not normally include `content_length`. When returned for filtered `--output`, `content_length` counts bytes in the selected text.
- Reading a non-existent file returns an error rather than silently returning empty content.
