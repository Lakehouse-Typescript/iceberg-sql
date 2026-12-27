import json
import os
import sys
import time

from pyspark.sql import SparkSession

with open(sys.argv[1], encoding="utf8") as source:
    config = json.load(source)

spark = SparkSession.builder.appName("Range qualification").getOrCreate()
try:
    spark.conf.set("spark.sql.session.timeZone", "UTC")
    factory = spark._jvm.java.lang.management.ManagementFactory
    runtime = factory.getRuntimeMXBean()
    pid = spark._jvm.java.lang.ProcessHandle.current().pid()
    process = spark._jvm.java.lang.ProcessHandle.current()

    def cpu_time():
        return process.info().totalCpuDuration().get().toNanos()
    skip = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    index = 0
    for trial in range(config["warmup"] + config["trials"]):
        for query in config["queries"]:
            index += 1
            if index <= skip:
                continue
            start_cpu = cpu_time()
            start = time.perf_counter()
            rows = spark.sql(query["sql"]).collect()
            elapsed = (time.perf_counter() - start) * 1000
            cpu_ms = (cpu_time() - start_cpu) / 1_000_000
            with open(f"/proc/{pid}/status", encoding="utf8") as status:
                peak = next(int(line.split()[1]) for line in status
                            if line.startswith("VmHWM:"))
            print("RANGE_BENCH " + json.dumps({
                "phase": query["phase"], "trial": trial,
                "ms": elapsed, "cpuMs": cpu_ms, "peakRssKiB": peak,
                "runtime": runtime.getVmVersion(),
                "rows": [[str(value) for value in row] for row in rows],
            }), flush=True)
finally:
    spark.stop()
