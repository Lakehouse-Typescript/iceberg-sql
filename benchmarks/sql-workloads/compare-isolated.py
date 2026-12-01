"""Measure per-workload SQL latency and whole-process peak RSS on Linux."""

import argparse
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile


DIRECTORY = Path(__file__).resolve().parent


def run_workload(command, report_path, environment):
    with tempfile.TemporaryDirectory(dir=report_path.parent) as trial:
        trial = Path(trial)
        report = trial / 'report.json'
        rss = trial / 'rss'
        with report_path.with_suffix('.log').open('w') as log:
            subprocess.run(
                ['/usr/bin/time', '-f', '%M', '-o', rss, *command(report)],
                env=environment, stdout=log, stderr=subprocess.STDOUT,
                check=True,
            )
        result = json.loads(report.read_text())
        query, = result['queries']
        query['peakRssKiB'] = int(rss.read_text())
        report_path.write_text(json.dumps(result, indent=2) + '\n')
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('spark_workloads_jar', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--cpus', required=True, help='CPU list for taskset')
    parser.add_argument('--warmup', type=int, default=2)
    parser.add_argument('--repeat', type=int, default=5)
    parser.add_argument(
        '--engine', type=Path, help='built SQL engine entry point',
    )
    parser.add_argument('--reverse', action='store_true')
    parser.add_argument('--baseline', type=Path)
    parser.add_argument('--minimum-baseline-speedup', type=float)
    parser.add_argument(
        '--report-only', action='store_true',
        help='report Spark-relative timing and RSS thresholds as informational',
    )
    options = parser.parse_args()
    if options.warmup < 0 or options.repeat < 1:
        parser.error('expected nonnegative warmups and positive repetitions')
    if options.minimum_baseline_speedup is not None:
        if (
            not math.isfinite(options.minimum_baseline_speedup)
            or options.minimum_baseline_speedup <= 0
        ):
            parser.error(
                '--minimum-baseline-speedup must be positive and finite'
            )
        if options.baseline is None:
            parser.error('--minimum-baseline-speedup requires --baseline')
    if options.baseline is not None and not options.baseline.is_file():
        parser.error(f'baseline report does not exist: {options.baseline}')

    environment = dict(os.environ)
    environment.pop('BENCH_PAIR_DIR', None)
    spark_submit = Path(environment['SPARK_HOME']) / 'bin' / 'spark-submit'
    runtime_jar = environment['ICEBERG_SPARK_RUNTIME_JAR']
    prefix = ['taskset', '-c', options.cpus]
    cores = int(subprocess.check_output([
        *prefix, 'node', '-p', "require('node:os').availableParallelism()",
    ]))
    output = options.output
    output.mkdir(parents=True, exist_ok=True)
    names = [query['name'] for query in
             json.loads(options.bundle.read_text())['queries']]

    def sql_command(report, name):
        engine = ['--engine', options.engine] if options.engine else []
        return [
            *prefix, 'node', DIRECTORY / 'run.ts', options.bundle,
            '--report', report, '--warmup', str(options.warmup),
            '--repeat', str(options.repeat), *engine, name,
        ]

    def spark_command(report, name):
        return [
            *prefix, spark_submit, '--master', f'local[{cores}]',
            '--driver-memory', '4g', '--jars', runtime_jar,
            '--conf', 'spark.ui.enabled=false',
            '--conf', 'spark.sql.session.timeZone=UTC',
            '--conf', f'spark.sql.shuffle.partitions={cores * 4}',
            '--class', 'SparkWorkloads', options.spark_workloads_jar,
            options.bundle, report, str(options.warmup),
            str(options.repeat), name,
        ]

    reports = {'iceberg-sql': [], 'spark': []}
    for index, name in enumerate(names):
        engines = [('iceberg-sql', sql_command), ('spark', spark_command)]
        if bool(index % 2) != options.reverse:
            engines.reverse()
        for engine, command in engines:
            report = run_workload(
                lambda path: command(path, name),
                output / f'{name}-{engine}.json',
                environment,
            )
            reports[engine].append(report)
            print(f'{name} {engine} complete', flush=True)

    for engine, trials in reports.items():
        metadata = {key: value for key, value in trials[0].items()
                    if key != 'queries'}
        queries = []
        for trial in trials:
            query, = trial.pop('queries')
            if trial != metadata:
                raise ValueError(f'{engine} runtime settings changed')
            queries.append(query)
        (output / f'{engine}.json').write_text(json.dumps(
            {**metadata, 'queries': queries}, indent=2,
        ) + '\n')
    compare = [
        'node', DIRECTORY / 'compare.ts', output / 'iceberg-sql.json',
        output / 'spark.json', '--require-memory', '--allow-subset',
        '--expected-workloads', str(len(names)),
    ]
    if options.baseline:
        compare.extend(['--baseline', options.baseline])
    if options.minimum_baseline_speedup is not None:
        compare.extend([
            '--minimum-baseline-speedup',
            str(options.minimum_baseline_speedup),
        ])
    if options.report_only:
        compare.append('--report-only')
    return subprocess.run(compare).returncode


if __name__ == '__main__':
    raise SystemExit(main())
