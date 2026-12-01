#!/usr/bin/env bash
# update-release.sh: sync the upstream repo dweb-api into this repo (dweb-proxy-api).
#
# Default is a DRY RUN. Nothing is written unless --apply is given.
# The script never pushes, never fetches (except with --fetch) and never tags
# unless --tag is given (which requires --commit).
set -eu
# pipefail is available in bash; this script is run with bash.
set -o pipefail
# Globbing is disabled globally: exclusion patterns below are matched with case.
set -f
export LC_ALL=C

# ---------------------------------------------------------------------------
# Exclusion list (data). Excluded paths are never copied and never deleted.
#
#  EXCLUDE_DIRS        directories anchored at the repo ROOT (prefix match).
#                      local_gateway/ also covers local_gateway/README.md and
#                      local_gateway/docker-compose.yml.
#  EXCLUDE_ROOT_FILES  files anchored at the repo ROOT only. README.md is root
#                      only on purpose: packages/**/README.md (if any) are
#                      still synced, only the proxy's own root README is kept.
#  EXCLUDE_BASENAMES   matched against the file name at ANY depth (shell glob).
#                      Docker/ignore/release files and AGENTS.md/CLAUDE.md/sbom*
#                      are matched anywhere, so nested copies are also kept out.
# ---------------------------------------------------------------------------
EXCLUDE_DIRS=".github bin container_healthcheck notes certs local_gateway images .agents .git"
EXCLUDE_ROOT_FILES="README.md update-release.sh"
EXCLUDE_BASENAMES="Dockerfile docker-compose.yml .grype.yaml AGENTS.md CLAUDE.md release.yml sbom* .dockerignore .gitignore"

SYNC_PREFIX="chore: sync dweb-api to "

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
P=$SCRIPT_DIR
SRC=${DWEB_API_DIR:-"$SCRIPT_DIR/../dweb-api"}
APPLY=0 COMMIT=0 VERIFY=0 FETCH=0 FORCE=0 TAG=""

usage() {
  cat <<'EOF'
Usage: update-release.sh [options]

Sync tracked files of the upstream dweb-api repo into this repo (dry run by default).

Options:
  --src PATH    upstream checkout (default: $DWEB_API_DIR or ../dweb-api)
  --apply       write the changes (add, modify and delete) into this repo
  --commit      with --apply: stage only the synced paths and commit as
                "chore: sync dweb-api to <short sha> (<tag-or-describe>)"
  --tag vX.Y.Z  with --commit: create this tag after the commit (never pushed)
  --verify      with --apply: npm ci --ignore-scripts, build, npm test
                (runs before --commit; a failure exits non-zero, nothing is committed)
  --fetch       run "git fetch origin" in the upstream repo before the checks
  --force       skip the safety checks (clean tree, branch, not behind origin/main)
  -h, --help    show this help

Excluded (never copied or deleted): see the lists at the top of this script.
Files in this repo that are tracked, not excluded and absent upstream are
deleted on --apply (always listed in the dry run).
Exit codes: 0 ok, 1 error, 2 usage error.
EOF
}

die() { echo "error: $*" >&2; exit 1; }
usage_err() { echo "error: $*" >&2; echo "Try --help." >&2; exit 2; }

while [ $# -gt 0 ]; do
  case $1 in
    -h|--help) usage; exit 0 ;;
    --src) [ $# -ge 2 ] || usage_err "--src needs a path"; SRC=$2; shift ;;
    --apply) APPLY=1 ;;
    --commit) COMMIT=1 ;;
    --tag) [ $# -ge 2 ] || usage_err "--tag needs a version"; TAG=$2; shift ;;
    --verify) VERIFY=1 ;;
    --fetch) FETCH=1 ;;
    --force) FORCE=1 ;;
    *) usage_err "unknown option: $1" ;;
  esac
  shift
done

