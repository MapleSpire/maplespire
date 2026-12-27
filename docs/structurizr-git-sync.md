# Synchro Git ↔ MapleSpire (Structurizr DSL)

Une version d'un paysage suit un ou plusieurs `workspace` Structurizr DSL, d'un ou de plusieurs dépôts
Bitbucket Cloud. Les changements passent dans les deux sens.

## L'essayer sur sa machine

Docker Desktop doit tourner. Le premier démarrage construit l'application (environ une minute).

```powershell
npm run dev:git-sync
```

- <http://localhost:5201> : l'application. N'importe quelle adresse courriel ouvre une session, avec son propre paysage vide.
- <http://127.0.0.1:5203> : un faux Bitbucket, pour modifier le DSL comme le ferait un collègue, et fusionner ou refuser les pull requests.
- `http://127.0.0.1:5203/demo/modele.git` : le même dépôt pour `git clone` et `git push`, sans mot de passe.

Dans l'application : **Ajouter → Dépôt Git…**, puis `demo/modele`, branche `main`, fichier
`workspace.dsl` (ou le bouton qui cherche tous les workspaces), jeton `fake-bitbucket-token`. Tout autre espace que `demo` est le **vrai** Bitbucket.

Ctrl+C arrête tout. Les données restent ; pour repartir de zéro :

```powershell
docker volume rm maplespire-git-sync-pg
```

```powershell
Remove-Item -Recurse .cache/maplespire-git-sync
```

## Ce qui est synchronisé

| | Git → MapleSpire | MapleSpire → Git |
|---|---|---|
| Nom, description, technologie, tags, lien d'un élément ; description, technologie, tags d'une relation | oui | oui, par pull request ou directement |
| Nouvel élément, nouvelle relation | créés dans le modèle, sur aucun diagramme | non, signalés |
| Suppression | après votre accord | non, signalée |
| Déplacement (parent, extrémités) | signalé | non |
| Vues | au premier import de chaque workspace seulement | non |

- Une valeur changée des deux côtés attend votre choix.
- Rien n'est supprimé dans MapleSpire sans votre accord.
- Le DSL garde ses commentaires, son ordre et ses fichiers inclus : seules les valeurs changées sont réécrites. Le résultat est relu par le lecteur officiel avant l'envoi.
- Sans identifiant dans le DSL, un élément est suivi par son nom et sa place : un renommage dans Git pose une question. La réponse vaut aussi quand le nom a changé des deux côtés : il ne reste alors que le choix du nom. La pull request « identifiants » écrit `maplespire.id` et règle ce point.
- Deux éléments voisins peuvent échanger leurs noms dans MapleSpire : après la fusion, chacun reste lui-même. Le même échange fait dans le DSL, sans identifiants, ne se voit pas : chaque élément reçoit alors la description de l'autre.
- Passer à la publication directe avec une pull request de la synchro encore ouverte : le premier envoi direct la ferme, puisqu'il apporte ses changements. Si quelqu'un d'autre y a ajouté un commit, elle est laissée telle quelle.
- « Modèle à jour » porte sur les lignes de ce tableau, et sur rien d'autre. « À jour, avec des écarts » : il reste des différences que la synchro ne règle pas seule, listées dans le panneau.
- « Dans le DSL, pas synchronisé » compte, par nature et avec la raison, ce que la synchro ne suit pas : vues, groupes, relations déduites par Structurizr, perspectives, styles d'interaction, éléments personnalisés, déploiement. Ce nombre n'est pas un nombre d'erreurs. Les styles, la documentation, les décisions et les réglages du workspace ne sont pas suivis non plus, et n'y sont pas comptés.
- La publication automatique attend votre clic au-delà de 20 changements d'un coup : une version restaurée ou un script ne part pas seul vers Git.
- La description suivie est celle que la forme affiche. La description détaillée reste dans MapleSpire. Le panneau
  de droite coupe la description affichée à 120 caractères dès qu'on la modifie : la coupe part alors vers Git.
