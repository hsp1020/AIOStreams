#!/usr/bin/env python3
"""Restricted AIOStreams deployment command. Runs as existing Docker user."""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

IMAGE = "ghcr.io/hsp1020/aiostreams"
UPSTREAM = "ghcr.io/viren070/aiostreams"
TARGETS = {
    "aiostreams": "https://hspao.duckdns.org/stremio/configure",
    "aiostreams2": "https://hspao2.duckdns.org/stremio/configure",
}
OVERRIDE = ".aiostreams-fork-image.json"
os.umask(0o077)
os.environ['PATH'] = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'


def run(args, *, allow_failure=False, timeout=180):
    # Do not print raw Compose output or environment; it may contain credentials.
    result = subprocess.run(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            timeout=timeout)
    if result.returncode and not allow_failure:
        raise RuntimeError(f"{' '.join(args[:2])} command failed ({result.returncode})")
    return result


def inspect(name, kind="container"):
    return json.loads(run(["docker", kind, "inspect", name]).stdout)[0]


def environment(config):
    return dict(x.split("=", 1) for x in config.get("Env", []) if "=" in x)


def labels(config):
    return {k: v for k, v in (config.get("Labels") or {}).items()
            if not k.startswith("com.docker.compose.")}


def custom_values(actual, defaults):
    return {k: v for k, v in actual.items() if defaults.get(k) != v}


def health(url):
    result = run(["curl", "-sS", "--max-time", "8", "-o", "/dev/null",
                  "-w", "%{http_code}", url], allow_failure=True, timeout=10)
    return result.stdout.strip() if result.returncode == 0 else "000"


