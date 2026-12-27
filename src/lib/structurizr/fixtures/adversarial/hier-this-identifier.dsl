workspace {

    model {

        this = softwareSystem "T"
        a = softwareSystem "A" {
            x = container "X" {
                -> this "one"
                this -> a "two"
            }
        }
    }

}
