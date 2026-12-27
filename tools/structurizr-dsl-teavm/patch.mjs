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

// Writes the classes that TeaVM cannot compile as they are: patched copies and stubs.
// Usage: node patch.mjs <clone of structurizr/java at v5.0.3>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
const CLONE = process.argv[2]
const OUT = path.join(path.dirname(process.argv[1]), 'src/main/java')
const put = (cls, text) => {
  const file = path.join(OUT, cls.replaceAll('.', '/') + '.java')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const patch = (module, cls, edits) => {
  let text = readFileSync(path.join(CLONE, module, 'src/main/java', cls.replaceAll('.', '/') + '.java'), 'utf8').replaceAll('\r\n', '\n')
  for (const [from, to] of edits) {
    if (!text.includes(from)) throw new Error(`${cls}: no ${from}`)
    text = text.replaceAll(from, to)
  }
  put(cls, text)
}

put('proof.Io', `package proof;
import java.io.*;
import java.nio.*;
import java.nio.charset.*;
import java.util.*;
public final class Io {
  public static byte[] bytes(File f) throws IOException {
    try (InputStream in = new FileInputStream(f)) { return in.readAllBytes(); }
  }
  public static String contentType(String n) {
    n = n.toLowerCase();
    return n.endsWith(".png") ? "image/png" : n.endsWith(".jpg") || n.endsWith(".jpeg") ? "image/jpeg" : n.endsWith(".svg") ? "image/svg+xml" : null;
  }
  /** Files.readAllLines: strict decoding, lines cut on LF, CR or CRLF. */
  public static List<String> lines(File f, Charset cs) throws IOException {
    CharBuffer text = cs.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes(f)));
    List<String> lines = new ArrayList<>();
    BufferedReader reader = new BufferedReader(new StringReader(text.toString()));
    for (String l = reader.readLine(); l != null; l = reader.readLine()) lines.add(l);
    return lines;
  }
}
`)
patch('structurizr-dsl', 'com.structurizr.dsl.StructurizrDslParser', [
  ['Files.readAllLines(dslFile.toPath(), characterEncoding)', 'proof.Io.lines(dslFile, characterEncoding)'],
  ['System.getenv().get(name)', 'null'],
])
patch('structurizr-dsl', 'com.structurizr.dsl.IncludeParser', [
  ['Files.readAllLines(path.toPath(), StandardCharsets.UTF_8)', 'proof.Io.lines(path, StandardCharsets.UTF_8)'],
])
patch('structurizr-core', 'com.structurizr.util.ImageUtils', [
  ['Files.readAllBytes(file.toPath())', 'proof.Io.bytes(file)'],
  // GAP: the JVM decodes and re-encodes PNG/JPEG, here the bytes are kept.
  ['BufferedImage bufferedImage = ImageIO.read(file);', 'if (true) return Base64.getEncoder().encodeToString(proof.Io.bytes(file)); Object bufferedImage = null;'],
  ['ImageIO.write(bufferedImage, contentType.split("/")[1], bos);', ''],
  ['URLConnection.guessContentTypeFromName(file.getName())', 'proof.Io.contentType(file.getName())'],
])
const bytes = ['Files.readAllBytes(file.toPath())', 'proof.Io.bytes(file)']
patch('structurizr-import', 'com.structurizr.importer.documentation.DefaultImageImporter', [bytes])
for (const n of ['plantuml.PlantUML', 'mermaid.Mermaid', 'kroki.Kroki'])
  patch('structurizr-import', 'com.structurizr.importer.diagrams.' + n + 'Importer', [bytes])
for (const n of ['plantuml.PlantUML', 'mermaid.Mermaid'])
  patch('structurizr-import', 'com.structurizr.importer.diagrams.' + n + 'Encoder', [['new DeflaterOutputStream(baos, deflater, true)', 'new DeflaterOutputStream(baos, deflater)']])
patch('structurizr-core', 'com.structurizr.view.Styles', [
  ['java.awt.Color color = java.awt.Color.decode(style.getBackground());', 'int rgb = Integer.decode(style.getBackground()); int dark = (((int) (((rgb >> 16) & 255) * 0.7)) << 16) | (((int) (((rgb >> 8) & 255) * 0.7)) << 8) | ((int) ((rgb & 255) * 0.7));'],
  ['(0xFFFFFF & color.darker().getRGB())', 'dark'],
])
patch('structurizr-client', 'com.structurizr.view.ThemeUtils', [
  ['Files.readString(file.toPath())', 'new String(proof.Io.bytes(file), java.nio.charset.StandardCharsets.UTF_8)'],
  // GAP: theme files are JSON read by Jackson, which needs reflection.
  ['objectMapper.readValue(json, Theme.class)', 'null'],
  ['private static Theme fromJson(String json) throws Exception {', 'private static Theme fromJson(String json) throws Exception { if (true) throw new UnsupportedOperationException("theme"); return null; }\n private static Theme unused(String json) throws Exception {'],
])
patch('structurizr-dsl', 'com.structurizr.dsl.DslContext', [
  ['URLClassLoader childClassLoader = new URLClassLoader(urls, getClass().getClassLoader());', 'if (true) throw new UnsupportedOperationException("plugins");'],
  ['return (Class<? extends T>) childClassLoader.loadClass(fqn);', 'return null;'],
  ['urls[i] = jarFiles[i].toURI().toURL();', ''],
])
{
  let t = readFileSync(path.join(CLONE, 'structurizr-dsl/src/main/java/com/structurizr/dsl/ScriptDslContext.java'), 'utf8')
  const ctor = t.slice(t.indexOf('abstract class'), t.indexOf('void run(DslContext context, String extension'))
  put('com.structurizr.dsl.ScriptDslContext', 'package com.structurizr.dsl;\nimport java.io.File;\nimport java.util.*;\n' + ctor
    + 'void run(DslContext c, String e, List<String> l) throws Exception { throw new UnsupportedOperationException("scripts"); }\n'
    + 'void run(DslContext c, File f) throws Exception { throw new UnsupportedOperationException("scripts"); }\n}\n')
}
put('com.structurizr.http.HttpClient', `package com.structurizr.http;
public class HttpClient {
  public static final String CONTENT_TYPE_IMAGE_PNG = "image/png";
  public void setTimeout(int t) {} public void allow(String regex) {}
  public RemoteContent get(String url) { throw new UnsupportedOperationException("network"); }
  public RemoteContent get(String url, boolean cache) { return get(url); }
}
`)
put('com.structurizr.util.WorkspaceUtils', `package com.structurizr.util;
import com.structurizr.Workspace;
import java.io.File;
public final class WorkspaceUtils {
  public static Workspace loadWorkspaceFromJson(File f) throws Exception { throw new UnsupportedOperationException("JSON"); }
  public static Workspace fromJson(String s) throws Exception { throw new UnsupportedOperationException("JSON"); }
  public static String toJson(Workspace w, boolean i) throws Exception { throw new UnsupportedOperationException("JSON"); }
}
`)
put('org.apache.commons.logging.LogFactory', `package org.apache.commons.logging;
public class LogFactory {
  public static Log getLog(Class<?> c) { return new Quiet(); }
  public static Log getLog(String c) { return new Quiet(); }
  private static final class Quiet implements Log {
    public void debug(Object m) {} public void debug(Object m, Throwable t) {}
    public void error(Object m) {} public void error(Object m, Throwable t) {}
    public void fatal(Object m) {} public void fatal(Object m, Throwable t) {}
    public void info(Object m) {} public void info(Object m, Throwable t) {}
    public void trace(Object m) {} public void trace(Object m, Throwable t) {}
    public void warn(Object m) {} public void warn(Object m, Throwable t) {}
    public boolean isDebugEnabled() { return false; } public boolean isErrorEnabled() { return false; }
    public boolean isFatalEnabled() { return false; } public boolean isInfoEnabled() { return false; }
    public boolean isTraceEnabled() { return false; } public boolean isWarnEnabled() { return false; }
  }
}
`)

patch('structurizr-export', 'com.structurizr.export.plantuml.AbstractPlantUMLExporter', [
  ['BufferedImage bi = ImageIO.read(url);', ''],
  ['int width = bi.getWidth();', 'int width = 1; if (true) throw new UnsupportedOperationException();'],
  ['int height = bi.getHeight();', 'int height = 1;'],
  [' | IIOException e', ' e'],
])
put('com.structurizr.component.ComponentFinder', `package com.structurizr.component;
import com.structurizr.component.filter.TypeFilter;
import com.structurizr.component.provider.TypeProvider;
import com.structurizr.model.*;
import java.util.*;
public final class ComponentFinder {
  ComponentFinder(Container c, TypeFilter f, Collection<TypeProvider> p, List<ComponentFinderStrategy> s) {}
  public Set<Component> run() { throw new UnsupportedOperationException("!components"); }
}
`)

put('com.structurizr.model.ProofModel', 'package com.structurizr.model;\npublic class ProofModel { public static Model create() { return new Model(); } public static void remove(Model m, Relationship r) { m.remove(r); } }\n')
put('com.structurizr.view.ProofViews', 'package com.structurizr.view;\npublic class ProofViews { public static ViewSet create(com.structurizr.model.Model m) { return new ViewSet(m); } }\n')
put('com.structurizr.configuration.ProofConfiguration', 'package com.structurizr.configuration;\npublic class ProofConfiguration { public static WorkspaceConfiguration create() { return new WorkspaceConfiguration(); } }\n')
put('proof.Builtin', `package proof;
import com.structurizr.importer.documentation.*;
public final class Builtin {
  public static com.structurizr.model.ImpliedRelationshipsStrategy strategy(String fqn) throws ClassNotFoundException {
    switch (fqn) {
      case "com.structurizr.model.DefaultImpliedRelationshipsStrategy": return new com.structurizr.model.DefaultImpliedRelationshipsStrategy();
      case "com.structurizr.model.CreateImpliedRelationshipsUnlessAnyRelationshipExistsStrategy": return new com.structurizr.model.CreateImpliedRelationshipsUnlessAnyRelationshipExistsStrategy();
      case "com.structurizr.model.CreateImpliedRelationshipsUnlessSameRelationshipExistsStrategy": return new com.structurizr.model.CreateImpliedRelationshipsUnlessSameRelationshipExistsStrategy();
      default: throw new ClassNotFoundException(fqn);
    }
  }
  public static DocumentationImporter importer(String fqn) throws ClassNotFoundException {
    switch (fqn) {
      case "com.structurizr.importer.documentation.DefaultDocumentationImporter": return new DefaultDocumentationImporter();
      case "com.structurizr.importer.documentation.AdrToolsDecisionImporter": return new AdrToolsDecisionImporter();
      case "com.structurizr.importer.documentation.MadrDecisionImporter": return new MadrDecisionImporter();
      case "com.structurizr.importer.documentation.Log4brainsDecisionImporter": return new Log4brainsDecisionImporter();
      default: throw new ClassNotFoundException(fqn);
    }
  }
}
`)
patch('structurizr-core', 'com.structurizr.Workspace', [
  ['            Method method = Model.class.getDeclaredMethod("remove", Relationship.class);\n            method.setAccessible(true);\n            method.invoke(model, relationship);', '            com.structurizr.model.ProofModel.remove(model, relationship);'],
  ['            Constructor constructor = Model.class.getDeclaredConstructor();\n            constructor.setAccessible(true);\n            return (Model)constructor.newInstance();', '            return com.structurizr.model.ProofModel.create();'],
  ['            Constructor constructor = ViewSet.class.getDeclaredConstructor(Model.class);\n            constructor.setAccessible(true);\n            return (ViewSet)constructor.newInstance(model);', '            return com.structurizr.view.ProofViews.create(model);'],
])
patch('structurizr-core', 'com.structurizr.AbstractWorkspace', [
  ['            Constructor constructor = WorkspaceConfiguration.class.getDeclaredConstructor();\n            constructor.setAccessible(true);\n            return (WorkspaceConfiguration)constructor.newInstance();', '            return com.structurizr.configuration.ProofConfiguration.create();'],
])
patch('structurizr-dsl', 'com.structurizr.dsl.DocsParser', [
  ['Class documentationImporterClass = context.loadClass(fullyQualifiedClassName, dslFile);', ''],
  ['Constructor constructor = documentationImporterClass.getDeclaredConstructor();', ''],
  ['(DocumentationImporter)constructor.newInstance()', 'proof.Builtin.importer(fullyQualifiedClassName)'],
])
patch('structurizr-dsl', 'com.structurizr.dsl.DecisionsParser', [
  ['Class decisionImporterClass = context.loadClass(fullyQualifiedClassName, dslFile);', ''],
  ['Constructor constructor = decisionImporterClass.getDeclaredConstructor();', ''],
  ['(DocumentationImporter)constructor.newInstance()', 'proof.Builtin.importer(fullyQualifiedClassName)'],
])
for (const n of ['DefaultDocumentation', 'AdrToolsDecision', 'MadrDecision', 'Log4brainsDecision']) {
  const text = readFileSync(path.join(CLONE, 'structurizr-import/src/main/java/com/structurizr/importer/documentation', n + 'Importer.java'), 'utf8')
  put('com.structurizr.importer.documentation.' + n + 'Importer', text.replaceAll('StandardCharsets.UTF_8.toString()', '"UTF-8"').replace(/Files\.readAllBytes\((\w+)\.toPath\(\)\)/g, 'proof.Io.bytes($1)').replace('Files.readString(file.toPath(), characterEncoding)', 'new String(proof.Io.bytes(file), characterEncoding)'))
}

patch('structurizr-dsl', 'com.structurizr.dsl.ImpliedRelationshipsParser', [
  ['Class<? extends ImpliedRelationshipsStrategy> impliedRelationshipsStrategyClass = context.loadClass(option, dslFile);', ''],
  ['Constructor<? extends ImpliedRelationshipsStrategy> constructor = impliedRelationshipsStrategyClass.getDeclaredConstructor();', ''],
  ['(ImpliedRelationshipsStrategy)constructor.newInstance()', 'proof.Builtin.strategy(option)'],
])
