workspace {

    model {

        !const A "${B}"
        !const B "x"
        s = softwareSystem "${A} ${B}"
    }

}