- Une seule valeur que le DSL ne peut pas porter (un nom vide, par exemple) retient tout l'envoi ; l'écran dit laquelle.
- Un dépôt renommé ou déplacé garde sa liaison : donner sa nouvelle adresse dans les réglages. Elle n'est acceptée que si la branche y contient le dernier commit synchronisé, et si nos pull requests ouvertes y sont. Un dépôt copié sans ses pull requests n'est accepté qu'une fois les nôtres fusionnées ou refusées.
- Une réponse vaut pour ce que l'écran montrait. Si un collègue change l'élément entre-temps, même sa description détaillée, la question revient.
- Une pull request refusée n'est pas rouverte par la publication automatique tant que les changements à envoyer restent les mêmes.
- Une pull request mise à jour garde son premier titre et sa première description. Son contenu, lui, est à jour.
- Ce qui peut arriver dans la branche est annoncé dans la base avant d'être envoyé (`git_links.attempt`). Si le serveur s'arrête ou si Bitbucket ne répond pas, la synchro suivante (15 secondes plus tard au moins après une panne) demande d'abord à Git si l'envoi est arrivé. Un envoi que Bitbucket exécuterait encore après ne serait pas reconnu. De même si, avant cette synchro, l'historique est réécrit et le même fichier encore modifié : deux éléments sans identifiant qui ont échangé leurs noms peuvent alors être confondus. Une modification faite entre-temps attend un nouveau clic sur « Publier ».
- Quand un collègue travaille sur notre pull request et qu'on publie quand même, la première est laissée telle quelle, mais pas oubliée : si elle est fusionnée plus tard, ses noms sont reconnus. Les cinq dernières sont suivies et affichées avec leur lien. Cette liste est relue quand la branche avance ou quand on clique sur « Synchroniser » : une pull request refusée peut y rester jusque-là. Si sa fusion demande de régler un conflit à la main, le résultat est lu comme un changement fait dans Git.
- Un arrêt entre la création d'une branche et l'ouverture de sa pull request peut laisser une branche `maplespire/…` inutilisée, si les changements ont bougé entre-temps. Elle peut être supprimée.
- Une pull request de la synchro fusionnée dans une autre branche que la branche suivie compte comme refusée.
- Délier laisse les pull requests ouvertes et leurs branches telles quelles.
- Une relation qui touche un cadre n'existe pas dans le DSL : elle reste dans MapleSpire et n'est jamais envoyée. Si l'une des extrémités d'une relation suivie est déplacée vers un cadre, son texte reste suivi et l'écart est signalé ; l'écran affiche « ? » à la place du cadre.
- Quand Git supprime un élément, la question liste ce qui en dépend maintenant dans MapleSpire. Une relation déplacée ailleurs entre-temps a sa propre question.
- La synchro n'enregistre son état qu'une fois le modèle entier réellement stocké. Si la base refuse l'écriture, elle réessaie plus tard et l'écran montre une erreur.
- Limite connue : quand un élément n'est pas encore dans le fragment du modèle qui reçoit les écritures, la synchro et le navigateur d'un collègue l'y copient chacun en entier. Si les deux copies se croisent avant de se rejoindre, une seule reste, et l'autre changement est perdu. Si c'est celle du collègue qui reste, la synchro a déjà noté que le changement de Git est entré : la suivante peut alors renvoyer l'ancienne valeur vers Git (déduit du code, non joué).
- Limite connue : si un fragment de base est ajouté au modèle après le fragment qui reçoit les écritures, et qu'il contient un élément que ce dernier contient aussi, son ancienne copie est relue à la place de ce qui vient d'être écrit. La synchro renvoie alors l'ancienne valeur vers Git, ou recommence sans arriver au bout, ce que l'écran signale (joué le 26 décembre 2026).
- Une synchro qui doit recommencer le fait 2 secondes plus tard, sans rien afficher. Après dix fois de suite pour la même raison, l'écran le dit et elle ne réessaie plus qu'une fois par minute. Le compte est tenu en mémoire. Il repart de zéro après une réponse, un clic, une pause, un changement de réglage ou un redémarrage du serveur. Une liaison qui recommencerait en alternant deux raisons ne serait pas signalée.
- Limite connue : si la base refuse d'enregistrer les diagrammes pendant une suppression, et que le serveur s'arrête brutalement ensuite, un diagramme peut garder la trace d'un élément supprimé.
- Les brouillons et les espaces `summary` (très grands) ne peuvent pas encore suivre un dépôt.

## Plusieurs workspaces dans une version

**Dépôt Git… → Ajouter un workspace.** Donner un fichier, ou laisser le champ vide et demander **tous les
workspaces du dépôt** : la liste vient de la branche, et chaque workspace coché devient une liaison.

- Est proposé un fichier `.dsl` dont le premier mot, après les commentaires et les lignes `!`, est `workspace`.
  Un fichier fait pour être inclus n'est donc pas proposé ; son chemin peut toujours être donné à la main.
- La recherche se fait une fois. Un workspace ajouté plus tard au dépôt n'est pas relié tout seul : refaire la
  recherche montre ce qui n'est pas encore suivi.
- Cent workspaces au plus par demande. Ils sont importés l'un après l'autre.
- La recherche lit chaque fichier `.dsl` de la branche : un appel à Bitbucket par fichier, sur les 1 000 permis
  par heure à un jeton. Sur un dépôt de plusieurs centaines de fichiers, la refaire plusieurs fois peut
  faire attendre les liaisons déjà en place.

Chaque workspace a sa liaison : son fichier racine avec tout ce
qu'il inclut par `!include`, ses questions, ses pull requests. Les liaisons d'un même dépôt partagent le
jeton et l'adresse : en changer un le change pour toutes.

