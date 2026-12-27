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

import org.teavm.jso.JSExport;

import java.io.File;
import java.io.FileOutputStream;
import java.util.Base64;

/** Browser entry: files go to TeaVM's in-memory file system. */
public final class Js {
    private Js() { }

    public static void main(String[] args) { }

    @JSExport
    public static void write(String path, String base64) throws Exception {
        File file = new File(path);
        file.getParentFile().mkdirs();
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(Base64.getDecoder().decode(base64));
        }
    }

    @JSExport
    public static String parse(String path) {
        return Dump.run(new File(path));
    }
}
