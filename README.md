# imprime-ai-tool-sdk

SDK (MIT) para criar as ferramentas paramétricas 3D first-party do Imprime AI, que rodam em
Web Worker (`parametric-module`) e são publicadas em `/tools-runtime/` sem rebuild do site.

## Pacotes

| Pacote | Função | Depende de |
| :--- | :--- | :--- |
| `@imprimeai/tool-protocol` | Tipos de manifesto/catálogo/schema, mensagens `imprimeai:tool:v1`, validadores em runtime, SemVer. Zero dependências. | — |
| `@imprimeai/tool-core` | `defineParametricTool`, avaliador de `FieldVisibilityRule`, presets, `runParametricToolWorker` (requestId, cancelamento, progresso, transfer list) e `createToolEmbedBridge` (lado do app `embed-app`). | protocol |
| `@imprimeai/tool-exporters` | STL binário (escrita/leitura), `.3mf` multicor, `analyzeTriangles`, OFF → STL/3MF, `repairDegenerateTriangles` (troca de aresta em junções em T, sem abrir a malha) e leitor `.3mf` (`readThreeMfModel`: `fast-xml-parser`, sem DOMParser, com limites de tamanho, entradas, descompressão e razão de compressão; recusa DTD). | protocol, `fast-xml-parser` (peer `jszip`) |
| `@imprimeai/tool-geometry` | Helpers Three.js: texto (opentype.js), extrusão, formas, placas multicor (fontes do Host); `loadMeshBuffer`/`loadMeshFile` (STL/3MF com a mesma montagem do ThreeMFLoader); `image-trace` (SVG/PNG/JPG → formas); `rasterizeImageBlob` (`createImageBitmap` + `OffscreenCanvas`, funciona em Web Worker); offset 2D por SDF (`buildSignedDistanceField`, `signedDistanceBandToShapes`...); silhuetas dos cortadores (`buildCookieShapePrimitives`). | protocol, exporters (peers `three`, `opentype.js`) |
| `@imprimeai/tool-openscad` | Capacidade OpenSCAD do Host: `OpenScadClient` (instância própria do Worker `openscadWorkerUrl`, um job por vez, cancelamento/timeout encerram só ela), `configureOpenScad`/`getOpenScadClient` (cliente da ferramenta configurado no `setup`), `compileScadToPlates` (cache LRU para scripts sem arquivos virtuais), `scad-format`, detecção de `mw_plate_N`. Não empacota o OpenSCAD (GPL). | protocol, exporters |
| `@imprimeai/tool-ui-tokens` | Preset Tailwind + `tokens.css` do design system do site e `applyHostTheme` para apps `embed-app`. | — |
| `@imprimeai/tool-testing` | `runToolContractSuite`, `assertWatertightStl`, `assertGroundedZ0`, `assertValid3mf`, fonte de teste. | protocol, core, exporters (peer `vitest`) |
| `@imprimeai/tool-cli` | Binário `imprime-tool`: `validate`, `build`, `dev` (Worker e `embed-app`; o build do embed usa o Vite do projeto, grava SRI no `index.html` e gera `THIRD_PARTY_LICENSES.txt`). | protocol, core |

O grafo é unidirecional e verificado por `pnpm run lint:dag`. Nenhum pacote importa o `imprime-ai-ui`.
Pacotes novos só entram quando uma ferramenta real precisa (`openscad`, `ui-tokens` e a ponte `embed-app` vieram com o STL Splitter).

## Estrutura de uma ferramenta

```text
manifest.json            # ToolManifestV1
src/tool.ts              # export default defineParametricTool({ id, schema, presets, setup?, generate })
src/worker.ts            # runParametricToolWorker(tool)
locales/{pt,en,es}.json  # todas as chaves usadas em schema/presets
assets/                  # opcional
```

Regras de visibilidade são declarativas (serializáveis entre Worker e Host):

```ts
visibleWhen: { op: 'all', rules: [{ op: 'neq', field: 'shape', value: 'circle' }, { op: 'truthy', field: 'holeEnabled' }] }
```

Fontes: no `setup(host)`, chame `configureToolFonts({ baseUrl: host.fontsBaseUrl })`. Em testes,
`registerToolFontBuffer('sans-bold', readTestFont('sans-bold'))`.

