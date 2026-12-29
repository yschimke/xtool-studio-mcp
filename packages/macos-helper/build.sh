#!/bin/sh
# Builds "xTool MCP Helper.app" into build/. Set SIGN_IDENTITY to a Developer ID certificate for a
# release. Without it the app is signed ad hoc, and macOS asks for Accessibility access again after each rebuild.
set -eu
cd "$(dirname "$0")"
swift build -c release --product HelperApp
app="build/xTool MCP Helper.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp Icon/AppIcon.icns "$app/Contents/Resources/"
cp Info.plist "$app/Contents/Info.plist"
cp "$(swift build -c release --show-bin-path)/HelperApp" "$app/Contents/MacOS/xTool MCP Helper"
# The hardened runtime stops other programs loading code into the helper to borrow its permission.
codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$app"
codesign --verify --strict "$app"
echo "Built $(pwd)/$app"
