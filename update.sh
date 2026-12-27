#!/bin/sh
# ./update.sh           take the newest official panel, build and test
# ./update.sh v1.30.0   take that version
set -eu
cd "$(dirname "$0")"
node build.mjs --update "$@"
node test/model.mjs
test/sandbox.sh
echo "Good. Look at dist/shots/, then follow 'Update' in README.md."
