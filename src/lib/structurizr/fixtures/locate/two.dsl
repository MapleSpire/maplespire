workspace "Two" {
    model {
        shop = softwareSystem "Shop"
        user = person "Clerk"
        group "Security" {
            !include shared.dsl
        }
        shop -> identity "Trusts"
    }
}
