import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.stream.StreamSupport;
import org.apache.iceberg.DataFile;
import org.apache.iceberg.FileFormat;
import org.apache.iceberg.PartitionKey;
import org.apache.iceberg.PartitionSpec;
import org.apache.iceberg.Schema;
import org.apache.iceberg.Table;
import org.apache.iceberg.catalog.Namespace;
import org.apache.iceberg.catalog.TableIdentifier;
import org.apache.iceberg.data.GenericFileWriterFactory;
import org.apache.iceberg.data.GenericRecord;
import org.apache.iceberg.data.IcebergGenerics;
import org.apache.iceberg.encryption.EncryptedFiles;
import org.apache.iceberg.expressions.Expressions;
import org.apache.iceberg.rest.RESTCatalog;
import org.apache.iceberg.rest.IcebergRestFixture.LocalFileIO;
import org.apache.iceberg.types.Types;

public class IcebergJavaExchange {

    private static final long EXACT_ID = 9_007_199_254_740_993L;

    public static void main(String[] args) throws IOException {
        var id = TableIdentifier.of(Namespace.of(args[2]), "orders");
        try (var catalog = new RESTCatalog()) {
            catalog.initialize(
                "reference",
                Map.of(
                    "uri",
                    args[1],
                    "io-impl",
                    LocalFileIO.class.getName()
                )
            );
            switch (args[0]) {
                case "seed" -> seed(catalog, id, args[3]);
                case "inspect" -> inspect(
                    catalog.loadTable(id),
                    args.length == 4 ? Long.valueOf(args[3]) : null
                );
                case "overwrite" -> overwrite(catalog.loadTable(id));
                default -> throw new IllegalArgumentException(
                    "Unknown command " + args[0]
                );
            }
        }
    }

    private static void seed(
        RESTCatalog catalog,
        TableIdentifier id,
        String version
    ) throws IOException {
        var schema = new Schema(
            Types.NestedField.required(1, "id", Types.LongType.get()),
            Types.NestedField.required(2, "region", Types.StringType.get()),
            Types.NestedField.required(3, "note", Types.StringType.get())
        );
        var spec = PartitionSpec.builderFor(schema)
            .identity("region")
            .build();
        var table = catalog.createTable(
            id,
            schema,
            spec,
            Map.of("format-version", version)
        );
        table
            .newAppend()
            .appendFile(
                write(table, FileFormat.AVRO, EXACT_ID, "west", "seed")
            )
            .appendFile(write(table, FileFormat.PARQUET, 2, "north", "keep"))
            .commit();
    }

    private static void overwrite(Table table) throws IOException {
        table
            .newOverwrite()
            .overwriteByRowFilter(Expressions.equal("region", "west"))
            .addFile(
                write(table, FileFormat.PARQUET, EXACT_ID, "west", "java")
            )
            .validateAddedFilesMatchOverwriteFilter()
            .commit();
    }

    private static DataFile write(
        Table table,
        FileFormat format,
        long id,
        String region,
        String note
    ) throws IOException {
        var row = GenericRecord.create(table.schema());
        row.setField("id", id);
        row.setField("region", region);
        row.setField("note", note);
        var partition = new PartitionKey(table.spec(), table.schema());
        partition.partition(row);
        var factory = new GenericFileWriterFactory.Builder(table)
            .dataFileFormat(format)
            .build();
        var name = format.addExtension("reference-" + UUID.randomUUID());
        var path = table
            .locationProvider()
            .newDataLocation(table.spec(), partition, name);
        var writer = factory.newDataWriter(
            EncryptedFiles.plainAsEncryptedOutput(
                table.io().newOutputFile(path)
            ),
            table.spec(),
            partition
        );
        try (writer) {
            writer.write(row);
        }
        return writer.toDataFile();
    }

    private static void inspect(
        Table table,
        Long snapshotId
    ) throws IOException {
        var reader = IcebergGenerics.read(table);
        var snapshot = table.currentSnapshot();
        if (snapshotId != null) {
            reader.useSnapshot(snapshotId);
            snapshot = table.snapshot(snapshotId);
        }
        var rows = new ArrayList<List<String>>();
        try (var records = reader.build()) {
            for (var row : records) {
                rows.add(
                    List.of(
                        row.getField("id").toString(),
                        row.getField("region").toString(),
                        row.getField("note").toString()
                    )
                );
            }
        }
        rows.sort(
            Comparator.comparingLong(row -> Long.parseLong(row.get(0)))
        );
        var result = new LinkedHashMap<String, Object>();
        result.put("id", Long.toString(snapshot.snapshotId()));
        result.put(
            "parent",
            snapshot.parentId() == null
                ? null
                : snapshot.parentId().toString()
        );
        result.put(
            "count",
            StreamSupport.stream(
                table.snapshots().spliterator(),
                false
            ).count()
        );
        result.put("rows", rows);
        System.out.println(new ObjectMapper().writeValueAsString(result));
    }
}
