---
name: colab-gpu
description: Offload compute-heavy Python, PyTorch, JAX, ASR, or benchmark workloads to Google Colab headless GPU/TPU runtimes (T4/L4/G4/A100/H100/V5E1/V6E1) via geminidock-colab MCP.
---

# Google Colab Headless GPU Offload

Use `geminidock-colab` MCP tools (`colab_headless_status`, `colab_gpu_run`, `colab_session_new`, `colab_session_exec`, `colab_session_stop`, `colab_file_op`) for GPU/TPU compute tasks.

## Rules & Compliance
- **Compute only**: Never use Colab to host public reverse-proxy LLM APIs or keep-alive clickers.
- **Prevent compute-unit leakage**: Prefer one-shot `colab_gpu_run(keep=false)` which destroys the VM immediately after exit. Always call `colab_session_stop(all=true)` when done with named persistent sessions.
- **First-time auth**: Run `colab whoami` once in terminal to save OAuth refresh token in Windows Credential Manager; all subsequent MCP runs are 100% headless.
