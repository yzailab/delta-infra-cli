---
name: delta-sandbox
description: "Run any command or script in a Delta Sandbox Linux container. Use it for sandbox-based tasks such as training, inference, compilation and data processing, supporting Python / Node.js / Go / Java / Rust and other runtimes. Validate the command outcome and final structured output, verify required downloads before cleanup, then save the conclusion in result.json and return a single RESULT: line. When the Planner calls this skill, declare `[{kind: 'file', extensions: ['.json']}]` in `required_outputs` for the plan step. Describe commands in requests with neutral verbs (run/execute); use verbs such as create/write/save, with a file extension, only when a file will actually be written. Route authentication/configuration/permission errors to delta-shared."
metadata:
  requires:
    bins: ["delta-cli"]
  cliHelp: "delta-cli sandbox --help"
---

**CRITICAL — Before starting, you MUST use the Read tool to read [`../delta-shared/SKILL.md`](../delta-shared/SKILL.md), which covers authentication, configuration and general error handling**

# delta-sandbox

## When to use

- The user mentions a sandbox, container, GPU, CUDA, training, inference or a compute task.
- The user needs to create/manage a sandbox instance, run commands in it, or read/write files.
- **Do not** use this for authentication, configuration setup, permission recovery or update checks → route these to `delta-shared`.

## Scope

- Perform all sandbox operations with `delta-cli sandbox <subcommand>`.
- delta-cli has no built-in default credentials; complete authentication and configuration via `delta-shared` before running it.
- Get `sandbox_id` from an actual command response; do not guess it from what the user says.

## Sandbox environment (package mirrors)

- **Domestic deployments (`domestic`)**: the server automatically configures domestic package mirrors when creating a sandbox. `pip install`, `npm install`, `git clone` and Hugging Face downloads work without extra configuration. This covers the pip index URL (`pypi.tuna.tsinghua.edu.cn`), npm registry (`npmmirror`), `HF_ENDPOINT` (`hf-mirror.com`) and Git `insteadOf` rules (GitHub proxy).
- **Overseas deployments (`overseas`)**: mirrors are not configured; use the official sources.
- **Third-party compute sandboxes**: mirror injection is off by default; use the official sources.
- If a mirror fails, first check network access in the sandbox's region rather than assuming that no mirror is configured.

## Mandatory rules (breaking any of these makes the task a failure)

