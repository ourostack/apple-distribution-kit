#!/usr/bin/env bash
# The build step of .github/workflows/testflight.yml, run in the app's checkout: archives the app, signs it for the App
# Store, and with SEND=true uploads it. Says its build number in the step's outputs.
# Ouro Feel tests the same commit meanwhile, so an upload is with Apple and with nobody else: lane.mjs out hands it on.
# Apple signs with its cloud-managed certificate, through the App Store Connect key, so nothing is created.
set -euo pipefail
kit="$(cd "$(dirname "$0")/.." && pwd)"
adk() { node "$kit/dist/cli.js" "$@"; }
key() { jq -r ".$1" "$APPLE_DISTRIBUTION_KIT_CONFIG"; }
out="$RUNNER_TEMP/ship"; mkdir -p "$out"

[[ "$SEND" != true ]] || node "$kit/testflight/lane.mjs" held-back
xcodebuild -showBuildSettings -json -project "$PROJECT" -alltargets -configuration Release -sdk iphoneos > "$out/settings.json"
node "$kit/testflight/lane.mjs" settings "$out/settings.json" "$BUNDLE_ID" > "$out/app.json"
team="$(jq -r .team "$out/app.json")"
# The project's own version, or the one after it once Apple has closed that one.
version="$(adk store next-version --bundle-id "$BUNDLE_ID" --project "$(jq -r .version "$out/app.json")" --config "$APPLE_DISTRIBUTION_KIT_CONFIG")"
build="$(node "$kit/testflight/lane.mjs" number)"
echo "build=$build" >> "$GITHUB_OUTPUT"
echo "$BUNDLE_ID $version ($build), from $(git rev-parse HEAD)"

# Not signed here: that would make a development certificate on an empty Mac.
xcodebuild archive -quiet -project "$PROJECT" -scheme "$SCHEME" -destination 'generic/platform=iOS' -archivePath "$out/app.xcarchive" \
  CODE_SIGNING_ALLOWED=NO MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="$build"
# The hand-out compares these with what Ouro Feel tested.
sh .ouro-ui-apple/scripts/tested-packages.sh save "$PROJECT" "$RUNNER_TEMP/built-packages" >/dev/null
# An Info.plist with a number of its own would send every build under that number, and Apple refuses the second. An
# extension has to match its app too.
find "$out/app.xcarchive/Products/Applications" \( -name '*.app' -o -name '*.appex' \) | while IFS= read -r bundle; do
  has="$(plutil -extract CFBundleShortVersionString raw -o - "$bundle/Info.plist") ($(plutil -extract CFBundleVersion raw -o - "$bundle/Info.plist"))"
  [[ "$has" == "$version ($build)" ]] || { echo "::error::$(basename "$bundle") is $has, not $version ($build). In its Info.plist, set CFBundleShortVersionString to \$(MARKETING_VERSION) and CFBundleVersion to \$(CURRENT_PROJECT_VERSION)."; exit 1; }
done
# An unsigned archive has lost its entitlements, and the export signs only what it finds there.
node "$kit/testflight/lane.mjs" entitlements "$out/settings.json" "$out/app.xcarchive/Products/Applications"

cat > "$out/export.plist" <<P
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string><key>teamID</key><string>$team</string>
<key>signingStyle</key><string>automatic</string><key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
P
xcodebuild -exportArchive -quiet -archivePath "$out/app.xcarchive" -exportOptionsPlist "$out/export.plist" -exportPath "$out/export" -allowProvisioningUpdates \
  -authenticationKeyPath "$(key privateKeyPath)" -authenticationKeyID "$(key keyId)" -authenticationKeyIssuerID "$(key issuerId)"
ipa="$(echo "$out"/export/*.ipa)"
unzip -q "$ipa" -d "$out/signed"
app="$(echo "$out"/signed/Payload/*.app)"
codesign --verify --deep --strict "$app"
codesign -dvv "$app" 2>&1 | grep -E '^(Authority|Identifier|TeamIdentifier)=' | tee "$out/signature.txt"
grep -q '^Authority=Apple Distribution: ' "$out/signature.txt" || { echo "::error::The app isn't signed for the App Store."; exit 1; }
[[ "$SEND" == true ]] || { echo "Signed, and nothing was sent." | tee -a "$GITHUB_STEP_SUMMARY"; exit 0; }

entitlements="$(jq -r .entitlements "$out/app.json")"
sent=true
adk xcode run --kind altool-upload --mode apply --platform ios --no-wait --feel-later --package-path "$ipa" ${entitlements:+--entitlements "$entitlements"} --why "$KIT_WHY" \
  --api-key "$(key keyId)" --api-issuer "$(key issuerId)" --p8-file-path "$(key privateKeyPath)" --json > "$out/upload.json" || sent=false
# altool can say the upload succeeded and still fail. What Apple then has is what counts, and the next step waits for it.
if [[ "$sent" == false ]] && { ! grep -q 'UPLOAD SUCCEEDED' "$out/upload.json" || grep -q 'UPLOAD FAILED' "$out/upload.json"; }; then
  jq -r '.error.message // .stderr // .stdout // empty' "$out/upload.json" | sed 's/^/error: /'
  exit 1
fi