[ "$COMMIT" -eq 0 ] || [ "$APPLY" -eq 1 ] || usage_err "--commit requires --apply"
[ "$VERIFY" -eq 0 ] || [ "$APPLY" -eq 1 ] || usage_err "--verify requires --apply"
[ -z "$TAG" ] || [ "$COMMIT" -eq 1 ] || usage_err "--tag requires --commit"
if [ -n "$TAG" ]; then
  case $TAG in
    v[0-9]*.[0-9]*.[0-9]*) ;;
    *) usage_err "--tag must look like vX.Y.Z (got '$TAG')" ;;
  esac
fi

[ -d "$SRC" ] || die "upstream directory not found: $SRC (use --src or DWEB_API_DIR)"
A=$(cd "$SRC" && pwd)
git -C "$A" rev-parse --show-toplevel >/dev/null 2>&1 || die "not a git repository: $A"
git -C "$P" rev-parse --show-toplevel >/dev/null 2>&1 || die "not a git repository: $P"
[ "$(git -C "$A" rev-parse --show-toplevel)" = "$A" ] || die "$A is not the root of a git repository"
[ "$(git -C "$P" rev-parse --show-toplevel)" = "$P" ] || die "$P is not the root of a git repository"
[ "$A" != "$P" ] || die "upstream and downstream are the same directory"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/dweb-sync.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

is_excluded() {
  _p=$1
  for _d in $EXCLUDE_DIRS; do
    case $_p in "$_d"/*) return 0 ;; esac
  done
  for _f in $EXCLUDE_ROOT_FILES; do
    [ "$_p" = "$_f" ] && return 0
  done
  _b=${_p##*/}
  for _pat in $EXCLUDE_BASENAMES; do
    case $_b in $_pat) return 0 ;; esac
  done
  return 1
}

filtered_list() { # $1 = repo dir -> sorted, filtered tracked file list on stdout
  git -c core.quotepath=off -C "$1" ls-files | while IFS= read -r f; do
    is_excluded "$f" || printf '%s\n' "$f"
  done | LC_ALL=C sort
}

hash_list() { # $1 = repo dir, $2 = list file -> one blob hash per line
  [ -s "$2" ] || return 0
  (cd "$1" && git hash-object --stdin-paths < "$2") || die "cannot hash files in $1"
}

if [ "$FETCH" -eq 1 ]; then
  echo "Fetching origin in $A ..."
  git -C "$A" fetch origin || die "git fetch failed in $A"
fi

# ---------------------------------------------------------------------------
# Safety checks
# ---------------------------------------------------------------------------
SAFETY_FAILS=""
safety_fail() { SAFETY_FAILS="$SAFETY_FAILS
  - $*"; }

A_STATUS=$(git -C "$A" status --porcelain)
[ -z "$A_STATUS" ] || safety_fail "upstream working tree is not clean ($(printf '%s\n' "$A_STATUS" | wc -l | tr -d ' ') changed paths)"

A_BRANCH=$(git -C "$A" symbolic-ref --short -q HEAD || true)
[ "$A_BRANCH" = "main" ] || safety_fail "upstream is on '${A_BRANCH:-detached HEAD}', expected main"
if git -C "$A" rev-parse -q --verify refs/remotes/origin/main >/dev/null; then
  BEHIND=$(git -C "$A" rev-list --count HEAD..origin/main)
  [ "$BEHIND" -eq 0 ] || safety_fail "upstream main is $BEHIND commit(s) behind origin/main (use --fetch to refresh the ref)"
else
  safety_fail "upstream has no local origin/main ref to compare against"
fi

P_BRANCH=$(git -C "$P" symbolic-ref --short -q HEAD || true)
case $P_BRANCH in
  main|master) safety_fail "downstream is on '$P_BRANCH': create a branch first (git checkout -b chore/sync-dweb-api)" ;;
  "") safety_fail "downstream is on a detached HEAD: check out a branch first" ;;
esac
# Allowed downstream changes: .gitignore edits and this (untracked) script.
P_DIRTY=$(git -C "$P" status --porcelain | grep -v -x -e '.. \.gitignore' -e '?? update-release\.sh' || true)
[ -z "$P_DIRTY" ] || safety_fail "downstream working tree has changes other than .gitignore:
$(printf '%s\n' "$P_DIRTY" | sed 's/^/      /')"

