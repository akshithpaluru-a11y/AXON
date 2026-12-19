#!/bin/sh
# Publish AXON's public read-only demo to a Hugging Face Docker Space.
#   sh scripts/hf-space.sh <hf-username> [space-name]      (space-name defaults to axon)
# It exports the last commit (git archive HEAD: nothing uncommitted, no data/, no .env), swaps in the demo Dockerfile
# (deploy/demo.Dockerfile) and the Space's README header (deploy/hf-space-header.md), and force-pushes the result to
# the Space as a single commit. The first push asks for your Hugging Face username and password: paste a token with
# write access as the password. The macOS keychain remembers it after that.
set -eu
user="${1:?usage: sh scripts/hf-space.sh <hf-username> [space-name]}"
space="${2:-axon}"
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cd "$root"
rev="$(git rev-parse --short HEAD)"
git archive HEAD | tar -x -C "$tmp"
cp deploy/demo.Dockerfile "$tmp/Dockerfile"
rm -f "$tmp/fly.toml"
{ cat deploy/hf-space-header.md; cat README.md; } > "$tmp/README.md"

cd "$tmp"
git init -q -b main
git add -A
git -c user.name=axon-demo -c user.email=axon-demo@users.noreply.huggingface.co commit -q -m "AXON demo from GitHub commit $rev"
git push --force "https://huggingface.co/spaces/$user/$space" main

host="$(printf '%s-%s' "$user" "$space" | tr 'A-Z_.' 'a-z--')"
echo
echo "Pushed. The Space builds for a few minutes; watch it at https://huggingface.co/spaces/$user/$space"
echo "Demo link for the form: https://$host.hf.space"
