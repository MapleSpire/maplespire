workspace "Every way to write a declaration" {
    !identifiers hierarchical

    model {
        !const TEAM "Payments"
        properties {
            "structurizr.groupSeparator" "/"
        }

        person "No block"
        user = person "Empty block" {
        }
        element "Custom" "Hardware"

        group "Outer" {
            group "Inner" {
                shop = softwareSystem "Grouped" "Bare last word" retail
            }
            bank = softwareSystem "Has properties" {
                properties {
                    "owner" "team \"A\""
                }
                group "Containers" {
                    web = container "${TEAM} web" \
                        "Continued on the next line" \
                        "Java"
                    api = container "Text block, no block" """
                        First "quoted" line
                        Second line
                        """
                    store = container "Text block that cannot take a mark" """
                        Ends with \
                        """
                    jobs = container "Text block, then a block" {
                        description """
                            {
                            """
                        // component "Commented out"
                        /*
                        component "Commented out too"
                        */
                        run = component "Run" "->" "=" "{,}"
                    }
                }
                user -> this "Explicit, to this"
                -> shop "Implicit" {
                    tags "One"
                    properties {
                        "sla" "99"
                    }
                }
                web -> api
                named = api -> jobs.run "With an identifier" "HTTPS" "Async"
            }
        }

        user -> bank.web "Reads" """
            A technology
            on two lines
            """
        url = softwareSystem "Named like a field"
        url -> shop "Reads from"
        user -> shop "Last line of the model"
    }

    views {
        systemContext bank "context" {
            include *
        }
        container bank "containers" {
            include *
        }
        dynamic bank "steps" {
            user -> bank.web "Same shape as a relationship of the model"
        }
        styles {
            element "Element" {
                shape Box
            }
        }
    }
}
