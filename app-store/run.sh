#!/usr/bin/env bash
# The App Store action's one step (action.yml). Needs git, gh, jq and node, which GitHub's runners have.
# Anything that stops a release becomes one open issue labelled app-review, so it reaches the app's agents as work:
# a rejection holds releases until its issue closes, and any other failure is retried and its issue closes by itself.
# A review that takes much longer than normal gets one issue labelled long-review, which holds nothing.
set -euo pipefail
umask 077

WHY="This app sends every green build to the App Store once Apple has approved it once."
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
for name in ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_BASE64; do
  [[ -n "${!name:-}" ]] || { echo "::error::$name is empty: pass the App Store Connect key to this action."; exit 1; }
done
printf '%s' "$ASC_KEY_BASE64" | base64 --decode > "$dir/key.p8"
jq -n --arg key "$ASC_KEY_ID" --arg issuer "$ASC_ISSUER_ID" --arg path "$dir/key.p8" \
  '{keyId: $key, issuerId: $issuer, privateKeyPath: $path}' > "$dir/config.json"

# shellcheck disable=SC2206 # KIT is "node <path>"
kit=($KIT)
page=()
[[ -z "${SCREENSHOTS:-}" ]] || page=(--screenshots "$SCREENSHOTS")
if [[ "${PREVIEW:-false}" == true ]]; then
  for platform in $PLATFORMS; do
    said="$("${kit[@]}" store preview-listing --bundle-id "$BUNDLE_ID" --platform "$platform" --listing "$LISTING" ${page[@]+"${page[@]}"} --config "$dir/config.json")"
    echo "$platform: $said" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
  done
  exit 0
fi
[[ "${WHOLE_LISTING:-false}" != true ]] || page+=(--whole-listing)

# tagged [GIT-TAG-FLAG...]: the build numbers tagged on main, with commas between.
tagged() {
  git tag --merged "$MAIN" "$@" --list "$BUILD_TAGS*" | while IFS= read -r tag; do
    if [[ "${tag#"$BUILD_TAGS"}" =~ ^[0-9.]+$ ]]; then echo "${tag#"$BUILD_TAGS"}"; fi
  done | paste -sd, -
}
# A checkout without the history has none of the tags, which would look like an app with no build fit for the public.
[[ "$(git rev-parse --is-shallow-repository)" == false ]] || { echo "::error::Check out with fetch-depth: 0. The tags that say which builds may go public are in the history."; exit 1; }
all_builds="$(tagged)"
listing_file=""
[[ ! -f "$LISTING" ]] || listing_file="$LISTING"
# The listing as each build's own commit has it: main's may already describe fixes that only the next build has. A listing
# made by the workflow is in no commit, so it is used as it is.
own_listings="$dir/listings"
manifests="$dir/manifests"
mkdir "$own_listings" "$manifests"
for build in ${all_builds//,/ }; do
  git show "$BUILD_TAGS$build:./$LISTING" > "$own_listings/$build.json" 2> /dev/null || rm -f "$own_listings/$build.json"
  git -c core.quotePath=false ls-tree -r --full-tree --name-only "$BUILD_TAGS$build" | { grep '\.xcprivacy$' || true; } | while IFS= read -r path; do
    git show "$BUILD_TAGS$build:$path"
  done > "$manifests/$build.xcprivacy"
done
# 0 is no build's number: with no tag, the kit still sees to a version already with Apple, and sends nothing.
all_builds="${all_builds:-0}"

release() { # release PLATFORM BUILDS [FLAG...]
  "${kit[@]}" store release --bundle-id "$BUNDLE_ID" --platform "$1" --builds "$2" --why "$WHY" --config "$dir/config.json" \
    ${listing_file:+--listing "$listing_file"} ${page[@]+"${page[@]}"} --privacy-manifests "$manifests" "${@:3}" --json
}
field() { jq -r ".result.$1 // \"\"" <<< "$answer"; }
# The commit that closed an issue, nothing when it was closed by hand, or "unknown" when GitHub won't say which commit.
closing_commit() { # closing_commit NUMBER
  # shellcheck disable=SC2016 # GraphQL's variables, not the shell's
  gh api graphql -F owner="${GITHUB_REPOSITORY%/*}" -F name="${GITHUB_REPOSITORY#*/}" -F number="$1" -f query='
    query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) {
      timelineItems(itemTypes: CLOSED_EVENT, last: 1) { nodes { ... on ClosedEvent { closer {
        ... on Commit { oid } ... on PullRequest { mergeCommit { oid } } } } } } } } }' \
    --jq '.data.repository.issue.timelineItems.nodes[0].closer | if . == null then empty else .oid // .mergeCommit.oid // "unknown" end'
}
open_issue() { # open_issue TITLE BODY
  gh label create app-review -R "$GITHUB_REPOSITORY" --force --color d93f0b --description "Something stopped an App Store release"
  gh label create resubmitted -R "$GITHUB_REPOSITORY" --force --color c2e0c6 --description "This rejection was answered and sent again"
  gh issue create -R "$GITHUB_REPOSITORY" --label app-review --title "$1" --body "$2"
}

