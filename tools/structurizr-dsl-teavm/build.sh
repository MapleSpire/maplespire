set -e
cd /src
mvn -q -B -f pom-classes.xml -DskipTests clean package
rm -rf /fat && mkdir /fat && cd /fat
for j in /src/target/lib/*.jar; do case $j in *teavm*|*rhino*) ;; *) jar xf $j;; esac; done
rm -f module-info.class; rm -rf META-INF
cp -r /src/target/classes/. /fat/
jar cf /tmp/fat.jar -C /fat .
mvn -q -B install:install-file -Dfile=/tmp/fat.jar -DgroupId=proof -DartifactId=fat -Dversion=1-SNAPSHOT -Dpackaging=jar
cd /src/link && mvn -q -B clean package -Dtarget.type=${TARGET:-JAVASCRIPT}
