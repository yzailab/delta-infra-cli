# Standard task request patterns

This file provides recommended request patterns for common tasks handled by `delta-sandbox`. The examples are language-agnostic templates; the actual code is generated or written by the skill inside the sandbox.

## `required_outputs` when the Planner calls this skill

Every plan step that directly calls `delta-sandbox` should declare that it will write a `.json` file to disk. This allows the host to validate the deliverable in Phase-10B when the skill writes the sandbox `log_file` to the local `result.json` after running the command.

```yaml
required_outputs:
  - kind: file
    extensions: [".json"]
```

> This declares that the skill will create a `.json` result file; it does not require `.json` to appear in the user's request. Keep the user's request neutral in its wording, following the templates below.

## General script output template

To let the skill generate `RESULT:` consistently and avoid asking an LLM to summarise long logs, we recommend that every sandbox script print one line of structured JSON **at the end of execution**:

```json
{"status":"ok","key_metric_1":"value_1","key_metric_2":123}
```

Treat `result_summary` as a candidate. The CLI can pick an intermediate JSON object from the last 50 lines. Validate the [final fields](../SKILL.md#general-structured-output-convention) against the task after confirming execution. Check the matching log if the summary is missing or ambiguous. Use [background recovery](lifecycle.md#recover-a-background-command) if execution is uncertain.

**Do not** output marker lines such as `FINAL_ANSWER: ...` or use a `final_answer` field in the JSON. Semantic fields in the summary (such as `output`, `result`, `generated_text` and `final_accuracy`) are enough to express the result.

Examples of key fields for different tasks:

- **CUDA check**: `status`, `torch_version`, `cuda_available`, `device_name`
- **Training task**: `status`, `epochs`, `final_loss`, `final_accuracy`, `model_file`
- **Inference task**: `status`, `input_samples`, `output_file`, `avg_latency_ms`
- **Data processing**: `status`, `input_rows`, `output_rows`, `output_file`
- **Compilation/build**: `status`, `build_time_s`, `output_binary`, `tests_passed`

## 1. GPU / CUDA availability check

Example user request:

```text
Run the standard PyTorch CUDA self-check script in a GPU sandbox; return exit_code, the torch version, whether CUDA is available, CUDA/cuDNN versions, the GPU name and memory information.
```

Notes:

- Do not include full code expressions such as `torch.cuda.is_available()` in the request; the host may mistake them for a `.cuda` file commitment. The corresponding plan step should still declare `.json` output using the template above.
- We recommend that the script print one line of structured JSON at the end of `stdout`, for example:
  ```json
  {"status":"ok","torch_version":"2.7.0+cu128","cuda_available":true,"device_count":1,"device_name":"NVIDIA GeForce RTX 3090","tensor_op":"[101.0]"}
  ```
- Check the requested CUDA properties. Save the verified summary in `result.json`. Pull and verify any requested raw logs before cleanup.

## 2. Run a script the user already has

```text
In sandbox <sandbox_id>, run <wd>/train.py with the arguments --epochs 10 --batch-size 32.
```

> `<wd>` is this sandbox's working directory (`/workspace/{user_id}/{sandbox_id}`; first check it with `delta-cli sandbox working-directory <id>`).

Notes: the file already exists, so use the neutral verb `run` rather than a commitment verb such as `create`.

## 3. Install dependencies and run a command

```text
In the sandbox, run pip install -r <wd>/requirements.txt, then run python <wd>/app.py.
```

Notes: neither dependency installation nor command execution creates a new deliverable file, so describe them with neutral verbs.

## 4. Train and write metrics to disk

```text
In a GPU sandbox, run a training script (for example, PyTorch-based MNIST training). When training finishes, print structured JSON at the end of stdout containing epochs, final_loss, final_accuracy and model_file.
```

Notes:

- Submit training once with `delta-cli sandbox run-bg <id> --command "python <wd>/train.py" --timeout 7200 --wait --format json`. Set a sandbox lifetime that covers startup and training. On a wait timeout, use the returned execution ID to follow the same run. A submission timeout without an ID calls for checking existing logs or output markers before any retry.
- We recommend that the script finish by printing: `{"status":"ok","epochs":10,"final_loss":0.023,"final_accuracy":0.992,"model_file":"<wd>/model.pt"}`
- Save the structured summary locally. If the user needs the model, run `delta-cli sandbox pull <id> --source <wd>/model.pt --target <local-path>` and [verify the downloaded file](lifecycle.md#verify-downloads) before cleanup. A sandbox path in a summary alone cannot preserve the model.
- Include any failed transfer or unresolved cleanup in the final summary. Do not present a remote path as a saved local file.

## 5. General data processing

```text
In the sandbox, run a data-processing command that reads <wd>/input.csv and writes <wd>/output.csv, then prints structured JSON at the end of stdout containing input_rows, output_rows and output_file.
```

Notes:

- We recommend that the script finish by printing: `{"status":"ok","input_rows":10000,"output_rows":9876,"output_file":"<wd>/output.csv"}`
- Save the summary in `result.json`. For a requested CSV deliverable, pull `<wd>/output.csv` and [verify the local copy](lifecycle.md#verify-downloads) before releasing the instance.

## 6. Model inference (Qwen / LLM / vision, etc.)

Example user request:

```text
Run one inference in a GPU sandbox using Qwen/Qwen2.5-0.5B-Instruct from ModelScope, with "100+10" as input; return the model's output and a summary of CUDA availability.
```

Notes:

- Do not paste complete Python code into the request or specify a host file path (such as `@ROOT/inference.py` or a local absolute path), and do not ask the script to output a `FINAL_ANSWER:` marker line. The skill writes the script, downloads the model and sets the execution path inside the sandbox using `delta-cli sandbox write`.
- We recommend that the script print one line of structured JSON at the end of `stdout`, for example:
  ```json
  {"status":"ok","cuda_available":true,"device":"cuda","model":"Qwen/Qwen2.5-0.5B-Instruct","input":"100+10","generated_text":"110"}
  ```
- The skill extracts this as the `summary` in `result.json`, then outputs `RESULT: exit_code=0, status=ok, cuda_available=True, generated_text=110, ...`.

> **Match GPU memory to the model:** The `--gpu-mem` value (in MiB) used to create the sandbox must match the model being run. Larger models and higher precision require more memory; putting a large model in a sandbox with too little `--gpu-mem` will cause OOM directly. The example above uses `Qwen2.5-0.5B` (a small 0.5B model); **do not use it as a memory reference for larger models such as 7B/9B/13B**. Before running a larger model, assess its memory requirements, increase `--gpu-mem` as appropriate, and consider verifying the workflow with a smaller model first.

## Notes

- Describe tasks in natural language where possible; the skill handles the full code internally.
- Mention extensions such as `*.py` / `*.json` / `*.csv` explicitly in the request only when the skill will actually create a file.
- Do not use phrasing such as `The script should output...` that puts a code fragment immediately after a commitment verb.
- The Planner declares `.json` in `required_outputs`. Record the actual execution and cleanup outcomes in the local `result.json`. Creating a script or a result file alone cannot demonstrate success.
- **Do not include complete code blocks or host-file-path concepts in `skill_request`** (such as `@ROOT/...` or `/Users/...`). The script should be written to the sandbox working directory (`/workspace/{user_id}/{sandbox_id}/...`) with `delta-cli sandbox write <id> --source <filename>`.

## Local `result.json` content contract

- For automation use `--format json` with `run` or `run-bg --wait`. Check `ok` and the process exit code. Preserve the original error and known IDs. For work spanning turns, submit once without `--wait` and keep the execution ID.
- With SSE read through process exit, including any envelope after the frames. Follow [stream recovery](lifecycle.md#recover-a-background-command) for a missing terminal result.
- For a missing or ambiguous summary, inspect the matching `log_file` if available. Check the execution identity and final task fields as described in the [full lifecycle](../SKILL.md#full-lifecycle).
- The local `result.json` is a **concise summary** for host deliverable validation, not a complete log archive.
- It must include the `result_summary` field, with content matching the final `RESULT:` line, so the Runner can read the conclusion directly.
- Write only the key fields (`exit_code`, `finished`, `summary`, `result_summary`, `error`). **Do not** add fields such as `final_answer`.
- Do not put the full raw `stdout` in `result.json`; the host's `read_file` preview would be truncated, and the Runner might mistake this for a truncated file.
- Pull any required raw output before releasing the sandbox. A historical log query may omit the original output.
