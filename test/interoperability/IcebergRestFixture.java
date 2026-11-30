package org.apache.iceberg.rest;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.File;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import org.apache.iceberg.Files;
import org.apache.iceberg.catalog.Namespace;
import org.apache.iceberg.catalog.TableIdentifier;
import org.apache.iceberg.exceptions.AlreadyExistsException;
import org.apache.iceberg.exceptions.CommitFailedException;
import org.apache.iceberg.exceptions.NamespaceNotEmptyException;
import org.apache.iceberg.exceptions.NoSuchNamespaceException;
import org.apache.iceberg.exceptions.NoSuchTableException;
import org.apache.iceberg.exceptions.NotFoundException;
import org.apache.iceberg.exceptions.ValidationException;
import org.apache.iceberg.io.FileIO;
import org.apache.iceberg.io.InputFile;
import org.apache.iceberg.io.OutputFile;
import org.apache.iceberg.jdbc.JdbcCatalog;
import org.apache.iceberg.rest.requests.CreateNamespaceRequest;
import org.apache.iceberg.rest.requests.CreateTableRequest;
import org.apache.iceberg.rest.requests.UpdateTableRequest;
import org.apache.iceberg.rest.responses.ConfigResponse;
import org.apache.iceberg.rest.responses.ErrorResponse;

public final class IcebergRestFixture {
  public static final class LocalFileIO implements FileIO {
    private static File file(String location) {
      return location.startsWith("file:")
        ? new File(URI.create(location))
        : new File(location);
    }

    @Override
    public InputFile newInputFile(String location) {
      return Files.localInput(file(location));
    }

    @Override
    public OutputFile newOutputFile(String location) {
      File target = file(location);
      try {
        java.nio.file.Files.createDirectories(target.toPath().getParent());
      } catch (IOException error) {
        throw new UncheckedIOException(error);
      }
      return Files.localOutput(target);
    }

    @Override
    public void deleteFile(String location) {
      try {
        java.nio.file.Files.deleteIfExists(file(location).toPath());
      } catch (IOException error) {
        throw new UncheckedIOException(error);
      }
    }
  }

  public static void main(String[] args) throws IOException {
    var catalog = new JdbcCatalog();
    catalog.initialize("reference", Map.of(
      "uri", "jdbc:h2:mem:iceberg;DB_CLOSE_DELAY=-1",
      "warehouse", Path.of(args[0]).toString(),
      "io-impl", LocalFileIO.class.getName()
    ));
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/v1/", exchange -> handle(catalog, exchange));
    Runtime.getRuntime().addShutdownHook(new Thread(() -> {
      server.stop(0);
      catalog.close();
    }));
    server.start();
    System.out.println("ready " + server.getAddress().getPort());
  }

  private static String decode(String value) {
    return URLDecoder.decode(value, StandardCharsets.UTF_8);
  }

  private static Namespace namespace(String path) {
    return Namespace.of(Arrays.stream(path.split("(?i)%1F"))
      .map(IcebergRestFixture::decode).toArray(String[]::new));
  }

  private static String parameter(URI uri, String name) {
    String query = uri.getRawQuery();
    if (query != null) {
      for (String pair : query.split("&")) {
        String[] fields = pair.split("=", 2);
        if (fields.length == 2 && decode(fields[0]).equals(name)) {
          return decode(fields[1]);
        }
      }
    }
    return "";
  }

  private static void handle(JdbcCatalog catalog, HttpExchange exchange)
      throws IOException {
    try (exchange) {
      Object response;
      int code;
      try {
        response = route(catalog, exchange);
        code = response == null ? 204 : 200;
      } catch (Exception error) {
        code = status(error);
        if (code == 500) {
          error.printStackTrace();
        }
        response = ErrorResponse.builder().responseCode(code)
          .withType(error.getClass().getSimpleName())
          .withMessage(String.valueOf(error.getMessage())).build();
      }
      send(exchange, code, response);
    }
  }

