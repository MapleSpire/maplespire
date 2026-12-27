workspace "Trailing spaces" {
    model {
        // Quoted, the space is part of the name for the official parser.
        customer = person "Customer "
        shop = softwareSystem " Shop" {
            web = container "Web  " "Sells " "Java "
            // Another name for that parser, the same once trimmed.
            container "Web"
        }
        customer -> web "Orders "
    }
}
