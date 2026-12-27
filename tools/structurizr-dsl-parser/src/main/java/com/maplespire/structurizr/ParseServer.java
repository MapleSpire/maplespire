package com.maplespire.structurizr;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.structurizr.dsl.StructurizrDslParserException;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.stream.Stream;

/**
 * Parses workspaces for the MapleSpire server, over HTTP.
 *
 * Usage: ParseServer &lt;port&gt;
 *
 * POST /parse takes {"root": path, "files": {path: base64}, "changes": [{path: text}, ...]}.
 * The answer is {"workspaces": [...]}: what the parser reads in {@code root},
 * then what it reads with each set of changes laid over the files. A workspace
 * that the parser refuses is {"error": ..., "line": n}, with status 200: a
 * refusal is a result. GET /health answers "ok".
 *
 * The DSL is untrusted input, and the parser reads any path that an include
 * names. Run this alone in a container: no secret, no volume, no way out.
 */
public final class ParseServer {

    private static final int MAX_BODY = 48 * 1024 * 1024;
    private static final int TIMEOUT_SECONDS = 60;
    /** With the time of a parse, less than the caller waits. */
    private static final int TURN_SECONDS = 5;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    /** One at a time: a parse can take the whole heap. */
    private static final ExecutorService PARSING = Executors.newSingleThreadExecutor();
    /** Taken before the clock starts: the time spent waiting for another parse is not the time of this one. */
    private static final Semaphore TURN = new Semaphore(1, true);
    private static final String FOLDER = "maplespire-workspace";

    private ParseServer() {
    }

    public static void main(String[] args) throws IOException {
        if (args.length != 1) {
            System.err.println("Usage: ParseServer <port>");
            System.exit(2);
        }
        String fileNames = System.getProperty("sun.jnu.encoding");
        if (!"UTF-8".equalsIgnoreCase(fileNames)) {
            System.err.println("sun.jnu.encoding is " + fileNames + ", expected UTF-8 (set LANG=C.UTF-8)");
            System.exit(2);
        }
        // A process that halted left its files, and an include can name any path.
        try (Stream<Path> left = Files.list(Path.of(System.getProperty("java.io.tmpdir")))) {
            for (Path directory : left.filter(path -> path.getFileName().toString().startsWith(FOLDER)).toList()) {
                delete(directory);
            }
        }
        HttpServer server = HttpServer.create(new InetSocketAddress(Integer.parseInt(args[0])), 16);
        server.setExecutor(Executors.newFixedThreadPool(4));
        server.createContext("/health", exchange -> answer(exchange, 200, "\"ok\""));
        server.createContext("/parse", ParseServer::handle);
        server.start();
        System.out.println("listening on " + args[0]);
    }

    private static void handle(HttpExchange exchange) throws IOException {
        if (!"POST".equals(exchange.getRequestMethod())) {
            answer(exchange, 405, error("POST only"));
            return;
        }
        byte[] body = exchange.getRequestBody().readNBytes(MAX_BODY + 1);
        if (body.length > MAX_BODY) {
            answer(exchange, 413, error("more than " + MAX_BODY + " bytes"));
            return;
        }
        try {
            if (!TURN.tryAcquire(TURN_SECONDS, TimeUnit.SECONDS)) {
                answer(exchange, 503, error("busy"));
                return;
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return;
        }
        Future<String> result = PARSING.submit(() -> parse(MAPPER.readTree(body)));
        try {
            answer(exchange, 200, result.get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
        } catch (ExecutionException e) {
            if (e.getCause() instanceof IllegalArgumentException) {
                answer(exchange, 400, error(e.getCause().getMessage()));
            } else {
                answer(exchange, 500, error(String.valueOf(e.getCause())));
            }
            if (e.getCause() instanceof Error) {
                // Out of memory, or a stack that overflowed: nothing here can be trusted any more.
                Runtime.getRuntime().halt(1);
            }
        } catch (TimeoutException e) {
            answer(exchange, 504, error("not parsed in " + TIMEOUT_SECONDS + " seconds"));
            // A Java thread cannot be stopped from outside; the container restarts.
            Runtime.getRuntime().halt(1);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            TURN.release();
        }
    }

    private static String parse(JsonNode request) throws IOException {
        Path directory = Files.createTempDirectory(FOLDER).toRealPath();
        try {
            for (Iterator<Map.Entry<String, JsonNode>> files = request.path("files").fields(); files.hasNext(); ) {
                Map.Entry<String, JsonNode> file = files.next();
                write(directory, file.getKey(), file.getValue().binaryValue());
            }
            Path root = inside(directory, request.path("root").asText());
            if (!Files.isRegularFile(root)) {
                throw new IllegalArgumentException("no such file: " + request.path("root").asText());
            }
            List<ObjectNode> workspaces = new ArrayList<>();
            workspaces.add(read(directory, root));
            for (JsonNode changes : request.path("changes")) {
                List<String> changed = new ArrayList<>();
                changes.fieldNames().forEachRemaining(changed::add);
                for (String path : changed) {
                    write(directory, path, changes.get(path).asText().getBytes(StandardCharsets.UTF_8));
                }
                workspaces.add(read(directory, root));
                for (String path : changed) {
                    JsonNode original = request.path("files").get(path);
                    if (original == null) {
                        Files.delete(inside(directory, path));
                    } else {
                        write(directory, path, original.binaryValue());
                    }
                }
            }
            ObjectNode answer = MAPPER.createObjectNode();
            answer.putArray("workspaces").addAll(workspaces);
            return MAPPER.writeValueAsString(answer);
        } finally {
            delete(directory);
        }
    }

    private static void delete(Path directory) throws IOException {
        try (Stream<Path> walk = Files.walk(directory)) {
            for (Path path : walk.sorted(Comparator.reverseOrder()).toList()) {
                Files.delete(path);
            }
        }
    }

    private static ObjectNode read(Path directory, Path root) throws IOException {
        try {
            return ParseCorpus.parse(root.toFile());
        } catch (StructurizrDslParserException e) {
            ObjectNode refusal = MAPPER.createObjectNode();
            refusal.put("error", e.getMessage().replace(directory.toString() + "/", ""));
            refusal.put("line", e.getLineNumber());
            return refusal;
        } catch (RuntimeException e) {
            // The parser trips over some text that it should refuse, such as """ {
            ObjectNode refusal = MAPPER.createObjectNode();
            refusal.put("error", "the parser failed on this workspace: " + e);
            return refusal;
        }
    }

    private static void write(Path directory, String name, byte[] content) throws IOException {
        Path target = inside(directory, name);
        Files.createDirectories(target.getParent());
        Files.write(target, content);
    }

    private static Path inside(Path directory, String name) {
        try {
            Path path = directory.resolve(name).normalize();
            if (!name.isEmpty() && path.startsWith(directory) && !path.equals(directory)) {
                return path;
            }
        } catch (InvalidPathException e) {
            // Refused below.
        }
        throw new IllegalArgumentException("not a path of the repository: " + name);
    }

    private static String error(String message) throws IOException {
        return MAPPER.writeValueAsString(Map.of("error", message));
    }

    private static void answer(HttpExchange exchange, int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        try (var out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }
}
