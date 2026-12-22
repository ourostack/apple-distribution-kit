#!/usr/bin/env bash
# The App Store action's one step (action.yml). Needs gh, jq and node, which GitHub's runners have.
# Anything that stops a release becomes one open issue labelled app-review, so it reaches the app's agents as work:
# a rejection holds releases until its issue closes, and any other failure is retried and its issue closes by itself.
set -euo pipefail
umask 077

WHY="Ari, 2026-12-22: 'keep the fixes flowing thru to app store'. Every green build goes to App Review once the app has been approved."
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
for name in ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_BASE64; do
  [[ -n "${!name:-}" ]] || { echo "::error::$name is empty: pass the App Store Connect key to this action."; exit 1; }
done
printf '%s' "$ASC_KEY_BASE64" | base64 --decode > "$dir/key.p8"
jq -n --arg key "$ASC_KEY_ID" --arg issuer "$ASC_ISSUER_ID" --arg path "$dir/key.p8" \
  '{keyId: $key, issuerId: $issuer, privateKeyPath: $path}' > "$dir/config.json"

say() { echo "$*" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
issues() { gh issue list -R "$GITHUB_REPOSITORY" --label app-review --state all --limit 200 --json number,state,title,body; }
open_issue() { # open_issue TITLE BODY
  gh label create app-review -R "$GITHUB_REPOSITORY" --color d93f0b --description "Something stopped an App Store release" 2>/dev/null || true
  gh issue create -R "$GITHUB_REPOSITORY" --label app-review --title "$1" --body "$2"
}

# shellcheck disable=SC2206 # KIT is "node <path>"
kit=($KIT)
whats_new="$(jq -r '.version.whatsNew // empty | if type == "array" then join("\n") else . end' "${LISTING:-}" 2>/dev/null || true)"
release() { # release PLATFORM [FLAG]
  "${kit[@]}" store release --bundle-id "$BUNDLE_ID" --platform "$1" --why "$WHY" --config "$dir/config.json" \
    ${whats_new:+--whats-new "$whats_new"} ${2:+"$2"} --json
}

for platform in $PLATFORMS; do
  stuck="App Store release is stuck ($platform)"
  ok=true
  answer="$(release "$platform")" || ok=false
  if [[ "$ok" == true && "$(jq -r .result.state <<< "$answer")" == rejected ]]; then
    marker="<!-- app-review $platform $(jq -r '.result | "\(.version) \(.submittedDate // "")"' <<< "$answer") -->"
    found="$(issues | jq -r --arg marker "$marker" 'map(select(.body | contains($marker))) | first // empty | .state')"
    case "$found" in
      CLOSED) answer="$(release "$platform" --rejection-handled)" || ok=false ;;
      "") open_issue "App Review rejected $platform $(jq -r .result.version <<< "$answer")" "$marker
App Review rejected this version. Releases to the App Store wait until this issue is closed; TestFlight carries on.

1. Read the reason in App Store Connect, under App Review. Apple's API doesn't give it: [how to read it](https://github.com/ourostack/apple-distribution-kit/blob/main/docs/manual.md#reading-app-reviews-reason).
2. Fix it, in the app or in its listing. If only a reply to Apple is needed, reply there.
3. Close this issue, for example with \"Fixes #\" in the pull request. The next run submits the newest build again." ;;
    esac
  fi

  if [[ "$ok" == false ]]; then
    problem="$(jq -r '.error.message // .error.problem // empty' <<< "$answer" 2>/dev/null || true)"
    echo "::warning::$platform: ${problem:-the kit failed; see the log above}"
    [[ -n "$(issues | jq -r --arg title "$stuck" '.[] | select(.title == $title and .state == "OPEN") | .number')" ]] ||
      open_issue "$stuck" "The newest TestFlight build could not be sent to App Review:

> ${problem:-The kit failed without a message; see the run.}

[The run](${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/${GITHUB_RUN_ID:-}). It tries again every hour, and this issue closes by itself once it works."
    continue
  fi
  say "$platform: $(jq -r .result.summary <<< "$answer")"
  for number in $(issues | jq -r --arg title "$stuck" '.[] | select(.title == $title and .state == "OPEN") | .number'); do
    gh issue close "$number" -R "$GITHUB_REPOSITORY" --comment "It works again: $(jq -r .result.summary <<< "$answer")"
  done

  # Once more, with a fresh version number. A failed or running build is left alone, so this can't loop.
  if [[ "$(jq -r .result.state <<< "$answer")" == needs-build ]]; then
    last="$(gh run list -R "$GITHUB_REPOSITORY" --workflow "$TESTFLIGHT_WORKFLOW" --limit 1 --json status,conclusion --jq '.[0] | "\(.status) \(.conclusion)"')"
    if [[ "$last" == "completed success" ]]; then
      gh workflow run "$TESTFLIGHT_WORKFLOW" -R "$GITHUB_REPOSITORY" && say "$platform: started a new TestFlight build."
    else
      say "$platform: the last TestFlight run is \"$last\", so no new one was started."
    fi
  fi
done
