#!/usr/bin/env bash
# End-to-end rehearsal of the bot on an anvil mainnet fork. Needs ETHEREUM_RPC_URL.
exec "$(dirname "$0")/fork.sh" "$(dirname "$0")/rehearse.mts" "$@"
