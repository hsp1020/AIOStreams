#!/usr/bin/env bash
# Run once as the existing VPS Docker user, not as root.
set -euo pipefail
umask 077
repo=hsp1020/AIOStreams
build=aiostreams-fork-docker.yml
workflow=aiostreams-vps-deploy.yml
host="${1:?Usage: bash setup-vps-aiostreams-autodeploy.sh <SSH host> [port]}"
port="${2:-$(awk '{print $4}' <<< "${SSH_CONNECTION:-}")}"
port="${port:-22}"
user="$(id -un)"
[[ "$(id -u)" != 0 ]] || { echo "Run as the normal VPS Docker user (not sudo)."; exit 1; }
[[ "$host" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ && "$user" =~ ^[a-z_][a-z0-9_-]*$ && "$port" =~ ^[0-9]{1,5}$ ]]
(( 10#$port >= 1 && 10#$port <= 65535 ))
for cmd in gh docker ssh-keygen curl python3 sudo; do
    command -v "$cmd" >/dev/null || { echo "Missing $cmd"; exit 1; }
done
[[ "$(docker info --format '{{.Architecture}}')" =~ ^(aarch64|arm64)$ ]] || { echo "Expected ARM64 VPS."; exit 1; }
for name in aiostreams aiostreams2; do
    [[ "$(docker container inspect -f '{{.State.Running}}' "$name")" == true ]] || { echo "$name is not running."; exit 1; }
    image="$(docker container inspect -f '{{.Config.Image}}' "$name")"
    [[ "$image" == ghcr.io/viren070/aiostreams:* || "$image" == ghcr.io/hsp1020/aiostreams:* ]] || { echo "Unexpected $name image."; exit 1; }
done
for url in https://hspao.duckdns.org/stremio/configure https://hspao2.duckdns.org/stremio/configure; do
    status="$(curl -sS --max-time 8 -o /dev/null -w '%{http_code}' "$url")"
    [[ "$status" =~ ^[23][0-9]{2}$ || "$status" == 401 || "$status" == 403 ]] || { echo "$url is not reachable."; exit 1; }
done
if ! gh auth status --hostname github.com >/dev/null 2>&1; then
    gh auth login --hostname github.com --git-protocol https --web
fi
[[ "$(gh api "repos/$repo" --jq '.permissions.admin')" == true ]] || { echo "GitHub CLI must be authenticated as the repository administrator."; exit 1; }
gh workflow view "$build" --repo "$repo" >/dev/null
gh workflow view "$workflow" --repo "$repo" >/dev/null
set_auto_deploy() {
    local value="$1" name=AIOSTREAMS_AUTO_DEPLOY
    local endpoint="repos/$repo/actions/variables"
    if gh api "$endpoint/$name" >/dev/null 2>&1; then
        gh api --method PATCH "$endpoint/$name" -f name="$name" -f value="$value" >/dev/null
    else
        gh api --method POST "$endpoint" -f name="$name" -f value="$value" >/dev/null
    fi
    [[ "$(gh api "$endpoint/$name" --jq '.value')" == "$value" ]]
}
set_auto_deploy false
# Wait for the first successful fork image. If no build is queued, start one.
endpoint="repos/$repo/actions/workflows/$build/runs?branch=main&per_page=5"
revision="$(gh api "repos/$repo/actions/workflows/$build/runs?branch=main&status=success&per_page=1" --jq '.workflow_runs[0].head_sha // empty')"
if [[ ! "$revision" =~ ^[0-9a-f]{40}$ ]]; then
    active="$(gh api "$endpoint" --jq '[.workflow_runs[] | select(.status != "completed")] | length')"
    if [[ "$active" == 0 ]]; then gh workflow run "$build" --repo "$repo" --ref main; fi
    echo "Waiting for the first published ARM64 image..."
    for _ in {1..240}; do
        revision="$(gh api "repos/$repo/actions/workflows/$build/runs?branch=main&status=success&per_page=1" --jq '.workflow_runs[0].head_sha // empty')"
        [[ "$revision" =~ ^[0-9a-f]{40}$ ]] && break
        sleep 15
    done
fi
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || { echo "No successful Docker image. Existing containers and cron unchanged."; exit 1; }
if ! docker pull "ghcr.io/hsp1020/aiostreams:sha-$revision" >/dev/null 2>&1; then
    echo "Fork image is not pullable. Check GHCR package visibility or authenticate Docker with a read:packages token; cron unchanged."
    exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
ssh-keygen -q -t ed25519 -N '' -C aiostreams-github-actions-deploy -f "$tmp/key"
hostkey="$(awk '{print $1" "$2}' /etc/ssh/ssh_host_ed25519_key.pub)"
[[ "$hostkey" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+$ ]]
known_host="$host"
if (( 10#$port != 22 )); then known_host="[$host]:$port"; fi
printf '%s %s\n' "$known_host" "$hostkey" > "$tmp/known_hosts"
gh api "repos/$repo/contents/scripts/aiostreams-vps-deploy.py?ref=main" --jq '.content' | base64 -d > "$tmp/forced-command"
python3 -m py_compile "$tmp/forced-command"
sudo install -d -m 0755 /usr/local/libexec
sudo install -o root -g root -m 0755 "$tmp/forced-command" /usr/local/libexec/aiostreams-ci-deploy

# A dedicated restricted key, not the user's existing login key.
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
keys="$HOME/.ssh/authorized_keys"
[[ ! -L "$keys" ]] || { echo "authorized_keys symlink; configure manually."; exit 1; }
new_keys="$(mktemp "$HOME/.ssh/authorized_keys.aiostreams.XXXXXX")"
if [[ -f "$keys" ]]; then
    awk '$NF != "aiostreams-github-actions-deploy"' "$keys" > "$new_keys"
fi
printf 'restrict,command="/usr/local/libexec/aiostreams-ci-deploy" %s\n' "$(cat "$tmp/key.pub")" >> "$new_keys"
chmod 600 "$new_keys"
mv "$new_keys" "$keys"
printf '%s' "$host" | gh secret set AIOSTREAMS_DEPLOY_HOST --repo "$repo"
printf '%s' "$port" | gh secret set AIOSTREAMS_DEPLOY_PORT --repo "$repo"
printf '%s' "$user" | gh secret set AIOSTREAMS_DEPLOY_USER --repo "$repo"
gh secret set AIOSTREAMS_DEPLOY_KEY --repo "$repo" < "$tmp/key"
gh secret set AIOSTREAMS_DEPLOY_KNOWN_HOST --repo "$repo" < "$tmp/known_hosts"
rm -f "$tmp/key"

echo "Restricted deploy key installed. Verifying both containers using GitHub Actions..."
verification="setup-$(date +%s)-$$"
gh workflow run "$workflow" --repo "$repo" --ref main -f verification="$verification"
run_id=""
for _ in {1..20}; do
    run_id="$(gh api "repos/$repo/actions/workflows/$workflow/runs?event=workflow_dispatch&branch=main&per_page=20" --jq ".workflow_runs[] | select(.display_title == \"VPS deployment $verification\") | .id" | head -n1)"
    [[ -z "$run_id" ]] || break
    sleep 3
done
[[ -n "$run_id" ]] || { echo "Could not locate setup verification. Auto-deploy disabled; cron unchanged."; exit 1; }
echo "Verification: https://github.com/$repo/actions/runs/$run_id"
conclusion=""
for _ in {1..360}; do
    conclusion="$(gh api "repos/$repo/actions/runs/$run_id" --jq '.conclusion // empty')"
    [[ -z "$conclusion" ]] || break
    sleep 5
done
[[ "$conclusion" == success ]] || { echo "Verification failed or timed out; cron unchanged; auto-deploy disabled."; exit 1; }
[[ "$(gh api "repos/$repo/actions/runs/$run_id/jobs" --jq '.jobs[] | select(.name=="deploy") | .conclusion')" == success ]] || { echo "SSH deployment was not verified."; exit 1; }
set_auto_deploy true

# Remove only the AIOStreams targets from the known one-shot Watchtower line,
# and never leave an invocation with zero explicit targets (would update all).
python3 - <<'PY'
import pathlib, re, shlex, subprocess, time
old = subprocess.run(["crontab", "-l"], text=True, capture_output=True)
if old.returncode:
    print("Could not read crontab; no cron changes.")
    raise SystemExit(0)
lines = old.stdout.splitlines(keepends=True)
updated = []
changed = 0
targets = {"aiostreams", "aiostreams2"}
for line in lines:
    if line.lstrip().startswith("#") or "containrrr/watchtower:latest" not in line or "--run-once" not in line:
        updated.append(line)
        continue
    tail = line.split("containrrr/watchtower:latest", 1)[1]
    try:
        tokens = shlex.split(tail)
    except ValueError:
        updated.append(line)
        continue
    index = 0
    while index < len(tokens) and tokens[index].startswith("--"):
        option = tokens[index]
        if option == "--stop-timeout" and index + 1 < len(tokens):
            index += 2
        elif option in {"--cleanup", "--run-once", "--no-pull", "--label-enable"} or option.startswith("--stop-timeout="):
            index += 1
        else:
            break
    names = tokens[index:]
    if not names or any(not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", n) for n in names) or not targets.intersection(names):
        updated.append(line)
        continue
    changed += 1
    others = [n for n in names if n not in targets]
    if others:
        # Rewrite only the final recognized container-name suffix.
        prefix, sep, suffix = line.rpartition(names[0])
        if not sep or shlex.split(names[0] + suffix) != names:
            updated.append(line)
            changed -= 1
            continue
        updated.append(prefix + " ".join(others) + "\n")
    else:
        if updated and re.match(r"^\s*#\s*aiostreams(?:2)?\b.*(?:업데이트|watchtower)", updated[-1], re.I):
            updated.pop()
if changed:
    backup = pathlib.Path.home() / ".cache/aiostreams-ci"
    backup.mkdir(mode=0o700, parents=True, exist_ok=True)
    p = backup / f"crontab.before-{int(time.time())}"
    p.write_text(old.stdout)
    p.chmod(0o600)
    subprocess.run(["crontab", "-"], input="".join(updated), text=True, check=True)
    print("AIOStreams Watchtower entries removed; other cron jobs retained.")
else:
    print("No matching AIOStreams Watchtower entries; cron unchanged.")
PY
echo "Automatic deployment enabled for aiostreams and aiostreams2."