  private static Object route(JdbcCatalog catalog, HttpExchange exchange)
      throws IOException {
    var uri = exchange.getRequestURI();
    String method = exchange.getRequestMethod();
    List<String> parts = List.of(uri.getRawPath().substring(4).split("/"));
    String resource = parts.getFirst();
    if (resource.equals("config") && method.equals("GET")) {
      return ConfigResponse.builder().build();
    }
    if (!resource.equals("namespaces")) {
      throw new NotFoundException("Unknown REST fixture route: %s", uri);
    }
    var json = RESTObjectMapper.mapper();
    if (parts.size() == 1) {
      if (method.equals("POST")) {
        var request = json.readValue(
          exchange.getRequestBody(), CreateNamespaceRequest.class);
        return CatalogHandlers.createNamespace(catalog, request);
      }
      if (method.equals("GET")) {
        String parent = parameter(uri, "parent");
        return CatalogHandlers.listNamespaces(catalog, parent.isEmpty()
          ? Namespace.empty() : Namespace.of(parent.split("\u001f")));
      }
    } else {
      return namespaceRoute(catalog, exchange, parts, namespace(parts.get(1)));
    }
    throw new NotFoundException("Unknown REST fixture route: %s", uri);
  }

  private static Object namespaceRoute(JdbcCatalog catalog,
      HttpExchange exchange, List<String> parts, Namespace namespace)
      throws IOException {
    var json = RESTObjectMapper.mapper();
    String method = exchange.getRequestMethod();
    if (parts.size() == 3 && parts.get(2).equals("tables")) {
      if (method.equals("GET")) {
        return CatalogHandlers.listTables(catalog, namespace);
      }
      if (method.equals("POST")) {
        var request = json.readValue(
          exchange.getRequestBody(), CreateTableRequest.class);
        return request.stageCreate()
          ? CatalogHandlers.stageTableCreate(catalog, namespace, request)
          : CatalogHandlers.createTable(catalog, namespace, request);
      }
    }
    if (parts.size() == 2 && method.equals("DELETE")) {
      CatalogHandlers.dropNamespace(catalog, namespace);
      return null;
    }
    if (parts.size() == 4 && parts.get(2).equals("tables")) {
      var table = TableIdentifier.of(namespace, decode(parts.get(3)));
      switch (method) {
        case "GET":
          return CatalogHandlers.loadTable(catalog, table,
            RESTCatalogProperties.SnapshotMode.ALL);
        case "POST": {
          var request = json.readValue(
            exchange.getRequestBody(), UpdateTableRequest.class);
          return CatalogHandlers.updateTable(catalog, table, request);
        }
        case "DELETE":
          if (Boolean.parseBoolean(parameter(exchange.getRequestURI(),
              "purgeRequested"))) {
            CatalogHandlers.purgeTable(catalog, table);
          } else {
            CatalogHandlers.dropTable(catalog, table);
          }
          return null;
        default:
          break;
      }
    }
    if (parts.size() == 5 && parts.get(2).equals("tables") &&
        parts.get(4).equals("metrics") && method.equals("POST")) {
      return null;
    }
    throw new NotFoundException("Unknown REST fixture route: %s",
      exchange.getRequestURI());
  }

  private static void send(HttpExchange exchange, int status, Object body)
      throws IOException {
    if (body == null) {
      exchange.sendResponseHeaders(status, -1);
      return;
    }
    byte[] bytes = RESTObjectMapper.mapper().writeValueAsBytes(body);
    exchange.getResponseHeaders().set("Content-Type", "application/json");
    exchange.sendResponseHeaders(status, bytes.length);
    exchange.getResponseBody().write(bytes);
  }

  private static int status(Exception error) {
    if (error instanceof NoSuchNamespaceException ||
        error instanceof NoSuchTableException ||
        error instanceof NotFoundException) {
      return 404;
    }
    if (error instanceof AlreadyExistsException ||
        error instanceof CommitFailedException ||
        error instanceof NamespaceNotEmptyException) {
      return 409;
    }
    if (error instanceof IllegalArgumentException ||
        error instanceof ValidationException) {
      return 400;
    }
    return 500;
  }
}
