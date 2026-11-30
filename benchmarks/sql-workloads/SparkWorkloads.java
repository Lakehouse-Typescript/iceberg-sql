import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.sun.management.OperatingSystemMXBean;
import java.lang.management.ManagementFactory;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.apache.iceberg.IcebergBuild;
import org.apache.spark.sql.Dataset;
import org.apache.spark.sql.Row;
import org.apache.spark.sql.SparkSession;

public final class SparkWorkloads {

    private record Timing(
        String name,
        List<Double> samplesMs,
        String error,
        int contended
    ) {}

    private record PairedTrials(Path directory) {
        private void mark(String filename) throws Exception {
            Files.write(directory.resolve(filename), new byte[0]);
        }

        private boolean waitFor(
            String filename,
            String retry
        ) throws Exception {
            long stop = System.nanoTime() + 180_000_000_000L;
            while (System.nanoTime() < stop) {
                if (
                    Files.exists(directory.resolve("failed"))
                ) throw new IllegalStateException(
                    "The paired benchmark stopped"
                );
                if (Files.exists(directory.resolve(filename))) return true;
                if (
                    retry != null && Files.exists(directory.resolve(retry))
                ) return false;
                Thread.sleep(10);
            }
            throw new IllegalStateException(
                "Timed out waiting for the paired benchmark at " + filename
            );
        }

        private boolean start(int ticket, int attempt) throws Exception {
            if (ticket % 2 == 1) {
                if (ticket > 0 && attempt == 0) waitFor(
                    ticket - 1 + ".done",
                    null
                );
                return true;
            }
            String prefix = ticket + "-" + attempt + ".first.";
            return waitFor(prefix + "pass", prefix + "retry");
        }

        private boolean finish(
            int ticket,
            int attempt,
            boolean pass
        ) throws Exception {
            String prefix = ticket + "-" + attempt;
            boolean first = ticket % 2 == 1;
            String side = first ? ".first." : ".second.";
            mark(prefix + side + (pass ? "pass" : "retry"));
            if (first) return waitFor(
                prefix + ".second.pass",
                prefix + ".second.retry"
            );
            if (pass) mark(ticket + ".done");
            return pass;
        }
    }

    private record CpuPressure(
        Set<Integer> cores,
        double tickMs,
        double maximumBackgroundCores
    ) {
        private static final OperatingSystemMXBean OS =
            (OperatingSystemMXBean)
                ManagementFactory.getOperatingSystemMXBean();

        private static CpuPressure from(
            String affinity,
            double maximum
        ) throws Exception {
            if (maximum == 0) return null;
            if (affinity.isEmpty()) throw new IllegalArgumentException(
                "Background CPU checks require Linux CPU affinity"
            );
            Set<Integer> cores = new HashSet<>();
            for (String range : affinity.split(",")) {
                String[] ends = range.split("-");
                int first = Integer.parseInt(ends[0]);
                int last =
                    ends.length == 1 ? first : Integer.parseInt(ends[1]);
                for (int core = first; core <= last; core++) cores.add(core);
            }
            Process clock = new ProcessBuilder("getconf", "CLK_TCK").start();
            String ticks = new String(
                clock.getInputStream().readAllBytes()
            ).strip();
            if (clock.waitFor() != 0) throw new IllegalStateException(
                "Cannot read system clock ticks"
            );
            return new CpuPressure(
                cores,
                1000.0 / Double.parseDouble(ticks),
                maximum
            );
        }

        private double busyMs() throws Exception {
            long busy = 0;
            for (String line : Files.readAllLines(Path.of("/proc/stat"))) {
                if (
                    !line.startsWith("cpu") ||
                    !Character.isDigit(line.charAt(3))
                ) continue;
                String[] fields = line.split("\\s+");
                if (
                    !cores.contains(Integer.parseInt(fields[0].substring(3)))
                ) continue;
                for (int field : new int[] { 1, 2, 3, 6, 7, 8 })
                    busy += Long.parseLong(fields[field]);
            }
            return busy * tickMs;
        }

        private boolean accepted(
            double backgroundStart,
            long cpuStart,
            double elapsedMs
        ) throws Exception {
            double ownMs = (OS.getProcessCpuTime() - cpuStart) / 1_000_000.0;
            return (
                busyMs() - backgroundStart - ownMs <=
                Math.max(60, maximumBackgroundCores * elapsedMs)
            );
        }
    }

    private static String sha256(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(
            MessageDigest.getInstance("SHA-256").digest(bytes)
        );
    }

