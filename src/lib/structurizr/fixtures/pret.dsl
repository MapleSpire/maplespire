# The shape of a real workspace, with invented names: each word has the length of the one it
# replaces, so the layout measurements quoted in the code still hold.
workspace "[BM] PRET" "Architecture d'intégration entre l'application CAT et Microsoft Field Service" {

    model {
        # Acteurs
        animatrice = person "Animatrice" "Animatrice terrain utilisant Field Service" "Utilisateur"
        programmeur = person "Programmeur" "Planifie le travail en utilisant Field Service Web" "Utilisateur"
        agent = person "Agent" "gère les opérations" "Utilisateur"
        organization = person "Organisation" "Collection externe désirant un livret" "Utilisateur"
        secretaire = person "Secretaire" "approuve pour le directeur" "Utilisateur"
        directeur = person "Directeur" "approuve" "Utilisateur"
        employeeSiege = person "Employé" "Gère les opérations PRET" "Utilisateur"
        acquereur = person "Acquéreur" "approuve et analyse les demandes" "Utilisateur"
        utilisateurCAT = person "Utilisateur" "Employé utilisant l'application web" "Utilisateur"
        #administrateur = person "Administrateur" "Administrateur système" "Admin"

        ssfic = softwareSystem "Système FIC" {
            of = container "Oracle Form" {
                etabModule = component "Module établissements" "Gestion des établissements qui inclue les contacts" "Component"
                activitybModule = component "Module activités" "Gestion des activités (Avis, Visites, acquisition, etc..)" "Component"
                caseModule = component "Module dossiers" "Gestion des dossiers" "Component"
                catModule = component "Module demande de livret" "Gestion des demandes" "Component"
                ptModule = component "Module livret" "Gestion des livret" "Component"
                docModule = component "Module documents" "Gestion des documents" "Component"
                catAcqsModule = component "Module Acquisition" "Gestion des acquisitions" "Component"
                classModule = component "Module de classifications" "Gestion des reclassification" "Component"
                sanctionsModule = component "Module sanctions" "Gestion des sanctions" "Component"
                reportModule = component "Module de rapport" "Génération des rapports" "Component"
                printModule = component "Module d'impression" "Impression de documents" "Component"
            }
            db = container "Database Oracle" {
                tags "Database"
            }
        }
        ssreps = softwareSystem "Système de répertoires partagés S" {
                reps = container "Répertoires"
        }
        ssinterc = softwareSystem "Système d'interclassement en dehors de FIC" {
                scripts = container "scripts"
                excels = container "fichiers Excels"
        }
        ssexpo = softwareSystem "Système d'expositions en dehors de FIC" {
                files = container "fichiers Excels, PDF, Words"
        }
        ssrepg = softwareSystem "Système de répertoires partagés G" {
                reppublic = container "PUBLIC"
                repprivate = container "PRIVE"
        }

        # Systèmes externes
        registreCAT = softwareSystem "Registre des Collections du Réseau" "Source officielle des données d'collections" "External"
        azure = softwareSystem "Azure Services" "Services cloud Microsoft Azure" "External"
        powerPlatform = softwareSystem "Power Platform" "Microsoft Power Platform (Dataverse, Power Automate)" "External"
        aws = softwareSystem "AWS Services" "Services cloud AWS" "External"
        paraphes = softwareSystem "Paraphes" "Gestion des signatures" "External"
        dlu = softwareSystem "DLU" "Dossiers lecteurs intégrés" "External"

        # Système PRET Livret
        catSystem = softwareSystem "PRET Livret" "Application de dépôt des demandes PRET" {

            # Frontend
            angularEmployeeApp = container "Angular Web App - Employé" "Application web Angular pour le module livret" "Angular 17, TypeScript" "Web Browser" {
                collectionModule = component "Collection Module" "Gestion des collections" "Angular Component"
                bookcaseModule = component "Bookcase Module" "Gestion des rayonnage" "Angular Component"
                documentModule = component "Document Module" "Gestion des documents" "Angular Component"
            }
            angularReadersApp = container "Angular Web App - Lecteur" "Application web Angular pour le module livret" "Angular 17, TypeScript" "Web Browser"
            # Backend API
            nodeAPI = container "Node.js API" "API REST pour opérations CAT" "Node.js 20, Express, TypeScript" "API" {
                collectionController = component "Collection Controller" "Endpoints collections" "Express Controller"
                bookcaseController = component "Bookcase Controller" "Endpoints rayonnage" "Express Controller"
                placesController = component "Places Controller" "Endpoints des lieux" "Express Controller"
                webhookController = component "Webhook Controller" "Réception notifications changements" "Express Controller"
            }

            # Base de données
            postgresql = container "PostgreSQL Database" "Stockage données CAT" "PostgreSQL 15" "Database" {
                collectionsTable = component "collections" "Table collections" "Table"
                bookcasesTable = component "bookcases" "Table rayonnage" "Table"
                placesTable = component "places" "Table lieux" "Table"
                contactsTable = component "contacts" "Table contacts" "Table"
                syncLogTable = component "music_service_sync_log" "Log synchronisation" "Table"
            }
            elasticsearch = container "Elasticsearch" "Recherche les demandes et les livret" "Elasticsearch" "Database"
            # Worker de synchronisation
            syncWorker = container "Sync Worker" "Worker de synchronisation asynchrone" "Node.js, AWS SDK" "Worker"
        }

        # Système Field Service
        powerPlatformSystem = softwareSystem "Microsoft Power Platform PRET" "Réside les applications de gestion pour les employés" "Microsoft Azure - Power Platform" {

            # Dataverse
            dataverse = container "Dataverse" "Base de données Dynamics 365" "Dataverse" "Database" {
                catCollections = component "account (parent)" "Collections CAT (read-only)" "Standard Table"
                catBookcases = component "account (child)" "Rayonnage CAT (read-only)" "Standard Table"
                catPlaces = component "msdyn_functionallocation" "Lieux CAT (read-only)" "Standard Table"
                catContacts = component "contact" "Contacts CAT (read-only)" "Standard Table"
                expositionAttachment = component "msdyn_inspectionattachment" "Métadonnées documents rattachés à la réponse de formulaire" "Standard Table"
                question = component "msfp_question" "Configuration des questions des formulaires" "Standard Table"
                surveyResponse = component "msfp_surveyresponse" "réponses aux expositions" "Standard Table"
                questionResponse = component "msfp_questionresponse" "Réponse individuel pour chaque question des formulaires d'exposition" "Standard Table"
                expositionResponse = component "msdyn_inspectionresponse" "Contenu du formulaire sous format JSON" "Standard Table"
                remarque = component "annotation" "Contenu du document" "Standard Table"
                workOrders = component "msdyn_workorder" "Ordres de travail" "Standard Table"
                incident = component "incident" "Table des dossiers (Case)" "Standard Table"
            }

            # Power Automate
            powerAutomate = container "Power Automate Flows" "Flux d'automatisation" "Power Automate" "Microsoft Azure - Workflow"  {
                syncFlow = component "CAT Sync Flow" "Synchronise données CAT" "Cloud Flow"
                archiveFlow = component "Archive Documents Flow" "Archive vers SharePoint" "Scheduled Flow"
                notificationFlow = component "Notification Flow" "Notifie changements" "Cloud Flow"
                booklistsSLAFlow = component "Booklists SLA Flow" "Gère les délais 24h/10j et notifications" "Cloud Flow"
            }

            # Field Service Mobile
            fsMobile = container "Application mobile d'exposition" "Application mobile pour les activités sur le terrain" "Power Apps Mobile" "Mobile" {
                offlineDb = component "Offline Database" "Cache local SQLite" "SQLite"
                pcfDocViewer = component "Document Viewer PCF" "Composant visualisation documents" "PCF Component"
                workOrderForm = component "Work Order Form" "Formulaire ordre de travail" "Model-driven Form"
                booklistsForm = component "Booklists Form" "Formulaire de consultation dossier" "Model-driven Form"
            }

            # Gestion des activités Web Portal
            pretWeb = container "PRET Gestion Web" "Portail web pour la gestion des activités (Demandes, Dossiers, Collections, Planifications, etc.)" "Power Apps" "Web Browser" {
                demandeLivret = component "Process ticket request" "Demandes de livret" "Gestion des demandes"
                gestionDossiers = component "Gestion des Dossiers" "Module de saisie et suivi des dossiers" "Model-driven App Module"
                schedulingBoard = component "Scheduling Board" "Planification" "Schedule Board"
            }
        }

        # Infrastructure Azure
        azureInfraSystem = softwareSystem "Azure Infrastructure Siege" "Infrastructure cloud Azure" "Microsoft Azure - Azure Deployment Environments" {
            appInsights = container "Microsoft App insights" "Observe et surveille" "Microsoft Azure - Application Insights" "Microsoft Azure - Application Insights" {
                LogModule = component "Logue" "Gestion des logues" "Component" "Microsoft Azure - Activity Log"
                alertModule = component "Alerte" "Gestion des alertes" "Component" "Microsoft Azure - Alerts"
            }
        }
        # Infrastructure Siege
        centraleInfraSystem = softwareSystem "Infrastructure Siege" "Infrastructure Siege" "Interne" {
            jaeger = container "Jaeger" "Observe et surveille" "Jaeger" "Interne"
            grafana = container "Grafana" "Observe et surveille les tableaux de bords" "Grafana" "Interne"
            loki = container "Loki" "Observe et surveille les logues" "Loki" "Interne"
            prometheus = container "Prometheus" "Gestion des alertes en fonction des métriques" "Prometheus" "Interne"
        }

        # Infrastructure AWS
        awsInfraSystem = softwareSystem "AWS Infrastructure" "Infrastructure cloud AWS" {
            sqs = container "AWS Queue Service" "Queue de messages pour sync asynchrone" "Queue Standard" "Queue"
            s3 = container "AWS S3" "Stockage fichiers (backend)" "AWS Storage" "Storage"
            stepfunction = container "AWS Step function" "Orchestration de workers" "Step functions" "SaaS"
        }

        # SharePoint
        sharePoint = softwareSystem "SharePoint Online" "Stockage documents. À valider" "SharePoint" {
            documentLibrary = container "CAT Documents Library" "Bibliothèque documents CAT" "SharePoint Library" "Storage"
        }

        # Relations entre acteurs et systèmes
        animatrice -> fsMobile "Effectue les activités sur le terrain " "HTTPS"
        animatrice -> pretWeb "Modifie la planification" "HTTPS"
        programmeur -> pretWeb "Planifie le travail" "HTTPS"
        employeeSiege -> angularEmployeeApp "Consulte/dépose le livret final" "HTTPS"
        employeeSiege -> angularEmployeeApp "consulte les détails de la demande ou du livret" "HTTPS"
        organization -> angularReadersApp "dépose/consulte les détails de la demande ou du livret" "HTTPS"
        employeeSiege -> pretWeb "consulte les données reliées à l'établissement" "HTTPS"
        employeeSiege -> paraphes "signe les livret" "HTTPS"
        employeeSiege -> pretWeb "traite les demandes de livret" "HTTPS"
        employeeSiege -> pretWeb "saisie les dossiers" "HTTPS"
        #administrateur -> pretWeb "Configure Field Service" "HTTPS"
        #administrateur -> powerAutomate "Gère flux automatisation" "HTTPS"
        #administrateur -> appInsights "Observe et surveille" "HTTPS"
        #administrateur -> jaeger "Observe et surveille les traces" "HTTPS"
        #administrateur -> grafana "Observe les tableaux de bords" "HTTPS"
        #administrateur -> prometheus "définit les alertes" "HTTPS"
        #administrateur -> loki "Observe les logues" "HTTPS"

        #FIC Actuel
        employeeSiege -> of "Utilise"
        employeeSiege -> reps "Utilise"
        employeeSiege -> excels "Utilise"
        employeeSiege -> files "Utilise"
        #employeeSiege -> activitybModule "met à jour les activités"
        of -> db "lit de et écrit à"
        of -> repprivate "sauvegarde/lit les fichiers déposés"
        #ssfic.of -> reps "dépose manuellement vers le S (employé)"
        scripts -> db "le script met à jour les dates des activités"
        #db -> reps "aucun lien, c'est l'employé qui fait le lien"
        scripts -> reppublic "lit les activités des fichiers Excels"
        excels -> reppublic "Les fichiers sont sauvegardés manuellement dans"
        files -> activitybModule "engendre des mises à jours manuelles"
        files -> reps "les fichiers sont entreposés dans"
        etabModule -> activitybModule "énumère, planifie"
        etabModule -> caseModule "génère"
        etabModule -> docModule "possède"
        etabModule -> catModule "soumet"
        etabModule -> ptModule "possède"
        etabModule -> catAcqsModule "possède"
        etabModule -> sanctionsModule "est soumis"
        catModule -> ptModule "reliée a"
        ptModule -> docModule "possède"
        ptModule -> activitybModule "contient"
        catAcqsModule -> classModule "contient des"
        caseModule -> activitybModule "contient"

        # Relations système CAT
        angularEmployeeApp -> nodeAPI "Appelle API" "HTTPS/REST"
        angularReadersApp -> nodeAPI "Appelle API" "HTTPS/REST"
        angularReadersApp -> dlu "redirige vers le tunnel" "HTTPS/REST"
        nodeAPI -> postgresql "Lit/Écrit données" "TCP/5432"
        nodeAPI -> elasticsearch "recherche dans les données" "HTTPS/REST"
        nodeAPI -> dlu "valide le profil" "HTTPS/REST"

        # Triggers PostgreSQL
        # postgresql -> syncWorker "NOTIFY changements" "PostgreSQL LISTEN/NOTIFY"

        # Sync Worker
        syncWorker -> postgresql "CRUD données complètes" "TCP/5432"
        syncWorker -> nodeAPI "Pour les opérations standards" "TCP/5432"
        syncWorker -> elasticsearch "Index les données" "HTTPS/REST"

        # Power Automate vers Dataverse/API
        powerAutomate -> dataverse "Crée/Met à jour entités" "Dataverse Web API"
        powerAutomate -> documentLibrary "Crée dossiers/fichiers" "HTTPS"
        powerAutomate -> nodeAPI "notifie des changements"
        dataverse -> sharePoint "Contient les documents sur les collections et établissement" "SharePoint REST API"

        # Field Service Mobile
        fsMobile -> dataverse "Synchronise données" "Dataverse Offline Sync"
        # AJOUT POUR LE FLUX DYNAMIQUE : RELATION INVERSE NECESSAIRE
        dataverse -> fsMobile "Envoie mises à jour" "Dataverse Offline Sync"

        pcfDocViewer -> dataverse "Télécharge fichiers actifs" "Dataverse File API"
        # pcfDocViewer -> blobStorage "Via Dataverse" "HTTPS"

        # Field Service Web
        pretWeb -> dataverse "CRUD opérations" "Dataverse Web API"

        # App Insights
        powerPlatformSystem -> appInsights "Envoie la télémetrie" "https"
        alertModule -> logModule "Analyse les logues" "https"

        # Relations avec systèmes externes
        syncWorker -> registreCAT "Importe mises à jour" "https/csv"
        syncWorker -> sqs "Consomme messages" "https"
        syncWorker -> stepfunction "acknowledge" "https"
        syncWorker -> dataverse "Envoie données via ODATA" "HTTPS"
        syncWorker -> paraphes "Envoi le livret pour signature" "HTTPS"
        stepfunction -> sqs "Envoie les données"
        paraphes -> nodeAPI "notifie quand le livret est signé" "HTTPS"
        dataverse -> nodeAPI "notifie lors du changement de statut (webhooks)" "HTTPS"
        # Relations composants internes

        # Angular App
        collectionModule -> collectionController "GET/POST/PUT collections" "HTTPS/REST"
        bookcaseModule -> bookcaseController "GET/POST/PUT bookcases" "HTTPS/REST"

        # Node.js API
        collectionController -> collectionsTable "CRUD" "Sequelize ORM"
        bookcaseController -> bookcasesTable "CRUD" "Sequelize ORM"

        # Power Automate
        syncFlow -> catCollections "Upsert collections" "Dataverse API"
        syncFlow -> catBookcases "Upsert rayonnage" "Dataverse API"
        syncFlow -> catPlaces "Upsert lieux" "Dataverse API"
        syncFlow -> catContacts "Upsert contacts" "Dataverse API"

        # --- Relations flux Dossier ---
        booklistsSLAFlow -> incident "Surveille création/Met à jour statut" "Dataverse API"
        booklistsSLAFlow -> agent "Notifie (Courriel)" "Exchange"
        booklistsSLAFlow -> animatrice "Notifie (Courriel)" "Exchange"

        #archiveFlow -> documentMetadata "Lit anciens docs" "Dataverse API"
        #archiveFlow -> documentLibrary "Copie fichiers" "SharePoint API"
        #archiveFlow -> documentMetadata "Met à jour statut=archived" "Dataverse API"

        # Dataverse relations
        catCollections -> catBookcases "0:N relation" "Lookup"
        catBookcases -> catPlaces "0:N relation" "Lookup"
        catCollections -> catContacts "0:N relation" "Lookup"
        workOrders -> expositionResponse "0:N relation" "through msdyn_taskrelativeworkorders"
        expositionResponse -> surveyResponse "1:N relation" "Lookup"
        surveyResponse -> questionResponse "1:N relation" "Lookup"
        questionResponse -> question "1:1 relation" "Lookup"
        expositionResponse -> expositionAttachment "0:N relation" "Lookup"
        expositionAttachment -> remarque "1:1 relation" "Lookup"
        workOrders -> catBookcases "1:1 relation" "Lookup"

        # --- Relations Dataverse Dossier ---
        incident -> catCollections "Lié à l'établissement" "Lookup"
        incident -> catContacts "Lié au demandeur" "Lookup"
        workOrders -> incident "Exposition découlant de la dossier" "Lookup"
        incident -> catPlaces "Lié au lieu d'activité" "Lookup"

        # Field Service Mobile offline
        offlineDb -> catCollections "Sync offline" "Dataverse Offline"
        offlineDb -> catBookcases "Sync offline" "Dataverse Offline"
        offlineDb -> workOrders "Sync offline" "Dataverse Offline"

        # --- Sync Offline Dossier ---
        offlineDb -> incident "Sync offline (Dossiers assignées)" "Dataverse Offline"

        # Relation composant interne PRE
        gestionDossiers -> incident "CRUD Dossiers" "Dataverse Web API"
        gestionDossiers -> catCollections "CRUD Collections/Établissements" "Dataverse Web API"
        booklistsForm -> offlineDb "Lit/Modifie" "Local Access"
    }

    views {

        systemContext ssfic "DiagramContextFIC" {
            include *
        }
        systemContext ssreps "DiagramContextRepS" {
            include *
        }
        container ssinterc "DiagramLevel2Interclassement" {
            include *
        }
        container ssexpo "DiagramLevel2Expositions" {
            include *
        }
        container ssrepg "DiagramLevel2RepG" {
            include *
        }
        container ssfic "DiagramLevel2FIC" {
            include *
        }

        component of "VuesDesFormulairesOracle" {
            include *
            autoLayout tb
            description "Vues Oracle dans FIC"
        }

        # Vue contexte système
        systemContext catSystem "SystemContext" {
            include *
            autoLayout tb
            description "Vue contextuelle du système CAT et ses intégrations"
        }

        systemContext powerPlatformSystem "FSSystemContext" {
            include *
            exclude fsMobile
            description "Vue contextuelle de Microsoft Field Service"
        }

        # Vue conteneurs Ticket
        container catSystem "PRETTicketContainers" {
            include *
            description "Architecture conteneurs du système PRET Livret"
        }

        # Vue conteneurs Field Service
        container powerPlatformSystem "FSContainers" {
            include *
            exclude fsMobile
            description "Architecture conteneurs de Field Service"
        }

        # Vue conteneurs Field Service
        dynamic powerPlatformSystem "ExpositionFlow" {
            #animatrice -> fsMobile "Effectue les activités sur le terrain " "HTTPS"
            animatrice -> pretWeb "Modifie la planification" "HTTPS"
            programmeur -> pretWeb "Planifie le travail" "HTTPS"
            powerAutomate -> dataverse "Crée/Met à jour entités" "Dataverse Web API"
            dataverse -> sharePoint "Contient les documents sur les collections et établissement" "SharePoint REST API"
            #fsMobile -> dataverse "Synchronise données" "Dataverse Offline Sync"
            #dataverse -> fsMobile "Envoie mises à jour" "Dataverse Offline Sync"
            pretWeb -> dataverse "CRUD opérations" "Dataverse Web API"
            autoLayout tb
        }

        # Vue composants API Node.js
        #component nodeAPI "NodeAPIComponents" {
        #    include *
        #    autoLayout lr
        #    description "Composants de l'API Node.js CAT"
        #}

        # Vue composants Sync Worker
        #component syncWorker "SyncWorkerComponents" {
        #    include *
        #    autoLayout tb
        #    description "Composants du worker de synchronisation"
        #}

        # Vue composants Dataverse
        component dataverse "DataverseComponents" {
            include *
            autoLayout tb
            description "Tables custom Dataverse pour CAT et Dossiers"
        }

        # Vue composants Field Service Mobile
        #component fsMobile "FSMobileComponents" {
        #    include *
        #    autoLayout tb
        #    description "Composants Field Service Mobile"
        #}

        # Vue flux de synchronisation
        dynamic catSystem "SynchronizationFlow" "Flux de synchronisation CAT vers Field Service" {
            organization -> angularReadersApp "soumet une demande"
            angularReadersApp -> nodeAPI "POST ../submission"
            nodeAPI -> postgresql "CREATE/UPDATE/READ tables"
            syncWorker -> postgresql "Synchronise"
            syncWorker -> sqs "Queue message"
            syncWorker -> dataverse "POST $batch"
            syncWorker -> stepfunction "ack"
            powerAutomate -> dataverse "8. Upsert account"
            powerAutomate -> nodeAPI "récupère les données/notifie des changements (accounts, contacts, emplacements) ou GCO??????"
            dataverse -> fsMobile "9. Offline sync (prochaine connexion)"
            dataverse -> nodeAPI "notifie lors du changement de statut (webhooks)" "HTTPS"
            autoLayout tb
        }

        # --- Flux collection ---
        dynamic powerPlatformSystem "CollectionFlow" "Flux de gestion des collections" {
            employeeSiege -> pretWeb "Saisie un nouvel établissement (Module Collection)"
            employeeSiege -> pretWeb "Met à jour une adresse, un contact d'un établissement"
            employeeSiege -> pretWeb "Consulte les données reliées à l'établissement"
            animatrice -> pretWeb "Consulte les données reliées à l'établissement"
            #animatrice -> fsMobile "Consulte les données reliées à l'établissement"
            #animatrice -> fsMobile "Met à jour une adresse, un contact d'un établissement"
            pretWeb -> dataverse "Crée/Met à jour un Compte (via API)"
            powerAutomate -> dataverse "Déclenche flux pour obtenir les données du CAT (sur création)"
            #dataverse -> fsMobile "Envoie mises à jour (Sync Offline)"
        }

        # --- Flux dossier ---
        dynamic powerPlatformSystem "IncidentFlow" "Flux de gestion d'une dossier" {
            employeeSiege -> pretWeb "Saisie nouvelle dossier (Module Dossier)"
            pretWeb -> dataverse "Crée incident (via API)"
            powerAutomate -> dataverse "Déclenche flux SLA (sur création)"
            powerAutomate -> animatrice "Notifie réception (Courriel)"
            animatrice -> pretWeb "Consulte les données de la dossier"
            #dataverse -> fsMobile "Envoie mises à jour (Sync Offline)"
            #animatrice -> fsMobile "Consulte la dossier"
            #fsMobile -> dataverse "Synchronise les données (Online)"
        }

        # Vue flux mobile offline
        dynamic powerPlatformSystem "MobileOfflineFlow" "Flux utilisation mobile offline" {
            animatrice -> fsMobile "1. Ouvre app mobile (mode offline)"
            animatrice -> fsMobile "2. Consulte collections/rayonnage (cache local SQLite)"
            animatrice -> fsMobile "4. Crée/modifie ordre de travail (sauvegarde locale)"
            animatrice -> fsMobile "5. Se reconnecte au réseau WiFi/4G"
            fsMobile -> dataverse "6. Synchronisation bidirectionnelle des données"
            dataverse -> fsMobile "7. Télécharge nouvelles données et documents"
            fsMobile -> animatrice "8. Notifie synchronisation terminée"
            autoLayout lr
        }

        #Vue infrastructure Azure
        container azureInfraSystem "AzureObservabilityFlow" "Flux utilisation TI" {
            include *
            autoLayout lr
        }

        container centraleInfraSystem "SiegeObservabilityFlow" "Flux utilisation TI" {
            include *
            autoLayout lr
        }

        component appInsights "ObservabilityFlow" "Flux utilisation TI" {
            include *
            autoLayout lr
        }

        # Styles
        styles {
            element "Person" {
                shape Person
                background #08427b
                color #ffffff
            }
            element "Utilisateur" {
                background #08427b
            }
            element "Admin" {
                background #999999
            }
            element "External" {
                background #999999
                color #ffffff
            }
            element "Database" {
                shape Cylinder
                background #438dd5
                color #ffffff
            }
            element "Queue" {
                shape Pipe
                background #ff6b6b
                color #ffffff
            }
            element "Storage" {
                shape Folder
                background #feca57
                color #000000
            }
            element "Web Browser" {
                shape WebBrowser
                background #0abde3
                color #ffffff
            }
            element "Mobile" {
                shape MobileDevicePortrait
                background #0abde3
                color #ffffff
            }
            element "API" {
                background #ee5a6f
                color #ffffff
            }
            element "Worker" {
                background #c44569
                color #ffffff
            }
            element "PaaS" {
                background #00d2d3
                color #ffffff
            }
            element "Model-driven App Module" {
                shape WebBrowser
                background #2d8cff
                color #ffffff
            }
        }

        themes https://static.structurizr.com/themes/microsoft-azure-2023.01.24/theme.json
    }

}
