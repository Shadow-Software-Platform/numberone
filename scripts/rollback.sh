#!/usr/bin/env bash
set -euo pipefail

# Number One (n1) — Automated Release Rollback Script
# Re-points npm `latest` dist-tag to a known-good previous version, optionally
# deprecates the regressed version, and annotates the GitHub Release.
#
# Usage:
#   ./scripts/rollback.sh --good-version <semver> --bad-version <semver> [--reason "..."] [--dry-run]

GOOD_VERSION=""
BAD_VERSION=""
REASON="Rolled back due to production regression"
DRY_RUN=0
PACKAGE_NAME="@shadow-software-platform/numberone"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --good-version)
      if [ "$#" -lt 2 ]; then
        echo "Error: --good-version requires a value" >&2
        exit 1
      fi
      GOOD_VERSION="$2"
      shift 2
      ;;
    --bad-version)
      if [ "$#" -lt 2 ]; then
        echo "Error: --bad-version requires a value" >&2
        exit 1
      fi
      BAD_VERSION="$2"
      shift 2
      ;;
    --reason)
      if [ "$#" -lt 2 ]; then
        echo "Error: --reason requires a value" >&2
        exit 1
      fi
      REASON="$2"
      shift 2
      ;;
    --package)
      if [ "$#" -lt 2 ]; then
        echo "Error: --package requires a value" >&2
        exit 1
      fi
      PACKAGE_NAME="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      sed -n '3,10p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

PACKAGE_RX='^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$'
if ! printf '%s' "$PACKAGE_NAME" | grep -Eq "$PACKAGE_RX"; then
  echo "Error: --package must be a valid npm package name (got: ${PACKAGE_NAME})" >&2
  exit 1
fi

SEMVER_RX='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
if [ -z "$GOOD_VERSION" ] || ! printf '%s' "$GOOD_VERSION" | grep -Eq "$SEMVER_RX"; then
  echo "Error: --good-version must be a valid semver (e.g. 1.0.0)" >&2
  exit 1
fi
if [ -z "$BAD_VERSION" ] || ! printf '%s' "$BAD_VERSION" | grep -Eq "$SEMVER_RX"; then
  echo "Error: --bad-version must be a valid semver (e.g. 1.0.1)" >&2
  exit 1
fi
if [ "$GOOD_VERSION" = "$BAD_VERSION" ]; then
  echo "Error: --good-version and --bad-version must differ" >&2
  exit 1
fi

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

if [ "$DRY_RUN" -eq 0 ]; then
  if ! npm view "${PACKAGE_NAME}@${GOOD_VERSION}" version >/dev/null 2>&1; then
    echo "Error: target good version ${PACKAGE_NAME}@${GOOD_VERSION} not found on npm." >&2
    exit 1
  fi
  if ! npm view "${PACKAGE_NAME}@${BAD_VERSION}" version >/dev/null 2>&1; then
    echo "Error: target bad version ${PACKAGE_NAME}@${BAD_VERSION} not found on npm." >&2
    exit 1
  fi
fi

echo "Rolling back ${PACKAGE_NAME}: ${BAD_VERSION} -> ${GOOD_VERSION}"
run_cmd npm dist-tag add "${PACKAGE_NAME}@${GOOD_VERSION}" latest
run_cmd npm deprecate "${PACKAGE_NAME}@${BAD_VERSION}" "Rolled back to ${GOOD_VERSION}: ${REASON}"

if command -v gh >/dev/null 2>&1; then
  BANNER="> [!WARNING]\n> **ROLLED BACK to v${GOOD_VERSION}**: ${REASON}"
  if [ "$DRY_RUN" -eq 1 ]; then
    run_cmd gh release edit "v${BAD_VERSION}" --prerelease --notes "ROLLED BACK to v${GOOD_VERSION}: ${REASON} (prepended to existing notes)"
    run_cmd gh release edit "v${GOOD_VERSION}" --latest
  else
    EXISTING_NOTES="$(gh release view "v${BAD_VERSION}" --json body --jq '.body // ""' 2>/dev/null || true)"
    if [ -n "$EXISTING_NOTES" ]; then
      COMBINED_NOTES="$(printf '%b\n\n---\n\n%s\n' "$BANNER" "$EXISTING_NOTES")"
    else
      COMBINED_NOTES="$(printf '%b\n' "$BANNER")"
    fi
    if ! gh release edit "v${BAD_VERSION}" --prerelease --notes "$COMBINED_NOTES"; then
      echo "Warning: Failed to update GitHub Release v${BAD_VERSION}; check gh authentication and release existence." >&2
    fi
    if ! gh release edit "v${GOOD_VERSION}" --latest; then
      echo "Warning: Failed to mark GitHub Release v${GOOD_VERSION} as latest." >&2
    fi
  fi
else
  echo "Warning: gh CLI not found on PATH; update GitHub Releases v${BAD_VERSION} and v${GOOD_VERSION} manually." >&2
fi

echo "Rollback procedure complete."
