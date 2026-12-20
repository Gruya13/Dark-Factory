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

get_active_ws() {
  local mon="$1"
  hyprctl monitors -j | python3 -c "import sys,json; ms=[m for m in json.load(sys.stdin) if m['name']=='${mon}']; print(ms[0]['activeWorkspace']['id'] if ms else '')"
}

case "$CMD" in
  up)
    PRIMARY="$(get_primary)"
    PREV_PRIMARY_WS="$(get_active_ws "$PRIMARY")"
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
    sleep 0.2
    # Explicitly activate WS_ID on HEADLESS (moving alone leaves HEADLESS on its prior empty workspace).
    hyprctl repl "hl.dispatch(hl.dsp.focus({monitor='${HEADLESS}'}))" >/dev/null
    hyprctl repl "hl.dispatch(hl.dsp.focus({workspace=${WS_ID}}))" >/dev/null
    sleep 0.2
    # Restore focus to primary monitor without pulling WS_ID back.
    hyprctl repl "hl.dispatch(hl.dsp.focus({monitor='${PRIMARY}'}))" >/dev/null
    if [[ -n "$PREV_PRIMARY_WS" && "$PREV_PRIMARY_WS" != "$WS_ID" ]]; then
      hyprctl repl "hl.dispatch(hl.dsp.focus({workspace=${PREV_PRIMARY_WS}}))" >/dev/null
    fi
    sleep 0.2
    ACTIVE_ON_HEADLESS="$(get_active_ws "$HEADLESS")"
    if [[ "$ACTIVE_ON_HEADLESS" != "$WS_ID" ]]; then
      echo "Error: ${HEADLESS} active workspace is '${ACTIVE_ON_HEADLESS}', expected '${WS_ID}'" >&2
      exit 1
    fi
    echo "HEADLESS_UP monitor=${HEADLESS} workspace=${WS_ID} primary=${PRIMARY} primary_ws=$(get_active_ws "$PRIMARY")"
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
  snap)
    OUT_PNG="${2:-/tmp/headless-snap.png}"
    HEADLESS="$(get_headless)"
    if [[ -z "$HEADLESS" ]]; then
      echo "Error: no HEADLESS monitor active" >&2
      exit 1
    fi
    grim -o "$HEADLESS" "$OUT_PNG"
    echo "HEADLESS_SNAP monitor=${HEADLESS} active_ws=$(get_active_ws "$HEADLESS") file=${OUT_PNG}"
    ;;
  status)
    hyprctl monitors -j | python3 -c "import sys,json; print('MONITORS:', [(m['name'], f\"{m['width']}x{m['height']}\", 'active_ws=' + str(m['activeWorkspace']['id'])) for m in json.load(sys.stdin)])"
    hyprctl workspaces -j | python3 -c "import sys,json; ws=[w for w in json.load(sys.stdin) if isinstance(w.get('id'), int)]; print('WORKSPACES:', [(w['id'], w['monitor'], 'windows=' + str(w['windows'])) for w in sorted(ws, key=lambda x: x['id'])])"
    ;;
  *)
    echo "Usage: $0 {up|down|snap|status} [workspace_id|out_png]" >&2
    exit 2
    ;;
esac
