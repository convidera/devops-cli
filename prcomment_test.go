package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"
)

// fakeCurl stands in for curl: listing the comments returns none, a create or update copies the body file it was given.
const fakeCurl = `#!/usr/bin/env bash
set -euo pipefail
data=""
for arg in "$@"; do
    case "$arg" in @*) data="${arg#@}" ;; esac
done
if [ -n "$data" ]; then
    cp "$data" "${OUT_DIR}/body.json"
else
    echo "[]"
fi
`

func runPRComment(t *testing.T, markdown string) (string, error) {
	t.Helper()
	for _, tool := range []string{"bash", "jq"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not installed", tool)
		}
	}
	dir := t.TempDir()
	out := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "curl"), []byte(fakeCurl), 0o755); err != nil {
		t.Fatal(err)
	}
	md := filepath.Join(dir, "comment.md")
	if err := os.WriteFile(md, []byte(markdown), 0o644); err != nil {
		t.Fatal(err)
	}
	_, thisFile, _, _ := runtime.Caller(0)
	script := filepath.Join(filepath.Dir(thisFile), ".github", "actions", "pr-comment", "pr-comment.sh")
	cmd := exec.Command("bash", script, "docker-scout", md)
	cmd.Env = append(os.Environ(),
		"PATH="+dir+string(os.PathListSeparator)+os.Getenv("PATH"),
		"OUT_DIR="+out,
		"GH_TOKEN=token", "PR_NUMBER=7", "GITHUB_REPOSITORY=owner/repo",
		"GITHUB_SERVER_URL=https://github.com", "GITHUB_RUN_ID=123",
	)
	if combined, err := cmd.CombinedOutput(); err != nil {
		return "", &commandError{err: err, output: string(combined)}
	}
	raw, err := os.ReadFile(filepath.Join(out, "body.json"))
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		Body string `json:"body"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("the body file is not JSON: %v", err)
	}
	return payload.Body, nil
}

type commandError struct {
	err    error
	output string
}

func (e *commandError) Error() string { return e.err.Error() + ": " + e.output }

func TestPRCommentKeepsAShortBody(t *testing.T) {
	body, err := runPRComment(t, "## Scan\n\nNothing found.\n")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(body, "## Scan\n\nNothing found.\n") || !strings.HasSuffix(body, "<!-- thollander/actions-comment-pull-request \"docker-scout\" -->") {
		t.Fatalf("unexpected body %q", body)
	}
	if strings.Contains(body, "was cut") {
		t.Fatal("a short body must not be cut")
	}
}

func TestPRCommentCutsALargeBodyAndStillPostsIt(t *testing.T) {
	var md strings.Builder
	md.WriteString("## Scan\n\n")
	for i := 0; i < 3; i++ {
		md.WriteString("<details><summary>image</summary>\n\n")
		for j := 0; j < 4000; j++ {
			md.WriteString("- [`CVE-2026-0001`](https://scout.docker.com/v/CVE-2026-0001) high in `libfoo 1.2.3`, layer `Dockerfile:12`\n")
		}
		md.WriteString("\n</details>\n\n")
	}
	if md.Len() < 400000 {
		t.Fatalf("the test input is too small: %d bytes", md.Len())
	}
	body, err := runPRComment(t, md.String())
	if err != nil {
		t.Fatalf("a large body must be posted, not fail: %v", err)
	}
	if n := utf8.RuneCountInString(body); n > 65536 {
		t.Fatalf("the body has %d characters, GitHub accepts 65536", n)
	}
	if !strings.Contains(body, "was cut") || !strings.Contains(body, "/actions/runs/123") {
		t.Fatal("the body must say it was cut and link to the run")
	}
	if strings.Count(body, "<details>") != strings.Count(body, "</details>") {
		t.Fatalf("unbalanced details: %d open, %d closed", strings.Count(body, "<details>"), strings.Count(body, "</details>"))
	}
	if !strings.HasSuffix(body, "<!-- thollander/actions-comment-pull-request \"docker-scout\" -->") {
		t.Fatal("the marker must stay at the end")
	}
}
