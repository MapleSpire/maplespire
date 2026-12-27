workspace "Items that their own statement does not fully describe" {
    model {
        archetypes {
            app = softwareSystem
            container {
                technology "Java"
                tags "From the default archetype"
            }
            -> {
                technology "HTTPS"
            }
            api = component
        }

        user = person "Complete"
        moved = softwareSystem "Moved to a group"
        late = app "From an archetype, then changed"
        first = softwareSystem "First with the shared body" {
            !include elsewhere/body.dsl
            container "Inherits" {
                component "Group from a file" {
                    !include elsewhere/group.dsl
                }
            }
        }
        second = softwareSystem "Second with the shared body" {
            !include elsewhere/body.dsl
        }
        third = softwareSystem "Shared properties" {
            properties {
                !include elsewhere/properties.dsl
            }
        }

        group "Retail" {
            !element moved
        }
        !element late {
            description "Written here"
        }
        component = softwareSystem "Named like a keyword"
        parent = softwareSystem "Only its child comes from a file" {
            container "Parent of an archetype" {
                !include elsewhere/child.dsl
            }
        }
        component -> user "Inherits too"
        user -> moved "Uses" {
            perspectives {
                "Security" "TLS 1.3"
            }
        }
    }
}
