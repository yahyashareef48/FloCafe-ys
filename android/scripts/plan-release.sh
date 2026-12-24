#!/usr/bin/env bash
# Prints the release tag for a Git ref, and whether the Android workflow should publish it.
# Usage: plan-release.sh <git-ref> [remote]
set -euo pipefail
ref="$1"
remote="${2:-origin}"
version="$(node -p "require('$(cd "$(dirname "$0")/../.." && pwd)/package.json').version")"
tag="android-v$version"
publish=false
case "$ref" in
  refs/tags/android-v*)
    tag="${ref#refs/tags/}"
    publish=true
    ;;
  refs/heads/main)
    # Exit code 2 means the tag does not exist; anything else is a failed lookup, never "unpublished".
    found=0
    git ls-remote --exit-code "$remote" "refs/tags/$tag" > /dev/null || found=$?
    case "$found" in
      0) ;;
      2) publish=true ;;
      *) echo "Could not look up $tag on $remote" >&2; exit 1 ;;
    esac
    ;;
esac
echo "tag=$tag"
echo "publish=$publish"
