#!/usr/bin/env bash
# Calls Jarvis's loopback-only internal API with its private header (read from ~/jarvis-web/.internal, never printed).
# Usage: jarvis-internal.sh METHOD PATH [json body]
#   jarvis-internal.sh GET  /internal/health
#   jarvis-internal.sh GET  /internal/google-auth          -> {"url": "..."} the Google Calendar sign-in link
#   jarvis-internal.sh POST /internal/teach-voice          -> learns your voice from the room mic while you talk
#   jarvis-internal.sh POST /internal/tool '{"name":"laptop_status","arguments":{}}'
#   jarvis-internal.sh POST /internal/lab-ask '{"q":"say hi","sid":"bench-test","as":"chat"}'
set -euo pipefail
M="${1:?METHOD}"; P="${2:?PATH}"; BODY="${3:-}"
H="x-jarvis-internal: $(cat "$HOME/jarvis-web/.internal")"
if [ -n "$BODY" ]; then curl -s -m 120 -X "$M" "http://127.0.0.1:8787$P" -H "$H" -H 'content-type: application/json' -d "$BODY"
else curl -s -m 120 -X "$M" "http://127.0.0.1:8787$P" -H "$H"; fi
echo