# ---------------------------------------------------------------------------
# Compute the three lists
# ---------------------------------------------------------------------------
# Downstream side: tracked files that still exist in the working tree (so a
# re-run after an uncommitted --apply sees the deletions), plus untracked,
# non-ignored files that upstream also has (so it sees earlier additions).
git -c core.quotepath=off -C "$P" ls-files | while IFS= read -r f; do
  [ -e "$P/$f" ] && ! is_excluded "$f" && printf '%s\n' "$f"
done | sort > "$TMP/p-tracked.txt" || true
git -c core.quotepath=off -C "$P" ls-files --others --exclude-standard | while IFS= read -r f; do
  is_excluded "$f" || printf '%s\n' "$f"
done | sort > "$TMP/p-untracked.txt" || true
filtered_list "$A" > "$TMP/a.txt"
comm -12 "$TMP/a.txt" "$TMP/p-untracked.txt" > "$TMP/p-untracked-in-a.txt"
sort -u "$TMP/p-tracked.txt" "$TMP/p-untracked-in-a.txt" > "$TMP/p.txt"
comm -23 "$TMP/a.txt" "$TMP/p.txt" > "$TMP/add.txt"
comm -13 "$TMP/a.txt" "$TMP/p.txt" > "$TMP/del.txt"
comm -12 "$TMP/a.txt" "$TMP/p.txt" > "$TMP/common.txt"

hash_list "$A" "$TMP/common.txt" > "$TMP/ha.txt"
hash_list "$P" "$TMP/common.txt" > "$TMP/hp.txt"
paste "$TMP/ha.txt" "$TMP/hp.txt" "$TMP/common.txt" |
  awk -F'\t' '$1 != $2 { print $3 }' > "$TMP/mod.txt"
# Note: only content is compared; a pure file-mode change is not detected.

N_ADD=$(wc -l < "$TMP/add.txt" | tr -d ' ')
N_MOD=$(wc -l < "$TMP/mod.txt" | tr -d ' ')
N_DEL=$(wc -l < "$TMP/del.txt" | tr -d ' ')

# package.json / package-lock.json must change together.
cat "$TMP/add.txt" "$TMP/mod.txt" "$TMP/del.txt" > "$TMP/changed.txt"
PKG_CHANGED=$(grep -c -E '(^|/)package\.json$' "$TMP/changed.txt" || true)
LOCK_CHANGED=$(grep -c -E '(^|/)package-lock\.json$' "$TMP/changed.txt" || true)
PKG_ERR=""
if [ "$PKG_CHANGED" -gt 0 ] && [ "$LOCK_CHANGED" -eq 0 ]; then
  PKG_ERR="package.json file(s) would change but package-lock.json would not (npm ci would break)"
elif [ "$PKG_CHANGED" -eq 0 ] && [ "$LOCK_CHANGED" -gt 0 ]; then
  PKG_ERR="package-lock.json would change but no package.json would (npm ci would break)"
fi

# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------
A_SHORT=$(git -C "$A" rev-parse --short HEAD)
A_DESC=$(git -C "$A" describe --tags --exact-match 2>/dev/null || git -C "$A" describe --tags 2>/dev/null || echo "$A_SHORT")

if [ "$APPLY" -eq 1 ]; then echo "Mode: APPLY"; else echo "Mode: DRY RUN (nothing is written; use --apply)"; fi
echo "Upstream:   $A  @ $A_SHORT ($A_DESC)"
echo "Downstream: $P  on ${P_BRANCH:-detached}"
echo

print_list() { # title file
  echo "== $1 ($2 files) =="
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case $1 in
      MODIFY)
        st=$(git diff --no-index --numstat -- "$P/$f" "$A/$f" 2>/dev/null | awk -F'\t' 'NR==1 { if ($1 == "-") print "binary"; else print "+" $1 " -" $2 }' || true)
        printf '  %s  (%s)\n' "$f" "${st:-changed}" ;;
      *) printf '  %s\n' "$f" ;;
    esac
  done < "$3"
  echo
}
print_list "ADD" "$N_ADD" "$TMP/add.txt"
print_list "MODIFY" "$N_MOD" "$TMP/mod.txt"
print_list "DELETE" "$N_DEL" "$TMP/del.txt"
echo "Summary: $N_ADD to add, $N_MOD to modify, $N_DEL to delete"
echo "Modify stats are +lines/-lines going from the current downstream file to the upstream file."
echo

