#!/usr/bin/env bash
# Builds the runtime image from a git archive of HEAD, as Concierge does, then runs the smoke test against it.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
if [ -n "$(git status --porcelain)" ]; then
  echo "build.sh: the tree is dirty; commit first (the image is built from HEAD)" >&2
  exit 1
fi

commit=$(git rev-parse HEAD)
image="video-studio-runtime:$commit"
mkdir -p runtime/.cache
src=$(mktemp -d "$PWD/runtime/.cache/archive-XXXXXX")
trap 'rm -rf "$src"' EXIT

git archive HEAD | tar -x -C "$src"
(cd "$src" && docker buildx build --platform linux/amd64 --build-arg VIDEO_STUDIO_COMMIT="$commit" -f runtime/Dockerfile -t "$image" --load .)
rm -rf "$src"

IMAGE="$image" pnpm --dir runtime smoke
