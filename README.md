<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/maplespire-mark-dark.svg">
    <img src="public/brand/maplespire-mark.svg" width="29" alt="">
  </picture>
  MapleSpire
</h1>

<p align="center">
  <strong>Open-source C4 modelling in 2D and 3D.</strong><br>
  Rename a service once and every diagram that uses it picks up the change.
</p>

<p align="center">
  <a href="https://app.maplespire.ca/"><strong>Try the demo</strong></a> ·
  <a href="#try-box-office">Try Box Office</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#compare-diagram-themes">Theme gallery</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-c4-dark.webp">
    <img src="docs/screenshots/box-office-c4.webp" alt="Ticket sales in the 2D editor. The web shop and mobile app call Booking API, which charges a card through Stripe and writes to Tickets." width="100%">
  </picture>
  <br><sub>Ticket sales in 2D · C4 Model theme · Development preview</sub>
</p>

## Try Box Office

A customer buys a ticket online. A scanner checks it at the door.
**Which services use the ticket database?** Find out with two diagrams
that share a single data store.

1. Open [`box-office.json`](docs/examples/box-office.json) and choose **Download raw file**.
2. In the [demo](https://app.maplespire.ca/) or your [local instance](#quick-start), open a diagram and select **Add → Import diagram → JSON model**.
3. Upload the file, select **Parse & preview**, then **New landscape → Create landscape & import**.

Open **Ticket sales**. The sample uses **Studio**. To match the screenshots,
click an empty part of the canvas and choose **Properties → Diagram skin → C4 Model**.

In **Flows**, select **Buy a ticket** and click **Play flow**. Choose **Next**
to see **Booking API** charge the card through **Stripe**. Choose **Next** again
to see where the booking is saved.

<details>
<summary><strong>See the payment step in the editor</strong></summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-c4-flow-dark.webp">
    <img src="docs/screenshots/box-office-c4-flow.webp" alt="Step two of Buy a ticket. The Flows panel explains the payment while the editor highlights the connection from Booking API to Stripe." width="100%">
  </picture>
</p>

</details>

### Follow a sale in 3D

Exit the flow, switch to **3D** and choose **Tilt**. Follow **Saves tickets**
from **Booking API** to the round **Tickets** database. You can export this
camera view from **Share → Export → PNG → 3D view**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-c4-overview-dark.webp">
    <img src="docs/screenshots/box-office-c4-overview.webp" alt="Ticket sales in 3D. Booking API sits between the two apps on the left and Stripe and the Tickets database on the right." width="100%">
  </picture>
  <br><sub>Ticket sales in 3D · C4 Model theme · Exported from the development build</sub>
</p>

### Find the other service

Open **Dependencies**. In the object selector above the graph, search for
**Tickets** and select it. Under **Incoming** you’ll see **Booking API** and
**Entry API**. Open **Model connections** to see what each service does.
**Booking API** saves the ticket and **Entry API** marks it as used.

Rename **Tickets** to **Ticket ledger** in **Ticket sales**, then open **At the door**.
The new name appears there too.

### Choose how much detail to show

In **Diagram settings**, turn on **2D details on hover**. Hover over **Booking API**
to see its technology, **Node.js**. Hover over the line to **Stripe** to read
**Charges card**. Connections with a protocol keep it visible.

For a handout, open **Share → Export** and choose **SVG** or **PNG** in 2D.
Pick **Detailed** to include the connection labels or **Compact** to keep just
the protocols. The export setting leaves the diagram unchanged.

<details>
<summary><strong>Preview the new hover card in 2D and 3D</strong></summary>

In the development build, **Details on hover** works in both views. The card
appears below the toolbar.

<picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-c4-hover-dark.webp"> <img src="docs/screenshots/box-office-c4-hover.webp" alt="In 2D, the hover card for Booking API shows Node.js and the description Ticket sales." width="100%"> </picture>
<picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-c4-hover-3d-dark.webp"> <img src="docs/screenshots/box-office-c4-hover-3d.webp" alt="In 3D, hovering over Booking API shows its details below the toolbar." width="100%"> </picture>

</details>

[Watch the 2½-minute tour](https://www.youtube.com/watch?v=ZCAHP50Zly8) with audio
and captions in 11 languages, or explore the [MapleSpire channel](https://www.youtube.com/@MapleSpire).

## Compare diagram themes

Choose a **Diagram skin** in **Properties**, then switch between **2D** and
**3D**. Each row shows the same five objects and four connections in
**Ticket sales**. These previews come from the development build.

| 2D editor | 3D export |
| :---: | :---: |
| **Studio**<br><picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-studio-2d-dark.webp"> <img src="docs/screenshots/box-office-studio-2d.webp" alt="Ticket sales in the 2D editor with the Studio theme." width="100%"> </picture> | **Studio**<br><picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-studio-3d-dark.webp"> <img src="docs/screenshots/box-office-studio-3d.webp" alt="Ticket sales in 3D with the Studio theme." width="100%"> </picture> |
| **Neon City**<br><picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-neon-2d-dark.webp"> <img src="docs/screenshots/box-office-neon-2d.webp" alt="Ticket sales in the 2D editor with the Neon City theme." width="100%"> </picture> | **Neon City**<br><picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-neon-3d-dark.webp"> <img src="docs/screenshots/box-office-neon-3d.webp" alt="Ticket sales in 3D with the Neon City theme." width="100%"> </picture> |
| **Sketch**<br><picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-sketch-2d-dark.webp"> <img src="docs/screenshots/box-office-sketch-2d.webp" alt="Ticket sales in the 2D editor with the Sketch theme." width="100%"> </picture> | **Sketch**<br><picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-sketch-3d-dark.webp"> <img src="docs/screenshots/box-office-sketch-3d.webp" alt="Ticket sales in 3D with the Sketch theme." width="100%"> </picture> |
| **8-Bit Retro**<br><picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-retro-2d-dark.webp"> <img src="docs/screenshots/box-office-retro-2d.webp" alt="Ticket sales in the 2D editor with the 8-Bit Retro theme." width="100%"> </picture> | **8-Bit Retro**<br><picture> <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/box-office-retro-3d-dark.webp"> <img src="docs/screenshots/box-office-retro-3d.webp" alt="Ticket sales in 3D with the 8-Bit Retro theme." width="100%"> </picture> |

[Create your own theme](docs/creating-theme-plugins.md) with the Theme SDK.

## Work with your own architecture

- **Zoom into a system.** Start with a C4 context diagram and drill into containers and components, or expand a linked diagram in place. Use automatic layout, then route a connection differently in each diagram.
- **Present in 3D.** Choose a diagram theme, switch between Tilt and Iso, and adjust lighting and motion. Use flat lines or 3D cables to show connections.
- **Find the impact of a change.** Search **Model objects** and **Model connections**, follow incoming and outgoing dependencies, or filter the diagram by technology, team or tag.
- **Review a proposal.** Edit together with live cursors and comments, or start a draft, compare changes and resolve conflicts before merging. Link an architecture decision record to the services it affects.
- **Keep working offline.** Edit diagrams already available on your device. MapleSpire syncs your changes when the server is reachable again.
- **Share a walkthrough.** Send an interactive read-only link, pin it to a version or let it follow the latest changes. Export a 3D camera view as PNG, a diagram as SVG or a model summary as Markdown, HTML or PDF.

### Bring your existing tools

**Structurizr and Git.** Import a Structurizr DSL or JSON workspace. With the
[server-side parser configured](docs/structurizr-git-sync.md#configuration-du-serveur),
connect a version to one or more DSL workspaces in **Bitbucket Cloud**.
Pull changes into the model and send edits such as names, descriptions and tags
back by pull request or direct commit. Views import once. See
[what syncs in each direction](docs/structurizr-git-sync.md#ce-qui-est-synchronisé) (in French).

**AI Assist and MCP.** Ask the assistant to draft a model or a decision record
using your own provider. Connect external tools through the [MCP server](docs/ai-assist.md)
or export an **LLMs.txt** summary. Other formats include MapleSpire JSON, CSV,
Structurizr DSL and JSON, and Mermaid.

**Team settings.** Manage organisations, teams, roles, tags and a shared technology
catalogue. Configure [Google or Microsoft Entra ID sign-in](docs/auth-setup.md).

**Interface languages.** Use the globe on the sign-in page or **Language** in
your account menu to switch [languages](src/lib/i18n/languages.ts). The 11 options are
English, French, Spanish, Portuguese, Italian, German, Simplified Chinese,
Japanese, Korean, Hindi and Arabic.

## Quick start

You'll need Git, Node.js 20 or newer and Docker with Compose v2.

```bash
git clone https://github.com/MapleSpire/maplespire.git
cd maplespire
node scripts/init-env.mjs
```

Set `PLATFORM_ADMIN_BOOTSTRAP_EMAIL` in the generated `.env` to the email
address you'll use for the first administrator. Then start the stack.

```bash
docker compose -f compose.quickstart.yml up -d --build
```

Open [localhost:8088](http://localhost:8088), register with that address and
[confirm your email in the local outbox](docs/getting-started.md#4-create-your-account).
The [setup guide](docs/getting-started.md) covers settings, updates and troubleshooting.

<details>
<summary><strong>Develop locally with hot reload</strong></summary>

```bash
npm ci
npm --prefix server ci
npm run dev:local
```

This starts embedded PostgreSQL, the API and Vite at [localhost:5173](http://localhost:5173).
See [Running locally](docs/running-locally.md).

</details>

## How it works

The [React client](src/) keeps local data in IndexedDB. The [Node server](server/)
syncs Automerge documents over WebSockets and serves queries over HTTP.
PostgreSQL stores Automerge documents and serves indexed queries across the model.

[2D canvas](src/canvas/) · [3D renderer](src/canvas3d/) · [Automatic layout](src/lib/layout/) · [Theme SDK](docs/creating-theme-plugins.md) · [Architecture and configuration](docs/architecture-and-configuration.md)

## Going further: production add-ons

The quick start runs one API process. The [production Compose file](compose.maplespire.yml)
and [monitoring configuration](infra/monitoring/) are also public. They cover
multi-cell sync with Redis leases and owner-aware routing, Prometheus and Grafana,
Alertmanager, backup and restore drills, and Cloudflare Tunnel.

### Production deployment kits

[GitHub Sponsors](https://github.com/sponsors/MapleSpire) at the Pro and Business
levels get the private **MapleSpire sponsor kit**. It includes the production
Compose guide, operations runbooks, a deployment pipeline, AWS CDK infrastructure
and Terraform modules for Azure and Kubernetes.

## Sponsors

MapleSpire is made possible by its [GitHub sponsors](https://github.com/sponsors/MapleSpire).
Thank you to everyone who supports the project — every sponsor is listed on the
[sponsors page](https://github.com/sponsors/MapleSpire).

### Business sponsors

<!--
  One logo per Business sponsor, max 200 px wide, linked to the sponsor's site,
  in the order they joined. Logos are requested through the "Sponsor logo"
  issue in MapleSpire/maplespire-sponsor-kit.
  Example:
  <a href="https://example.com"><img src="public/sponsors/example.svg" alt="Example Inc." width="200"></a>
-->

*Your company logo here —
[become a Business sponsor](https://github.com/sponsors/MapleSpire).*

## Governance

MapleSpire is an open-source project stewarded by the **[MapleSpire](https://github.com/MapleSpire)
organisation** on GitHub.

- **Maintainers.** The project is led by its founding maintainer, who has the
  final say on the roadmap, releases and what gets merged. Regular contributors
  may be invited to become maintainers.
- **How decisions are made.** Proposals start as GitHub issues or discussions.
  Significant changes (architecture, data model, sync protocol, licensing) are
  discussed in the open before code is written, and the reasoning is kept with
  the decision.
- **Contributions.** Pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).
  Every change goes through review and the automated checks before it is merged.
  Commits must be signed off under the [Developer Certificate of Origin](https://developercertificate.org/)
  (`git commit -s`) so that we are sure to have the right to distribute the code
  submitted; a GitHub check (**DCO**) verifies it on every pull request.
- **Security.** Please do not open public issues for vulnerabilities — see [SECURITY.md](SECURITY.md).
- **Website.** The marketing site lives in its own repository,
  [MapleSpire/maplespire-website](https://github.com/MapleSpire/maplespire-website),
  and is published at **[maplespire.ca](https://maplespire.ca)**.

## License

MapleSpire is released under the **[GNU Affero General Public License v3.0 or later](LICENSE)**
(AGPL-3.0-or-later).

You may use, study, modify and redistribute it — including commercially and as
a hosted service — provided that you publish your modifications under the same
license and offer the corresponding source code to the users who interact with
a modified version over a network.

---

<details>
<summary><strong>En français</strong></summary>

**MapleSpire** est un outil libre et collaboratif de modélisation C4.
Dessinez votre architecture en 2D, présentez-la en 3D et retrouvez les
dépendances d’un service dans tout le modèle.

[Ouvrez la démo](https://app.maplespire.ca/) ou [installez MapleSpire](docs/getting-started.md).
Importez [la billetterie Box Office](docs/examples/box-office.json) au format JSON.
Suivez l’achat d’un billet, puis renommez la base **Tickets** et ouvrez
**At the door** pour retrouver son nouveau nom au contrôle des entrées.

L’interface propose [11 langues](src/lib/i18n/languages.ts). Dans **Propriétés**,
changez le **Thème du diagramme** ou activez les détails au survol en 2D.
Pour exporter le diagramme en SVG ou en PNG 2D, choisissez **Détaillé**
ou **Allégé**. [Comparez les thèmes en 2D et en 3D](#compare-diagram-themes).

Vous pouvez travailler hors ligne, fusionner des brouillons, lier vos décisions
aux services concernés et [synchroniser des fichiers Structurizr DSL avec Bitbucket Cloud](docs/structurizr-git-sync.md).

[Visite vidéo en français](https://www.youtube.com/watch?v=ZCAHP50Zly8) · [Site web](https://maplespire.ca/fr/) · [Licence AGPL-3.0-or-later](LICENSE)

</details>
