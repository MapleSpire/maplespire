// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Olivier Albertini
//
// This file is part of MapleSpire.
// MapleSpire is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// MapleSpire is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.

package com.maplespire.structurizr;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.structurizr.Workspace;
import com.structurizr.dsl.Features;
import com.structurizr.dsl.StructurizrDslParser;
import com.structurizr.dsl.StructurizrDslParserException;
import com.structurizr.util.WorkspaceUtils;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * Parses every workspace of a directory with the official parser and writes one
 * JSON file per workspace: the reference the TypeScript side is compared to.
 *
 * Usage: ParseCorpus &lt;corpus directory&gt; &lt;output directory&gt; [&lt;changes directory&gt;]
 *
 * With a changes directory, only the workspaces that have a folder of their own
 * path in it are parsed, each in a copy of the corpus where the files of that
 * folder replace the originals. The corpus itself is never written to.
 *
 * A workspace the parser refuses still produces a file, {"error": ..., "line": n}.
 * A refusal is a result: skipping it would let a file drop out of the corpus
 * without anything turning red.
 */
public final class ParseCorpus {

    private static final Pattern WORKSPACE = Pattern.compile("(?im)^\\uFEFF?\\s*(\\S+\\s+=\\s+)?\"?workspace\"?(\\s|$)");
    /** The parser gives every element without an identifier a random one, new on each parse. */
    private static final Pattern RANDOM_IDENTIFIER = Pattern.compile(
            "(^|\\.)[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(\\.|$)");
    private static final ObjectMapper MAPPER = new ObjectMapper().enable(SerializationFeature.INDENT_OUTPUT);

    private ParseCorpus() {
    }

    public static void main(String[] args) throws Exception {
        if (args.length != 2 && args.length != 3) {
            System.err.println("Usage: ParseCorpus <corpus directory> <output directory> [<changes directory>]");
            System.exit(2);
        }
        // Without UTF-8 file names, !docs fails on accented files.
        String fileNames = System.getProperty("sun.jnu.encoding");
        if (!"UTF-8".equalsIgnoreCase(fileNames)) {
            System.err.println("sun.jnu.encoding is " + fileNames + ", expected UTF-8 (set LANG=C.UTF-8)");
            System.exit(2);
        }

        Path corpus = Path.of(args[0]).toRealPath();
        Path out = Path.of(args[1]);
        Path changes = args.length == 3 ? Path.of(args[2]).toRealPath() : null;
        Path root = corpus;
        if (changes != null) {
            root = Files.createTempDirectory("corpus").toRealPath();
            copy(corpus, root);
        }
        List<Path> files;
        try (Stream<Path> walk = Files.walk(corpus)) {
            files = walk.filter(p -> p.toString().endsWith(".dsl") && !isHidden(corpus, p)).map(corpus::relativize).sorted().toList();
        }

        int parsed = 0;
        int refused = 0;
        for (Path name : files) {
            Path file = root.resolve(name);
            Path changed = changes == null ? null : changes.resolve(name.toString());
            if (changed != null && !Files.isDirectory(changed)) {
                continue;
            }
            // Latin-1 never fails, and the keyword is ASCII.
            if (!WORKSPACE.matcher(Files.readString(file, StandardCharsets.ISO_8859_1).replace("\u00EF\u00BB\u00BF", "")).find()) {
                continue;
            }
            if (changed != null) {
                copy(changed, root);
            }
            ObjectNode result;
            try {
                result = parse(file.toFile());
                parsed++;
            } catch (StructurizrDslParserException e) {
                result = MAPPER.createObjectNode();
                result.put("error", e.getMessage().replace(root.toString(), "<corpus>"));
                result.put("line", e.getLineNumber());
                refused++;
            }
            if (changed != null) {
                for (Path written : filesIn(changed)) {
                    Files.copy(corpus.resolve(written.toString()), root.resolve(written.toString()), StandardCopyOption.REPLACE_EXISTING);
                }
            }
            Path target = out.resolve(name + ".json");
            Files.createDirectories(target.getParent());
            Files.writeString(target, MAPPER.writeValueAsString(result).replace("\r\n", "\n") + "\n");
        }
        System.out.println("parsed " + parsed + ", refused " + refused);
        if (parsed == 0) {
            System.err.println("No workspace was parsed: wrong corpus directory?");
            System.exit(1);
        }
    }

    private static List<Path> filesIn(Path directory) throws IOException {
        try (Stream<Path> walk = Files.walk(directory)) {
            return walk.filter(Files::isRegularFile).map(directory::relativize).toList();
        }
    }

    private static void copy(Path from, Path to) throws IOException {
        for (Path file : filesIn(from)) {
            Path target = to.resolve(file.toString());
            Files.createDirectories(target.getParent());
            Files.copy(from.resolve(file.toString()), target, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    /** Dot folders hold templates, never a workspace to import. */
    private static boolean isHidden(Path root, Path file) {
        for (Path part : root.relativize(file)) {
            if (part.toString().startsWith(".")) {
                return true;
            }
        }
        return false;
    }

    static ObjectNode parse(File file) throws StructurizrDslParserException, IOException {
        StructurizrDslParser parser = new StructurizrDslParser();
        Features features = parser.getFeatures();
        // The DSL of a repository is untrusted input. FILE_SYSTEM and INCLUDE stay
        // on, and the parser does NOT confine them to the repository: the caller
        // must run it where nothing else is readable.
        for (String feature : List.of(Features.SCRIPTS, Features.PLUGINS, Features.COMPONENT_FINDER,
                Features.HTTP, Features.HTTPS, Features.ENVIRONMENT)) {
            features.disable(feature);
        }
        parser.parse(file);

        Workspace workspace = parser.getWorkspace();
        ObjectNode json;
        try {
            json = (ObjectNode) MAPPER.readTree(WorkspaceUtils.toJson(workspace, false));
        } catch (Exception e) {
            throw new IOException(e);
        }
        // Not part of the model, and different on every run.
        json.remove(List.of("lastModifiedDate", "lastModifiedAgent", "lastModifiedUser"));
        if (json.get("properties") instanceof ObjectNode properties) {
            // The parser embeds the whole source, base64 encoded.
            properties.remove("structurizr.dsl");
        }
        removeRandomIdentifiers(json);
        return json;
    }

    private static void removeRandomIdentifiers(JsonNode node) {
        if (node instanceof ObjectNode object && object.get("properties") instanceof ObjectNode properties) {
            JsonNode identifier = properties.get("structurizr.dsl.identifier");
            if (identifier != null && RANDOM_IDENTIFIER.matcher(identifier.asText()).find()) {
                properties.remove("structurizr.dsl.identifier");
            }
        }
        node.forEach(ParseCorpus::removeRandomIdentifiers);
    }
}