- À l'ajout, un élément déjà dans MapleSpire est repris s'il porte le même `maplespire.id`, ou, cette fois
  seulement, le même nom au même endroit ; une relation, si elle a aussi la même description. Le reste est
  créé, et les vues du workspace deviennent des diagrammes. Une valeur que les deux fichiers écrivent
  différemment pose une question.
- Un élément partagé reste tant qu'un des workspaces le contient. La question « retiré de Git » vient quand
  plus aucun ne le contient.
- Un élément partagé modifié dans MapleSpire part vers chaque fichier, par une pull request par workspace.
  Une modification faite dans un seul fichier arrive dans MapleSpire, puis est proposée aux autres.
- Plus tard, un nouvel élément de même nom et au même endroit qu'un élément de MapleSpire pose une question.
- Un tag écrit `API` dans un fichier et `Api` dans un autre est un seul tag dans MapleSpire ; chaque fichier
  garde son orthographe.
- **Apparier avec le modèle présent** relie sans créer de diagramme ni de cadre : à choisir pour relier de
  nouveau un workspace délié, dont les diagrammes sont restés.
- Pendant l'import d'un workspace, les autres liaisons de la version attendent.

Limites : un fichier inclus par deux workspaces suivis donne deux pull requests avec le même changement ;
après la fusion de l'une, l'autre se vide au passage suivant. Un `group` du DSL présent dans deux workspaces
donne deux cadres du même nom. Une relation que le parseur déduit pour les systèmes parents n'est partagée que
si celle dont elle vient l'est ; sinon chaque workspace a la sienne, et deux flèches identiques peuvent relier
deux systèmes.

## Les libellés sur les diagrammes importés

La mise en page écarte deux formes placées côte à côte quand le libellé qui les relie est plus large que
l'espace entre elles, jusqu'à 260 px. Mesuré le 25/12/2026 sur les vues de 10 workspaces réels, avec un
script temporaire qui n'est pas dans le dépôt (ces workspaces sont privés) : 86 libellés sur 445 étaient
couverts par une forme, il en reste 49. Ceux-là passent sous une troisième forme ou suivent une
diagonale, ce que cet écart ne règle pas. Un diagramme déjà importé ne bouge pas : lui appliquer la mise en
page automatique, ou écarter les formes à la main.

## Configuration du serveur

| Variable | Rôle |
|---|---|
| `STRUCTURIZR_PARSER_URL` | Le lecteur officiel (`node scripts/structurizr-parser.mjs --port N`). Sans elle, aucune liaison n'est possible. |
| `AI_KEY_SECRET` (à défaut `AUTH_SECRET`) | Chiffre les jetons en base. |
| `GIT_SYNC=off` | Arrête la synchro sans rien délier. |
| `GIT_SYNC_INTERVAL_MS` | Délai entre deux lectures de la branche (15 s par défaut). |
| `BITBUCKET_API_URL` | Adresse d'un faux Bitbucket : `adresse` ou `espace=adresse`. Pour les essais seulement : les jetons y sont envoyés. |

Le lecteur lit du DSL venu d'un dépôt. En production, sa place est un réseau interne sans sortie :
le conteneur de développement, lui, garde un accès au réseau.

Une base restaurée contient les liaisons et leurs jetons. Un second serveur démarré sur une copie,
avec le même secret, publierait vers les vrais dépôts : lui donner `GIT_SYNC=off`. L'exercice de
restauration (`server/src/backup/coldServer.ts`) le fait déjà.

Mise à jour serveur par serveur : un ancien serveur encore en marche peut prendre l'import d'une liaison créée sur un
nouveau. Il refuse le fichier et n'écrit rien ; la liaison affiche un import échoué. Cliquer sur « Réessayer » une fois
tous les serveurs à jour. Le mieux est de ne définir `STRUCTURIZR_PARSER_URL` qu'à ce moment-là.

Limites de charge connues, à traiter avant un usage à grande échelle : un dépôt suivi fait au moins 240
appels par heure à Bitbucket (1 000 permis par jeton), quel que soit le nombre de ses workspaces dans une même
cellule, plus 30 par pull request ouverte. Après un envoi, tant qu'il n'a pas été retrouvé dans la branche, la
liaison relit la branche elle-même, sauf si sa pull request est encore ouverte et que l'envoi est confirmé. Une lecture partagée
sert 15 secondes au plus : avec plusieurs workspaces, une fusion peut être vue un passage plus tard, ou tout de
suite avec « Synchroniser ». Chaque liaison relit son modèle à chaque passage, ce qui le garde
en mémoire, et une cellule traite ses liaisons une par une.

## Tests