echo "== Safety checks =="
if [ -z "$SAFETY_FAILS" ]; then
  echo "  all passed"
else
  echo "  FAILED:$SAFETY_FAILS"
  [ "$FORCE" -eq 1 ] && echo "  (--force: checks are skipped)"
fi
if [ -n "$PKG_ERR" ]; then
  echo "  CONSISTENCY ERROR: $PKG_ERR"
fi
echo

# Previous sync point
PREV=""
PREV_SUBJ=$(git -C "$P" log --grep='^chore: sync dweb-api to ' -1 --format=%s 2>/dev/null || true)
if [ -n "$PREV_SUBJ" ]; then
  PREV=$(printf '%s\n' "$PREV_SUBJ" | sed -n 's/^chore: sync dweb-api to \([0-9a-fA-F][0-9a-fA-F]*\).*/\1/p')
fi
echo "== Previous sync point =="
PREV_OK=0
if [ -z "$PREV" ]; then
  echo "  no previous sync recorded, first run is a full catch-up"
elif ! git -C "$A" cat-file -e "$PREV^{commit}" 2>/dev/null; then
  echo "  previous sync $PREV is not resolvable in upstream; treating as no previous sync"
else
  PREV_OK=1
  echo "  previous sync: $PREV_SUBJ"
  git -C "$A" log --oneline "$PREV..HEAD" > "$TMP/log.txt"
  N_LOG=$(wc -l < "$TMP/log.txt" | tr -d ' ')
  echo "  upstream commits since then: $N_LOG"
  head -n 15 "$TMP/log.txt" | sed 's/^/    /'
  [ "$N_LOG" -le 15 ] || echo "    ... ($((N_LOG - 15)) more)"
fi
echo

# Warnings about files that are excluded but coupled to the synced content
echo "== Warnings (manual follow-up) =="
WARNED=0
warn() { echo "  WARNING: $*"; WARNED=1; }
if [ "$PREV_OK" -eq 1 ]; then
  git -C "$A" diff --name-only "$PREV" HEAD > "$TMP/up-changed.txt"
  grep -q -x 'Dockerfile' "$TMP/up-changed.txt" && warn "upstream Dockerfile changed since $PREV: update image references/certs in the Dockerfile here by hand"
  grep -q -x 'release.yml' "$TMP/up-changed.txt" && warn "upstream release.yml changed since $PREV: review image/service worker pins"
  grep -q -x 'bin/build.sh' "$TMP/up-changed.txt" && warn "upstream bin/build.sh changed since $PREV: port changes to bin/build.sh here by hand"
  grep -q -x 'bin/list_packages.js' "$TMP/up-changed.txt" && warn "upstream bin/list_packages.js changed since $PREV: port changes to bin/list_packages.js here by hand"
  if grep -q '^bin/' "$TMP/up-changed.txt"; then
    warn "upstream bin/ changed since $PREV: $(grep '^bin/' "$TMP/up-changed.txt" | tr '\n' ' ')"
  fi
else
  echo "  cannot determine upstream changes to Dockerfile, release.yml or bin/ (no previous sync point)"
fi
ws_of() { # package.json path -> workspaces as one line
  node -e 'try{const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify(p.workspaces||null))}catch(e){process.exit(1)}' "$1" 2>/dev/null
}
if command -v node >/dev/null 2>&1; then
  WS_A=$(ws_of "$A/package.json" || echo "?")
  WS_P=$(ws_of "$P/package.json" || echo "?")
  if [ "$WS_A" = "?" ] || [ "$WS_P" = "?" ]; then
    echo "  cannot compare workspaces (package.json unreadable)"
  elif [ "$WS_A" != "$WS_P" ]; then
    warn "root package.json workspaces differ (upstream $WS_A, downstream $WS_P): update bin/list_packages.js and Dockerfile here by hand"
  fi
