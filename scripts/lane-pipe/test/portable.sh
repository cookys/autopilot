#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
pattern='/fast/seats[-]twgame|seats[-]twgame|fleet[-][-]claude'
if (( !$# )); then shopt -s nullglob; set -- ./*.sh ./*.js; (( $# )); fi
if grep -nE "$pattern" "$@"; then exit 1; else [[ $? == 1 ]]; fi