1. **You must use delta-cli**: perform all sandbox operations with `delta-cli sandbox <subcommand>`. **Do not** call the HTTP API directly with Python (`urllib`/`httpx`/`requests`) or any SDK. delta-cli provides typed error output (`error.type`), the only reliable way for an AI agent to interpret errors.
2. **Release the sandbox created for this task** with `sandbox kill <id>` or `sandbox finish <id>`. First [verify required downloads](references/lifecycle.md#verify-downloads). A directory pull can return `ok=true` with zero or missing files. Recover missing artifacts before cleanup. Check the [destroy receipt](references/lifecycle.md#confirm-destruction) before reporting cleanup.
3. **Handle errors before cleanup**. A timeout or an unavailable log can leave a command running. Recover its outcome or cancel it if appropriate. If file recovery fails, report missing files and the sandbox ID. Respect any user instructions to retain the sandbox. Otherwise release resources at task end once recovery is exhausted. If release cannot be confirmed, report the outstanding sandbox and request IDs.
4. **Do not rely on external cleanup**: sandboxes **do** have automatic reclamation, but it does not replace destroying them yourself.
   - The default `--max-life` is 30 minutes. On private compute the timer starts when the create request is accepted and the platform reclaims the sandbox; on third-party compute it starts when the sandbox is ready, and the server-side cleanup reclaims it at max-life plus up to 10 minutes of grace.
   - The platform may still reclaim a sandbox early (cluster eviction, node failure, etc.; `termination_reason` is `platform_expired` for platform-side expiry, `platform_failed` for a failed Pod, `platform_terminated` for other remote termination, or `platform_gone` when the remote object no longer exists — read `termination_remark` for the underlying reason).
   - **Automatic reclamation does not write back to OSS**, so artifacts that were not pulled are lost.
   - Shared workspace sync depends on the image and backend. Pull important files before either destroy command. An accepted request or a missing write-back receipt cannot guarantee persistence.
5. **Complete synchronous tasks in one command; background tasks may span turns**:
   - For synchronous `sandbox run` tasks, complete creation, execution, result collection and release in the same turn.
   - Background mode (`sandbox run-bg`) may span turns. Keep the sandbox and execution IDs to resume the same command with `sandbox logs`. Release the sandbox when the task ends.
6. **Do not create duplicates**. Keep one sandbox per task. Save a unique `--idempotency-key` before submitting each new logical create. For a lost response, `pending` or `uncertain`, [reconcile the original request](references/lifecycle.md#recover-a-create) before considering another create. Reuse an active instance for the task. Never destroy an unrelated instance found through `list`.

7. **Long tasks must run in the background**: for tasks expected to take over 60 seconds (for example, model downloads, training, fine-tuning, long inference runs or large-scale data processing), submit a background task with `delta-cli sandbox run-bg <id> --command "..." --timeout <seconds>`. Do not use synchronous `sandbox run`.

   **For automation**, choose one of these commands according to the expected duration. Each emits one JSON envelope.

   ```bash
   # Short task
   delta-cli sandbox run <id> --command "<command>" --timeout <seconds> --format json
   # Long task
   delta-cli sandbox run-bg <id> --command "<command>" --timeout <seconds> --wait --format json
   ```

   - For work that may span turns or outlive the caller, submit `run-bg` **without** `--wait`, save `data.execution_id` immediately and follow it with `sandbox logs <id> --execution-id <exec_id>`. Add `--stream` for live output. An empty sandbox-only log list is inconclusive.
   - Check the process exit status, JSON `ok` and the matching execution. Require `finished=true`, numeric `exit_code=0` and no error. Treat `available=false` or `upstream_unavailable` as unknown. A nonzero exit indicates failure when confirmed. Recheck missing or conflicting evidence. An unchanged cursor alone cannot establish failure.
   - With SSE, read through process exit. A timeout can emit an `ok=true` snapshot **before** the failure envelope. An error before `init` can leave no visible execution ID. See [stream and timeout recovery](references/lifecycle.md#recover-a-background-command) before retrying, cancelling or releasing the sandbox.
   - A successful command can still produce only progress, an application error or incomplete output. Validate [the final task result](#general-structured-output-convention) separately.

8. **Files are written to the sandbox working directory by default; do not use shell-variable paths**:
    - ✅ **Recommended**: `delta-cli sandbox write <id> --source train.py` (omit `--path` to write to `<working-directory>/train.py` by default)
    - ✅ **Explicit path**: `delta-cli sandbox write <id> --path <working-directory>/train.py --source train.py` (relative paths passed to `--path` are also prefixed with the working directory)
    - ❌ **Do not**: use `--source "$WORKSPACE_ROOT/train.py"` or `--source "$(pwd)/train.py"` (shell expansion can produce an empty file or fail)
    - ❌ **Do not**: use `--data "a large block of code..."` (shell-escaping problems)
    - ❌ **Discouraged**: write directly to the working-directory root with a path such as `--path /workspace/train.py`, outside `{user_id}`. Data there is not written back to the shared workspace after `kill` and will not persist.
    - To find the sandbox working directory, run `delta-cli sandbox working-directory <id>` (returns `data.path`). When a script is used with `run`/`run-bg`, give its full path, such as `python <working-directory>/train.py`.
    - For small configuration files (< 20 lines), you may use `--data "..."`, but you must also pass `--path` (the path cannot be inferred from a filename). Use `--mode 755` to set file permissions.

9. **Track each background submission separately**. Keep each returned `execution_id` with its `sandbox_id` and command. A missing ID leaves submission uncertain. Repeating `run-bg` can start another execution.

10. **Run `delta-cli` directly in the available shell.** Keep command output and exit status together. Use the host's JSON and file tools to interpret the response and save `result.json`. No local scripting runtime is required.

11. **All code/data must enter the sandbox through `delta-cli sandbox write`**
    - All scripts, configuration files and data files to be run in the sandbox **must** be written with `delta-cli sandbox write <id> --source <local-filename>`. By default, files go to that sandbox's working directory (`/workspace/{user_id}/{sandbox_id}/`, which you can query with `delta-cli sandbox working-directory <id>`), within the shared workspace when sync is enabled.
    - Do not write a script to the host workspace and rely on synchronisation; files in the host workspace are not visible inside the sandbox.
    - This rule standardises the entry point as `sandbox write`; it does not depend on any particular host tool. Whatever file operation the host provides, the content must ultimately be sent into the sandbox.

12. **A task is complete when the command has produced a result, not when a script file exists**
    - The deliverable for this skill is **a summary of the result after the command has run in the sandbox** (the local `result.json` and its `result_summary`), not the `.py`, `.sh` or other script itself.
    - Run the command, save its result and preserve requested artifacts before releasing the sandbox. Record the final outcome before `step_finish`.
    - Therefore, do not phrase `skill_request` as “write/save/create a file and run it”, which makes writing the file sound like the milestone. Ask directly to “run the command and return a result summary”.

13. **`result.json` is required before completion**
    - Before calling `step_finish`, confirm that:
      1. The result reflects the best verified state of the original execution. Only report success when rule 7's checks pass.
      2. Save a verified task summary in `result.json`. If the CLI summary is missing or ambiguous, inspect the matching `log_file` when available. For failed or unresolved work, capture the error and any recovery IDs instead of inventing a summary.
      3. The task's sandbox has been released using `kill` or `finish`, or a failed or unconfirmed release is explicitly reported.
      4. `final_response` consists of the single line `RESULT: <result_summary>`.

14. **Avoid redundant checks and validation**
    - If `skill_request` or the user's request already specifies the image and resources, **do not** call `sandbox images` or `sandbox recommend` before `sandbox create`.
    - Use `size_verified` and the reported digest when available. For a partial or uncertain write, check the affected path before repeating it. Skip redundant round trips for a verified transfer.
    - Skip routine status polling for a fresh confirmed creation. On `replayed=true`, check `sandbox status <id>` once before use. Older servers can replay a successful create after the instance has ended.

## Request wording conventions

To reduce the risk of the host's Phase-10B file-extension check misclassifying a request, follow these conventions when constructing `skill_request`:

1. **Use neutral verbs when asking to run/execute commands**
   Prefer `run`, `execute` or `call`.
   - Correct: `Run a PyTorch CUDA self-check script in a GPU sandbox`
   - Avoid putting code directly in the request and using a verb such as “output”, for example:
     `Script should output: 1) torch.cuda.is_available(); ...`
     The regular expression may misread `torch.cuda` as a commitment to produce a `.cuda` file.

2. **Use commitment verbs and file extensions only when a file will actually be created**
   Use words such as `create`, `write`, `save`, `output` and `generate`, and specify the extension, only when the skill will actually write a file to disk.
   - Correct: `Create check_cuda.py and run it`
   - Correct: `Write the metrics to result.json after training`

3. **Do not put a complete code block in `skill_request`**
   Describe the task goal in natural language; the skill writes the specific code into the sandbox.
   - Correct: `Run the standard PyTorch CUDA availability check`
   - Avoid pasting `import torch; print(torch.cuda.is_available())` into `skill_request`.

### Declaring required_outputs

When constructing a plan step that calls this skill, you **must** declare that a `.json` file will be written in `required_outputs`:

```yaml
required_outputs:
  - kind: file
    extensions: [".json"]
```

The reason is that, after running a command, this skill writes a local `result.json`. The host's Phase-10B deliverable check uses OR semantics (any required extension satisfied by an actual file is enough); explicitly declaring `.json` prevents code tokens such as `torch.cuda` from being misread as a commitment to produce a `.cuda` file, avoiding duplicate execution caused by `VERIFICATION_FAILED`.

## Quick routing

> ⚠️ **Distinguish `list` from `ls`**: `sandbox list` lists the user's **sandbox instances** (like `docker ps`), while `sandbox ls <id>` lists a **directory inside a sandbox** (like the `ls` command). Take care when using Tab completion.

| User goal | Command |
|---------|------|
| **Discover** | |
| View available images (image names) | `sandbox images [--cpu-only]` — returns `image_name` (public image name), `tags` (purpose tags), `description` (brief image description) and `supports_cpu_only` (whether the image can create a CPU-only sandbox with `--gpu 0`) for each image; when there are many, **choose an image that suits the task using `description` and `tags`** (for example, Pytorch → `PyTorch CUDA13 (GPU)`, vLLM → `vLLM …`, or check `supports_shared_workspace` when a shared workspace is needed). Use `--cpu-only` to list only images that accept `--gpu 0`. On new servers the entry may also carry `source` (always present), `provider_label` and `compatible_gpu_types` (GPU models the compute source currently offers) |
| View platform compute inventory | `sandbox resources` — returns the platform's available GPUs, GPU memory and cores grouped by compute source: `compute_sources[].source` is `private` (private compute) or `third_party` (third-party compute); the shape of `gpu_types` varies by group (`private` includes `vgpu`/`core`/`memory_mib`; `third_party` includes `gpu_name`/`total_gpu_num`/`idle_gpu_num`). The compute backend is an internal detail and is selected automatically; it need not be specified. **This is platform inventory, not the current user's remaining hardware quota**; run `delta-cli quota` for the account's own limits (see "Account-level resource limits and GPU access" below). |
| View the account's hardware quota and GPU access | `delta-cli quota` — effective limits, current usage and remaining amounts for GPU cards / GPU memory / CPU / memory / concurrent sandboxes / GPU trial duration, plus whether GPU is allowed, the provider, model and image allowlists, and the sub-account model denylist (`denied_gpu_types`). Also returns `private_images` (private-image version/concurrency/size limits, used/reserved bytes, `allowed`). `null` means unlimited, `0` means zero quota; `per_sandbox` is the one-request ceiling, not the remaining amount. |
| List own private images | `sandbox image list` / `sandbox image get <private_image_id>` — returns only the caller's own versions (`name`, `description`, `version`, `status`, `size_bytes`, timestamps, plus `quota`). Private images are disabled by default; `quota.allowed` (or `delta-cli quota` `data.private_images.allowed`) must be `true` (per-user grant overrides tier `allow_private_images`). Names are labels only; scripts must keep the immutable `private_image_id`. Only `ready` versions can be used; `failed_cleanup` means failure with cleanup still retrying; internal snapshot/registry fields are not exposed. |
| Save a private image (snapshot) | `sandbox image save <sandbox_id> --name <name> [--description <text>] [--idempotency-key <key>] [--wait] [--timeout <seconds>]`. The source sandbox must use the supported private-compute backend and be created with `--shared-workspace=false`. Saving the same name again creates a new version. Without `--wait` only the accepted `creating` state is returned; use `--wait` or poll `sandbox image get <private_image_id>` until `ready`/`failed`. `failed_cleanup` keeps polling until timeout; keep `private_image_id`. |
| Create from a private image | `sandbox create --private-image-id <private_image_id> [--idempotency-key <key>] [--cpu N --memory XGi --gpu N --gpu-mem N --gpu-type <model> --max-life M] [--shared-workspace=false]` — creates a new independent sandbox through the dedicated endpoint. Mutually exclusive with `--image-name`/`--image`; never fall back to a catalog image if unsupported. |
| Delete a private image | `sandbox image delete <private_image_id>` — rejected while saving (`PRIVATE_IMAGE_BUSY`) or in use by an active sandbox (`PRIVATE_IMAGE_IN_USE`); removes snapshot + registry artifact and releases quota. |
| Get a resource recommendation | `sandbox recommend --cpu N --memory XGi [--gpu N] [--gpu-mem N]`. For zero GPUs, select an image from `sandbox images --cpu-only`. Older servers may recommend GPU-only images. `estimated_price_per_hour` may be null. See [commands](references/commands.md) for optional pricing fields. |
| List the current user's sandboxes | `sandbox list [--status <running/finished/killed/error>] [--start-time <ISO8601>] [--end-time <ISO8601>] [--sandbox-id <id>] [--days N]` |
| **Lifecycle** | |
| Create a sandbox | `sandbox create --image-name <image-name> [--idempotency-key <key>] [--ready-timeout <seconds>] [--cpu N --memory XGi --gpu N --gpu-mem N --gpu-type <model> --max-life M]` (or `--private-image-id <private_image_id>` instead of `--image-name`, mutually exclusive); `--memory`/`--gpu-mem` accept g/m/G/M formats (for example `1G`/`512M`, including lower-case forms), which the CLI converts to the server's `Gi`/`Mi` units; `--image-name` takes an image name (the `image_name` field returned by `sandbox images`, for example `"PyTorch CUDA13 (GPU)"`); the underlying image identifier is hidden from users. `--gpu-type` selects a GPU model (for example `"RTX 4090"` or `H100`); see `gpu_types[].gpu_name` in the output of `sandbox resources` for available models. If omitted, scheduling is automatic; on plans with a GPU-model allowlist this can auto-select a disallowed model, so pass `--gpu-type` explicitly (see "Account-level resource limits and GPU access" below). Add `--no-auto-cleanup` if you do not want automatic cleanup (only an explicit kill/finish destroys it). `--shared-workspace` defaults to true and enables a shared workspace; `supports_shared_workspace` in `sandbox images` indicates whether that compute source supports one. For quick tasks that do not rely on shared data, use `--shared-workspace=false` to skip workspace seeding/write-back. `--ready-timeout <seconds>` sets how long the server waits for the sandbox to become **ready during creation** (distinct from `--max-life`, which controls how long it lives afterwards). The default is 600s. It applies to **all compute sources** (private and third-party), and the accepted range is 10-1800s. Raise it when a cold node must pull a large image for the first time; otherwise creation can fail with `error_code=SandboxReadyTimeout`. **`--gpu 0` requires a CPU-capable image** (`supports_cpu_only=true` in `sandbox images`; list them with `delta-cli sandbox images --cpu-only`). |
| Shared workspace | `--shared-workspace=true` (default) requests seeding and write-back of `/workspace/{user_id}`. Support depends on the backend and a configured `rclone` in the image. Use `--shared-workspace=false` to skip sync. Pull required artifacts before cleanup. |
| Extend the lifecycle | `sandbox extend <sandbox_id> --max-life N` — **dynamically extend** a running sandbox's max-life (**extension only** — the new lifetime must exceed the elapsed minutes and be ≤10080 and must push the expiry later, otherwise the server rejects it with `422`; use `kill`/`finish` for early cleanup; sandboxes with `--no-auto-cleanup` do not need renewal). Without `--max-life`, this command reports the current lifecycle (elapsed time, time remaining and expiry); `status` output includes a `data.lifecycle` summary (elapsed time, time remaining and expiry; omitted if the lifecycle endpoint is unavailable). |
| Connect to a sandbox | `sandbox connect <id>` |
| View status | `sandbox status <id>` |
| Finish a sandbox | `sandbox finish <id> [--results '<json-object>'] [--no-wait]` |
| Destroy a sandbox | `sandbox kill <id> [--no-wait]`. A pending receipt requires follow-up. |
| Check a create or destroy request | `sandbox operation [request_id]`. Use `data.status` for a single ledger entry. |
| **Command execution** | |
| Run a command synchronously (≤60s) | `sandbox run <id> --command "..." [--timeout <seconds>] [--format sse\|json] [--json-result] [--summary/--no-summary] [--artifacts]`. Prefer JSON for automation. Check the [outcome and any dispatch error](references/lifecycle.md#recover-a-background-command). |
| Run a command in the background (>60s) | `sandbox run-bg <id> --command "..." [--timeout <seconds>] [--wait] [--cancel-on-timeout] [--format sse\|json] [--json-result] [--summary/--no-summary] [--artifacts]`. Use `--wait --format json` for automation. Choose `--cancel-on-timeout` at submission only if interruption is intended. |
| View background logs | `sandbox logs <id> [--execution-id <exec_id>] [--tail N] [--grep <pattern>] [--context N]` for snapshots. Use `sandbox logs <id> --execution-id <exec_id> --stream` separately for live output. |
| Interrupt a background command | `sandbox cancel <id> --execution-id <exec_id>` |
| **Tunnelling (port exposure)** | |
| Expose a port publicly | `sandbox expose <id> [--port N]` — expose a service port inside the sandbox to the public internet and return `public_url` (`http://<host>:<remote_port>`, where the server randomly assigns `remote_port` from 20000–29999); **start the service before exposing it** (the server reports “service not ready” if its health check fails); `--port` defaults to 8700 (platform convention) |
| List active tunnels | `sandbox exposes <id>` — list the public tunnels currently active for this sandbox; `data.sandbox_exists=false` means the sandbox is no longer running (the list is empty) — stop polling and create a new sandbox |
| Reclaim a tunnel | `sandbox dispose <id> --port N` — explicitly reclaim a single tunnel (stop frpc and release the public port); killing the sandbox also reclaims all its tunnels. Disposing on an already-destroyed sandbox is an idempotent success (`data.already_gone:true`, `data.error_code:sandbox_already_gone`) |
| **File operations** | |
| Read a file | `sandbox read <id> --path <path> [--output <local-path>] [--tail N] [--grep <pattern>] [--offset N] [--limit N] [--context N] [--max-bytes N] [--parse-json]`. Filtered `content_base64`, `size` and `sha1` describe the selected bytes. Older CLIs may return the full Base64 payload and digest. For those versions, pull and slice locally. |
| Pull a file/directory | `sandbox pull <id> --source <sandbox-path> --target <local-path> [--pattern <glob>] [--concurrency N] [--no-resume] [--no-verify]`. Directories are recursive. For a file pulled into an existing directory, `data.target` includes its filename. [Verify downloads](references/lifecycle.md#verify-downloads) before releasing the sandbox. |
| View the working directory | `sandbox working-directory <id>` (returns `data.path`, such as `/workspace/{user_id}/{sandbox_id}`) |
| Write a file | `sandbox write <id> --source <filename>` (without `--path`, writes to the working directory by default); **every sandbox-side path** — `--path`, the remote part of `write-multiple --entry`, `upload --target`, `pull --source`, `run`/`run-bg --log-file` — is prefixed with the working directory when relative, while an absolute path is used as given. See [write receipts](references/commands.md#file-operations) for size and digest checks. |
| Write multiple files | `sandbox write-multiple <id> --entry <remote-path>=<local-path> [--entry ...]`. On partial failure inspect `data.files` and `data.errors` before retrying individual entries. |
| Upload a directory | `sandbox upload <id> --source <local-directory> --target <sandbox-path>` |
| List a directory | `sandbox ls <id> --path <path>` (defaults to `.`) |
| File metadata | `sandbox stat <id> --path <path>` |
| Move/rename | `sandbox mv <id> --entry <src=dest> [--entry ...]` |
| Replace content | `sandbox replace <id> --path <path> --old <text> --new <text>` |
| Change permissions | `sandbox chmod <id> --path <path> --mode <octal>` |
| Delete files | `sandbox rm <id> --path <path> [--path ...]` — files only; a directory path is rejected, a missing path is an error |
| Delete directories | `sandbox rmdir <id> --path <path> [--path ...]` — directories only; a file path is rejected and the file is left untouched, a missing path is an error |
| Create directories | `sandbox mkdir <id> --path <path> [--path ...]` |
| Search files | `sandbox search <id> --path <root-directory> --pattern <glob>` — an unterminated glob such as `[` is rejected, not silently empty |

**Per-sandbox resource limits**: cpu ≤ 512 / memory ≤ 1024Gi / gpu ≤ 64 / gpuMem ≤ 1024Gi. Requests above these limits fail quickly rather than hanging.

**Creation timeout**. `--ready-timeout` (default 600 seconds, range 10–1800) bounds the server's readiness wait. A cold image pull can exceed it. `--max-life` controls lifetime and can include readiness time on private compute. Consult the operation record before retrying a timed-out create.

## Private images (filesystem snapshots)

A private image is an immutable, user-owned version of a sandbox's root filesystem. The source sandbox remains running after saving; new sandboxes created from a version are independent instances with new resources, lifecycle and identity.

1. **Permission**: private images are disabled by default. Before any snapshot command (except delete), verify `allowed=true` via `delta-cli quota` (`data.private_images.allowed`) or `sandbox image list` (`data.quota.allowed`). An admin must enable the user (user-level override takes precedence over tier) or the tier; an admin role does not bypass access control.
2. **Save**: create the source sandbox on the supported private-compute backend with `--shared-workspace=false`, install dependencies, then run:

   ```bash
   delta-cli sandbox image save <sandbox_id> --name <name> --description "<text>" --wait --timeout 900 --idempotency-key <key>
   ```

   Same `--name` creates a new version. Without `--wait`, `save` only means the request was accepted (usually `status=creating`); it does not confirm final success. Use `--wait` (or poll `sandbox image get <id>`) until `status=ready`. A `failed` version reports `error_code`/`error_message` and cannot be used; `failed_cleanup` means failure with resource cleanup still retrying (the CLI `--wait` keeps polling until timeout; verify later with `image get`).
3. **Find**: `sandbox image list` / `sandbox image get <private_image_id>` return only the current user's versions. Choose by `name`/`description`/`version`/`created_at`, but pass the immutable `private_image_id` (never rely on names). Status `failed_cleanup` is not usable and means cleanup is still pending.
4. **Use**: `delta-cli sandbox create --private-image-id <private_image_id> --cpu ... --memory ... --gpu ... --shared-workspace=false`. This is mutually exclusive with `--image-name`/`--image`; on servers without the dedicated endpoint the CLI fails explicitly instead of falling back to a default image. The snapshot restores rootfs changes only — not processes, memory, GPU memory or connections.
5. **Delete**: `sandbox image delete <private_image_id>` only after all sandboxes created from it are killed/finished; otherwise `PRIVATE_IMAGE_IN_USE`. A version still creating/verifying returns `PRIVATE_IMAGE_BUSY`. Delete is idempotent after `deleted` and remains available when snapshot access is denied.
6. **Quota**: version count, concurrent saves and single/total storage are enforced server-side (`private_images` in `delta-cli quota`, `quota` in `sandbox image list`). Limits and resource values depend on the user's tier; `unlimited=true` means limit fields are `null`. Errors include `PRIVATE_IMAGE_DISABLED` (global feature off), `PRIVATE_IMAGES_DISABLED` (account lacks permission by default/user/tier), `PRIVATE_IMAGE_VERSION_LIMIT`, `PRIVATE_IMAGE_CONCURRENT_LIMIT`, `PRIVATE_IMAGE_SIZE_EXCEEDED`, `PRIVATE_IMAGE_TOTAL_LIMIT_EXCEEDED`, `PRIVATE_IMAGE_QUOTA_UNAVAILABLE`; do not retry a rejected save unchanged.
7. User-facing responses omit internal snapshot/registry details (`snapshot_id`, `image_ref`, `manifest_digest`); do not ask users for them.

## Account-level resource limits and GPU access

Besides the per-sandbox limits above, the server enforces limits across **all running sandboxes of the account**. A create request is rejected when the new sandbox would push the account over any of these:

| Dimension | How it is counted | Rejection code |
|---|---|---|
| GPU cards | GPU cards across all running sandboxes | `TIER_GPU_TOTAL_EXCEEDED` |
| GPU memory | `gpu × gpu-mem` across all running sandboxes | `TIER_GPU_MEM_TOTAL_EXCEEDED` |
| CPU cores | requested cores across all running sandboxes (CPU-only sandboxes included) | `TIER_CPU_TOTAL_EXCEEDED` |
| Memory | requested memory across all running sandboxes (CPU-only sandboxes included) | `TIER_MEMORY_TOTAL_EXCEEDED` |
| Concurrent sandboxes | number of running sandboxes | `TIER_CONCURRENCY_EXCEEDED` |

- `--gpu-mem` is **per card**: `--gpu 2 --gpu-mem 8000` reserves 16000 MiB of account GPU memory.
- Typical default limits by plan (account level):

| Plan | GPU cards | GPU memory | CPU cores | Memory | Concurrent sandboxes |
|---|---|---|---|---|---|
| free | 2 | 8192 MiB | 2 | 8192 MiB | 1 |
| medium | 4 | 16384 MiB | 4 | 16384 MiB | 2 |
| prime | 8 | 32768 MiB | 8 | 32768 MiB | 5 |

- Limits follow the account's plan and may be adjusted by an operator; the table shows defaults, not a guarantee. A single sandbox is limited by the smaller of its per-sandbox limit and the account limit.
- **On the free plan, `--cpu 4 --memory 16Gi` is rejected** (the free account has only 2 cores / 8 GiB). Use a free-safe configuration such as `--cpu 2 --memory 8Gi --gpu 1 --gpu-mem 8000 --gpu-type "RTX 4090"`.
- **Run `delta-cli quota` to see the account's effective limits and remaining amounts** instead of guessing: `per_sandbox` is the one-request ceiling, and `account.<dimension>` gives `limit`/`used`/`remaining` for GPU cards, GPU memory (`gpu × gpu-mem`), CPU, memory, concurrency and the GPU trial duration. `null` means unlimited; `0` means zero quota. `sandbox resources` still shows platform inventory and `usage` shows credits only.

### GPU model allowlists

Some plans restrict GPU models and compute sources, and the effective allowlist may change over time — do not rely on any fixed model list written here. Run `delta-cli quota`: `gpu_access.allowed_gpu_types` is the account's effective model allowlist (empty = no extra plan-level model restriction), and the `account` dimensions show the cumulative GPU trial-duration limit.

- **On a plan with an allowlist, always pass `--gpu-type` explicitly.** If it is omitted, automatic scheduling may pick a model outside the allowlist and creation fails with `TIER_GPU_TYPE_NOT_ALLOWED`.
- **Sub-accounts may also have a parent-set model denylist.** Run `delta-cli quota` and read `gpu_access.denied_gpu_types` (empty = no extra restriction). The denylist overrides the plan allowlist: any model matching an entry (case-insensitive substring, so `A100` also blocks `A100 80G`) is rejected with `SUBACCOUNT_GPU_TYPE_DENIED`. A model can therefore appear in `allowed_gpu_types` and still be unusable.
- `TIER_GPU_TYPE_NOT_ALLOWED` → retry with a model named in the error message; do not keep changing CPU/memory.
- `TIER_GPU_NOT_ALLOWED` → the plan has no GPU access; `TIER_GPU_PROVIDER_NOT_ALLOWED` → the selected provider is outside the plan; `TIER_GPU_IMAGE_NOT_ALLOWED` → the image is outside the plan.
- `TIER_GPU_DURATION_EXCEEDED` → the cumulative GPU trial time is exhausted and an upgrade is required.

### Sub-account limits

Sub-accounts created by a parent account may have their own hardware allocation and GPU-model blacklist:

- With no explicit allocation, a sub-account defaults to **2 GPU cards and 16000 MiB of account GPU memory** (the per-sandbox GPU cap is also clamped to 2).
- An explicit allocation overrides GPU cards, GPU memory, CPU, memory and concurrency. `max_gpu_cards = 0` means **no GPU**, not unlimited.
- `denied_gpu_types` is a per-sub-account blacklist. When it is non-empty, a GPU request **without `--gpu-type` is rejected** (`SUBACCOUNT_GPU_TYPE_DENIED`) so the blacklist cannot be bypassed by omitting the model.
- The parent and all its sub-accounts share a **family GPU card pool** (the parent plan's card limit, capped at 8). Exceeding it returns `TIER_GPU_TOTAL_EXCEEDED` with "account family" in the message.
- Sub-accounts have no 2-hour trial cap; usage is billed normally.
- These sub-account rules take effect only when the deployment enables sub-account quotas; otherwise the parent plan's limits apply.

## Full lifecycle

1. **Choose an image (if needed)**:
   - The compute backend (provider) is an internal detail selected automatically by the system; **users neither need to nor can specify it**.
   - If the request already specifies the image (for example, the image name in `--image-name "PyTorch CUDA13 (GPU)"`) and resources (cpu/memory/gpu, plus optional `--gpu-type`), **go straight to step 2 and create the sandbox**. Do not call `sandbox images` or `sandbox recommend` again.
   - Call these only when the user asks for “a configuration recommendation” or you need to check which images are available:
     - `delta-cli sandbox images` — list the images supported by the server (returns image names and hides the underlying image identifiers)
     - `delta-cli sandbox recommend --cpu N --memory XGi [--gpu N]` — recommend a resource configuration
   - **CPU-only (`--gpu 0`) requires a CPU-capable image**: the catalog marks it as `supports_cpu_only=true`.
     List them with `delta-cli sandbox images --cpu-only`. Third-party compute images (AutoDL/RunPod,
     e.g. `PyTorch GPU Image`) force a GPU and **cannot** be used with `--gpu 0`; the server rejects them with
     `ResourceSpecInvalid (field=resource.gpu)` and the hint "this image requires a GPU". Do **not** judge by
     the image name: some GPU-named images (e.g. `PyTorch CUDA13 (GPU)`) run CPU-only fine — rely on
     `supports_cpu_only`. Use the capability reported by the current server.
     Never infer CPU support from a GPU model or price in a zero-card recommendation.
   - **Images with evaluation dependencies preinstalled** (`taichi`/`pyproj`/`gymnasium`): e.g.
     `jidi_competition_cpu:20261109-v1` — suitable for CPU-only evaluation sandboxes without extra setup.
2. **Create** with `delta-cli sandbox create --image-name <image-name> --cpu 2 --memory 8Gi --gpu 1 --gpu-mem 8000 --gpu-type "RTX 4090" --max-life 120 --idempotency-key <key>`. For a confirmed fresh creation, use `data.sandbox_id` directly. The CLI may fill missing image and resource fields from your request. The echoed fields alone cannot verify the actual allocation.
    - `--max-life` sets the sandbox's maximum lifetime in minutes; the default is 30. Increase it for long tasks so the sandbox is not reclaimed while a command is running.
    - **Match `--gpu-mem` (in MiB) to the model being run**: larger models and higher precision need more GPU memory; a large model in too little memory will cause an OOM. The example value 8000 (8GiB) is suitable only for small models. Estimate memory needs and increase it as appropriate before running a 7B/9B/13B model. **Meaning: `--gpu-mem` is GPU memory in MiB per card (`--gpu 2 --gpu-mem 8000` = 8000MiB per card, 16000MiB in total); `--memory` is the container's total CPU memory.**
    - **`--gpu-type <model>` (optional) selects a GPU model**: for example, `"RTX 4090"` or `H100`. This schedules the task on that GPU model. Use `sandbox resources` to see available models (`gpu_types[].gpu_name`). Specify a model only when the user explicitly requests one; otherwise, the system schedules automatically. **On a plan with a GPU-model allowlist (notably free), pass `--gpu-type` explicitly** — automatic scheduling can otherwise pick a disallowed model and fail with `TIER_GPU_TYPE_NOT_ALLOWED`.
    - `--no-auto-cleanup`: when this flag is set, the sandbox **will not be cleaned up automatically** (the create request is sent with no TTL, so platform TTL and the server's periodic cleanup are both skipped). It can be destroyed only by an explicit `sandbox kill`/`finish`, and `status` reports `expires_at`/`remaining` as null. Use this only when the task genuinely needs to survive past periodic cleanup; you must destroy it explicitly when the task is done to avoid leaking resources.
    - If the response is missing, unconfirmed or replayed, follow [create recovery](references/lifecycle.md#recover-a-create). Keep the original request ID, key and parameters together.
3. **Write code/data**:
   - **Single file**: `delta-cli sandbox write <id> --source <filename>` — omit `--path` to write to the sandbox's working directory by default (`/workspace/{user_id}/{sandbox_id}/`; query it with `delta-cli sandbox working-directory <id>`). Pass only a local filename to `--source` (for example, `--source train.py`). **Do not** use shell-variable paths such as `"$WORKSPACE_ROOT/train.py"` or `$(pwd)/train.py`. With `--source`, the CLI reads the local file itself without shell expansion, making this the safest option. If you need a specific path, a relative `--path <relative-path>` is automatically prefixed with the working directory; absolute paths are used as given (the same rule applies to every sandbox-side path: the remote part of `write-multiple --entry`, `upload --target`, `pull --source`, and `run`/`run-bg --log-file`) (**avoid** paths such as `/workspace/<filename>` outside `{user_id}`, as they do not persist after `kill`). Check `size_verified` before relying on the reported byte count. For small configuration files (<20 lines), you may use `--data "..."`, but you must also pass `--path`. File paths and extensions depend on the runtime in the image.
   - **Write multiple files**: `sandbox write-multiple <id> --entry <remote-path>=<local-path> [--entry ...]` (remote path is on the left of `=`, local path on the right; bulk writes with `--data` are not supported)
   - **Upload a directory**: `sandbox upload <id> --source <local-directory> --target <sandbox-path>` — the CLI packages the local directory as tar.gz and uploads it using multipart/form-data; the server extracts it into the target directory. The response lists each file's path, size and mode. After upload, the CLI checks the local and remote file lists for integrity and warns about mismatched sizes, extra files and similar issues.
     - **Note**: `--source` is a **local directory path**; `--target` is the **target directory inside the sandbox**. The target directory is created if it does not exist.
     - Nested directories are supported, and empty directories are created too.
     - **Optional post-write check**: use `sandbox stat <id> --path <path>` to confirm that the file exists and its size is as expected. **Do not** use `sandbox ls` plus `sandbox read` to read the just-written file back to the host and compare it character by character; if there is no issue, no read-back is needed.
4. **Run the command**:
   - Use the short or long command from rule 7. Run scripts by their full path, for example `python <wd>/train.py` or `bash <wd>/run.sh`. Use `--log-file <path>` to request a specific log location. Prefer the returned `log_file` when available.
   - For background polling and interrupted streams, [follow the original execution](references/lifecycle.md#recover-a-background-command). Never repeat a mutation just to get another log.
5. **Create a local draft of `result.json`** in a fresh task output directory. Validate the CLI's `result_summary` against the [expected task result](#general-structured-output-convention).
   - If the summary is missing or ambiguous, use `delta-cli sandbox read <id> --path <log_file>` when available. Check for a successful, untruncated response and parse the log JSON in `data.content`. Match `execution_id` and any `sandbox_id` to the original request. Apply the execution checks in rule 7.
   - For scripts that print a final JSON object, check the last nonblank stdout line for the expected task fields. Ignore intermediate progress. If the outcome remains unclear, record the uncertainty and recovery IDs. Save only verified results and avoid overwriting unrelated files.
6. **Save artifacts and release the sandbox**. [Verify each required download](references/lifecycle.md#verify-downloads) and recover any missing files before `sandbox kill <id>` or `sandbox finish <id>`. Check the [destroy receipt](references/lifecycle.md#confirm-destruction) and update the draft with any transfer, release or write-back problems.

For the detailed steps, see [lifecycle.md](references/lifecycle.md).

## Tunnelling (port exposure)

Expose a service port inside the sandbox to the public internet so the user can access it directly through `public_url`. How it works: inside the sandbox,
`frpc` opens an outbound connection to the public `frps` server, which forwards TCP traffic from a randomly assigned public port (20000–29999)
back to the service in the sandbox. **No per-sandbox port configuration is needed on the host** (this uses a reverse connection).

Available commands:

| Command | Purpose |
|------|------|
| `sandbox expose <id> [--port N]` | Expose a port and return `public_url`; `--port` defaults to **8700** (platform convention), so you can omit it |
| `sandbox exposes <id>` | List the tunnels currently active for this sandbox (service_port / remote_port / public_url). `data.sandbox_exists=false` means the sandbox is no longer running — do not keep polling, create a new one |
| `sandbox dispose <id> --port N` | Explicitly reclaim one tunnel (stop frpc and release the public port). Idempotent when the sandbox is already destroyed (`data.already_gone:true`, `data.error_code:sandbox_already_gone`) |

Follow this order and these conventions:

1. **Start the service before exposing it**. Before running `expose`, the service must be listening inside the sandbox (bound to `0.0.0.0`, not
   only `127.0.0.1`), and the server checks `127.0.0.1:{port}` for health — **any HTTP response
   (including 4xx/5xx) counts as alive**; only a connection failure or timeout reports “service not ready”.
2. **Keep long-running services in the foreground**: with `run-bg`, make the service process the task's foreground process,
   **Do not** background it with `nohup ... &` (the background process is reclaimed when the task ends, so the service disappears):

   ```bash
   delta-cli sandbox run-bg <id> --command "cd <wd> && exec python3 -m http.server 8700 --bind 0.0.0.0" --timeout 3600
   delta-cli sandbox expose <id>   # --port defaults to 8700; no need to pass it
   ```

3. **Tunnels are reclaimed automatically with the sandbox lifecycle**: when the sandbox is killed, a server hook marks the tunnel record as closed,
   and frps automatically releases the public port when the frpc connection closes; use `dispose` to reclaim a tunnel without destroying the sandbox.
   **Exposed ports are fully open to the public internet, so the service itself must require authentication**; do not leave it unprotected.
4. If the public URL is unreachable, troubleshoot in this order: (1) check whether the service is listening inside the sandbox (`curl 127.0.0.1:{port}`; you can test first with
   `sandbox run`); (2) check whether the `frpc` process is alive (`ps aux | grep frpc`); (3) check connectivity to the public `frps` host;
   (4) check whether the security group allows the service port range; (5) confirm that the frpc and frps tokens match.

## General structured-output convention

This convention applies to **all** `delta-sandbox` tasks (GPU/CPU, training/inference/compilation/data processing, etc.). Its purpose is to let the Runner read the result directly from `result.json` without parsing long logs again.

### What sandbox scripts/commands should output

After the command finishes, it is recommended to print a standalone line of **structured JSON** at the end of `stdout`. For example:

- CUDA check: `{"status":"ok","torch_version":"2.5.1+cu121","cuda_available":true,"device_name":"NVIDIA H100 80GB HBM3"}`
- Training task: `{"status":"ok","epochs":10,"final_loss":0.12,"final_accuracy":0.94,"model_file":"<wd>/model.pt"}`
- Data processing: `{"status":"ok","input_rows":10000,"output_rows":9876,"output_file":"<wd>/output.csv"}`

The CLI scans the last 50 stdout lines backwards and can pick a progress message as `result_summary`. For scripts you control, reserve `status=ok` for the final nonblank line and include the requested fields. Reject incomplete markers such as `done=false`, non-finite numbers and conflicting execution fields. Check the task's actual acceptance criteria even when exit is 0. For example, `cuda_available=false` can answer a capability check but cannot confirm a successful GPU training run.

- **Do not** print redundant marker lines such as `FINAL_ANSWER: ...` to stdout; they may cause the Runner to mistake ordinary text for a result field.
- Reserve `exit_code`, `finished`, `error`, `execution_id`, `sandbox_id`, `summary`, `result_summary` and `final_answer` for the host. Use fields that describe the result, for example `generated_text`/`output`/`result` for inference, `final_loss`/`final_accuracy` for training, and `output_file`/`output_rows` for data processing.

### General local `result.json` schema

```json
{
  "exit_code": 0,
  "finished": true,
  "summary": {},
  "result_summary": "exit_code=0, status=ok, torch_version=..., ...",
  "error": null
}
```

Key fields:
- `summary`: the structured result object printed by the command.
- `result_summary`: a **one-line string** matching the final answer's `RESULT:` line, so the Runner can read it directly.
- `error`: error information when the command fails; usually `null` on success.
- Keep full stdout out of the summary. Save any required logs before release. Even the remote log can be truncated.

## Reading output and final-answer format

1. Check the CLI outcome together with the SSE `complete` frame or JSON envelope. Only use the CLI `result_summary` after checking the matching execution and final task-specific fields. If only an error or partial record is available, preserve it for recovery.
2. If a successful run lacks a summary, read the matching `log_file` when available and follow step 5 in “Full lifecycle”.
   - Command logs can be incomplete. Check for truncation before relying on output.
3. **Create a concise local `result.json`** (see step 5 in “Full lifecycle” and “General structured-output convention”). The local copy should contain only key fields and a summary, **not the full, lengthy `stdout`**.
4. **The final answer must be a single line beginning with `RESULT:`.**
   - Prefer reusing the `result_summary` field in `result.json` directly:
     ```text
     RESULT: <result_summary from result.json>
     ```
   - If `result_summary` is missing, build one line from the `summary` object, for example:
     ```text
     RESULT: exit_code=0, status=ok, torch_version=2.7.0+cu128, cuda_available=True, device_name=NVIDIA GeForce RTX 3090.
     ```
5. **`final_response` must begin with `RESULT:`**
   - **The first character must be `R`, immediately followed by the `ESULT:` prefix**; the entire response must be a single line, `RESULT: <result_summary>`, with no preceding natural language, blank lines, transition or progress report.
   - Reason: the host Runner and downstream LLM recognise a `final_response` beginning with `RESULT:` by default, then pass the content after it to the user as the task result. Any preceding text—including neutral status updates such as “Sandbox destroyed”, “Task complete” or “Full lifecycle complete”—makes the Runner treat `final_response` as a process extract rather than the final result. It may then show a failure message such as “No specific result.json content was included” and lose the actual result.
   - Correct: `RESULT: exit_code=0, cuda_available=True, torch_version=2.5.1+cu121, device_name=NVIDIA H100 80GB HBM3`
   - Incorrect (prefix contamination; a real example): `Sandbox destroyed successfully. The full lifecycle is complete: create → write → run → generate result.json → destroy.\n\nRESULT: torch_version=2.5.1+cu121, cuda_available=True, ...` — after seeing the “Sandbox destroyed successfully...” prefix, the Runner stopped reading before the later `RESULT:` line, and the user saw “No specific result.json content was included”.
   - Incorrect: `Sandbox killed successfully. Final answer with result summary. RESULT: ...`
   - Incorrect: `Sandbox killed. Task done. Need final answer exactly RESULT: line from result_summary. RESULT: ...`
   - Incorrect: `The user wants me to verify CUDA... RESULT: ...`
   - Incorrect: `Summary: ... RESULT: ...`
   - Incorrect: adding extra sentences after `RESULT:`, such as `Let me know if you need anything else.`
6. **Do not rely on `stdout`/`stderr` fields that may be truncated**; key conclusions must come from `summary` / `result_summary` in `result.json`.
7. **Finalize the local result after reviewing transfers and cleanup**. Include missing or unverified deliverables. A pending destroy receipt still requires follow-up. If release or write-back failed or remains unresolved, update the local `result.json` and its summary with that outcome and the relevant IDs. Once the result is final, return the single `RESULT:` line from rule 5 without further tool calls.

## Host / Planner call guidance

This skill is designed to make the conclusion self-contained: when execution ends, **`result.json`'s `result_summary` and `final_response` already contain the user-facing conclusion**. Therefore:

- When the **Planner** calls this skill in a plan step, `required_outputs` must include `.json` (see “Request wording conventions” above).
- After receiving the skill result, the **host (host / Runner / finalize stage)** should use `final_response` or `result_summary` in `result.json` directly as the final answer. **Do not ask the model to read `result.json`, verify its contents or reason again.**
- If the host is concerned that the content may be untrusted, it may inspect `result.json`, but the **final output must still be a single line beginning with `RESULT:`**. Do not expose reasoning such as “I need to read the file to verify it” or “Wait, I don't have...” to the user.

## Common recovery

| Error / symptom | Recovery action |
|-------------|----------|
| `error.type: not_found` | Check whether `sandbox_id` is correct and whether the sandbox has been killed |
| `error.type: network` | Check connectivity. For a create, destroy or command submission, first determine whether the original request took effect. |
| `error.type: validation` | Check parameter formats and required flags. This also covers a file path used where a directory is required (or the reverse) and an invalid glob; `error.hint` names what to change |
| `error.type: auth / permission` | Follow the permission-denied guidance in delta-shared |
| `error.type: api` | Inspect `error.details` and any `data` receipt. A pending operation, partial write or unavailable log can produce exit 7 even with HTTP 200. |
| `sandbox create` failed or outcome unknown | [Recover the original create](references/lifecycle.md#recover-a-create). Check the request ID, operation status, key, diagnostics and any replayed instance before deciding whether to retry. |
| `sandbox image save` / `create --private-image-id` fails | Check `error_code`: `PRIVATE_IMAGE_DISABLED` → global private-image feature is off; `PRIVATE_IMAGES_DISABLED` → account lacks permission (default disabled, user override false, or tier not enabled); `PRIVATE_IMAGE_QUOTA_UNAVAILABLE` → quota service unavailable; `PRIVATE_IMAGE_BUSY` → still creating, wait and retry; `PRIVATE_IMAGE_NOT_READY` → wait for `ready`; `PRIVATE_IMAGE_IN_USE` → kill/finish sandboxes created from it before delete; `PRIVATE_IMAGE_VERSION_LIMIT` / `PRIVATE_IMAGE_CONCURRENT_LIMIT` → delete an unused version or wait; `PRIVATE_IMAGE_SIZE_EXCEEDED` / `PRIVATE_IMAGE_TOTAL_LIMIT_EXCEEDED` → reduce image or free quota. `failed_cleanup` is failure with cleanup still retrying; poll `image get`. Never fall back to `--image-name`/default image. |
| `sandbox create` rejected with `TIER_*` / `SUBACCOUNT_*` | Account/plan quota rejection — retrying the same request will not help. `TIER_GPU_TOTAL_EXCEEDED` / `TIER_GPU_MEM_TOTAL_EXCEEDED` / `TIER_CPU_TOTAL_EXCEEDED` / `TIER_MEMORY_TOTAL_EXCEEDED` / `TIER_CONCURRENCY_EXCEEDED` → stop or shrink an existing sandbox, or lower the request; `TIER_GPU_TYPE_NOT_ALLOWED` / `TIER_GPU_PROVIDER_NOT_ALLOWED` / `TIER_GPU_IMAGE_NOT_ALLOWED` → choose an allowed model/provider/image; `SUBACCOUNT_GPU_TYPE_DENIED` → run `delta-cli quota`, read `gpu_access.denied_gpu_types`, choose a model outside that blacklist **and pass `--gpu-type` explicitly** (the denylist overrides the allowlist, so a model listed in `allowed_gpu_types` may still be blocked); `TIER_GPU_DURATION_EXCEEDED` → trial time exhausted, upgrade required. |
| `sandbox operation` reports not found | The `request_id` is wrong or the operation has aged out. Run `delta-cli sandbox operation` (no argument) to list recent operations; do not treat it as a missing sandbox. A failed ledger record carries a `diagnostics` summary (`error_code`/`stage`/`hint`) for quick triage. |
| Command execution failed (`exit_code ≠ 0`) | Check stdout/stderr returned by `run` |
| Timeout, conflicting result or unavailable logs | [Recover the original command](references/lifecycle.md#recover-a-background-command). Avoid repeating commands with side effects. |
| `error.type: internal` | Client-side internal error; check the delta-cli version or contact the maintainer |