else
  echo "  cannot compare workspaces (node not available)"
fi
[ "$WARNED" -eq 1 ] || [ "$PREV_OK" -eq 0 ] || echo "  none"
echo

# Suggested tag
echo "== Suggested next tag =="
LAST_TAG=$(git -C "$P" tag --list 'v*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)
if [ -n "$LAST_TAG" ]; then
  _v=${LAST_TAG#v}
  _maj=${_v%%.*}; _rest=${_v#*.}; _min=${_rest%%.*}; _pat=${_rest#*.}
  echo "  v$_maj.$_min.$((_pat + 1))  (patch bump of highest tag $LAST_TAG)"
else
  UP_TAG=$(git -C "$A" describe --tags --exact-match 2>/dev/null || git -C "$A" describe --tags --abbrev=0 2>/dev/null || true)
  if [ -n "$UP_TAG" ]; then
    echo "  $UP_TAG  (no v* tags here; follow upstream's current tag)"
  else
    echo "  none"
  fi
fi
echo

if [ "$APPLY" -eq 0 ]; then
  [ -z "$PKG_ERR" ] || [ "$FORCE" -eq 1 ] || { echo "Dry run found a problem: $PKG_ERR" >&2; exit 1; }
  echo "Dry run only. Re-run with --apply to write these changes."
  exit 0
fi

# ---------------------------------------------------------------------------
# Apply
# ---------------------------------------------------------------------------
if [ "$FORCE" -eq 0 ]; then
  [ -z "$SAFETY_FAILS" ] || die "safety checks failed, nothing was changed (use --force to override)"
  [ -z "$PKG_ERR" ] || die "$PKG_ERR; nothing was changed"
fi

echo "Applying ..."
cat "$TMP/add.txt" "$TMP/mod.txt" | while IFS= read -r f; do
  [ -n "$f" ] || continue
  mkdir -p "$(dirname "$P/$f")"
  cp -p "$A/$f" "$P/$f"
done
while IFS= read -r f; do
  [ -n "$f" ] || continue
  rm -f "$P/$f"
  d=$(dirname "$f")
  while [ "$d" != "." ] && [ "$d" != "/" ]; do
    rmdir "$P/$d" 2>/dev/null || break
    d=$(dirname "$d")
  done
done < "$TMP/del.txt"
echo "  done: $N_ADD added, $N_MOD modified, $N_DEL deleted"

if [ "$VERIFY" -eq 1 ]; then
  echo "Verifying (npm ci, build, test) ..."
  (
    cd "$P"
    npm ci --ignore-scripts
    if ! npm run build-all; then
      echo "build-all failed; falling back to: npm run build --workspaces --if-present" >&2
      npm run build --workspaces --if-present
    fi
    npm test
  ) || { echo "VERIFY FAILED: the sync was applied but not committed" >&2; exit 1; }
  echo "  verify passed"
fi

if [ "$COMMIT" -eq 1 ]; then
  if [ ! -s "$TMP/changed.txt" ]; then
    echo "Nothing changed, no commit created."
  else
    MSG="$SYNC_PREFIX$A_SHORT ($A_DESC)"
    # Pathspec list is NUL separated so unusual file names are safe.
    tr '\n' '\0' < "$TMP/changed.txt" > "$TMP/changed.nul"
    git -C "$P" add -f -A --pathspec-from-file="$TMP/changed.nul" --pathspec-file-nul
    git -C "$P" commit -q --only -m "$MSG" --pathspec-from-file="$TMP/changed.nul" --pathspec-file-nul
    echo "Committed: $MSG"
    if [ -n "$TAG" ]; then
      git -C "$P" tag "$TAG"
      echo "Created tag $TAG"
    fi
    echo
    echo "Nothing was pushed. To publish:"
    echo "  git -C \"$P\" push origin \"$P_BRANCH\""
    [ -z "$TAG" ] || echo "  git -C \"$P\" push origin \"$TAG\""
  fi
else
  echo "Changes are in the working tree, not committed (use --commit, or review with git status)."
fi