def write_override(path, service, image, env):
    doc = {"services": {service: {"image": image, "environment": env}}}
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            json.dump(doc, stream, ensure_ascii=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
            os.chmod(temp, 0o600)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def prepare(name, url):
    old = inspect(name)
    cfg = old["Config"]
    ref = cfg["Image"]
    if not (ref.startswith(UPSTREAM + ":") or ref.startswith(IMAGE + ":")):
        raise RuntimeError(f"{name}: unexpected existing image")
    if not old["State"]["Running"]:
        raise RuntimeError(f"{name}: existing container is not running")
    status = health(url)
    if not status.startswith(("2", "3", "401", "403")):
        raise RuntimeError(f"{name}: existing HTTPS route is unhealthy")
    meta = cfg.get("Labels") or {}
    project = meta.get("com.docker.compose.project")
    service = meta.get("com.docker.compose.service")
    working = meta.get("com.docker.compose.project.working_dir")
    config_files = meta.get("com.docker.compose.project.config_files", "")
    if not project or not service or not working or not config_files:
        raise RuntimeError(f"{name}: Compose metadata is missing")
    workdir = Path(working).resolve()
    if not workdir.is_relative_to(Path.home().resolve()):
        raise RuntimeError(f"{name}: Compose project must be under the VPS user's home")
    override = workdir / OVERRIDE
    if override.is_symlink():
        raise RuntimeError(f"{name}: refusing symlinked override")
    base_files = []
    for raw in config_files.split(","):
        raw = raw.strip()
        if Path(raw).name == "-" or raw == "/dev/stdin":
            continue  # Prior one-off overrides are captured from running environment.
        path = Path(raw)
        if not path.is_absolute():
            path = workdir / path
        path = path.resolve()
        if path == override:
            continue
        if not path.is_relative_to(Path.home().resolve()) or not path.is_file():
            raise RuntimeError(f"{name}: existing Compose config unavailable")
        base_files.append(path)
    if not base_files:
        raise RuntimeError(f"{name}: no persistent Compose file found")
    command = ["docker", "compose", "--project-directory", str(workdir), "-p", project]
    for path in base_files:
        command += ["-f", str(path)]
    defaults = inspect(old["Image"], "image")["Config"]
    env = custom_values(environment(cfg), environment(defaults))
    user_labels = custom_values(labels(cfg), labels(defaults))
    # Preserve actual environment overrides (including one-off stdin YAML settings)
    # without copying upstream image default values into new versions.
    model = json.loads(run(command + ["config", "--format", "json"]).stdout)
    base_service = model.get("services", {}).get(service)
    if not base_service or base_service.get("container_name") != name:
        raise RuntimeError(f"{name}: Compose service/container name mismatch")
    for key, value in (base_service.get("environment") or {}).items():
        if key in environment(cfg):
            env[key] = environment(cfg)[key]
        elif value is not None:
            raise RuntimeError(f"{name}: Compose environment changed since container creation")
    # Check non-diagnostic topology before changing anything.
    declared = base_service.get("labels", {}) or {}
    if any(str(declared.get(k)) != v for k, v in user_labels.items()):
        raise RuntimeError(f"{name}: Compose labels differ from running container")
    expected_net = {model.get("networks", {}).get(k, {}).get("name", k)
                    for k in (base_service.get("networks") or {})}
    current_net = set(old["NetworkSettings"]["Networks"])
    if expected_net and expected_net != current_net:
        raise RuntimeError(f"{name}: Compose network configuration differs")
    # Bind and named volumes are validated before recreation; implicit image volumes
    # are retained by Compose when recreating the same service.
    current_mounts = {m["Destination"]: m for m in old.get("Mounts", [])}
    for mount in base_service.get("volumes", []):
        if not isinstance(mount, dict):
            raise RuntimeError(f"{name}: unsupported Compose mount configuration")
        actual = current_mounts.get(mount.get("target"))
        if not actual:
            raise RuntimeError(f"{name}: Compose mount missing from current container")
        source = mount.get("source")
        if mount.get("type") == "bind" and source != actual.get("Source"):
            raise RuntimeError(f"{name}: Compose bind mount source differs")
        if mount.get("type") == "volume" and source:
            expected_name = model.get("volumes", {}).get(source, {}).get("name", source)
            if expected_name != actual.get("Name"):
                raise RuntimeError(f"{name}: Compose named volume source differs")
        if bool(mount.get("read_only", False)) == bool(actual.get("RW")):
            raise RuntimeError(f"{name}: Compose mount mode differs")
    return dict(name=name, url=url, old=old, env=env, user_labels=user_labels,
                status=status, service=service, command=command + ["-f", str(override)],
                override=override)


def mounts(container):
    return sorted((m["Destination"], m.get("Type"), m.get("Source"), m.get("RW"))
                  for m in container.get("Mounts", []))


def recreate(plan, image):
    write_override(plan["override"], plan["service"], image, plan["env"])
    # Never pull another image here. The immutable candidate was pulled and checked.
    run(plan["command"] + ["up", "-d", "--no-deps", "--pull", "never", plan["service"]], timeout=240)


def verify(plan, candidate_id):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        now = inspect(plan["name"])
        if now["Image"] != candidate_id:
            raise RuntimeError(f"{plan['name']}: wrong image after recreate")
        old = plan["old"]
        if mounts(now) != mounts(old):
            raise RuntimeError(f"{plan['name']}: mount changed; rolling back")
        if set(now["NetworkSettings"]["Networks"]) != set(old["NetworkSettings"]["Networks"]):
            raise RuntimeError(f"{plan['name']}: network changed; rolling back")
        if any(labels(now["Config"]).get(k) != v for k, v in plan["user_labels"].items()):
            raise RuntimeError(f"{plan['name']}: routing/config label changed; rolling back")
        if any(environment(now["Config"]).get(k) != v for k, v in plan["env"].items()):
            raise RuntimeError(f"{plan['name']}: environment changed; rolling back")
        for key in ("PortBindings", "RestartPolicy", "Privileged", "CapAdd", "CapDrop",
                    "SecurityOpt", "Memory", "NanoCpus", "CpuQuota", "CpuPeriod",
                    "ReadonlyRootfs", "Devices", "Dns", "ExtraHosts"):
            if (now["HostConfig"].get(key) or None) != (old["HostConfig"].get(key) or None):
                raise RuntimeError(f"{plan['name']}: runtime configuration changed ({key})")
        state = now["State"]
        if (state["Running"] and state.get("Health", {}).get("Status", "healthy") == "healthy"
                and health(plan["url"]) == plan["status"]):
            print(f"{plan['name']}: image, container health, HTTPS, mounts, environment and labels verified",
                  flush=True)
            return
        time.sleep(3)
    raise RuntimeError(f"{plan['name']}: health check timed out")


def rollback(plan):
    old_id = plan["old"]["Image"]
    old_ref = plan["old"]["Config"]["Image"]
    try:
        matches = inspect(old_ref, "image")["Id"] == old_id
    except Exception:
        matches = False
    if not matches:
        old_ref = f"aiostreams-ci-rollback:{plan['name']}-{old_id.split(':')[-1][:12]}"
        run(["docker", "tag", old_id, old_ref])
    recreate(plan, old_ref)
    verify(plan, old_id)


def main():
    match = re.fullmatch(r"deploy ([0-9a-f]{40})", os.environ.get("SSH_ORIGINAL_COMMAND", ""))
    if not match:
        raise SystemExit("Only a fork release deployment is authorized.")
    revision = match.group(1)
    cache = Path.home() / ".cache/aiostreams-ci"
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (cache / "deploy.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Avoid overlap with the user's existing one-shot Watchtower job.
        for _ in range(30):
            if run(["docker", "container", "inspect", "watchtower_task"], allow_failure=True).returncode:
                break
            time.sleep(2)
        else:
            raise RuntimeError("Existing Watchtower job still running; no deployment")
        plans = [prepare(name, url) for name, url in TARGETS.items()]
        if len({p["override"] for p in plans}) != len(plans):
            raise RuntimeError("Expected independent Compose projects")
        image = f"{IMAGE}:sha-{revision}"
        run(["docker", "pull", image], timeout=240)
        candidate = inspect(image, "image")
        if (candidate["Architecture"] != "arm64" or
                labels(candidate["Config"]).get("org.opencontainers.image.revision") != revision):
            raise RuntimeError("Published image has unexpected architecture or revision")
        changed = []
        try:
            for plan in plans:
                if inspect(plan["name"])["Id"] != plan["old"]["Id"]:
                    raise RuntimeError(f"{plan['name']}: changed during deployment preparation")
                if plan["old"]["Image"] != candidate["Id"]:
                    changed.append(plan)
                    recreate(plan, image)
                verify(plan, candidate["Id"])
        except Exception as err:
            print(str(err) if isinstance(err, RuntimeError) else type(err).__name__, file=sys.stderr)
            for plan in reversed(changed):
                try:
                    rollback(plan)
                except Exception as restore_error:
                    print(f"{plan['name']}: rollback failed; inspect manually", file=sys.stderr)
            raise SystemExit(1)
        print(f"Deployment verified for both AIOStreams instances: {revision}", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Exception details from subprocesses/JSON may include secrets: emit only known
        # fixed-message RuntimeErrors and exception type for other unexpected failures.
        print(str(error) if isinstance(error, RuntimeError) else type(error).__name__,
              file=sys.stderr)
        raise SystemExit(1)
