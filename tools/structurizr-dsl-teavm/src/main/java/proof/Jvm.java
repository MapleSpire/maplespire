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

package proof;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.List;

/** JVM reference: `<corpus> <out>`. */
public final class Jvm {
    public static void main(String[] args) throws Exception {
        Path corpus = Path.of(args[0]);
        Path out = Path.of(args[1]);
        List<Path> files;
        try (var s = Files.walk(corpus)) {
            files = s.filter(p -> p.toString().endsWith(".dsl")).sorted().toList();
        }
        for (Path file : files) {
            Path target = out.resolve(corpus.relativize(file) + ".txt");
            Files.createDirectories(target.getParent());
            Files.write(target, Dump.run(new File(file.toString())).getBytes(StandardCharsets.UTF_8));
        }
        System.out.println(files.size() + " files");
    }
}
