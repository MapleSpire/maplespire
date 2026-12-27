// Spellings whose meaning in the official parser is not the obvious one.
workspace "Escapes" {
    model {
        !const TEAM "Team A"
        doubled = softwareSystem "Doubled backslash" "a\\b"
        windows = softwareSystem "Backslash n" "C:\new"
        quoted = softwareSystem "Quotes" "say \"hi\""
        trailing = softwareSystem "Not a comment" // note
        hash = softwareSystem "C# service" "uses #tags"
        constant = softwareSystem "Constant" "${TEAM} and ${UNKNOWN}"
        joined = softwareSystem \
            "Continued" \
            "over \
             lines"
        block = softwareSystem "Text block" {
            description """
                First "line"
                  indented, with \ and C:\new

                last
                """
            tags "One, Two" "Three,One"
            properties {
                "key with spaces" "value"
                bare word
            }
        }
        /* a block comment
           // with a comment in it
        */
        doubled -> windows "Uses" "HTTP" "Async" {
            tags "Extra"
            url "https://example.com"
        }
    }
}
