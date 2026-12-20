#!/usr/bin/env bash
set -euo pipefail

# Manage a Hyprland headless virtual monitor dedicated to Workspace 2 (BAND + Dashboard)
# so wf-recorder can record Workspace 2 cleanly while the user works freely on eDP-1.
#
# Usage:
#   scripts/headless-ws2.sh up [workspace_id]    # create HEADLESS-* monitor & move workspace (default: 2) onto it
#   scripts/headless-ws2.sh down [workspace_id]  # move workspace back to eDP-1 & remove HEADLESS-* monitor
#   scripts/headless-ws2.sh status               # show monitors and workspace assignments

CMD="${1:-status}"
WS_ID="${2:-2}"

get_headless() {
  hyprctl monitors -j | python3 -c "import sys,json; ms=[m['name'] for m in json.load(sys.stdin) if m['name'].startswith('HEADLESS-')]; print(ms[0] if ms else '')"
}

get_primary() {
  hyprctl monitors -j | python3 -c "import sys,json; ms=[m['name'] for m in json.load(sys.stdin) if not m['name'].startswith('HEADLESS-')]; print(ms[0] if ms else 'eDP-1')"
}

case "$CMD" in
  up)
    HEADLESS="$(get_headless)"
    if [[ -z "$HEADLESS" ]]; then
      hyprctl output create headless >/dev/null
      sleep 0.6
      HEADLESS="$(get_headless)"
    fi
    if [[ -z "$HEADLESS" ]]; then
      echo "Error: failed to create HEADLESS output" >&2
      exit 1
    fi
    hyprctl repl "hl.dispatch(hl.dsp.workspace.move({workspace='${WS_ID}', monitor='${HEADLESS}'}))" >/dev/null
    sleep 0.3
    echo "HEADLESS_UP monitor=${HEADLESS} workspace=${WS_ID}"
    ;;
  down)
    HEADLESS="$(get_headless)"
    PRIMARY="$(get_primary)"
    hyprctl repl "hl.dispatch(hl.dsp.workspace.move({workspace='${WS_ID}', monitor='${PRIMARY}'}))" >/dev/null || true
    sleep 0.3
    if [[ -n "$HEADLESS" ]]; then
      hyprctl output remove "$HEADLESS" >/dev/null || true
    fi
    echo "HEADLESS_DOWN primary=${PRIMARY} workspace=${WS_ID}"
    ;;
  status)
    hyprctl monitors -j | python3 -c "import sys,json; print('MONITORS:', [(m['name'], f\"{m['width']}x{m['height']}\", 'active_ws=' + str(m['activeWorkspace']['id'])) for m in json.load(sys.stdin)])"
    hyprctl workspaces -j | python3 -c "import sys,json; print('WORKSPACES:', [(w['id'], w['monitor'], 'windows=' + str(w['windows'])) for w in sorted(json.load(sys.stdin), key=lambda x: x['id'])])"
    ;;
  *)
    echo "Usage: $0 {up|down|status} [workspace_id]" >&2
    exit 2
    ;;
esac
