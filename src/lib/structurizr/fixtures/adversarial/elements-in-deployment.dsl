workspace {

    model {

        s = softwareSystem "S" {
            c = container "C"
        }
        deploymentEnvironment "Live" {
            deploymentNode "N" {
                containerInstance c
            }
            !elements "element.type==Container" {
                tags "FromDeployment"
                technology "Bulk"
            }
        }
    }

}
