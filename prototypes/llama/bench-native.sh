#!/usr/bin/env bash
# Native x86-64 CPU reference correctness (exact 128 greedy token IDs + WikiText-2 perplexity/KLD baseline)
# and uniform -r 5 llama-bench (pp512/tg128, 2 passes with swapped order).
# Usage: bench-native.sh <work-dir>
#   or:  BIN=<dir> MODELS=<dir> OUT=<dir> bench-native.sh
# Intended to be invoked under with-lock.mjs and taskset -c 0-15.
set -euo pipefail

WORK=${1:-${WORK:-}}
if [ -n "$WORK" ]; then
  BIN=${BIN:-$WORK/out/native}
  MODELS=${MODELS:-$WORK/models}
  OUT=${OUT:-$WORK/out/native-results}
elif [ -z "${BIN:-}" ] || [ -z "${MODELS:-}" ] || [ -z "${OUT:-}" ]; then
  echo "Usage: $0 <work-dir>" >&2
  echo "   or: BIN=<native-bin-dir> MODELS=<models-dir> OUT=<out-dir> $0" >&2
  exit 2
fi

mkdir -p "$OUT"

PROMPT="Write a detailed technical explanation of how WebAssembly linear memory, SIMD vector instructions, and WebGPU compute shaders work together inside modern web browsers."
WIKITEXT=${WIKITEXT:-$MODELS/wikitext-2-test.raw}
M06="$MODELS/Qwen3-0.6B-Q4_K_M.gguf"
M1B="$MODELS/Llama-3.2-1B-Instruct-Q4_K_M.gguf"
M17="$MODELS/Qwen3-1.7B-Q4_K_M.gguf"
M4B="$MODELS/Qwen3-4B-Q4_K_M.gguf"

if [ ! -f "$WIKITEXT" ]; then
  echo "Missing $WIKITEXT. Download wikitext-2-raw-v1.zip from https://huggingface.co/datasets/ggml-org/ci/resolve/main/wikitext-2-raw-v1.zip and extract wikitext-2-raw/wiki.test.raw to $WIKITEXT" >&2
  exit 1
fi

echo "=== Native version ==="
"$BIN/llama-bench" --version || true
"$BIN/llama-bench" --list-devices

run_server_tokens() {
  local tag=$1; shift
  local port=$1; shift
  "$BIN/llama-server" -m "$M06" --host 127.0.0.1 --port "$port" -c 2048 -ngl 0 "$@" \
    >"$OUT/srv-${tag}.log" 2>&1 &
  local spid=$!
  trap "kill $spid 2>/dev/null || true" RETURN
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then break; fi
    sleep 0.2
  done
  python3 - "$PROMPT" "$port" "$OUT/tokens-${tag}.json" <<'PY'
import json, sys, urllib.request
prompt, port, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
body = json.dumps({
    "prompt": prompt,
    "n_predict": 128,
    "temperature": 0.0,
    "top_k": 1,
    "seed": 42,
    "return_tokens": True,
}).encode()
req = urllib.request.Request(f"http://127.0.0.1:{port}/completion", data=body, headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=120) as resp:
    data = json.loads(resp.read().decode())
with open(out_path, "w") as f:
    json.dump({"content": data.get("content"), "tokens": data.get("tokens"), "tokens_predicted": data.get("tokens_predicted")}, f, indent=2)
print(f"{out_path}: n_tokens={len(data.get('tokens', []))} first10={data.get('tokens', [])[:10]}")
PY
  kill "$spid" 2>/dev/null || true
  wait "$spid" 2>/dev/null || true
  trap - RETURN
}

echo "=== 1. Exact 128 greedy token IDs (identical server /completion options) ==="
run_server_tokens "default-t1" 18101 -t 1
run_server_tokens "default-t4" 18102 -t 4
run_server_tokens "norepack-nofa-t4" 18103 --no-repack -fa off -t 4

echo "=== 2. WikiText-2 perplexity & KLD baselines (-c 512, --chunks 4, -t 4) ==="
"$BIN/llama-perplexity" -m "$M06" -f "$WIKITEXT" -c 512 --chunks 4 -ngl 0 -t 4 \
  --save-all-logits "$OUT/wikitext2-default.kld" \
  >"$OUT/ppl-default.stdout.txt" 2>"$OUT/ppl-default.stderr.txt"
tail -n 10 "$OUT/ppl-default.stderr.txt"

"$BIN/llama-perplexity" -m "$M06" -f "$WIKITEXT" -c 512 --chunks 4 -ngl 0 --no-repack -fa off -t 4 \
  --save-all-logits "$OUT/wikitext2-norepack-nofa.kld" \
  >"$OUT/ppl-norepack-nofa.stdout.txt" 2>"$OUT/ppl-norepack-nofa.stderr.txt"
tail -n 10 "$OUT/ppl-norepack-nofa.stderr.txt"

echo "=== 3. llama-bench pp512/tg128 (uniform -r 5, 2 passes swapped order) ==="
# Pass 1: 1, 4, 8
"$BIN/llama-bench" -m "$M06" -ngl 0 -p 512 -n 128 -r 5 -t 1,4,8 -o json >"$OUT/bench-06b-p1.json"
"$BIN/llama-bench" -m "$M1B" -ngl 0 -p 512 -n 128 -r 5 -t 4,8   -o json >"$OUT/bench-1b-p1.json"
"$BIN/llama-bench" -m "$M17" -ngl 0 -p 512 -n 128 -r 5 -t 4,8   -o json >"$OUT/bench-17b-p1.json"
"$BIN/llama-bench" -m "$M4B" -ngl 0 -p 512 -n 128 -r 5 -t 4,8   -o json >"$OUT/bench-4b-p1.json"
# Pass 2: reversed order
"$BIN/llama-bench" -m "$M4B" -ngl 0 -p 512 -n 128 -r 5 -t 8,4   -o json >"$OUT/bench-4b-p2.json"
"$BIN/llama-bench" -m "$M17" -ngl 0 -p 512 -n 128 -r 5 -t 8,4   -o json >"$OUT/bench-17b-p2.json"
"$BIN/llama-bench" -m "$M1B" -ngl 0 -p 512 -n 128 -r 5 -t 8,4   -o json >"$OUT/bench-1b-p2.json"
"$BIN/llama-bench" -m "$M06" -ngl 0 -p 512 -n 128 -r 5 -t 8,4,1 -o json >"$OUT/bench-06b-p2.json"

echo "=== Summary ==="
ls -lh "$OUT"