    private static boolean matches(
        Object actual,
        JsonNode expected,
        String type
    ) {
        if (actual == null || expected.isNull()) return (
            actual == null && expected.isNull()
        );
        if (
            type.startsWith("DECIMAL") ||
            type.endsWith("INT") ||
            type.endsWith("INTEGER")
        ) {
            return (
                actual instanceof Number &&
                new BigDecimal(actual.toString()).compareTo(
                    new BigDecimal(expected.asText())
                ) == 0
            );
        }
        if (type.equals("DATE")) {
            return (
                (actual instanceof java.sql.Date ||
                    actual instanceof LocalDate) &&
                actual.toString().equals(expected.asText())
            );
        }
        if (expected.isNumber() && actual instanceof Number number) {
            return (
                Math.abs(number.doubleValue() - expected.asDouble()) <=
                1e-12 * Math.max(1, Math.abs(expected.asDouble()))
            );
        }
        if (expected.isBoolean()) return actual.equals(expected.asBoolean());
        return actual.equals(expected.asText());
    }

    private static void verify(
        List<Row> rows,
        String[] names,
        JsonNode query
    ) {
        JsonNode columns = query.get("columns");
        if (names.length != columns.size()) throw new IllegalStateException(
            "Column count differs"
        );
        for (int i = 0; i < names.length; i++) {
            if (!names[i].equals(columns.get(i).get("name").asText())) {
                throw new IllegalStateException(
                    "Unexpected column " +
                        names[i] +
                        " at position " +
                        (i + 1)
                );
            }
        }
        JsonNode expected = query.get("rows");
        if (rows.size() != expected.size()) {
            throw new IllegalStateException(
                "Expected " + expected.size() + " rows, got " + rows.size()
            );
        }
        int index = 0;
        for (Row row : rows) {
            JsonNode reference = expected.get(index++);
            for (int column = 0; column < names.length; column++) {
                Object value = row.get(column);
                JsonNode wanted = reference.get(column);
                if (
                    !matches(
                        value,
                        wanted,
                        columns.get(column).get("type").asText()
                    )
                ) {
                    throw new IllegalStateException(
                        "Row " +
                            index +
                            ", " +
                            names[column] +
                            ": expected " +
                            wanted +
                            ", got " +
                            value
                    );
                }
            }
        }
    }

    private static String workloadId(String name) {
        int separator = name.indexOf('-');
        return separator < 0 ? name : name.substring(0, separator);
    }