issues="$(gh issue list -R "$GITHUB_REPOSITORY" --label app-review --state all --limit 200 --json number,state,title,body,closedAt,labels)"
# Telling an agent about a long review never holds up a release, so a problem with it is only a warning.
not_told="::warning::GitHub refused something about the long-review issues. The next run tries again."
long_reviews="$(gh issue list -R "$GITHUB_REPOSITORY" --label long-review --state all --limit 200 --json number,state,body)" || { long_reviews=""; echo "$not_told"; }
for platform in $PLATFORMS; do
  stuck="App Store release is stuck ($platform)"
  stuck_number="$(jq -r --arg title "$stuck" 'map(select(.title == $title and .state == "OPEN")) | first // empty | .number' <<< "$issues")"
  # The rejection this platform still has to answer. Once its answer is sent, the issue is labelled resubmitted, so it
  # never answers a second rejection.
  marker="<!-- app-review $platform -->"
  issue="$(jq -c --arg marker "$marker" 'map(select((.body | contains($marker)) and all(.labels[]; .name != "resubmitted"))) | first // empty' <<< "$issues")"
  # Words corrected on main may be the answer, so a resend that stopped half way must not go on with the build's own.
  own=(--build-listings "$own_listings")
  [[ "$(jq -r .state <<< "${issue:-null}")" != CLOSED ]] || own=()
  ok=true
  answer="$(release "$platform" "$all_builds" ${own[@]+"${own[@]}"})" || ok=false

  # A first version's resend that stopped half way is no longer rejected to Apple, so its closed issue says to go on.
  first=""
  [[ "$ok" == false || "$(field state)" != not-approved-yet || "$(jq -r .state <<< "${issue:-null}")" != CLOSED ]] || first=--first
  if [[ "$ok" == true && ("$(field state)" == rejected || -n "$first") ]]; then
    if [[ -z "$issue" ]]; then
      privacy="$(jq -r '.result.privacyToCheck // empty | "

   Then check the privacy answers yourself. Until a first version is live, the kit cannot compare them with what the app collects, so closing this issue sends a build even if they fall short. In App Store Connect, under App Privacy, publish answers that cover everything in the .xcprivacy files of the build that will be sent." + if length > 0 then " The newest build now declares: \(join(", "))." else "" end' <<< "$answer")"
      open_issue "App Review rejected $platform $(field version)" "$marker
App Review rejected this version. App Store releases wait until this issue is closed; TestFlight carries on.

