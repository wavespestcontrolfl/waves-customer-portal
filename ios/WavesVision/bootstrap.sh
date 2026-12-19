#!/usr/bin/env bash
# Generates ios/WavesVision/WavesVision.xcodeproj from project.yml and resolves
# Meta Wearables DAT SDK v1.2.0. Safe to run repeatedly; leaves ios/WavesPay untouched.
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[[ "$(uname -s)" == "Darwin" ]] || { echo "macOS + Xcode required." >&2; exit 1; }
command -v xcodegen >/dev/null 2>&1 || { command -v brew >/dev/null 2>&1 && brew install xcodegen || { echo "Install Homebrew + xcodegen." >&2; exit 1; }; }

xcodegen generate
if command -v xcodebuild >/dev/null 2>&1; then
  xcodebuild -resolvePackageDependencies -project WavesVision.xcodeproj -scheme WavesVision >/dev/null || true
fi
echo "Ready: open WavesVision.xcodeproj in Xcode, pick your iPhone, and press Cmd+R."
