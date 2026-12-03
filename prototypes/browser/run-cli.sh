#!/bin/bash
# The acceptance sequence of the task (stage 1), against a real Chrome through the recorder.
set -u
cd "$(dirname "$0")"
# PW_BIN: node_modules/.bin of an install of @playwright/cli; the test site (site/) served on port 5173.
export PATH=${PW_BIN:?set PW_BIN}:$PATH NO_UPDATE_NOTIFIER=1
export PLAYWRIGHT_MCP_EXECUTABLE_PATH=$PWD/rec-chrome.mjs REC_LOG=${REC_LOG:-$PWD/cdp-cli.jsonl}
rm -f "$REC_LOG"; rm -rf .playwright-cli out-cli; mkdir -p out-cli
run() { echo "\$ playwright-cli $*"; playwright-cli "$@"; echo "[exit $?]"; }
{
run open http://localhost:5173/
run snapshot
run click e4
run fill e6 "Ada"
run press Enter
run snapshot
run screenshot --filename=out-cli/shot.png
run console
run requests
run request 2
run tab-new http://localhost:5173/page2.html
run tab-list
run tab-close 1
run tab-list
run goto http://localhost:5173/page2.html
run go-back
run eval "document.title"
run close
} > out-cli/transcript.txt 2>&1
cp -r .playwright-cli out-cli/ 2>/dev/null
echo done
