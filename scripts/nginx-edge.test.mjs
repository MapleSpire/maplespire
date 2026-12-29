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

/** nginx sends everything to a group of two routers. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { EDGE_DOCKERFILE, EDGE_IMAGE_ENV, EDGE_TEMPLATE, renderEdge } from './nginx-edge.mjs'
import { inspectNginxRetryPolicy } from './nginx-retry-policy.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const TWO = { SYNC_ROUTER_UPSTREAMS: 'sync-ws-router:3010 sync-ws-router-b:3010' }
const withoutComments = (source) => source.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n')
const serversOf = (config, upstream) => {
  const block = new RegExp(`upstream ${upstream} \\{([^}]*)\\}`).exec(withoutComments(config))
  assert.ok(block, `no upstream ${upstream}`)
  return [...block[1].matchAll(/^\s*server\s+([^;]+);/gm)].map(([, server]) => server)
}
const locations = [...withoutComments(EDGE_TEMPLATE).matchAll(/^ {4}location\s+([^{]+?)\s*\{\n([\s\S]*?)\n {4}\}/gm)]
  .map(([, path, body]) => ({ path, body }))
const proxied = locations.filter(({ body }) => body.includes('proxy_pass'))

test('the reader finds the four doors and the writes sent once, and no proxy_pass outside them', () => {
  assert.deepEqual(proxied.map(({ path }) => path).sort(), ['/api/', '@once', '= /automerge', '= /mcp', '^~ /.well-known/oauth-'].sort())
  assert.equal(withoutComments(EDGE_TEMPLATE).match(/proxy_pass/g).length, proxied.length)
})

test('each door keeps its target: the path of a request reaches the API as it came', () => {
  assert.deepEqual(Object.fromEntries(proxied.map(({ path, body }) => [path, /^\s*proxy_pass (\S+);$/m.exec(body)[1]])), {
    '/api/': 'http://edge_http',
    '@once': 'http://edge_http',
    '= /mcp': 'http://edge_http/mcp',
    '^~ /.well-known/oauth-': 'http://edge_http',
    '= /automerge': 'http://edge_ws/automerge',
  })
})

test('two routers: both groups hold both of them, resolved again and again', () => {
  const { status, stderr, config } = renderEdge(TWO)
  assert.equal(status, 0, stderr)
  for (const upstream of ['edge_http', 'edge_ws']) {
    const servers = serversOf(config, upstream)
    assert.deepEqual(servers.map((server) => server.split(' ')[0]), ['sync-ws-router:3010', 'sync-ws-router-b:3010'])
    // Measured: at `max_fails=1`, one broken connection on each
    // router, one second apart, put both out and gave ten seconds of 502.
    for (const server of servers) assert.match(server, /^\S+ resolve max_fails=3 fail_timeout=10s$/)
    const block = new RegExp(`upstream ${upstream} \\{([^}]*)\\}`).exec(config)[1]
    assert.match(block, /^\s*zone \S+ \d+k;/m, '`resolve` needs a shared zone')
    assert.match(block, /resolver 127\.0\.0\.11 valid=5s ipv6=off;\n {4}resolver_timeout 5s;/)
    assert.doesNotMatch(block, /ip_hash|least_conn|\bhash\b|sticky/, 'no affinity')
  }
  assert.doesNotMatch(config, /\$\{/, 'nothing is left to substitute')
})

test('the resolver is the one of the container, not Docker\'s written down', () => {
  assert.equal(EDGE_IMAGE_ENV.NGINX_ENTRYPOINT_LOCAL_RESOLVERS, '1')
  assert.match(renderEdge(TWO, { resolvers: '10.96.0.10' }).config, /resolver 10\.96\.0\.10 valid=5s/)
  const none = renderEdge(TWO, { resolvers: '' })
  assert.notEqual(none.status, 0)
  assert.match(none.stderr, /resolver/)
})

const SINGLE = { BACKEND_HOST: 'api', BACKEND_PORT: '3001', SYNC_WS_HOST: 'ws', SYNC_WS_PORT: '3010' }

test('REGRESSION: without the list, on a Docker network, one server per pair, resolved again and again', () => {
  // `docker compose up -d` recreated the API at another address: 502 on every
  // request, all containers healthy, until nginx was restarted.
  for (const resolvers of ['127.0.0.11', '127.0.0.11 [fd00::1]']) {
    const { config } = renderEdge(SINGLE, { resolvers })
    assert.deepEqual(serversOf(config, 'edge_http'), ['api:3001 resolve'])
    assert.deepEqual(serversOf(config, 'edge_ws'), ['ws:3010 resolve'])
    assert.equal(withoutComments(config).match(/^ {4}resolver 127\.0\.0\.11 valid=5s ipv6=off;\n {4}resolver_timeout 5s;$/gm).length, 2)
    assert.doesNotMatch(config, /\$\{/)
  }
  for (const host of ['my_api', 'api.internal', 'API', '1api', 'api-b']) {
    assert.deepEqual(serversOf(renderEdge({ ...SINGLE, BACKEND_HOST: host }).config, 'edge_http'), [`${host}:3001 resolve`])
  }
  assert.deepEqual(serversOf(renderEdge().config, 'edge_http'), ['backend:3001 resolve'], 'the image defaults')
  assert.equal(renderEdge({ SYNC_ROUTER_UPSTREAMS: 'none' }).config, renderEdge().config)
})

test('without the list, anywhere else, the name is resolved once at start', () => {
  // Kubernetes: the short name of a Service needs the search domains `resolve` ignores.
  for (const resolvers of ['10.96.0.10', '10.127.0.0.11', '']) {
    const { status, config } = renderEdge(SINGLE, { resolvers })
    assert.equal(status, 0)
    assert.deepEqual(serversOf(config, 'edge_http'), ['api:3001'])
    assert.deepEqual(serversOf(config, 'edge_ws'), ['ws:3010'])
    assert.doesNotMatch(withoutComments(config), /\bresolver?\b/)
  }
  // What Docker's DNS does not answer for: addresses, and the names of /etc/hosts.
  for (const host of ['127.0.0.1', '[::1]', 'localhost', 'LOCALHOST']) {
    const { config } = renderEdge({ ...SINGLE, BACKEND_HOST: host })
    assert.deepEqual(serversOf(config, 'edge_http'), [`${host}:3001`])
    assert.deepEqual(serversOf(config, 'edge_ws'), ['ws:3010 resolve'], 'each pair is judged alone')
  }
})

test('the names of /etc/hosts are read from the file the test gives, never from this machine', () => {
  const httpOf = (hosts) => serversOf(renderEdge(SINGLE, { hosts }).config, 'edge_http')
  assert.deepEqual(httpOf('10.0.0.5 other api # extra_hosts\n'), ['api:3001'])
  assert.deepEqual(httpOf('# 10.0.0.5 api\n10.0.0.5 other # api\n'), ['api:3001 resolve'], 'a comment names nothing')
  const local = renderEdge({ ...SINGLE, BACKEND_HOST: 'localhost' }, { hosts: '' })
  assert.deepEqual(serversOf(local.config, 'edge_http'), ['localhost:3001 resolve'])
})

test('nginx lets through every body the API accepts', () => {
  const api = readFileSync(new URL('../server/src/index.ts', import.meta.url), 'utf8')
  const [, limit] = /^app\.use\(express\.json\(\{ limit: '(\d+)mb' \}\)\)$/m.exec(api)
  // On the server and nowhere else: a location could only lower it.
  assert.deepEqual(withoutComments(EDGE_TEMPLATE).match(/^.*client_max_body_size.*$/gm), [`    client_max_body_size ${limit}m;`])
})

for (const list of ['', ' ', 'sync-ws-router', 'sync-ws-router:', ':3010', 'a:3010,b:3010', 'http://a:3010', 'a:3010;', 'a:30x', 'a:3010 a:3010', '*:3010']) {
  test(`a list that names no usable group stops the image, never falls back: ${JSON.stringify(list)}`, () => {
    const { status, stderr } = renderEdge({ SYNC_ROUTER_UPSTREAMS: list })
    assert.notEqual(status, 0)
    assert.match(stderr, /SYNC_ROUTER_UPSTREAMS/)
  })
}

test('both renderings hold the retry policy of the routers', () => {
  for (const environment of [TWO, {}]) {
    const report = inspectNginxRetryPolicy(renderEdge(environment).config, { file: 'docker/nginx/nginx.conf' })
    assert.deepEqual(report.errors, [])
    assert.deepEqual(report.pools.map(({ name, consumers }) => [name, consumers.length]), [['edge_http', 5], ['edge_ws', 1]])
  }
})

test('every internal header the code knows is erased, one by one, in every proxied location', () => {
  // Read from the code: a new header makes this red until nginx erases it too.
  const source = execFileSync('git', ['grep', '-hoE', "_HEADER = 'x-maplespire-sync-[a-z-]+'", '--', 'server/src/syncCells/*.ts', ':!*.test.ts'], { cwd: root, encoding: 'utf8' })
  const headers = [...new Set([...source.matchAll(/'([^']+)'/g)].map(([, name]) => name))].sort()
  assert.ok(headers.length >= 4, `found ${headers}`)
  for (const { path, body } of proxied) {
    const erased = [...body.matchAll(/proxy_set_header\s+(x-maplespire-\S+)\s+"";/gi)].map(([, name]) => name.toLowerCase()).sort()
    assert.deepEqual(erased, headers, path)
    // `proxy_set_header` is inherited all or nothing: each location is complete.
    for (const kept of ['Host $host', 'X-Real-IP $forwarded_client_ip', 'X-Forwarded-For $forwarded_client_ip', 'X-Forwarded-Proto $forwarded_proto']) {
      assert.ok(body.includes(`proxy_set_header ${kept};`), `${path}: ${kept}`)
    }
  }
})

test('one connection per request, said and not left to the version of nginx', () => {
  assert.match(withoutComments(EDGE_TEMPLATE), /^ {4}proxy_http_version 1\.1;/m)
  for (const { path, body } of proxied) {
    assert.match(body, path === '= /automerge' ? /proxy_set_header Connection \$connection_upgrade;/ : /proxy_set_header Connection close;/, path)
  }
})

test('the pool census is closed on every spelling a cell would answer', () => {
  const closed = locations.find(({ path }) => path.includes('pools'))
  assert.match(closed.body, /return 404;/)
  // PCRE and JavaScript read this expression alike. nginx applies it to the
  // decoded, merged path; the bench sends the raw targets to a real one.
  const expression = new RegExp(/^~\* (\S+)$/.exec(closed.path)[1], 'i')
  for (const path of ['/api/health/pools', '/api/health/pools/', '/api/Health/POOLS', '/api/health\\pools', '/api/health/pools\u00a0']) assert.match(path, expression)
  for (const path of ['/api/health', '/api/ready', '/api/healthy/pools', '/x/api/health/pools']) assert.doesNotMatch(path, expression)
})

test('no write that was sent is sent again: nginx alone would repeat PUT and DELETE', () => {
  for (const file of ['docker/nginx/nginx.conf', 'infra/compose/sync-cell-router.nginx.conf']) {
    const written = withoutComments(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))
    const blocks = [...written.matchAll(/^( +)location\s+([^{]+?)\s*\{\n([\s\S]*?)\n\1\}/gm)].map(([, , path, body]) => ({ path, body }))
    const api = blocks.find(({ path }) => path === (file.startsWith('docker') ? '/api/' : '/'))
    assert.match(api.body, /^\s+error_page 418 = @once;\n\s+if \(\$request_method ~ \^\(PUT\|DELETE\)\$\) \{\n\s+return 418;\n\s+\}\n/, file)
    const once = blocks.find(({ path }) => path === '@once')
    // The same location otherwise, to the letter: one place forgets a header.
    assert.equal(once.body.replace(/^\s+proxy_next_upstream off;\n/, ''), api.body.replace(/^[\s\S]*?return 418;\n\s+\}\n/, ''), file)
    assert.match(once.body, /^\s+proxy_next_upstream off;\n/, file)
    assert.doesNotMatch(written, /non_idempotent/, file)
  }
})

test('creating nginx leaves the shared asset volume to the cells', () => {
  // Docker gives an EMPTY volume the owner its directory has in the image of every
  // container created on it. With root's here, a cell that restarted by itself
  // could not write there and never came back (measured).
  const directory = '/var/lib/maplespire/assets/technologies'
  const server = readFileSync(new URL('../server/Dockerfile', import.meta.url), 'utf8')
  assert.ok(/^FROM node:22-alpine[\d.]*(@sha256:[0-9a-f]{64})? AS runtime$/m.test(server) && server.includes(`mkdir -p ${directory}`)) // its `node` is uid 1000
  assert.ok(EDGE_DOCKERFILE.includes(`chown 1000:1000 ${directory}`))
})

test('nothing rests on a default of nginx, whose version floats', () => {
  const written = withoutComments(EDGE_TEMPLATE)
  for (const directive of ['proxy_connect_timeout \\d+s', 'proxy_next_upstream error timeout', 'proxy_next_upstream_timeout \\d+s', 'proxy_next_upstream_tries 0']) {
    assert.match(written, new RegExp(`^ {4}${directive};$`, 'm'))
  }
  for (const environment of [TWO, {}]) {
    for (const upstream of ['edge_http', 'edge_ws']) {
      assert.match(withoutComments(renderEdge(environment).config), new RegExp(`upstream ${upstream} \\{[^}]*^ {4}keepalive 0;\\n\\}`, 'm'))
    }
  }
  // Room for two attempts. At 5 s for a budget of 5 s a frozen router left no second
  // try; at 60 s its waiting requests used up nginx's connections.
  const seconds = (name) => Number(new RegExp(`^ {4}${name} (\\d+)s;`, 'm').exec(written)[1])
  assert.ok(seconds('proxy_next_upstream_timeout') >= 2 * seconds('proxy_connect_timeout'))
})

test('the bench has the settings of the image: a proof made there holds here', () => {
  const settings = (source) => withoutComments(source).match(/^\s*(?:client_max_body_size|proxy_http_version|proxy_connect_timeout|proxy_next_upstream\w*|keepalive) [^;]+;/gm).map((line) => line.trim())
  const bench = readFileSync(new URL('../infra/compose/sync-cell-router.nginx.conf', import.meta.url), 'utf8')
  // The image has a second group, for an installation without a router.
  const [, ...image] = settings(EDGE_TEMPLATE)
  assert.deepEqual(settings(bench), image)
  assert.match(bench, /^ {2}resolver 127\.0\.0\.11 valid=5s ipv6=off;\n {2}resolver_timeout 5s;$/m)
  assert.deepEqual(serversOf(bench, 'sync_routers'), serversOf(renderEdge(TWO).config, 'edge_http'))
})

test('the image refuses an nginx too old, and a configuration nginx refuses', () => {
  const stage = EDGE_DOCKERFILE.slice(EDGE_DOCKERFILE.lastIndexOf('\nFROM '))
  assert.match(stage, /^\nFROM nginx:alpine\n/)
  const [, check] = /^RUN nginx -v 2>&1 \| (awk .*)$/m.exec(stage)
  for (const [version, status] of [['1.31.11', 0], ['1.29.7', 0], ['1.30.0', 0], ['2.0.0', 0], ['1.29.6', 1], ['1.27.5', 1], ['1.9.99', 1], [null, 1]]) {
    const run = spawnSync('sh', ['-c', check], { input: version === null ? 'sh: nginx: not found\n' : `nginx version: nginx/${version}\n`, encoding: 'utf8' })
    assert.equal(run.status, status, `${version}: ${run.stdout}`)
  }
  assert.match(stage, /^RUN SYNC_ROUTER_UPSTREAMS="\S+ \S+" \/docker-entrypoint\.sh nginx -t \\\n\s+&& BACKEND_HOST=\S+ SYNC_WS_HOST=\S+ \/docker-entrypoint\.sh nginx -t$/m)
  assert.match(stage, /^COPY --chmod=0?755 docker\/nginx\/16-edge-upstreams\.envsh \/docker-entrypoint\.d\/$/m)
})

/** Every installation of the repository, resolved by Compose itself. */
const compose = (file, environment) => JSON.parse(execFileSync('docker', ['compose', '-p', 'rc38-config', '-f', file, '--profile', '*', 'config', '--format', 'json'], {
  cwd: root, encoding: 'utf8', env: { ...process.env, COMPOSE_ENV_FILES: devNull, ...environment },
}))
const MANIFESTS = [
  ['compose.maplespire.yml', Object.fromEntries([...new Set([...readFileSync(`${root}compose.maplespire.yml`, 'utf8').matchAll(/\$\{([A-Z_]+):\?/g)].map(([, name]) => [name, 'x']))]), 'web'],
  ['infra/compose/sync-cell-failover.yml', { SYNC_FAILOVER_AUTH_SECRET: 'x' }, 'frontend'],
]
const listed = (service) => service.environment.SYNC_ROUTER_UPSTREAMS?.split(' ') ?? []

/** What an installation says of its routers, and what its nginx is told. */
function edgeFindings(config, edge) {
  const services = Object.entries(config.services)
  const routers = services.filter(([, service]) => service.command?.includes('dist/syncCells/routerMain.js'))
  const cells = services.filter(([, service]) => service.environment?.SYNC_CELL_ADVERTISE_URL && !service.command)
  const findings = []
  if (routers.length < 2) findings.push('fewer than two routers')
  const expected = routers.map(([name, service]) => `${name}:${service.environment.PORT}`).sort()
  if (listed(config.services[edge]).sort().join() !== expected.join()) findings.push(`${edge}: SYNC_ROUTER_UPSTREAMS is not every router`)
  for (const [name, service] of routers) {
    // A cell of an optional profile may be absent: it is listed all the same.
    const pool = (service.environment.SYNC_ROUTER_CELLS ?? '').split(',').sort().join()
    const wanted = cells.map(([, cell]) => `${cell.environment.SYNC_CELL_ID}=${cell.environment.SYNC_CELL_ADVERTISE_URL}`).sort().join()
    if (pool !== wanted) findings.push(`${name}: SYNC_ROUTER_CELLS is not every cell`)
    if (service.environment.UV_THREADPOOL_SIZE !== '64') findings.push(`${name}: UV_THREADPOOL_SIZE`)
    if (service.profiles?.length) findings.push(`${name}: a profile, so not started by itself`)
    if (service.ports?.length) findings.push(`${name}: publishes a port`)
  }
  const [first] = routers
  for (const [name, service] of routers.slice(1)) {
    if (JSON.stringify(service.environment) !== JSON.stringify(first[1].environment)) findings.push(`${name}: another environment than ${first[0]}`)
  }
  // E1: whatever the image reads, no destination of nginx is a cell.
  const cellHosts = new Set(cells.map(([, cell]) => new URL(cell.environment.SYNC_CELL_ADVERTISE_URL).hostname))
  for (const key of ['BACKEND_HOST', 'SYNC_WS_HOST']) {
    if (cellHosts.has(config.services[edge].environment[key])) findings.push(`${edge}: ${key} is a cell`)
  }
  return findings
}

for (const [file, environment, edge] of MANIFESTS) {
  test(`${file}: two routers alike, every cell in their pool, every router in nginx's group`, () => {
    const config = compose(file, environment)
    assert.deepEqual(edgeFindings(config, edge), [])
    const routers = Object.keys(config.services).filter((name) => config.services[name].command?.includes('dist/syncCells/routerMain.js'))
    assert.ok(routers.includes('sync-ws-router'), 'the name an older image knows')

    const mutant = (change) => { const copy = structuredClone(config); change(copy.services); return edgeFindings(copy, edge) }
    const last = routers.at(-1)
    for (const [label, change, finding] of [
      ['the group is forgotten', (s) => { delete s[edge].environment.SYNC_ROUTER_UPSTREAMS }, /not every router/],
      ['the group forgets one', (s) => { s[edge].environment.SYNC_ROUTER_UPSTREAMS = 'sync-ws-router:3010' }, /not every router/],
      ['the pool is forgotten', (s) => { delete s[last].environment.SYNC_ROUTER_CELLS }, /not every cell/],
      ['the pool forgets a cell', (s) => { s[last].environment.SYNC_ROUTER_CELLS = s[last].environment.SYNC_ROUTER_CELLS.split(',')[0] }, /not every cell/],
      ['the threads are forgotten', (s) => { delete s[last].environment.UV_THREADPOOL_SIZE }, /UV_THREADPOOL_SIZE/],
      ['a router only on demand', (s) => { s[last].profiles = ['ha'] }, /a profile/],
      ['one router alone', (s) => { delete s[last] }, /fewer than two/],
      ['REST goes to a cell again', (s) => { s[edge].environment.BACKEND_HOST = new URL(Object.values(s).find((x) => x.environment?.SYNC_CELL_ADVERTISE_URL).environment.SYNC_CELL_ADVERTISE_URL).hostname }, /is a cell/],
    ]) assert.match(mutant(change).join('; '), finding, label)
  })
}

test('Prometheus names each router of the shipped stack', () => {
  const [file, environment] = MANIFESTS[0]
  const routers = Object.entries(compose(file, environment).services)
    .filter(([, service]) => service.command?.includes('dist/syncCells/routerMain.js'))
    .map(([name, service]) => `${name}:${service.environment.SYNC_ROUTER_METRICS_PORT}`)
  const source = readFileSync(`${root}infra/monitoring/prometheus.yml`, 'utf8')
  const job = source.split('- job_name: sync-ws-router\n')[1].split('- job_name:')[0]
  assert.deepEqual([...job.matchAll(/'([^']+:\d+)'/g)].map(([, target]) => target).sort(), routers.sort())
})