    public static void main(String[] args) throws Exception {
        if (args.length < 4) {
            throw new IllegalArgumentException(
                "Usage: SparkWorkloads <bundle.json> <report.json> " +
                "<warmup> <repeat> [ID...]"
            );
        }
        int warmup = Integer.parseInt(args[2]);
        int repeat = Integer.parseInt(args[3]);
        if (warmup < 0 || repeat < 1) throw new IllegalArgumentException(
            "Invalid round counts"
        );
        double maximumBackgroundCores = Double.parseDouble(
            System.getenv().getOrDefault("BENCH_MAX_BACKGROUND_CORES", "0")
        );
        if (
            !Double.isFinite(maximumBackgroundCores) ||
            maximumBackgroundCores < 0
        ) {
            throw new IllegalArgumentException(
                "Invalid BENCH_MAX_BACKGROUND_CORES"
            );
        }
        Path status = Path.of("/proc/self/status");
        String affinity = Files.exists(status)
            ? Files.readAllLines(status)
                  .stream()
                  .filter(line -> line.startsWith("Cpus_allowed_list:"))
                  .map(line -> line.split(":", 2)[1].strip())
                  .findFirst()
                  .orElse("")
            : "";
        CpuPressure cpu = CpuPressure.from(affinity, maximumBackgroundCores);
        String pairPath = System.getenv("BENCH_PAIR_DIR");
        PairedTrials pair =
            pairPath == null ? null : new PairedTrials(Path.of(pairPath));
        if (pair != null) Files.createFile(
            pair.directory().resolve("spark.ready")
        );
        ObjectMapper json = new ObjectMapper().enable(
            SerializationFeature.INDENT_OUTPUT
        );
        byte[] bytes = Files.readAllBytes(Path.of(args[0]));
        JsonNode fixture = json.readTree(bytes);
        List<JsonNode> all = new ArrayList<>();
        fixture.get("queries").forEach(all::add);
        List<JsonNode> queries =
            args.length == 4
                ? all
                : Arrays.stream(args, 4, args.length)
                      .map(id ->
                          all
                              .stream()
                              .filter(query -> {
                                  String name = query.get("name").asText();
                                  return (
                                      name.equals(id) ||
                                      workloadId(name).equals(id)
                                  );
                              })
                              .findFirst()
                              .orElseThrow(() ->
                                  new IllegalArgumentException(
                                      "Unknown workload " + id
                                  )
                              )
                      )
                      .toList();
        if (
            new HashSet<>(queries).size() != queries.size()
        ) throw new IllegalArgumentException("Select each workload once");

        List<Timing> timings = new ArrayList<>();
        for (JsonNode query : queries) {
            timings.add(
                new Timing(
                    query.get("name").asText(),
                    new ArrayList<>(),
                    null,
                    0
                )
            );
        }
        try (
            SparkSession spark = SparkSession.builder()
                .appName("Iceberg SQL workloads")
                .getOrCreate()
        ) {
            spark.sparkContext().setLogLevel("ERROR");
            for (JsonNode table : fixture.get("tables")) {
                String name = table.get("name").asText();
                String location = table.get("metadataLocation").asText();
                if (
                    !sha256(Files.readAllBytes(Path.of(location))).equals(
                        table.get("metadataSha256").asText()
                    )
                ) {
                    throw new IllegalStateException(
                        "Metadata fingerprint for " + name + " differs"
                    );
                }
                spark
                    .read()
                    .format("iceberg")
                    .load(location)
                    .createOrReplaceTempView(name);
            }
            for (int round = 0; round < warmup + repeat; round++) {
                for (int step = 0; step < queries.size(); step++) {
                    int index = (round * 7 + step) % queries.size();
                    Timing timing = timings.get(index);
                    if (timing.error() != null) continue;
                    JsonNode query = queries.get(index);
                    try {
                        boolean checkCpu = round >= warmup && cpu != null;
                        int ticket = round * queries.size() + step;
                        for (int attempt = 0; ; attempt++) {
                            if (
                                attempt == 80
                            ) throw new IllegalStateException(
                                "CPU contention persisted across 80 attempts"
                            );
                            if (
                                pair != null && !pair.start(ticket, attempt)
                            ) {
                                pair.finish(ticket, attempt, false);
                                timing = new Timing(
                                    timing.name(),
                                    timing.samplesMs(),
                                    null,
                                    timing.contended() + 1
                                );
                                timings.set(index, timing);
                                continue;
                            }
                            double backgroundStart = checkCpu
                                ? cpu.busyMs()
                                : 0;
                            long cpuStart = checkCpu
                                ? CpuPressure.OS.getProcessCpuTime()
                                : 0;
                            long start = System.nanoTime();
                            Dataset<Row> result = spark.sql(
                                query.get("sql").asText()
                            );
                            List<Row> rows = result.collectAsList();
                            double elapsed =
                                (System.nanoTime() - start) / 1_000_000.0;
                            boolean accepted =
                                !checkCpu ||
                                cpu.accepted(
                                    backgroundStart,
                                    cpuStart,
                                    elapsed
                                );
                            verify(rows, result.columns(), query);
                            boolean paired =
                                pair == null
                                    ? accepted
                                    : pair.finish(ticket, attempt, accepted);
                            if (!paired) {
                                timing = new Timing(
                                    timing.name(),
                                    timing.samplesMs(),
                                    null,
                                    timing.contended() + 1
                                );
                                timings.set(index, timing);
                                System.out.printf(
                                    "%s contended %.2f ms%n",
                                    timing.name(),
                                    elapsed
                                );
                                Thread.sleep(150);
                                continue;
                            }
                            if (round >= warmup) timing
                                .samplesMs()
                                .add(elapsed);
                            System.out.printf(
                                "%s %s %.2f ms%n",
                                timing.name(),
                                round < warmup ? "warmup" : "sample",
                                elapsed
                            );
                            break;
                        }
                    } catch (Exception error) {
                        if (pair != null) {
                            pair.mark("failed");
                            throw error;
                        }
                        timings.set(
                            index,
                            new Timing(
                                timing.name(),
                                timing.samplesMs(),
                                error.toString(),
                                timing.contended()
                            )
                        );
                        System.err.printf(
                            "%s FAIL %s%n",
                            timing.name(),
                            error
                        );
                    }
                }
            }
            json.writeValue(
                Path.of(args[1]).toFile(),
                Map.ofEntries(
                    Map.entry("engine", "spark"),
                    Map.entry("version", spark.version()),
                    Map.entry(
                        "settings",
                        Map.of(
                            "master",
                            spark.sparkContext().master(),
                            "adaptiveExecution",
                            spark.conf().get("spark.sql.adaptive.enabled"),
                            "shufflePartitions",
                            spark.conf().get("spark.sql.shuffle.partitions"),
                            "icebergVersion",
                            IcebergBuild.version(),
                            "javaVersion",
                            System.getProperty("java.version")
                        )
                    ),
                    Map.entry("scale", fixture.get("scale")),
                    Map.entry(
                        "cores",
                        Runtime.getRuntime().availableProcessors()
                    ),
                    Map.entry("affinity", affinity),
                    Map.entry(
                        "maximumBackgroundCores",
                        maximumBackgroundCores
                    ),
                    Map.entry(
                        "pairId",
                        pair == null
                            ? ""
                            : pair.directory().getFileName().toString()
                    ),
                    Map.entry("fixtureSha256", sha256(bytes)),
                    Map.entry("warmup", warmup),
                    Map.entry("repeat", repeat),
                    Map.entry("queries", timings)
                )
            );
        }
        if (
            timings.stream().anyMatch(timing -> timing.error() != null)
        ) System.exit(1);
    }
}
