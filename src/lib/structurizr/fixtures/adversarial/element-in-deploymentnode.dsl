workspace {

    model {

        s = softwareSystem "S" {
            c = container "C"
        }
        deploymentEnvironment "Live" {
            deploymentNode "N" {
                containerInstance c
                !element c {
                    tags "FromNode"
                    description "changed in deployment"
                }
            }
        }
    }

}
