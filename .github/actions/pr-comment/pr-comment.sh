#!/usr/bin/env bash
# One pull request comment per tag, created or updated in place, or deleted (replaces thollander/actions-comment-pull-request,
# a Node 20 action). Keeps the marker of that action, so comments it wrote earlier are found and updated.
#   usage: pr-comment.sh <tag> <markdown file>   create or update
#          pr-comment.sh <tag> --delete          delete when present
# Used by the action next to it (action.yml). Needs GH_TOKEN, PR_NUMBER and GITHUB_REPOSITORY in the environment.
set -euo pipefail

tag="${1:?tag}"
what="${2:?markdown file or --delete}"
marker="<!-- thollander/actions-comment-pull-request \"${tag}\" -->"
api="${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY:?}/issues"

# curl and jq only: the self-hosted runners have no gh
call() { curl -fsS -H "Authorization: Bearer ${GH_TOKEN:?}" -H "Accept: application/vnd.github+json" "$@"; }

id=""
page=1
while [ -z "$id" ]; do
    comments="$(call "${api}/${PR_NUMBER:?}/comments?per_page=100&page=${page}")"
    [ "$(jq length <<< "$comments")" -gt 0 ] || break
    id="$(jq -r --arg marker "$marker" '[.[] | select(.body | contains($marker)) | .id] | first // empty' <<< "$comments")"
    page=$((page + 1))
done

if [ "$what" = "--delete" ]; then
    [ -z "$id" ] || call -X DELETE "${api}/comments/${id}" > /dev/null
    exit 0
fi

# GitHub rejects a comment of more than 65536 characters. A longer text is cut at a line, open <details> blocks are closed and a
# note says where the rest is. The body goes to curl from a file: as an argument it fails with "Argument list too long" above
# about 128 KiB (the kernel limit for one argument), which a large report reaches.
run_link=""
if [ -n "${GITHUB_RUN_ID:-}" ]; then
    run_link="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
fi
body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT
jq -Rs --arg marker "$marker" --arg run_link "$run_link" --argjson limit 65000 '
    def count_of($re): [match($re; "g")] | length;
    (if $run_link == "" then "_The text is longer than a comment can hold and was cut._"
     else "_The text is longer than a comment can hold and was cut. The rest is in the [run](" + $run_link + ")._" end) as $note
    | def cut($max):
        if length <= $max then .
        else (.[0:$max - 400] | sub("\n[^\n]*$"; "")) as $head
            | $head
              + ([range(0; ($head | count_of("<details>")) - ($head | count_of("</details>")))] | map("\n</details>") | join(""))
              + "\n\n" + $note
        end;
    {body: (cut($limit - ($marker | length) - 1) + "\n" + $marker)}' "$what" > "$body_file"

if [ -n "$id" ]; then
    call -X PATCH -H "Content-Type: application/json" --data-binary "@${body_file}" "${api}/comments/${id}" > /dev/null
else
    call -X POST -H "Content-Type: application/json" --data-binary "@${body_file}" "${api}/${PR_NUMBER}/comments" > /dev/null
fi
