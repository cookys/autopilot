# --- seat env (thisSeat / resolveFleetSeat: a DEFINED env is authoritative) -----
if [ -n "${FLEET_ADDRESS+x}" ]; then
  seataddr=$FLEET_ADDRESS
elif [ -n "${AUTOPILOT_FLEET_ADDRESS+x}" ]; then
  seataddr=$AUTOPILOT_FLEET_ADDRESS
else
  seataddr=
fi
env_defined=0
is_pm=0
is_leadish=0
# Test the original env vars, not ${seataddr+x}: seataddr was just assigned above, so it is
# always "set" — a cleared seat must keep the PM members (the seat is unknowable, node runs).
if [ -n "${FLEET_ADDRESS+x}" ] || [ -n "${AUTOPILOT_FLEET_ADDRESS+x}" ]; then
  env_defined=1
  m=${seataddr##*/}
  m=${m%%'@'*}
  [ "$m" = pm--claude ] && is_pm=1
  case $m in
    *-lead--claude|hangar--claude) is_leadish=1 ;;
  esac
fi