## CLI

```bash
imprime-tool validate [pasta]                      # manifest + paridade pt/en/es + chaves do schema
imprime-tool build [pasta] [--out dist]            # dist/tools-runtime/<id>/<versão>/ + SHA256SUMS
imprime-tool dev [pasta] --fonts ../imprime-ai-ui/public/fonts [--port 5178]
```

O `build` também gera `THIRD_PARTY_LICENSES.txt` com a licença e o texto LICENSE/NOTICE de cada pacote de
`node_modules` embutido no bundle e das dependências declaradas dele (dists pré-empacotados, como o jszip,
embutem pako e outros sem aparecer no metafile). Comentários `@license` continuam em `<entry>.LEGAL.txt`.

O `dev` sobe um Host mínimo em `http://127.0.0.1:5178` (só loopback), com rebuild automático,
formulário com regras de visibilidade, presets, cancelamento, timeout com `worker.terminate()` e download do STL/3MF.

## Instalação (GitHub Packages)

O `.npmrc` do repositório consumidor tem **apenas** o escopo:

```ini
@imprimeai:registry=https://npm.pkg.github.com
```

A credencial fica na configuração de **usuário**: o pnpm 12 ignora `${VAR}` em credenciais de `.npmrc` do repositório.

- **CI:** `actions/setup-node@v4` com `registry-url: https://npm.pkg.github.com` e `scope: '@imprimeai'`, `NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}` e `permissions: packages: read`.
- **Local:** `~/.npmrc` com `//npm.pkg.github.com/:_authToken=<token classic só com read:packages>`.

## Desenvolvimento local sem publicar

Ambiente: `nix develop` (Node 22 + pnpm 12.9.0). Na raiz do SDK: `pnpm install && pnpm run check`.

**Método A — link direto (iteração rápida).** No `pnpm-workspace.yaml` do repo consumidor (não commitar):

```yaml
overrides:
  '@imprimeai/tool-protocol': 'link:../imprime-ai-tool-sdk/packages/protocol'
  '@imprimeai/tool-core': 'link:../imprime-ai-tool-sdk/packages/core'
  # ...demais pacotes usados
```

Rode `pnpm run build` no SDK após cada mudança (ou `pnpm exec tsc -b -w packages/*`). Atenção: em `link:`
as dependências peer (`three`) podem resolver pela cópia do SDK. Use o método B para a validação final.

**Método B — tarballs (simulação fiel da publicação).**

```bash
pnpm -r --filter './packages/*' pack --pack-destination /tmp/sdk-packs
```

No consumidor, use `overrides` no `pnpm-workspace.yaml` apontando para `file:/tmp/sdk-packs/imprimeai-tool-<pkg>-<versão>.tgz`.
No pnpm 12, `overrides` no `package.json` é ignorado. Não commite o lockfile resultante.

## Release

Versionamento em lockstep. Workflows reutilizáveis são referenciados pela tag móvel `v1` (atualizada a cada release compatível). Atualize `version` em todos os `packages/*/package.json`, faça commit e
envie a tag `vX.Y.Z`. O workflow `release.yml` valida tag × versões, roda `check` e publica com `GITHUB_TOKEN`.

> Todo pacote **novo** nasce **privado** no GitHub Packages. Na primeira publicação, um owner da org deve
> torná-lo público (*Package settings → Change visibility*) para que repositórios de outros owners possam instalá-lo.

## Licença

MIT. `packages/testing/fixtures/fonts/LiberationSans-Bold.ttf` é distribuída sob SIL OFL 1.1
(ver `LICENSE-LiberationFonts.txt` no mesmo diretório).

## Workflows reutilizáveis (`@v1`)

- `reusable-tool-ci.yml`: install autenticado + `pnpm run check` do repo da ferramenta.
- `reusable-tool-release.yml`: `imprime-tool validate` + `build` e GitHub Release `<id>-v<versão>` com tarball e `.sha256`.
  Recusa versão já liberada. **Não** publica no OCI: isso é feito pelo `ImprimeAI/imprime-ai-tool-publisher`.
