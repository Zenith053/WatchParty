#!/usr/bin/env python3
"""Summarise results/*.jsonl and fit Amdahl + USL (pure stdlib)."""
import json, pathlib, statistics as st
from collections import defaultdict
D = pathlib.Path(__file__).resolve().parent/"results"
load = lambda n: [json.loads(l) for l in open(D/f"{n}.jsonl")]
def group(rows, *k):
    g = defaultdict(list)
    for r in rows: g[tuple(r[x] for x in k)].append(r)
    return sorted(g.items())
m = lambda rs, k: st.mean(r[k] for r in rs)
def fit(pts, f, grids):
    """Least squares with a free X1; pts=[(n, x)]"""
    best = None
    for p in grids:
        b = [f(n, *p) for n, _ in pts]
        x1 = sum(x*y for (_, x), y in zip(pts, b))/sum(y*y for y in b)
        e = sum((x-x1*y)**2 for (_, x), y in zip(pts, b))
        if best is None or e < best[0]: best = (e, x1, p)
    mean = st.mean(x for _, x in pts)
    return best[1], best[2], 1-best[0]/sum((x-mean)**2 for _, x in pts)
amdahl = lambda n, s: n/(1+s*(n-1))
usl = lambda n, s, k: n/(1+s*(n-1)+k*n*(n-1))
H = load("horizontal")
for p in ("sticky", "spread"):
    rows = [r for r in H if r["placement"] == p]; g = group(rows, "n"); x1 = m(g[0][1], "opsPerSec")
    print(f"\n== horizontal / {p}\n n  ops/s (min-max)      speedup  eff  app%  redis% gen%  app_ms/op redis_ms/op")
    for (n,), rs in g:
        x = [r["opsPerSec"] for r in rs]
        print(f"{n:2} {st.mean(x):6.0f} ({min(x):.0f}-{max(x):.0f})  {st.mean(x)/x1:5.2f}  {st.mean(x)/x1/n:4.0%}  {m(rs,'app_util'):4.0%}  {m(rs,'redis_util'):4.0%}  {m(rs,'gen_util'):4.0%}  {m(rs,'app_ms_per_op'):.3f}  {m(rs,'redis_ms_per_op'):.3f}")
    pts = [(r["n"], r["opsPerSec"]) for r in rows]
    X, (s,), r2 = fit(pts, amdahl, [(i/2000,) for i in range(0, 400)])
    print(f"Amdahl: X1={X:.0f} serial={s:.2%} R2={r2:.4f} limit={'inf' if s==0 else round(1/s)}x")
    # bootstrap over runs
    import random; random.seed(1); bs=[]
    for _ in range(300):
        q=[(n,random.choice([x for a,x in pts if a==n])) for n in sorted({a for a,_ in pts}) for _ in range(3)]
        bs.append(fit(q, amdahl, [(i/500,) for i in range(0,100)])[1][0])
    bs.sort(); print(f"  95% bootstrap serial: {bs[7]:.1%} - {bs[292]:.1%}")
    X, (s, k), r2 = fit(pts, usl, [(i/200, j/1000) for i in range(0, 40) for j in range(0, 40)])
    print(f"USL: contention={s:.2%} coherency={k:.2%} R2={r2:.4f}")
for name, keys in (("vertical", ("app_cpu",)), ("redis", ("redis_cpu", "n")), ("latency", ("rooms",))):
    print(f"\n== {name}")
    for k, rs in group(load(name), *keys):
        x = [r["opsPerSec"] for r in rs]
        d = "" if name != "latency" else f" dlv p50/p95/p99 {m([r['deliveryLatency'] for r in rs],'p50'):.1f}/{m([r['deliveryLatency'] for r in rs],'p95'):.1f}/{m([r['deliveryLatency'] for r in rs],'p99'):.1f} users={k[0]*10}"
        print(k, f"{st.mean(x):.0f} ({min(x):.0f}-{max(x):.0f}) app {m(rs,'app_util'):.0%} redis {m(rs,'redis_util'):.0%} gen {m(rs,'gen_util'):.0%}{d}")
print("\n== loss (2x2: instances x outstanding ops per instance)")
L = load("loss")
for r in L: r["queued"] = r["rooms"]*r["active"]//r["n"]
base = {}
for (q, n), rs in group(L, "queued", "n"):
    x = m(rs, "opsPerSec"); base.setdefault(q, x)
    print(f"queued={q} n={n} runs={len(rs)} ops/s {x:.0f} ({min(r['opsPerSec'] for r in rs):.0f}-{max(r['opsPerSec'] for r in rs):.0f}) speedup {x/base[q]:.2f} app {m(rs,'app_util'):.0%} redis {m(rs,'redis_util'):.0%} app_ms/op {m(rs,'app_ms_per_op'):.3f}")
A = L+H+load("vertical")+load("redis")+load("latency")
print("\nruns", len(A), "timeouts", sum(r["timeouts"] for r in A), "errors", sum(r["errors"] for r in A), "closed", sum(r["closed"] for r in A))
