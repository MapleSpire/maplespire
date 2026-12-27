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

import com.structurizr.Workspace;
import com.structurizr.dsl.Features;
import com.structurizr.dsl.StructurizrDslParser;
import com.structurizr.model.*;
import com.structurizr.view.*;

import java.io.File;
import java.util.*;

/** One line per fact, sorted, so that the JVM and the browser build can be diffed. */
final class Dump {
    static String run(File file) {
        try {
            StructurizrDslParser parser = new StructurizrDslParser();
            for (String f : new String[]{Features.SCRIPTS, Features.PLUGINS, Features.COMPONENT_FINDER,
                    Features.HTTP, Features.HTTPS, Features.ENVIRONMENT}) {
                parser.getFeatures().disable(f);
            }
            parser.parse(file);
            return workspace(parser.getWorkspace());
        } catch (Throwable e) {
            return "ERROR " + e.getClass().getName() + ": " + e.getMessage();
        }
    }

    private static String workspace(Workspace w) {
        List<String> out = new ArrayList<>();
        out.add("workspace|" + w.getName() + "|" + w.getDescription());
        for (Element e : w.getModel().getElements()) {
            String technology = e instanceof Container c ? c.getTechnology() : e instanceof Component c ? c.getTechnology() : null;
            String group = e instanceof GroupableElement g ? g.getGroup() : null;
            out.add("element|" + id(e) + "|" + e.getClass().getSimpleName() + "|" + e.getDescription() + "|" + technology
                    + "|" + group + "|" + item(e));
            for (Relationship r : e.getRelationships()) {
                out.add("relationship|" + id(r.getSource()) + "|" + id(r.getDestination()) + "|" + r.getDescription()
                        + "|" + r.getTechnology() + "|" + (r.getLinkedRelationshipId() != null) + "|" + item(r));
            }
        }
        for (View v : w.getViews().getViews()) {
            StringBuilder s = new StringBuilder("view|" + v.getKey() + "|" + v.getClass().getSimpleName() + "|" + v.getTitle() + "|" + v.getDescription());
            if (v instanceof ModelView m) {
                List<String> members = new ArrayList<>();
                for (ElementView ev : m.getElements()) members.add(id(ev.getElement()));
                Collections.sort(members);
                s.append('|').append(members).append('|').append(m.getRelationships().size()).append('|').append(m.getAutomaticLayout() != null);
            }
            out.add(s.toString());
        }
        for (ElementStyle s : w.getViews().getConfiguration().getStyles().getElements()) {
            out.add("style|" + s.getTag() + "|" + s.getBackground() + "|" + s.getColor() + "|" + s.getShape());
        }
        Collections.sort(out);
        return String.join("\n", out).replace("\r", "\\r");
    }

    private static String id(Element e) {
        return (e.getParent() != null ? id(e.getParent()) + "/" : "") + e.getName() + (e.getName() == null ? e.getId() : "");
    }

    private static String item(ModelItem i) {
        Map<String, String> p = new TreeMap<>(i.getProperties());
        String identifier = p.get("structurizr.dsl.identifier");
        if (identifier != null && identifier.matches(".*[a-f0-9]{8}-[a-f0-9]{4}-.*")) p.remove("structurizr.dsl.identifier");
        return i.getUrl() + "|" + i.getTagsAsSet() + "|" + p;
    }
}
