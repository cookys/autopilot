# scripts/lib/outbound-scan-report.sh — one outbound-scan refusal composer for the dispatch rails.
#
# Source from a dispatch rail; call `outbound_scan_report <scan.js> <file> [label] [extra-flag]`
# where the rail currently runs `node outbound-secret-scan.js --categories <file>`. It runs the
# SAME scan WITHOUT --categories — the scanner's native output is one `<file>:<line>: <category>`
# line per hit, never the matched text — composes the refusal message into OUTBOUND_SCAN_REPORT,
# and returns the scanner's exit code (0 clean, 1 hit, 2 unreadable, and under [extra-flag]:
# 3 list env unset — warning already on stderr, NOT a refusal, 4 list set but unloadable —
# refusal message composed, caller blocks):
#
#   OUTBOUND_SCAN_REPORT="outbound_secret：送出檔（任務書）第 2 行: token_prefix、第 5 行: bearer_token（另有 3 筆）"
#
# - [extra-flag] is forwarded to the scan.js invocation verbatim (one token, no spaces). The
#   rails pass `--host-facts` for an external engine and nothing for a local endpoint (no
#   host-fact scan, straight send) — never `=strict`, the rails always take the lenient mode.
# - At most 5 「第 N 行: 規則名」 entries; any further hits collapse into 「另有 N 筆」.
# - N is the line number in the file that was about to be sent out. [label] names that file
#   (任務書 / 差異檔); pass nothing when the caller cannot tell, and the message then says only 送出檔.
# - The rule names deliberately NEVER sit after an ASCII `outbound_secret: ` prefix: that shape
#   reads as a key-value pair to output maskers (the key contains SECRET, so the value — the rule
#   name — got masked to ***). The full-width ： breaks the pair; the bare token `outbound_secret`
#   still lets lib/dispatch-gate-names.js map the refusal to the outbound-scan gate.
# - Which rules hit and the scanner's exit codes pass through unchanged, except the two
#   --host-facts list cases above (3 becomes "clean", 4 becomes a composed refusal). The
#   matched text stays internal to the scanner.

outbound_scan_report() {
  OUTBOUND_SCAN_REPORT=""
  [ -n "$1" ] && [ -n "$2" ] || { OUTBOUND_SCAN_REPORT="outbound_secret：unreadable"; return 2; }
  local _osr_scan="$1" _osr_file="$2" _osr_label="${3:-}" _osr_extra="${4:-}"
  local _osr_out="" _osr_rc=0
  if [ -n "$_osr_extra" ]; then
    local -a _osr_cmd=(node "$_osr_scan" "$_osr_file" "$_osr_extra")
    _osr_out="$("${_osr_cmd[@]}")" || _osr_rc=$?
  else
    _osr_out="$(node "$_osr_scan" "$_osr_file")" || _osr_rc=$?
  fi
  [ "$_osr_rc" -ne 0 ] || return 0
  case "$_osr_rc" in
    3)
      # --host-facts and the host-name list env is unset: the scanner's warning line is
      # already on stderr. Not a refusal — the rail warns and sends.
      return 0 ;;
    4)
      # The list env is set, so the operator relies on the list, but it did not load.
      OUTBOUND_SCAN_REPORT="outbound_secret：主機名單有設定但載入不了"
      [ -n "$_osr_label" ] && OUTBOUND_SCAN_REPORT="${OUTBOUND_SCAN_REPORT}（${_osr_label}）"
      OUTBOUND_SCAN_REPORT="${OUTBOUND_SCAN_REPORT}：請修名單（AUTOPILOT_OUTBOUND_HOST_NAMES）或改派本機"
      return 4 ;;
  esac
  [ "$_osr_rc" -eq 1 ] || {
    # Unreadable (2) or the scanner itself failed: no line numbers to show. `unreadable` keeps
    # the word the --categories output used to carry for this case.
    OUTBOUND_SCAN_REPORT="outbound_secret：unreadable"
    [ -n "$_osr_label" ] && OUTBOUND_SCAN_REPORT="outbound_secret：unreadable（${_osr_label}）"
    return "$_osr_rc"
  }
  local _osr_entries="" _osr_n="" _osr_cat="" _osr_line="" _osr_total=0
  while IFS= read -r _osr_line; do
    [ -n "$_osr_line" ] || continue
    _osr_cat="${_osr_line##*: }"
    _osr_n="${_osr_line%: *}"
    _osr_n="${_osr_n##*:}"
    [[ "$_osr_n" =~ ^[0-9]+$ ]] || continue
    _osr_total=$((_osr_total + 1))
    [ "$_osr_total" -le 5 ] || continue
    [ -z "$_osr_entries" ] && _osr_entries="第 ${_osr_n} 行: ${_osr_cat}" \
      || _osr_entries="${_osr_entries}、第 ${_osr_n} 行: ${_osr_cat}"
  done <<< "$_osr_out"
  if [ "$_osr_total" -eq 0 ]; then
    # Scanner said hit but its output did not parse: carry the raw per-hit lines (never the
    # matched text) rather than inventing a shape of our own.
    OUTBOUND_SCAN_REPORT="outbound_secret：${_osr_out//$'\n'/；}"
    return 1
  fi
  OUTBOUND_SCAN_REPORT="outbound_secret：送出檔"
  [ -n "$_osr_label" ] && OUTBOUND_SCAN_REPORT="outbound_secret：送出檔（${_osr_label}）"
  OUTBOUND_SCAN_REPORT="${OUTBOUND_SCAN_REPORT}${_osr_entries}"
  [ "$_osr_total" -gt 5 ] && OUTBOUND_SCAN_REPORT="${OUTBOUND_SCAN_REPORT}（另有 $((_osr_total - 5)) 筆）"
  return 1
}
