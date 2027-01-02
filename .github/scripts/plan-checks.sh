#!/usr/bin/env bash
# Image discovery is read-only. Neither side can start a build on its own.
set -euo pipefail

validate() {
  python3 -m unittest discover -s tests -p test_ci_plan.py
  go run ./cmd/check-compose
  if [[ $COMPOSE_TESTS == true ]]; then
    go test -count=1 ./cmd/check-compose
  fi
}

discover_images() {
  .github/scripts/install-crane.sh
  # GITHUB_PATH is only picked up in the next step.
  PATH="$RUNNER_TEMP/crane-bin:$PATH" go run ./cmd/publish-image plan
}

case "$TIER" in
  ui|editor|full)
    validate &
    checks=$!
    discover_images &
    images=$!
    status=0
    wait "$checks" || status=1
    wait "$images" || status=1
    exit "$status"
    ;;
  compose|unit|browser) validate ;;
  *) echo "Unexpected tier: $TIER" >&2; exit 2 ;;
esac
