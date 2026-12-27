workspace {

    model {

        a = softwareSystem "A"
        b = softwareSystem "B"
        a -> b "x"
        deploymentEnvironment "Live" {
            !relationships "*->*" {
                tags "Bulk"
            }
        }
    }

}
