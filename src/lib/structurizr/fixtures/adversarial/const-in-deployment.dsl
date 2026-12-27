workspace {

    model {

        deploymentEnvironment "Live" {
            !const NAME "Resolved"
        }
        s = softwareSystem "${NAME}"
    }

}
