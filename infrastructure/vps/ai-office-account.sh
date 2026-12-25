#!/usr/bin/env bash
# Makes the HRMS account that AI Office signs in with, and prints one code to paste into
# AI Office's setup. Run on the HRMS server, as root or as the hrms user. No deploy needed.
#   /opt/hrms/infrastructure/vps/ai-office-account.sh
# Run it again for a new password; the old one stops working at once.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/../docker"
code="$(docker compose exec -T -e AI_OFFICE_WORKSPACE="${AI_OFFICE_WORKSPACE:-}" -e AI_OFFICE_EMAIL="${AI_OFFICE_EMAIL:-}" api node --input-type=module - < "$here/ai-office-account.mjs")"
[[ "$code" == hrms1.* ]] || { echo "STOPPED: HRMS gave no code. See the message above."; exit 1; }
printf '\nPaste this one line into the AI Office setup. It holds the password, so send it to nobody:\n\n%s\n\n' "$code"
