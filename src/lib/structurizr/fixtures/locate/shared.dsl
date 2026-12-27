identity = softwareSystem "Identity" {
    login = container "Login"
}
user -> login "Signs in"