1. Read the reason in App Store Connect, under App Review. Apple's API doesn't give it: [how to read it](https://github.com/ourostack/apple-distribution-kit/blob/main/docs/manual.md#reading-app-reviews-reason).
2. Fix it, in the app or in its listing file, or reply to Apple there if that is all it needs. Correct the description and the age rating in the listing file: what it has replaces App Store Connect's.$privacy
3. Close this issue, in one of two ways:
   - Put \"Fixes #\" and this issue's number in the pull request with the fix. The first TestFlight build that contains it is sent.
   - Close it by hand, and the newest build is sent within the hour. Do this when the fix is already on TestFlight, or needs no new build. If this app takes its listing file from the build's own commit, a listing fix needs a new build, so use the first way."
    elif [[ "$(jq -r .state <<< "$issue")" == CLOSED ]]; then
      fix="$(closing_commit "$(jq -r .number <<< "$issue")")"
      fixed_builds="$all_builds"
      if [[ -n "$fix" ]]; then
        # 0 is no build's number: with no fixed build yet, or a commit this clone doesn't have, the kit says it waits.
        fixed_builds=0
        if git cat-file -e "$fix^{commit}" 2> /dev/null; then fixed_builds="$(tagged --contains "$fix")"; fi
        echo "Only a build that contains $fix is sent. To send the newest build instead, reopen the issue and close it by hand."
      fi
      # Main's listing here: correcting it may be the whole answer to a rejection.
      answer="$(release "$platform" "${fixed_builds:-0}" ${first:+"$first"} --rejection-handled)" || ok=false
    fi
  fi
  if [[ -n "$issue" && "$ok" == true && ! "$(field state)" =~ ^(rejected|needs-build|held)$ ]]; then
    number="$(jq -r .number <<< "$issue")"
    gh issue edit "$number" -R "$GITHUB_REPOSITORY" --add-label resubmitted
    [[ "$(jq -r .state <<< "$issue")" == CLOSED ]] || gh issue close "$number" -R "$GITHUB_REPOSITORY" --comment "This version is no longer rejected: $(field summary)"
  fi

  if [[ "$ok" == true && -n "$long_reviews" && -z "$(field reviewNotChecked)" ]]; then
    # One issue for each time a version is sent, open or closed, so nobody hears about the same review twice.
    long=""
    [[ -z "$(field longReview.version)" ]] || long="<!-- long-review $platform $(field longReview.version) $(field longReview.submitted) -->"
    over="$(jq -r --arg platform "<!-- long-review $platform " --arg long "$long" \
      'map(select(.state == "OPEN" and (.body | contains($platform)) and ($long == "" or (.body | contains($long) | not)))) | first // empty | .number' <<< "$long_reviews")"
    [[ -z "$over" ]] || gh issue close "$over" -R "$GITHUB_REPOSITORY" --comment "That review is over: $(field summary)" || echo "$not_told"
    if [[ -n "$long" ]] && ! jq -e --arg long "$long" 'any(.[]; .body | contains($long))' <<< "$long_reviews" > /dev/null; then
      behind="No newer build waits behind it."
      [[ -z "$(field longReview.waiting)" ]] || behind="Build $(field longReview.waiting) waits behind it. The newest build goes out by itself once this version is live."
      gh label create long-review -R "$GITHUB_REPOSITORY" --force --color fbca04 --description "App Review is taking much longer than normal. It holds no releases" &&
      gh issue create -R "$GITHUB_REPOSITORY" --label long-review --title "App Review is taking much longer than normal with $platform $(field longReview.version)" --body "$long
$platform $(field longReview.version) was sent to App Review at $(field longReview.submitted), $(field longReview.waited) before this issue was opened. $(field longReview.normal)

$behind

Nobody has checked yet whether Apple has written: its API doesn't say.

1. Read Apple's messages about this version: [how to read them](https://github.com/ourostack/apple-distribution-kit/blob/main/docs/manual.md#reading-app-reviews-reason). The submission ID is $(field longReview.submission).
2. If Apple asked for something, get the answer ready. Sending it, or writing to Apple at all, needs the account owner's yes first.
3. If Apple wrote nothing, leave the version alone. Taking it back sends it to the end of Apple's queue.
4. Say here what you found, without copying Apple's messages if this repository is public, and close this issue once there is nothing left to do.

This issue holds no releases. It closes by itself when the review is over, and there won't be another one about this review." || echo "$not_told"
    fi
  fi

  if [[ "$ok" == true && "$(field state)" != needs-build ]]; then
    # Notes that reach nobody are a mistake someone wants to hear about, so say it where the run's page shows it.
    echo "$platform: $(field summary)" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
    [[ -z "$(field 'plainWhatsNew[0]')$(field 'takenOut[0]')$(field notGivenToTesters)$(field 'picturesLeftAlone[0]')$(field reviewNotChecked)" ]] || echo "::warning::$platform: $(field summary)"
    [[ -z "$stuck_number" ]] || gh issue close "$stuck_number" -R "$GITHUB_REPOSITORY" --comment "It works again: $(field summary)"
    continue
  fi
  problem="$(jq -r '.error.message // .error.problem // .result.summary // empty' <<< "$answer" 2> /dev/null || true)"
  problem="${problem:-The kit failed without a message; see the run.}"
  echo "::warning::$platform: ${problem//$'\n'/ }"
  body="The newest TestFlight build could not be sent to App Review:

> $problem

[The run](${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/${GITHUB_RUN_ID:-}). It tries again every hour, and this issue closes by itself once it works."
  # The reason can change from one hour to the next, so an open issue always gives today's.
  if [[ -n "$stuck_number" ]]; then gh issue edit "$stuck_number" -R "$GITHUB_REPOSITORY" --body "$body"; else open_issue "$stuck" "$body"; fi
done
