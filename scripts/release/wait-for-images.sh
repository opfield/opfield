#!/usr/bin/env bash
# Waits for the images workflow Image builds for a main commit and prints the references an Opfield release promotes:
#   base=<OPFIELD_IMAGE>@<digest of main-<commit>>
#   runner=<OPFIELD_IMAGE>/backup-runner@<digest of tree-<runner tree>>
# A tag counts only with the digest a push run of Image on main recorded for the commit (artifacts opfield-image-<hex>
# and backup-runner-<hex>, .github/workflows/image.yml): a build dispatched from another ref can move a tag but leaves
# no such record.
#
# Usage: scripts/release/wait-for-images.sh <commit> <runner-tree>
# Env:   GH_TOKEN, GITHUB_REPOSITORY, OPFIELD_IMAGE; WAIT_ATTEMPTS (default 120, 10 seconds apart)
set -euo pipefail

sha=${1:?usage: wait-for-images.sh <commit> <runner-tree>}
runner_tree=${2:?usage: wait-for-images.sh <commit> <runner-tree>}
repository=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}
image=${OPFIELD_IMAGE:?OPFIELD_IMAGE is required}
attempts=${WAIT_ATTEMPTS:-120}
[[ "$sha" =~ ^[0-9a-f]{40}$ && "$runner_tree" =~ ^[0-9a-f]{40}$ ]] || {
  echo "Not a commit and a tree: ${sha} ${runner_tree}" >&2
  exit 2
}

digest_of() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' 2>/dev/null | jq -er '.digest'
}

# image_runs <jq>: the filter applied to the push runs of Image on main for the commit.
image_runs() {
  gh api "/repos/${repository}/actions/workflows/image.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=20" \
    --jq "[.workflow_runs[] | select(.event == \"push\" and .head_branch == \"main\")] | $1"
}

# recorded <name>: the digests those runs recorded as artifacts <name>-<hex>.
recorded() {
  local run
  for run in $(image_runs '.[].id'); do
    gh api "/repos/${repository}/actions/runs/${run}/artifacts?per_page=100" \
      --jq ".artifacts[] | select(.expired | not) | .name | select(test(\"^$1-[0-9a-f]{64}\$\")) | \"sha256:\" + ltrimstr(\"$1-\")"
  done
}

base="${image}:main-${sha}"
runner="${image}/backup-runner:tree-${runner_tree}"
for attempt in $(seq 1 "$attempts"); do
  if base_digest=$(digest_of "$base") && runner_digest=$(digest_of "$runner"); then
    if grep -Fxq "$base_digest" <<<"$(recorded opfield-image)" &&
      grep -Fxq "$runner_digest" <<<"$(recorded backup-runner)"; then
      echo "base=${image}@${base_digest}"
      echo "runner=${image}/backup-runner@${runner_digest}"
      exit 0
    fi
    if [[ "$(image_runs '[.[] | select(.status != "completed")] | length')" == 0 &&
      "$(image_runs '[.[] | select(.conclusion == "success")] | length')" != 0 ]]; then
      echo "::error::${base} or ${runner} is not the build the push run of Image on main recorded for ${sha}; rerun that run, then this release" >&2
      exit 1
    fi
  fi
  failed=$(image_runs '[.[] | select(.status == "completed" and .conclusion != "success")] | length')
  ongoing=$(image_runs '[.[] | select(.status != "completed" or .conclusion == "success")] | length')
  if [[ "$failed" != 0 && "$ongoing" == 0 ]]; then
    echo "::error::Workflow Image failed for ${sha}; rerun it, then this release" >&2
    exit 1
  fi
  echo "Waiting for ${base} and ${runner} (${attempt})" >&2
  sleep 10
done
echo "::error::Images for ${sha} did not appear within $((attempts * 10 / 60)) minutes" >&2
exit 1
