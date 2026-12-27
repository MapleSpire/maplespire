// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Olivier Albertini
//
// This file is part of MapleSpire.
// MapleSpire is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// MapleSpire is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.

// A Bitbucket repository in memory, with a page to edit it as a colleague would
// (`server/src/testing/fakeBitbucket.ts`), kept in a file between two starts. With
// `--state`, it can be cloned and pushed to: http://127.0.0.1:5203/demo/modele.git
//
//   npx tsx scripts/fake-bitbucket.ts [--port 5203] [--state <file>]

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { FAKE_TOKEN, FakeBitbucket } from '../src/testing/fakeBitbucket.js'

const option = (name: string, fallback: string) => {
  const at = process.argv.indexOf(`--${name}`)
  return at < 0 ? fallback : process.argv[at + 1]
}

const WORKSPACE = `workspace "Boutique" "Un exemple pour essayer la synchronisation" {
    !identifiers hierarchical

    model {
        client = person "Client" "Achète des livres"
        libraire = person "Libraire" "Prépare les commandes"

        boutique = softwareSystem "Boutique" "Vend des livres en ligne" {
            web = container "Site web" "Montre le catalogue et prend les commandes" "React 18, TypeScript"
            !include api.dsl
            base = container "Base de données" "Garde le catalogue et les commandes" "PostgreSQL 16" {
                tags "Données"
            }
        }
        paiement = softwareSystem "Paiement" "Encaisse les cartes" {
            tags "Externe"
        }

        client -> boutique.web "Commande des livres"
        libraire -> boutique.web "Suit les commandes"
        boutique.web -> boutique.api "Appelle" "HTTPS, JSON"
        boutique.api -> boutique.base "Lit et écrit" "SQL"
        boutique.api -> paiement "Demande un paiement" "HTTPS"
    }

    views {
        systemContext boutique "Contexte" {
            include *
            autoLayout
        }
        container boutique "Conteneurs" {
            include *
            autoLayout
        }
    }
}
`
const API = `// L'équipe API tient ce fichier.
api = container "API" "Applique les règles de vente" "Go"
`

const state = option('state', '')
const git = new FakeBitbucket('demo', 'modele', { 'workspace.dsl': WORKSPACE, 'api.dsl': API }, state ? resolve(dirname(state), 'modele.git') : undefined)
if (state && existsSync(state)) git.load(readFileSync(state, 'utf8'))
if (state) {
  mkdirSync(dirname(state), { recursive: true })
  let saved = ''
  git.changed = () => {
    const now = git.dump()
    if (now === saved) return
    // Whole or not at all: a stop in the middle must not lose the repository.
    writeFileSync(`${state}.new`, saved = now)
    renameSync(`${state}.new`, state)
  }
}
console.log(`Fake Bitbucket: ${await git.listen(Number(option('port', '5203')))} — repository demo/${git.repository}, branch main, workspace.dsl, token ${FAKE_TOKEN}`)
