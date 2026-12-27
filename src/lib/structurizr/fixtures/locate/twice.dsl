workspace "The same file, twice in one model" {
    !identifiers hierarchical

    model {
        a = softwareSystem "A" {
            !include twice
        }
        b = softwareSystem "B" {
            !include twice
        }
        !element b {
            container "Only in B"
        }
    }
}
