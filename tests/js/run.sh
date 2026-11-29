#!/usr/bin/env bash
#
# Run the tests of js/ with the Node.js pinned in ci/node-version, and
# ci/urls.py's and ci/schema.py's checks of this site, its names check
# included, tests/models_test.py, tests/signing_test.py and tests/dev_test.py,
# with the Python pinned in ci/python-version. Also checks that airfrog-v2's
# apps/airfrog/main/vendor/setup.js and base.css are ci/build-setup.sh's build.
#
# Usage: tests/js/run.sh
#   AIRFROG_V2  the airfrog-v2 checkout (default: ../airfrog-v2)
#
# tests/js/chrome/bridge-qemu.test.mjs, which needs Chrome and QEMU Airfrog,
# isn't run here. Its header says how to run it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PATH="$("${ROOT}/ci/install-node.sh"):${PATH}"
cd "${ROOT}"
PYTHON="$("${ROOT}/ci/install-python.sh")/python3"
"${PYTHON}" ci/urls.py check .
"${PYTHON}" ci/schema.py check site
"${PYTHON}" ci/schema.py check names .
V2="${AIRFROG_V2:-${ROOT}/../airfrog-v2}"
ci/build-setup.sh
for file in setup.js base.css; do
    if ! cmp -s "build/setup/${file}" "${V2}/apps/airfrog/main/vendor/${file}"; then
        echo "airfrog-v2's apps/airfrog/main/vendor/${file} is out of date. Run airfrog-v2's ci/vendor-setup.sh." >&2
        exit 1
    fi
done
"${PYTHON}" tests/models_test.py
"${PYTHON}" tests/signing_test.py
"${PYTHON}" tests/dev_test.py
node tests/js/airfrog.test.mjs
node tests/js/bridge.test.mjs
node --test tests/js/tool-css.test.mjs tests/js/palette.test.mjs tests/js/cli.test.mjs tests/js/address.test.mjs
