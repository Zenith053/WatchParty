#!/usr/bin/env python3
"""Runs consistency.js against a fresh 2-instance stack, then checks simultaneous first boot."""
import subprocess, time
import run as R
try:
    R.start_stack(2, 1.0, rooms=5)
    p = subprocess.run(["docker","run","--rm","--name","wplt-chk","--network",R.NET,"-v",f"{R.HERE}:/app/loadtest:ro",
        "--security-opt","label=disable",R.IMG,"node","/app/loadtest/consistency.js"],capture_output=True,text=True)
    print(p.stdout, p.stderr)
    # Simultaneous boot on an empty database
    bad = 0
    for t in range(5):
        for i in range(4): subprocess.run(["docker","rm","-f",f"wplt-app{i}"],capture_output=True)
        R.sh("docker","exec","wplt-pg","psql","-U","postgres","-d","watchparty","-c","drop schema public cascade; create schema public; drop extension if exists pgcrypto")
        ps=[subprocess.Popen(["docker","run","-d","--name",f"wplt-app{i}","--network",R.NET,"-e","WP_REDIS_URL=redis://wplt-redis:6379",
            "-e","WP_DATABASE_URL=postgresql://postgres@wplt-pg:5432/watchparty",R.IMG],stdout=subprocess.DEVNULL) for i in range(4)]
        [q.wait() for q in ps]
        for i in range(4): R.wait_log(f"app{i}","Server ready")
        logs=[subprocess.run(["docker","logs",f"wplt-app{i}"],capture_output=True,text=True) for i in range(4)]
        for l in logs:
            m=[x for x in (l.stdout+l.stderr).splitlines() if "in-memory mode" in x]
            if m: bad+=1; print("trial",t,m[0])
    print(f"simultaneous boot: {bad}/20 instances fell back to a private in-memory DB")
finally:
    R.cleanup(); subprocess.run(["docker","network","rm",R.NET],capture_output=True)
