#!/usr/bin/env bash
# Gets voice A (Kokoro-82M, voice af_heart) for the app: free, pinned, every file checked. Nothing here goes into git.
# Makes ../Voice/FluidAudio (the package, with our patch) and ../Voice/WavesVoice (model files). It writes nowhere else.
# Safe to run again: files that match are kept. The phone itself never downloads anything.
# The files are for one setup only: KokoroAneManager(version: .v3) with .aneTailCpu, .float16, foldedGenerator: false,
# ModelHub.offlineMode = true, and a copy of WavesVoice in a folder the app may write in (KokoroSpeaker.swift does that).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$(dirname "$HERE")/Voice"
if [[ -L "$OUT" || -L "$OUT/.sources" ]] || { [[ -n "$(ls -A "$OUT" 2>/dev/null)" ]] && [[ ! -d "$OUT/.sources" ]]; }; then echo "✗ $OUT was not made by this script: move it away first" >&2; exit 1; fi
mkdir -p "$OUT/.sources"
TAG=v0.18.8; COMMIT=7e73ea3099706a21cf06e478c4440d1e9cdd0830
REPO=https://huggingface.co/FluidInference/kokoro-82m-coreml/resolve
STAMP="$(cat "$HERE/voice-files.lock" "$HERE/fluidaudio-native-tail.patch" "$HERE/base-index-v3.json" "${BASH_SOURCE[0]}" | shasum -a 256 | cut -d' ' -f1)"
# .stamp says which list they were made from, .made has the checksum of every file: one that is missing, damaged or extra
# makes everything again.
made() { (cd "$OUT" && find FluidAudio WavesVoice -type f -print0 | sort -z | xargs -0 shasum -a 256); }
if [[ "$(cat "$OUT/.stamp" 2>/dev/null || true)" == "$STAMP" ]] && [[ -s "$OUT/.made" ]] && made 2>/dev/null | cmp -s - "$OUT/.made"; then echo "✓ Voice files are already here"; exit 0; fi
rm -f "$OUT/.stamp"

echo "▸ FluidAudio $TAG"
rm -rf "$OUT/FluidAudio.new"
git -c core.hooksPath=/dev/null -c advice.detachedHead=false clone -q --depth 1 --branch "$TAG" https://github.com/FluidInference/FluidAudio.git "$OUT/FluidAudio.new"
[[ "$(git -C "$OUT/FluidAudio.new" rev-parse HEAD)" == "$COMMIT" ]] || { echo "✗ FluidAudio $TAG is not the pinned commit" >&2; exit 1; }
git -C "$OUT/FluidAudio.new" apply "$HERE/fluidaudio-native-tail.patch"
rm -rf "$OUT/FluidAudio.new/.git"
# Word lists of another voice (LuxTTS), under the GPL. We do not use that voice, so they stay out of the app.
for f in luxtts_en_us_lexicon.tsv.zz luxtts_en_us_g2p_aux.json; do : > "$OUT/FluidAudio.new/Sources/LuxTtsG2pResources/Resources/$f"; done

echo "▸ Voice files (about 110 MB)"
SRC="$OUT/.sources"
get() { # sha256 bytes revision remote local
  local f="$SRC/$5"
  if [[ -f "$f" ]] && [[ "$(shasum -a 256 "$f" | cut -d' ' -f1)" == "$1" ]]; then return 0; fi
  mkdir -p "$(dirname "$f")"
  curl -fsSL --retry 3 --max-filesize $(( $2 + 100000 )) "$REPO/$3/$4" -o "$f.part"
  [[ "$(shasum -a 256 "$f.part" | cut -d' ' -f1)" == "$1" ]] || { echo "✗ Checksum mismatch: $4" >&2; return 1; }
  mv "$f.part" "$f"
}
export -f get; export SRC REPO
grep -v '^#' "$HERE/voice-files.lock" | xargs -P 6 -L 1 bash -c 'set -eo pipefail; get "$@"' _

# Only what is on the list goes into the app. The cache is read, never cleaned.
STAGE="$OUT/stage.new"; rm -rf "$STAGE"
grep -v '^#' "$HERE/voice-files.lock" | while read -r _ _ _ _ f; do mkdir -p "$STAGE/$(dirname "$f")"; cp "$SRC/$f" "$STAGE/$f"; done
MANIFEST="$(awk '$4 == "ANE-v3/manifest.json" { print $5 }' "$HERE/voice-files.lock")"
[[ -n "$MANIFEST" && -f "$STAGE/$MANIFEST" ]] || { echo "✗ The list needs exactly one ANE-v3/manifest.json" >&2; exit 1; }

echo "▸ Compiling"
NEW="$OUT/WavesVoice.new"; rm -rf "$NEW"; mkdir -p "$NEW"
(cd "$STAGE" && find . -name '*.mlpackage' -prune -o -type f -print) | while read -r f; do mkdir -p "$NEW/$(dirname "$f")"; cp "$STAGE/$f" "$NEW/$f"; done
(cd "$STAGE" && find . -name '*.mlpackage' -prune -print) | while read -r p; do
  xcrun coremlcompiler compile "$STAGE/$p" "$NEW/$(dirname "$p")" --platform ios --deployment-target 18.0 >/dev/null
done
cp "$HERE/base-index-v3.json" "$NEW/$(dirname "$MANIFEST")/base-index-v3.json"
{ echo "Waves voice: Kokoro-82M (hexgrad), voice af_heart, Core ML files by FluidInference, and the Swift package FluidAudio"
  echo "(changed: its last stage runs natively). All Apache License 2.0:"; echo; cat "$OUT/FluidAudio.new/LICENSE"
  cat "$OUT/FluidAudio.new/ThirdPartyLicenses/"{NemoTextProcessing-LICENSE.md,KokoroANE-v3/NOTICE,KokoroANE-v3/conversion-LICENSE,KokoroANE-v3/mattmireles-LICENSE}; } > "$NEW/license.txt"
echo "$STAMP" > "$NEW/version.txt"
# Both change together, after everything worked: a failed run keeps the old pair.
rm -rf "$OUT/FluidAudio" "$OUT/WavesVoice" "$STAGE"; mv "$OUT/FluidAudio.new" "$OUT/FluidAudio"; mv "$NEW" "$OUT/WavesVoice"
made > "$OUT/.made"
echo "$STAMP" > "$OUT/.stamp"
echo "✓ Voice files ready: $(du -sh "$OUT/WavesVoice" | cut -f1)"