`server/src/gitSync/gitSync.integration.test.ts` et `src/lib/structurizr/sync/gitSync.parser.test.ts`
demandent le lecteur officiel. La CI ne les exécute pas encore (elle exécute les autres tests de la synchro) :

```powershell
node scripts/structurizr-parser.mjs --port 8791
```

```powershell
$env:STRUCTURIZR_PARSER_URL='http://127.0.0.1:8791'; npx vitest run src/lib/structurizr/sync
```

```powershell
$env:STRUCTURIZR_PARSER_URL='http://127.0.0.1:8791'; $env:TEST_DATABASE_URL='<une base PostgreSQL jetable>'; npm --prefix server test -- src/gitSync
```

Après un changement de `src/lib/structurizr/sync`, `src/lib/structurizr/cst` ou de l'import, relancer
`node scripts/build-server-import-bundle.mjs` : le serveur exécute une copie construite de ce code.

## Cas essayés dans l'application, et leurs limites

Relevés du 25/12/2026. Un relevé dit ce qui a été vu ; il ne prouve rien au-delà.

**Dépôt simulé `demo/modele`**

| Cas | Vu | Limite |
|---|---|---|
| Synchroniser sans changement | Retour à « À jour », aucune erreur visible, 12 éléments suivis, pull request d'identifiants nº 2 inchangée | |
| Ajouter un fichier qui n'existe pas | « Ce fichier n'existe pas dans la branche », rien d'ajouté | L'erreur et les fichiers proposés restaient après un changement de dépôt ou de chemin. Corrigé et revu à l'écran |
| Bouton « Relier », fenêtre de 1280 × 720 | Visible sans défiler | Une seule taille de fenêtre |
| Chercher tous les workspaces | Les workspaces sont trouvés, le fichier inclus n'est pas proposé ; ceux qui sont déjà suivis sont signalés ; les autres sont reliés, puis importés jusqu'à « Modèle à jour » | Quatre petits workspaces |
| Nom changé dans Git et dans MapleSpire | Question sur l'identité, puis choix du nom, pull request, fusion, retour à « Modèle à jour » ; une seule ligne changée dans le DSL | La question revenait sans fin. Corrigé et revu à l'écran |
| Libellé entre deux systèmes côte à côte (`autoLayout lr`), zoom de 86 à 106 % | Lisible ; de nouveau coupé si l'on remet l'ancien écart | Deux systèmes, une relation |
| Objets, Connexions et Dépendances du modèle | Les éléments importés sont dans Objets et dans Connexions ; une relation importée est dans Dépendances | Présence seulement |

**Dépôts réels, sans aucune écriture**

Le jeton y est saisi par la personne qui fait l'essai. Rien n'y est poussé, aucune pull request n'y est ouverte.

| Cas | Vu | Limite |
|---|---|---|
| Un workspace : liaison et premier import | « À jour », 30 éléments suivis, 0 identifiant dans Git, rien à envoyer, 57 « hors du modèle suivi ». Une synchro sans changement revient à « À jour » | Ne prouve ni les écritures, ni les conflits, ni les pull requests. Le compte de 57 prenait un groupe autant de fois qu'il a d'éléments ; il est maintenant compté une fois |
| Le même, vue de contexte | Deux objets et une connexion | Présence et rendu non vide, sans comparaison complète avec le DSL |
| Un workspace d'un second dépôt : liaison et premier import | « À jour », 77 éléments suivis, 0 identifiant dans Git, rien à envoyer. Une synchro sans changement revient à « À jour », sans erreur visible, avec les mêmes comptes | Ne prouve ni les écritures, ni les conflits, ni les pull requests |
| Le même, contenu | 12 « hors du modèle suivi » ; la vue de contexte s'ouvre avec 12 objets et 15 connexions, 0 groupe | Présence et rendu non vide, sans comparaison complète avec le DSL. Le compte hors suivi ne prouve pas à lui seul un défaut |
| Une relation entre conteneurs de deux systèmes | Son libellé et son sens sont ceux de la connexion affichée entre les deux systèmes | Une relation, pas une comparaison complète. Le libellé était masqué entre les deux objets à 100 % |
| Une relation d'une personne vers un système | Affichée dans la vue de contexte avec son libellé | Une relation, pas une comparaison complète |

`histories.test.ts` déroule 1 500 histoires tirées au hasard (échanges de noms, fusions, refus, arrêts, pannes), en
mémoire, dans la CI. `GIT_SYNC_HISTORIES` et `GIT_SYNC_HISTORIES_FROM` en choisissent le nombre et le départ.

Les écritures, conflits, suppressions, pull requests et arrêts en cours de route sont couverts par
`gitSync.integration.test.ts`, contre le dépôt simulé et le lecteur officiel, jamais contre un dépôt réel. Deux noms échangés, ou repris d'un
élément à l'autre, ne sont essayés que là : pas à l'écran.
