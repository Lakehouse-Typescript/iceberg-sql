"""Collect typed Spark SQL results for a query manifest."""

import argparse
import json
import math
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

from pyspark.errors import PySparkException
from pyspark.sql import SparkSession
from pyspark.sql.types import ArrayType, LongType, MapType, StructType


VERSION = '4.1.3'
SETTINGS = {
    'spark.sql.ansi.enabled': 'true',
    'spark.sql.ansi.doubleQuotedIdentifiers': 'false',
    'spark.sql.caseSensitive': 'false',
    'spark.sql.decimalOperations.allowPrecisionLoss': 'true',
    'spark.sql.session.timeZone': 'UTC',
    'spark.sql.storeAssignmentPolicy': 'ANSI',
    'spark.sql.timestampType': 'TIMESTAMP_LTZ',
}


def encode(value, data_type):
    if value is None:
        return None
    if isinstance(data_type, LongType):
        return str(value)
    if isinstance(value, Decimal):
        return format(value, f'.{data_type.scale}f')
    if isinstance(value, float) and not math.isfinite(value):
        if math.isnan(value):
            return 'NaN'
        return 'Infinity' if value > 0 else '-Infinity'
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(data_type, ArrayType):
        return [encode(item, data_type.elementType) for item in value]
    if isinstance(data_type, StructType):
        return [
            encode(item, field.dataType)
            for item, field in zip(value, data_type)
        ]
    if isinstance(data_type, MapType):
        return [[encode(k, data_type.keyType), encode(v, data_type.valueType)]
                for k, v in value.items()]
    return value


def collect(spark, query):
    try:
        frame = spark.sql(query.get('sparkSql', query['sql']))
        fields = frame.schema.fields
        return {
            'columns': [
                {'name': field.name, 'type': field.dataType.simpleString()}
                for field in fields
            ],
            'rows': [
                [encode(value, field.dataType)
                 for value, field in zip(row, fields)]
                for row in frame.collect()
            ],
        }
    except PySparkException as error:
        return {'error': error.getCondition()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text())
    builder = SparkSession.builder.appName('Iceberg SQL reference')
    for key, value in SETTINGS.items():
        builder = builder.config(key, value)
    spark = builder.getOrCreate()
    try:
        if spark.version != VERSION:
            raise ValueError(f'Expected Spark {VERSION}, got {spark.version}')
        spark.sparkContext.setLogLevel('ERROR')
        tables = manifest.get('tables', [])
        for table in tables:
            frame = spark.read.format('iceberg').load(table['metadataLocation'])
            frame.createOrReplaceTempView(table['name'])
        queries = []
        for query in manifest['queries']:
            result = collect(spark, query)
            count_or_error = result.get('error') or len(result['rows'])
            print(f"{query['name']}: {count_or_error}", flush=True)
            queries.append({**query, 'expected': result})
        args.output.write_text(json.dumps({
            'version': spark.version,
            'settings': SETTINGS,
            'tables': tables,
            'queries': queries,
        }, indent=2, allow_nan=False) + '\n')
    finally:
        spark.stop()


if __name__ == '__main__':
    main()
