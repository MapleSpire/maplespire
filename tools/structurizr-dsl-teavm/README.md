# Official Structurizr parser in the browser: proof

Not part of the product and not run in CI. It shows that the official Java parser
(5.0.3) can be compiled with TeaVM 0.17.1 and gives the same result as the JVM.

`patch.mjs` writes the replaced classes from a clone of
[structurizr/java](https://github.com/structurizr/java); those files are not
committed. `run.sh` builds and compares. The Maven artifacts are pinned like those
of `../structurizr-dsl-parser`, whose `pom.xml` says how to change them.

```
git clone --depth 1 --branch v5.0.3 https://github.com/structurizr/java <clone>
bash tools/structurizr-dsl-teavm/run.sh <clone>
```
