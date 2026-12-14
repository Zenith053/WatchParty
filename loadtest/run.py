#!/usr/bin/env python3
"""Scalability experiment driver. Usage: run.py <experiment> [reps]   (see EXPERIMENTS at the bottom)
Appends one JSON line per run to results/<experiment>.jsonl. Only touches containers named wplt-*."""
import json, os, pathlib, random, subprocess, sys, time

HERE = pathlib.Path(__file__).resolve().parent
NET, IMG = "wplt-net", "watchparty-lt"
# 6 physical cores, siblings (0,1)(2,3)... -> one thread per core for the system under test.
APP_CPUS, REDIS_CPU, PG_CPU, GEN_CPUS = "0,2,4", "6", "7", "8-11"

def sh(*a, check=True):
    r = subprocess.run(a, capture_output=True, text=True)
    if check and r.returncode: raise RuntimeError(f"{a}\n{r.stdout}\n{r.stderr}")
    return r.stdout.strip()

def cleanup():
    ids = sh("docker", "ps", "-aq", "--filter", "name=^wplt-").split()
    if ids: sh("docker", "rm", "-f", "-v", *ids)

def run(name, cpus, quota, image, *cmd, env=None, extra=()):
    a = ["docker", "run", "-d", "--name", f"wplt-{name}", "--network", NET, "--cpuset-cpus", cpus,
         "--log-opt", "max-size=5m"]
    if quota: a += ["--cpu-period", "20000", "--cpu-quota", str(int(quota * 20000))]
    for k, v in (env or {}).items(): a += ["-e", f"{k}={v}"]
    return sh(*a, *extra, image, *cmd)

def cpu(cid):
    p = f"/sys/fs/cgroup/system.slice/docker-{cid}.scope/cpu.stat"
    return {k: int(v) for k, v in (l.split() for l in open(p))}

def wait_log(name, text, t=60):
    end = time.time() + t
    while time.time() < end:
        r = subprocess.run(["docker", "logs", f"wplt-{name}"], capture_output=True, text=True)
        if text in r.stdout + r.stderr: return
        time.sleep(0.2)
    raise RuntimeError(f"{name}: no '{text}'\n" + (r.stdout + r.stderr)[-1500:])

def redis_cli(*a): return sh("docker", "exec", "wplt-redis", "redis-cli", *a)

