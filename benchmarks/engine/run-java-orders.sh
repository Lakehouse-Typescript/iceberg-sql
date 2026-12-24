#!/usr/bin/env bash
set -euo pipefail
: "${SPARK_HOME:?Set SPARK_HOME}"
: "${ICEBERG_RUNTIME:?Set ICEBERG_RUNTIME}"
: "${JAVA_HOME:?Set JAVA_HOME}"
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/classes"
"$JAVA_HOME/bin/javac" -proc:none \
  -cp "$SPARK_HOME/jars/*:$ICEBERG_RUNTIME" \
  -d "$work/classes" "$here/OrdersBench.java"
"$JAVA_HOME/bin/jar" cf "$work/orders.jar" -C "$work/classes" .
export SPARK_LOCAL_IP=127.0.0.1
cd "$work"
node "$here/orders.mjs" java "$work/orders.jar"
