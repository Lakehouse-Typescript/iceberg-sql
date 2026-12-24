import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.File;
import java.lang.management.ManagementFactory;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import org.apache.iceberg.Table;
import org.apache.iceberg.data.GenericRecord;
import org.apache.iceberg.data.parquet.GenericParquetWriter;
import org.apache.iceberg.io.DataWriter;
import org.apache.iceberg.parquet.Parquet;
import org.apache.iceberg.spark.Spark3Util;
import org.apache.spark.sql.SparkSession;

public class OrdersBench {
  static final ObjectMapper JSON = new ObjectMapper();
  static final String[] COUNTRIES = {"DE", "US", "JP", "VN"};
  static final com.sun.management.OperatingSystemMXBean OS =
      (com.sun.management.OperatingSystemMXBean)
      ManagementFactory.getOperatingSystemMXBean();
  static long start, cpu;
  static void begin() {
    cpu = OS.getProcessCpuTime();
    start = System.nanoTime();
  }
  static void record(String phase, Object result) throws Exception {
    var metrics = new LinkedHashMap<String,Object>();
    metrics.put("ms", (System.nanoTime() - start) / 1e6);
    metrics.put("cpuMs", (OS.getProcessCpuTime() - cpu) / 1e6);
    metrics.put("heap",
        ManagementFactory.getMemoryMXBean().getHeapMemoryUsage().getUsed());
    var status = Path.of("/proc/self/status");
    if (Files.exists(status)) {
      for (var line : Files.readAllLines(status)) {
        if (line.startsWith("VmHWM:")) {
          var kib = Long.parseLong(line.split("\\s+")[1]);
          metrics.put("peakRssKiB", kib);
        }
      }
    }
    metrics.put("phase", phase);
    metrics.put("result", result);
    System.out.println("ORDERS " + JSON.writeValueAsString(metrics));
  }
  static void append(Table table, long size) throws Exception {
    var append = table.newAppend();
    for (long first = 0; first < size; first += 1_000_000) {
      var location = table.locationProvider()
          .newDataLocation(first + ".parquet");
      var file = table.io().newOutputFile(location);
      DataWriter<GenericRecord> writer = Parquet.writeData(file).forTable(table)
          .createWriterFunc(GenericParquetWriter::create).build();
      try (writer) {
        var row = GenericRecord.create(table.schema());
        for (long i = first; i < Math.min(size, first + 1_000_000); i++) {
          row.set(0, i);
          row.set(1, i % 100000);
          row.set(2, COUNTRIES[(int)(i % 4)]);
          row.set(3, BigDecimal.valueOf(i * 125, 2));
          writer.write(row);
        }
      }
      append.appendFile(writer.toDataFile());
    }
    append.commit();
  }
  static void files(Table table, String phase) throws Exception {
    table.refresh();
    long count = 0, bytes = 0, snapshots = 0;
    for (var snapshot : table.snapshots()) snapshots++;
    try (var tasks = table.newScan().planFiles()) {
      for (var task : tasks) {
        count++;
        bytes += task.file().fileSizeInBytes();
      }
    }
    System.out.println("FILES " + JSON.writeValueAsString(Map.of(
        "phase", phase, "files", count,
        "bytes", bytes, "snapshots", snapshots)));
  }
  public static void main(String[] args) throws Exception {
    System.out.println("READY");
    var config = JSON.readTree(new File(args[0]));
    begin();
    try (var spark = SparkSession.builder().appName("Orders")
        .config("spark.sql.extensions",
            "org.apache.iceberg.spark.extensions." +
            "IcebergSparkSessionExtensions")
        .config("spark.sql.catalog.local",
            "org.apache.iceberg.spark.SparkCatalog")
        .config("spark.sql.catalog.local.type", "hadoop")
        .config("spark.sql.catalog.local.warehouse", args[1])
        .getOrCreate()) {
      spark.sparkContext().setLogLevel("ERROR");
      record("session", spark.version());
      begin();
      var first = spark.sql("SELECT 1").collectAsList();
      record("firstQuery", first.get(0).getInt(0));
      spark.sql("CREATE NAMESPACE local.bench").collect();
      spark.sql("USE local.bench").collect();
      for (int trial = 0; trial < config.get("trials").asInt(); trial++) {
        for (String name : List.of("orders", "direct_orders")) {
          spark.sql("CREATE TABLE " + name + " (id BIGINT NOT NULL, " +
              "customer_id BIGINT NOT NULL, " +
              "country STRING NOT NULL, amount DECIMAL(24,2) NOT NULL) " +
              "USING iceberg " +
              "TBLPROPERTIES ('format-version'='2'," +
              "'write.parquet.compression-codec'='snappy')").collect();
        }
        var orders = Spark3Util.loadIcebergTable(spark, "local.bench.orders");
        var direct = Spark3Util.loadIcebergTable(
            spark, "local.bench.direct_orders");
        long original = 0;
        for (var step : config.get("steps")) {
          var phase = step.get("phase").asText();
          var sql = step.get("sql").asText()
              .replace("__SNAPSHOT__", Long.toString(original));
          begin();
          if (phase.equals("append")) {
            append(direct, config.get("size").asLong());
            record(phase, List.of());
            spark.catalog().refreshTable("direct_orders");
          } else {
            var output = new ArrayList<List<String>>();
            for (var row : spark.sql(sql).collectAsList()) {
              var values = new ArrayList<String>();
              for (int j = 0; j < row.size(); j++) {
                values.add(String.valueOf(row.get(j)));
              }
              output.add(values);
            }
            record(phase, output);
          }
          if (step.get("mutation").asBoolean()) {
            files(phase.equals("append") ? direct : orders, phase);
          }
          if (phase.equals("insert")) {
            original = orders.currentSnapshot().snapshotId();
          }
        }
        spark.sql("DROP TABLE orders PURGE").collect();
        spark.sql("DROP TABLE direct_orders PURGE").collect();
      }
    }
  }
}