def start_stack(n, app_cpu, redis_cpu=1.0, rooms=40, app_cpus=APP_CPUS):
    cleanup()
    subprocess.run(["docker", "network", "create", NET], capture_output=True)
    # Lowest-weight spinner keeps the clock frequency constant at partial load; yields to real work.
    run("spin", f"{app_cpus},{REDIS_CPU}", None, "node:20-alpine", "sh", "-c",
        "for i in 1 2 3 4; do (while :; do :; done) & done; wait", extra=("--cpu-shares", "2"))
    ids = {"redis": run("redis", REDIS_CPU, redis_cpu, "redis:7-alpine", "redis-server", "--save", "", "--appendonly", "no")}
    ids["pg"] = run("pg", PG_CPU, None, "postgres:16-alpine",
                    env={"POSTGRES_HOST_AUTH_METHOD": "trust", "POSTGRES_DB": "watchparty"})
    for _ in range(150):
        r = subprocess.run(["docker", "exec", "wplt-pg", "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "watchparty", "-c", "select 1"], capture_output=True)
        if r.returncode == 0: break
        time.sleep(0.2)
    apps = []
    for i in range(n):
        cid = run(f"app{i}", app_cpus, app_cpu, IMG, env={
            "WP_REDIS_URL": "redis://wplt-redis:6379",
            "WP_DATABASE_URL": "postgresql://postgres@wplt-pg:5432/watchparty", "WP_NODE_ENV": "production"})
        apps.append(cid)
        wait_log(f"app{i}", "Schema initialised (PostgreSQL)")   # one at a time: avoids the schema race
        wait_log(f"app{i}", "Server ready")
    ids["apps"] = apps
    # Rooms are seeded directly: the HTTP API refuses more than 20 (hard-coded MAX_ROOMS).
    sh("docker", "exec", "wplt-pg", "psql", "-U", "postgres", "-d", "watchparty", "-c",
       f"insert into rooms(id,invite_token) select 'room-'||g,'tok-'||g from generate_series(0,{rooms-1}) g")
    return ids

def experiment(n=1, app_cpu=0.25, redis_cpu=1.0, rooms=40, members=10, active=6, rate=0,
               placement="spread", warmup=12, duration=15, workers=4, app_cpus=APP_CPUS, **tags):
    ids = start_stack(n, app_cpu, redis_cpu, rooms, app_cpus)
    cfg = dict(targets=[f"ws://wplt-app{i}:3000" for i in range(n)], rooms=rooms, members=members,
               active=active, rate=rate, placement=placement, warmup=warmup, duration=duration, workers=workers)
    gid = run("gen", GEN_CPUS, None, IMG, "node", "/app/loadtest/loadgen.js", env={"CFG": json.dumps(cfg)},
              extra=("-v", f"{HERE}:/app/loadtest:ro", "--security-opt", "label=disable"))
    snap = lambda: (time.time(), {"redis": cpu(ids["redis"]), "pg": cpu(ids["pg"]), "gen": cpu(gid),
                                  **{f"app{i}": cpu(c) for i, c in enumerate(ids["apps"])}})
    wait_log("gen", "MEASURE_START", 300); t0, a = snap()
    wait_log("gen", "MEASURE_END", duration + 30); t1, b = snap()
    wait_log("gen", "RESULT", 30)
    log = sh("docker", "logs", "wplt-gen")
    res = json.loads(next(l for l in log.splitlines() if l.startswith("RESULT "))[7:])
    dt = t1 - t0
    used = {k: (b[k]["usage_usec"] - a[k]["usage_usec"]) / 1e6 / dt for k in a}
    app = sum(v for k, v in used.items() if k.startswith("app"))
    x = res["opsPerSec"]
    out = dict(tags, n=n, app_cpu=app_cpu, redis_cpu=redis_cpu, rooms=rooms, members=members, active=active, rate=rate,
               placement=placement, **res, cpu=used, app_util=app / (n * app_cpu), redis_util=used["redis"] / redis_cpu,
               gen_util=used["gen"] / 4, app_ms_per_op=1000 * app / x, redis_ms_per_op=1000 * used["redis"] / x,
               server_errors=sorted({l for l in log.splitlines() if "SERVER_ERROR" in l})[:3])
    return out

EXPERIMENTS = {
  "extreme":    [dict(n=8, placement=p) for p in ("spread", "sticky")],
  # 5. Why efficiency drops: 2x2 of instance count x queued work per instance (30 or 240 outstanding ops)
  "loss":       [dict(n=n, rooms=q * n // 6, placement="sticky") for n in (1, 8) for q in (30, 240)],
  "smoke":      [dict(n=2, duration=5, warmup=3)],
  # 1. Horizontal scaling at fixed total workload (Amdahl), with both load-balancing policies
  "horizontal": [dict(n=n, placement=p) for p in ("spread", "sticky") for n in (1, 2, 3, 4, 6, 8)],
  # 2. Vertical: one process, more CPU
  "vertical":   [dict(n=1, app_cpu=c) for c in (0.25, 0.5, 0.75, 1.0, 1.5, 2.0)],
  # 3. Squeeze Redis until it is the ceiling: checks the predicted Redis limit
  "redis":      [dict(n=n, redis_cpu=r, placement="sticky") for r in (0.1, 0.2) for n in (1, 2, 4, 8)],
  # 4. Latency at realistic load on ONE full-CPU instance: each room 2 ops/s
  "latency":    [dict(n=1, app_cpu=1.0, rooms=r, active=10, rate=2, placement="sticky") for r in (20, 100, 300, 600, 900)],
}

if __name__ == "__main__":
    name, reps = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 1
    (HERE / "results").mkdir(exist_ok=True)
    try:
        with open(HERE / "results" / f"{name}.jsonl", "a") as f:
            for rep in range(reps):
                runs = EXPERIMENTS[name][:]; random.shuffle(runs)      # random order: drift doesn't bias a trend
                for e in runs:
                    o = experiment(**e, rep=rep); f.write(json.dumps(o) + "\n"); f.flush()
                    print(f"{o['placement']:6} n={o['n']} app={o['app_cpu']} redis={o['redis_cpu']} rooms={o['rooms']} | "
                          f"{o['opsPerSec']:7.0f} ops/s {o['deliveriesPerSec']:8.0f} msg/s | util app {o['app_util']:.0%} "
                          f"redis {o['redis_util']:.0%} gen {o['gen_util']:.0%} | ms/op app {o['app_ms_per_op']:.3f} "
                          f"redis {o['redis_ms_per_op']:.3f} | op p95 {o['opLatency']['p95']} dlv p95 {o['deliveryLatency']['p95']} "
                          f"| to={o['timeouts']} err={o['errors']} closed={o['closed']} {o['server_errors']}", flush=True)
    finally:
        cleanup(); subprocess.run(["docker", "network", "rm", NET], capture_output=True)
