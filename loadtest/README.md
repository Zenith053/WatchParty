# WatchParty scalability tests

Needs Docker and Python 3. CPU pinning in `run.py` assumes 6 cores / 12 threads; change the `*_CPUS` line for other machines.

```bash
docker build -f loadtest/Dockerfile -t watchparty-lt .   # from the project root; rebuild after code changes
python3 loadtest/run.py horizontal 3   # 1-8 instances, fixed workload (Amdahl)
python3 loadtest/run.py vertical 3     # 1 instance, 0.25-2 CPUs
python3 loadtest/run.py redis 2        # Redis throttled until it is the ceiling
python3 loadtest/run.py latency 2      # fixed-rate load, 200-9,000 users on one instance
python3 loadtest/run.py loss 4         # why efficiency drops: instance count x queued work
python3 loadtest/consistency.py        # does a room behave correctly across two instances?
python3 loadtest/analyze.py            # tables + Amdahl fit; summary is in results/summary.txt
```

Runs append to `results/<name>.jsonl`; delete those files before a fresh set.

- Each app instance gets 0.25 CPU (except in `vertical` and `latency`). CPU use is read from container cgroups.
- `sticky`: all of a room's users are on one instance. `spread`: they are distributed round-robin.
- Load: 80-90% chat, 10% sync requests, the rest host seeks. One op is complete when the sender gets its reply.
- Rooms are inserted with SQL, because the API refuses more than 20 (`MAX_ROOMS` in `server/roomService.js`).
- Not covered: HTTP room creation, connection storms, queue/vote writes to PostgreSQL, real networks, a real load balancer.
- Compare runs only within one session: absolute throughput differed by about 50% between two days on the same laptop.
